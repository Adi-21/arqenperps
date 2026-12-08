// The keeper: posts consensus prices, liquidates positions that BOTH prices say are under
// maintenance, and tightens per-market limits when spot liquidity thins. It holds one key that can
// only (a) post prices and (b) tighten limits; it can never move pool or trader money.
import { Connection, PublicKey } from "@solana/web3.js";
import { fetchFeeds, fetchMarkets, fetchOne, fetchPositions, ix, keysOf, decode, pda, ata, type Config, type Market, type PriceFeed } from "../sdk";
import { liquidationPnl, positionPnl } from "../math";
import { SendError } from "./chain";
import { sendSigned as send, type TxSigner } from "../agents/signer";
import { createAtaIdempotent } from "./spl";
import { jupiterPrices, priceOf, type Consensus } from "./sources";

export type PriceSource = (mints: string[]) => Promise<Map<string, Consensus>>;

export const livePrices: PriceSource = async (mints) => {
  const jup = await jupiterPrices(mints).catch(() => new Map());
  const out = new Map<string, Consensus>();
  await Promise.all(
    mints.map(async (m) => {
      try {
        out.set(m, await priceOf(m, jup));
      } catch {
        // no answer this tick
      }
    }),
  );
  return out;
};

export interface KeeperOptions {
  heartbeatSecs?: number;
  minMoveBps?: number;
  riskEverySecs?: number;
  /** A price this far from the on-chain average must repeat on 3 polls before it's posted. */
  jumpConfirmBps?: number;
  log?: (event: string, data?: Record<string, unknown>) => void;
}

interface Row<T> {
  address: PublicKey;
  account: T;
}

export class Keeper {
  feeds: Row<PriceFeed>[] = [];
  markets: Row<Market>[] = [];
  config: Config | null = null;
  readonly consensus = new Map<string, Consensus & { at: number }>();
  private lastPushed = new Map<string, { price: bigint; at: number }>();
  private pendingJump = new Map<string, { price: bigint; count: number }>();
  private lastRefresh = 0;
  private lastRisk = 0;
  readonly stats = { ticks: 0, pushes: 0, liquidations: 0, riskUpdates: 0, errors: 0, lastTickAt: 0, lastError: "" };
  private o: Required<KeeperOptions>;

  constructor(
    readonly conn: Connection,
    readonly keeper: TxSigner,
    readonly prices: PriceSource = livePrices,
    opts: KeeperOptions = {},
  ) {
    this.o = {
      heartbeatSecs: opts.heartbeatSecs ?? 8,
      minMoveBps: opts.minMoveBps ?? 10,
      riskEverySecs: opts.riskEverySecs ?? 60,
      jumpConfirmBps: opts.jumpConfirmBps ?? 2_500,
      log: opts.log ?? ((e, d) => console.log(JSON.stringify({ t: new Date().toISOString(), e, ...d }, (_, v) => (typeof v === "bigint" ? v.toString() : v)))),
    };
  }

  async refresh(force = false): Promise<void> {
    if (!force && Date.now() - this.lastRefresh < 30_000) return;
    const [feeds, markets, config] = await Promise.all([fetchFeeds(this.conn), fetchMarkets(this.conn), fetchOne<Config>(this.conn, "Config", pda.config())]);
    this.feeds = feeds;
    this.markets = markets;
    this.config = config;
    this.lastRefresh = Date.now();
    if (config && !config.keeper.equals(this.keeper.publicKey)) this.o.log("warn_not_keeper", { keeper: config.keeper.toBase58() });
  }

  /** Create the keeper's USDC account once, so liquidation rewards have somewhere to land. */
  async ensureRewardAccount(): Promise<void> {
    await this.refresh(true);
    if (!this.config) return;
    const a = ata(this.keeper.publicKey, this.config.collateralMint);
    if (await this.conn.getAccountInfo(a)) return;
    await send(this.conn, [createAtaIdempotent(this.keeper.publicKey, this.keeper.publicKey, this.config.collateralMint)], [this.keeper]);
  }

  async tick(): Promise<void> {
    this.stats.ticks++;
    await this.refresh();
    await this.pushPrices();
    await this.liquidate();
    if (Date.now() / 1000 - this.lastRisk > this.o.riskEverySecs) {
      this.lastRisk = Date.now() / 1000;
      await this.updateRisk();
    }
    this.stats.lastTickAt = Date.now();
  }

  async pushPrices(): Promise<void> {
    const mints = this.feeds.map((f) => f.account.baseMint.toBase58());
    const got = await this.prices(mints);
    const now = Math.floor(Date.now() / 1000);
    const due: Array<{ f: Keeper["feeds"][number]; mint: string; c: Consensus }> = [];
    await Promise.all(
      this.feeds.map(async (f) => {
        const mint = f.account.baseMint.toBase58();
        const c = got.get(mint);
        if (!c) return;
        this.consensus.set(mint, { ...c, at: Date.now() });
        const need = f.account.testFeed ? 1 : 2;
        if (c.sources < need || c.price <= 0n) {
          this.o.log("no_consensus", { feed: f.address.toBase58(), sources: c.sources, rejected: c.rejected.map((r) => r.venue) });
          return;
        }
        // Big jump vs the on-chain average: only post once it repeats (bad data rarely does).
        const ema = f.account.ema;
        if (ema > 0n) {
          const d = c.price > ema ? c.price - ema : ema - c.price;
          if (d * 10_000n > ema * BigInt(this.o.jumpConfirmBps)) {
            const p = this.pendingJump.get(mint);
            const same = p && (p.price > c.price ? p.price - c.price : c.price - p.price) * 50n <= c.price;
            const count = same ? p!.count + 1 : 1;
            this.pendingJump.set(mint, { price: c.price, count });
            if (count < 3) {
              this.o.log("jump_wait", { feed: f.address.toBase58(), price: c.price, ema, count });
              return;
            }
          } else this.pendingJump.delete(mint);
        }
        const last = this.lastPushed.get(mint) ?? { price: f.account.price, at: Number(f.account.publishTs) };
        const moved = last.price === 0n ? true : (c.price > last.price ? c.price - last.price : last.price - c.price) * 10_000n >= last.price * BigInt(this.o.minMoveBps);
        const old = now - Math.max(last.at, Number(f.account.publishTs)) >= this.o.heartbeatSecs;
        if (!moved && !old) return;
        due.push({ f, mint, c });
      }),
    );
    // One transaction for every feed that's due (fewer RPC calls, one fee). If a batch fails,
    // retry its feeds one by one so a single bad feed can't hold the others back.
    const post = async (items: typeof due) => {
      await send(this.conn, items.map(({ f, c }) => ix.updatePrice(this.keeper.publicKey, f.address, c.price, c.conf, Math.min(c.sources, 255))), [this.keeper], {
        cuLimit: 20_000 * items.length,
        feeAccounts: items.map(({ f }) => f.address),
        confirmMs: 15_000,
      });
      for (const { mint, c } of items) this.lastPushed.set(mint, { price: c.price, at: now });
      this.stats.pushes += items.length;
    };
    for (let i = 0; i < due.length; i += 6) {
      const batch = due.slice(i, i + 6);
      try {
        await post(batch);
      } catch (e) {
        if (batch.length === 1) {
          this.fail("push", e, { feed: batch[0]!.f.address.toBase58() });
          continue;
        }
        for (const one of batch) await post([one]).catch((err) => this.fail("push", err, { feed: one.f.address.toBase58() }));
      }
    }
  }

  async liquidate(): Promise<void> {
    const open = this.markets.filter((m) => m.account.openPositions > 0);
    if (open.length === 0) return;
    // Fresh feed state (what the program will see).
    const feedInfos = await this.conn.getMultipleAccountsInfo(open.map((m) => m.account.feed));
    const now = BigInt(Math.floor(Date.now() / 1000));
    await Promise.all(
      open.map(async (m, i) => {
        const info = feedInfos[i];
        if (!info) return;
        const f = decode.feed(info.data);
        if (now - f.publishTs > 30n) return; // program would refuse; nothing to do
        const positions = await fetchPositions(this.conn, m.address);
        for (const p of positions) {
          const live = positionPnl(p.account, f.price, now);
          const avg = positionPnl(p.account, f.ema, now);
          if (liquidationPnl(live, avg, p.account.collateral, p.account.notional, m.account.maintenanceBps) === null) continue;
          try {
            const sig = await send(
              this.conn,
              [ix.liquidatePosition(this.keeper.publicKey, keysOf(m.address, m.account), p.account.owner, p.account.rentPayer)],
              [this.keeper],
              { cuLimit: 120_000, feeAccounts: [m.address, p.address], minMicroLamports: 10_000 },
            );
            this.stats.liquidations++;
            this.o.log("liquidated", { market: m.address.toBase58(), owner: p.account.owner.toBase58(), sig });
          } catch (e) {
            this.fail("liquidate", e, { position: p.address.toBase58() });
          }
        }
      }),
    );
  }

  /** Thin spot → lower leverage and open interest. Only ever tightens (the program enforces it). */
  desiredRisk(m: Market, topLiquidityUsd: number): { lev: number; oi: number } {
    let lev = 0;
    if (topLiquidityUsd < 50_000) lev = 20_000;
    else if (topLiquidityUsd < 250_000) lev = 30_000;
    else if (topLiquidityUsd < 1_000_000) lev = 40_000;
    if (lev >= m.maxLeverageBps) lev = 0;
    let oi = 0;
    if (topLiquidityUsd < 100_000) oi = Math.min(1_500, m.maxOiBps);
    if (oi >= m.maxOiBps) oi = 0;
    return { lev, oi };
  }

  async updateRisk(): Promise<void> {
    for (const m of this.markets) {
      const c = this.consensus.get(m.account.baseMint.toBase58());
      if (!c || c.topLiquidityUsd <= 0) continue;
      const feed = this.feeds.find((f) => f.address.equals(m.account.feed));
      if (feed?.account.testFeed) continue;
      const want = this.desiredRisk(m.account, c.topLiquidityUsd);
      if (want.lev === m.account.riskMaxLeverageBps && want.oi === m.account.riskMaxOiBps) continue;
      try {
        await send(this.conn, [ix.setRiskLimits(this.keeper.publicKey, m.address, want.lev, want.oi)], [this.keeper], { cuLimit: 20_000 });
        this.stats.riskUpdates++;
        this.o.log("risk_limits", { market: m.address.toBase58(), lev: want.lev, oi: want.oi, liquidityUsd: Math.round(c.topLiquidityUsd) });
        m.account.riskMaxLeverageBps = want.lev;
        m.account.riskMaxOiBps = want.oi;
      } catch (e) {
        this.fail("risk", e, { market: m.address.toBase58() });
      }
    }
  }

  private fail(what: string, e: unknown, ctx: Record<string, unknown>) {
    this.stats.errors++;
    this.stats.lastError = `${what}: ${(e as Error).message}`.slice(0, 300);
    this.o.log(`${what}_failed`, { ...ctx, err: (e as Error).message.slice(0, 300), logs: e instanceof SendError ? e.logs.slice(-6) : undefined });
  }

  async run(intervalMs: number, stop: () => boolean = () => false): Promise<void> {
    await this.ensureRewardAccount().catch((e) => this.fail("reward_account", e, {}));
    while (!stop()) {
      const t0 = Date.now();
      try {
        await this.tick();
      } catch (e) {
        this.fail("tick", e, {});
      }
      await new Promise((r) => setTimeout(r, Math.max(100, intervalMs - (Date.now() - t0))));
    }
  }
}
