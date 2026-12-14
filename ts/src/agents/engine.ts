// The Arqen Agents engine: one loop for practice and live trading.
//   - Prices: the on-chain Arqen price feeds, the same prices the program fills at.
//   - Candles: built from those prices, warmed up with real market history, so indicators work from the first minute.
//   - Rules: the same pure entry/exit/risk functions the backtester uses (no AI in the loop: the AI writes the
//     rules, the engine follows them exactly).
//   - Practice: fills with the program's own maths (entry vs average price, fees on top, borrow by the hour,
//     profit cap, liquidation), so practice results match what the program would do.
//   - Live: the agent key opens/closes on the owner's behalf through the on-chain grant; the chain is the source of
//     truth for the position, and the program enforces the owner's limits whatever this code does.
import type { PublicKey } from "@solana/web3.js";
import type { TxSigner } from "./signer";
import { bpsOf, closePnl, liquidationPnl, liquidationPrice, positionPnl, quoteOpen, scaledToUsd, LONG, SHORT, type FeedLike, type MarketLike } from "../math";
import type { Store, StrategyRow, TradeRow } from "./store";
import { newId, UserError, type Check } from "./store";
import { marketRead, type MarketRead } from "./read";
import { stopLevel } from "./signals";
import { isArqenMarket, parseSpec, type PerpStrategySpec } from "./spec";
import { isVenueMarket } from "./venue-ids";
import type { SpotExec } from "./spot";
import { applyTweaks } from "./tweaks";

export interface Bar { t: number; o: number; h: number; l: number; c: number }
export type Side = "long" | "short";
export interface PosView { side: Side; entryPrice: number; openedAt: number; peakPrice: number; troughPrice: number }

/** The strategy rule functions (pure; shared with the backtester). */
export interface Brain {
  entrySignal(spec: unknown, closedBars: Bar[]): { side: Side | null; reason: string; waiting?: boolean };
  exitCheck(spec: unknown, pos: PosView, price: number, nowMs: number): { close: boolean; reason: string };
  canEnter(spec: unknown, st: { dayPnlUsd: number; lastLossAt?: number; lossStreak?: number }, nowMs: number): { ok: boolean; reason: string };
  /** Real history for indicator warm-up (newest last). */
  history(market: string, timeframe: string, bars: number): Promise<Bar[]>;
  /** The newest few finished candles from the same market data the backtest uses (to correct live-built candles). */
  recent?(market: string, timeframe: string, bars: number): Promise<Bar[]>;
}

export interface MarketState {
  symbol: string;
  address: PublicKey;
  market: MarketLike & { collateralMint: PublicKey; feed: PublicKey };
  feed: FeedLike;
  /** The chain's clock (unix seconds) when this snapshot was read; absent for practice-only token markets. */
  chainTs?: number;
}

/** Live trading through the on-chain agent grant. */
export interface LiveExec {
  open(owner: PublicKey, agent: TxSigner, m: MarketState, side: Side, collateral: bigint, leverageBps: number, acceptablePrice: bigint): Promise<string>;
  close(owner: PublicKey, agent: TxSigner, m: MarketState): Promise<{ tx: string; receivedUsd: number }>;
  /** The owner's position in this market on chain, or null. */
  position(owner: PublicKey, m: MarketState): Promise<{ side: number; collateral: bigint; notional: bigint; size: bigint; entryPrice: bigint; maxProfit: bigint; openedAt: bigint; borrowBpsPerHour: number } | null>;
}

export interface EngineDeps {
  store: Store;
  brain: Brain;
  /** All Arqen markets by symbol with fresh feed data (one batched read per tick). */
  markets(): Promise<Map<string, MarketState>>;
  live: LiveExec;
  /** Real-money spot trading on any Solana token through the owner's spot wallet (absent = spot live is off). */
  spot?: SpotExec;
  /** The owner's agent signer (its key never leaves the key store). */
  agentSigner(wallet: string): Promise<TxSigner>;
  toPubkey(s: string): PublicKey;
  tickMs?: number;
  /** Wait after a candle closes before fetching the market's own candle (its data lags a few seconds). */
  correctDelayMs?: number;
  log?: (o: Record<string, unknown>) => void;
}

interface Spec {
  name: string;
  market: string;
  timeframe: "1m" | "5m" | "15m" | "1h";
  signal?: { type?: string; horizon?: number; sample_bars?: number };
  outlook_filter?: { horizon?: number; sample_bars?: number };
  entry: { collateral_usd: number; leverage: number; max_slippage_bps?: number };
  risk: { capital_usd: number };
  exits?: { stop_loss_pct?: number; take_profit_pct?: number };
}

/** This strategy's money right now, as if everything closed now, after every fee. */
export interface Money {
  startUsd: number;
  nowUsd: number;
  realizedUsd: number;
  openPnlUsd: number | null;
  closeFeeUsd: number;
  open: boolean;
}
/** Engine-owned position record (stored on the strategy row). */
interface Pos {
  side: Side;
  entryPrice: number;
  openedAt: number;
  peakPrice: number;
  troughPrice: number;
  collateralUsd: number;
  notionalUsd: number;
  openFeeUsd: number;
  // program-exact values (as strings: JSON can't hold bigint)
  size: string;
  notional: string;
  collateral: string;
  maxProfit: string;
  borrowBpsPerHour: number;
  openedAtSec: string;
  tx?: string;
  /** Real-money spot: tokens held (raw) and their decimals; the engine's perps maths is not used for it. */
  spot?: { tokensRaw: string; decimals: number; checkedAt?: number; retryAt?: number };
}

const TF_MS: Record<Spec["timeframe"], number> = { "1m": 60_000, "5m": 300_000, "15m": 900_000, "1h": 3_600_000 };
const WARMUP_BARS = 3000; // covers the longest averages a spec allows, so live indicators match the backtest
const MAX_FAILURES = 3;
const MAX_CHECKS = 20;
/** The goal triggers this far (share of the open trade's size) beyond the target, so the price can move a little
 *  while the close confirms and the payout still reaches the goal. */
const GOAL_CUSHION = 0.0005;
/** Live-built candles are corrected from market data only for 5m and longer (1m would spend the data budget). */
const CORRECT_MIN_TF_MS = 300_000;
const USDC = 1_000_000;
const usd = (x: bigint) => Number(x) / USDC;
const toUnits = (x: number) => BigInt(Math.round(x * USDC));
const dayKey = (ms: number) => new Date(ms).toISOString().slice(0, 10);
/** A real-money strategy on a token (not an Arqen perps market) trades spot through the owner's spot wallet. */
export const isSpotLive = (s: { mode: string; spec: unknown }, market = String((s.spec as { market?: string }).market ?? "")) => s.mode === "live" && !!market && !isArqenMarket(market) && !isVenueMarket(market);
/** Spot open profit/loss: the price move on what was paid (selling costs are only known when it sells). */
const spotPnlUsd = (pos: { entryPrice: number; collateralUsd: number }, price: number) => (pos.entryPrice > 0 ? (price / pos.entryPrice - 1) * pos.collateralUsd : 0);
const SPOT_RECONCILE_MS = 30_000;
const SPOT_RETRY_MS = 10_000;
/** Plain reasons are shown to the owner as they are; anything else becomes "a trade failed". */
const plainReason = (e: unknown) => (e instanceof UserError || (e instanceof Error && /limit|paused|expired|can't trade|permission/i.test(e.message)) ? (e as Error).message : null);

class Candles {
  closed: Bar[] = [];
  cur: Bar | null = null;
  constructor(readonly tfMs: number) {}
  /** Adds a price; returns true when a bar just closed. */
  push(price: number, nowMs: number): boolean {
    const t = Math.floor(nowMs / this.tfMs) * this.tfMs;
    let closed = false;
    if (this.cur && this.cur.t !== t) {
      if (this.cur.t > (this.closed.at(-1)?.t ?? -1)) this.closed.push(this.cur);
      if (this.closed.length > WARMUP_BARS * 2) this.closed.splice(0, this.closed.length - WARMUP_BARS * 2);
      this.cur = null;
      closed = true;
    }
    if (!this.cur) this.cur = { t, o: price, h: price, l: price, c: price };
    else Object.assign(this.cur, { h: Math.max(this.cur.h, price), l: Math.min(this.cur.l, price), c: price });
    return closed;
  }

  /** Replace finished candles with the market's own candles of the same time (the backtest's data); fills gaps.
   *  Returns how many candles changed. The candle still forming is never touched. */
  merge(bars: readonly Bar[]): number {
    const curT = this.cur?.t ?? Infinity;
    const byT = new Map(this.closed.map((b, i) => [b.t, i]));
    let changed = 0;
    let added = false;
    for (const b of bars) {
      if (!(b.t < curT)) continue;
      const i = byT.get(b.t);
      const nb = { t: b.t, o: b.o, h: b.h, l: b.l, c: b.c };
      if (i === undefined) {
        if (this.closed.length && b.t < this.closed[0]!.t) continue;
        this.closed.push(nb);
        added = true;
        changed++;
      } else {
        const old = this.closed[i]!;
        if (old.o !== nb.o || old.h !== nb.h || old.l !== nb.l || old.c !== nb.c) changed++;
        this.closed[i] = nb;
      }
    }
    if (added) this.closed.sort((a, b) => a.t - b.t);
    return changed;
  }
}

export class Engine {
  private candles = new Map<string, Candles>();
  private warming = new Map<string, Promise<void>>();
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  /** Latest market snapshot (for tools and the web page). */
  last = new Map<string, MarketState>();
  /** Latest market read per market:timeframe:horizon (refreshed when a candle closes). */
  private reads = new Map<string, MarketRead>();
  private correcting = new Set<string>();
  /** market:timeframe → open time of a candle just corrected from market data (picked up by the next tick). */
  private corrected = new Map<string, number>();
  private readonly log: (o: Record<string, unknown>) => void;

  constructor(private readonly d: EngineDeps) {
    this.log = d.log ?? ((o) => console.log(JSON.stringify({ t: new Date().toISOString(), ...o })));
  }

  run() {
    if (this.timer) return;
    const loop = async () => {
      await this.tick().catch((e) => this.log({ e: "tick_error", err: String(e) }));
      this.timer = setTimeout(loop, this.d.tickMs ?? 1000);
    };
    void loop();
  }

  stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private eff = new Map<string, { key: string; spec: Spec }>();

  /** What the strategy trades now: its saved rules + its active changes. */
  specOf(s: StrategyRow): Spec {
    const active = (s.tweaks ?? []).filter((t) => t.status === "active" && t.kind !== "close_by");
    if (!active.length) return s.spec as Spec;
    const key = `${s.version}:${s.tweakVersion ?? 0}`;
    const hit = this.eff.get(s.id);
    if (hit?.key === key) return hit.spec;
    const r = parseSpec(applyTweaks(s.spec as PerpStrategySpec, active));
    const spec = (r.ok ? r.spec : s.spec) as Spec; // changes are checked when added; never trade on a broken mix
    this.eff.set(s.id, { key, spec });
    return spec;
  }

  /** Closed profit/loss after fees for the strategy's current mode (backfilled from its trades once). */
  private realized(s: StrategyRow): number {
    s.realizedUsd ??= {};
    if (s.realizedUsd[s.mode] === undefined)
      s.realizedUsd[s.mode] = this.d.store.d.trades.filter((t) => t.strategyId === s.id && t.mode === s.mode).reduce((a, t) => a + t.pnlUsd - t.feeUsd, 0);
    return s.realizedUsd[s.mode]!;
  }

  /** This strategy's money if everything closed now: capital + closed results + the open trade, after every fee
   *  (the close fee, the borrow so far, profit at the lower of live and average price, as the program pays). */
  money(s: StrategyRow, nowMs = Date.now()): Money {
    const spec = this.specOf(s);
    const startUsd = s.mode === "paper" ? (s.paper?.startUsd ?? spec.risk.capital_usd) : spec.risk.capital_usd;
    const realizedUsd = this.realized(s);
    const pos = s.position as Pos | null | undefined;
    const m = this.last.get(spec.market);
    let openPnlUsd: number | null = null;
    let closeFeeUsd = 0;
    if (pos?.spot && m) {
      openPnlUsd = spotPnlUsd(pos, scaledToUsd(m.feed.price));
    } else if (pos && m) {
      const nowSec = BigInt(Math.floor(nowMs / 1000));
      const pnl = closePnl(positionPnl(this.progPos(pos), m.feed.price, nowSec), positionPnl(this.progPos(pos), m.feed.ema, nowSec));
      const equity = BigInt(pos.collateral) + pnl;
      const fee = bpsOf(BigInt(pos.notional), BigInt(m.market.tradingFeeBps));
      const feeTaken = fee < equity ? fee : equity > 0n ? equity : 0n;
      closeFeeUsd = usd(feeTaken);
      openPnlUsd = usd(pnl) - closeFeeUsd;
    }
    const r2 = (x: number) => Math.round(x * 100) / 100;
    return {
      startUsd: r2(startUsd),
      nowUsd: r2(startUsd + realizedUsd + (openPnlUsd ?? 0)),
      realizedUsd: r2(realizedUsd),
      openPnlUsd: openPnlUsd === null ? null : r2(openPnlUsd),
      closeFeeUsd: r2(closeFeeUsd),
      open: !!pos,
    };
  }

  /** Close the open trade at market; the strategy keeps running. */
  async closeNow(s: StrategyRow, by: string): Promise<string> {
    if (!s.position) throw new UserError("There is no open trade to close.");
    const market = this.specOf(s).market;
    const m = this.last.get(market) ?? (await this.d.markets()).get(market);
    if (!m) throw new UserError("Market data is unavailable right now. Try again in a moment.");
    const r = await this.closePos(s, m, `closed by ${by}; the agent keeps running`);
    if (!r) throw new UserError("Closing the trade did not go through. The agent will keep trying its exits; try again in a moment.");
    this.d.store.save();
    return `Closed the open trade: ${r}. The agent keeps running.`;
  }

  // ── control (from tools / the app) ──
  start(s: StrategyRow) {
    const spec = this.specOf(s);
    if (s.status === "ended") throw new UserError("This strategy has ended. Save it again to run it.");
    if (s.mode === "live") {
      const clash = this.d.store.d.strategies.find((x) => x !== s && x.wallet === s.wallet && x.mode === "live" && x.status === "running" && (x.spec as Spec).market === spec.market);
      if (clash) throw new UserError(`"${clash.name}" already trades ${spec.market} with real money. One live strategy per market.`);
    } else if (!s.paper) {
      s.paper = { cashUsd: spec.risk.capital_usd, startUsd: spec.risk.capital_usd };
    }
    s.status = "running";
    s.pausedReason = undefined;
    s.updatedAt = Date.now();
    this.d.store.save();
    void this.warm(spec.market, spec.timeframe);
  }

  pause(s: StrategyRow, reason: string) {
    if (s.status === "ended") return;
    s.status = "paused";
    s.pausedReason = reason;
    s.updatedAt = Date.now();
    this.d.store.save();
  }

  /** Close any open position at market, then end the strategy. */
  async end(s: StrategyRow): Promise<string> {
    let msg = `"${s.name}" ended.`;
    if (s.position) {
      const m = this.last.get(this.specOf(s).market) ?? (await this.d.markets()).get(this.specOf(s).market);
      if (!m) throw new UserError("Market data is unavailable right now. Try again in a moment.");
      const r = await this.closePos(s, m, "ended by the owner");
      msg = r ? `"${s.name}" ended. Closed the open position: ${r}.` : `"${s.name}" could not close its position yet. It is paused; exits keep trying.`;
      if (!r) {
        this.pause(s, "closing the position failed; will retry");
        return msg;
      }
    }
    s.status = "ended";
    s.updatedAt = Date.now();
    this.d.store.save();
    return msg;
  }

  /** The open position with live numbers, for the app and the AI tools. */
  view(s: StrategyRow): Record<string, unknown> | null {
    const pos = s.position as Pos | null | undefined;
    if (!pos) return null;
    const spec = this.specOf(s);
    const m = this.last.get(spec.market);
    const nowSec = BigInt(Math.floor(Date.now() / 1000));
    const p = this.progPos(pos);
    const sl = spec.exits?.stop_loss_pct;
    const tp = spec.exits?.take_profit_pct;
    const dir = pos.side === "long" ? 1 : -1;
    // the stop right now (a break-even stop once it has kicked in); falls back to the plain stop for partial specs
    let stop: number | null = sl ? pos.entryPrice * (1 - (dir * sl) / 100) : null;
    let stopKind = "stop_loss";
    if (sl) {
      try {
        const st = stopLevel(spec as unknown as PerpStrategySpec, pos);
        stop = st.level;
        stopKind = st.kind;
      } catch {
        /* keep the plain stop */
      }
    }
    if (pos.spot) {
      const px = m ? scaledToUsd(m.feed.price) : null;
      return {
        side: pos.side, kind: "spot", leverage: 1, entryPrice: pos.entryPrice, markPrice: px, notionalUsd: pos.notionalUsd, collateralUsd: pos.collateralUsd,
        tokensRaw: pos.spot.tokensRaw, decimals: pos.spot.decimals,
        pnlUsd: px === null ? null : +spotPnlUsd(pos, px).toFixed(4),
        stopPrice: stop === null ? null : +stop.toPrecision(8), stopKind,
        takeProfitPrice: tp ? +(pos.entryPrice * (1 + tp / 100)).toPrecision(8) : null,
        liquidationPrice: null, openedAt: pos.openedAt, tx: pos.tx ?? null,
      };
    }
    return {
      side: pos.side,
      leverage: pos.collateralUsd ? +(pos.notionalUsd / pos.collateralUsd).toFixed(2) : null,
      entryPrice: pos.entryPrice,
      markPrice: m ? scaledToUsd(m.feed.price) : null,
      notionalUsd: pos.notionalUsd,
      collateralUsd: pos.collateralUsd,
      pnlUsd: m ? +usd(positionPnl(p, m.feed.price, nowSec)).toFixed(4) : null,
      stopPrice: stop === null ? null : +stop.toPrecision(8),
      stopKind,
      takeProfitPrice: tp ? +(pos.entryPrice * (1 + (dir * tp) / 100)).toPrecision(8) : null,
      liquidationPrice: m ? +scaledToUsd(liquidationPrice({ side: p.side, size: p.size, notional: p.notional, collateral: p.collateral }, m.market.maintenanceBps)).toPrecision(8) : null,
      openedAt: pos.openedAt,
      tx: pos.tx ?? null,
    };
  }

  /** What the agent last decided and why, when it checks next, and its read of the market (for the app and AI tools). */
  insight(s: StrategyRow): { lastCheck: Check | null; recentChecks: Check[]; nextCheckAt: number | null; read: MarketRead | null } {
    const spec = this.specOf(s);
    const tfMs = TF_MS[spec.timeframe] ?? 900_000;
    const now = Date.now();
    return {
      lastCheck: s.lastCheck ?? null,
      recentChecks: s.checks ?? [],
      nextCheckAt: s.status === "running" ? Math.floor(now / tfMs) * tfMs + tfMs : null,
      read: this.reads.get(this.readKey(spec)) ?? null,
    };
  }

  /** Finished candles the engine holds for a market (live-built, corrected from market data), or null. */
  barsOf(market: string, tf: Spec["timeframe"]): Bar[] | null {
    return this.candles.get(`${market}:${tf}`)?.closed ?? null;
  }

  /** Start keeping candles for a market (history is merged in when it arrives). */
  follow(market: string, tf: Spec["timeframe"]) {
    void this.warm(market, tf);
  }

  private readOpts(spec: Spec) {
    const o = spec.signal?.type === "outlook" ? spec.signal : spec.outlook_filter;
    return { horizon: o?.horizon ?? 4, sampleBars: o?.sample_bars ?? 500 };
  }
  private readKey(spec: Spec) {
    const o = this.readOpts(spec);
    return `${spec.market}:${spec.timeframe}:${o.horizon}:${o.sampleBars}`;
  }
  private refreshRead(spec: Spec) {
    const c = this.candles.get(`${spec.market}:${spec.timeframe}`);
    if (!c || c.closed.length < 80) return;
    try {
      this.reads.set(this.readKey(spec), marketRead(spec.market, spec.timeframe, c.closed, this.readOpts(spec)));
    } catch {
      /* too few candles: no read yet */
    }
  }

  private check(s: StrategyRow, c: Omit<Check, "at">, nowMs: number) {
    const row: Check = { at: nowMs, ...c };
    s.lastCheck = row;
    s.checks = [row, ...(s.checks ?? [])].slice(0, MAX_CHECKS);
    this.d.store.save();
  }

  /** After a candle closes, fetch the market's own candle for it (the data the backtest uses) and correct ours. */
  private scheduleCorrection(market: string, tf: Spec["timeframe"], candleAt: number) {
    const key = `${market}:${tf}`;
    if (!this.d.brain.recent || TF_MS[tf] < CORRECT_MIN_TF_MS || this.correcting.has(key)) return;
    this.correcting.add(key);
    const t = setTimeout(() => {
      void this.d.brain.recent!(market, tf, 4)
        .then((bars) => {
          const c = this.candles.get(key);
          if (!c) return;
          const changed = c.merge(bars);
          if (bars.some((b) => b.t === candleAt)) this.corrected.set(key, candleAt);
          if (changed) this.log({ e: "candles_corrected", market, tf, candleAt, changed });
        })
        .catch((e) => this.log({ e: "correct_failed", market, tf, err: String(e) }))
        .finally(() => this.correcting.delete(key));
    }, this.d.correctDelayMs ?? 20_000);
    t.unref?.();
  }

  // ── the loop ──
  async tick(nowMs = Date.now()) {
    if (this.busy) return;
    this.busy = true;
    const started = Date.now();
    let marketsMs = 0;
    try {
      const active = this.d.store.d.strategies.filter((s) => s.status === "running" || ((s.status === "paused") && s.position));
      if (!active.length && this.last.size) return;
      const markets = await this.d.markets();
      marketsMs = Date.now() - started;
      this.last = markets;
      const closedNow = new Set<string>();
      for (const [sym, m] of markets) {
        const px = scaledToUsd(m.feed.price);
        for (const tf of Object.keys(TF_MS) as Spec["timeframe"][]) {
          const key = `${sym}:${tf}`;
          const c = this.candles.get(key);
          if (c && px > 0 && c.push(px, nowMs)) closedNow.add(key);
        }
      }
      // candles corrected from market data since the last tick: re-read them (and re-check flat strategies)
      const correctedNow = new Map(this.corrected);
      this.corrected.clear();
      const running = active.filter((s) => s.status === "running");
      for (const key of closedNow) {
        const [market, tf] = key.split(":") as [string, Spec["timeframe"]];
        const c = this.candles.get(key)!;
        if (running.some((s) => `${this.specOf(s).market}:${this.specOf(s).timeframe}` === key) && c.closed.length) this.scheduleCorrection(market, tf, c.closed.at(-1)!.t);
      }
      for (const s of running) {
        const spec = this.specOf(s);
        const key = `${spec.market}:${spec.timeframe}`;
        if (closedNow.has(key) || correctedNow.has(key)) this.refreshRead(spec);
      }
      for (const s of active) {
        try {
          await this.step(s, markets, closedNow, nowMs, correctedNow);
        } catch (e) {
          this.fail(s, e);
        }
      }
    } finally {
      this.busy = false;
      const ms = Date.now() - started;
      if (ms > 3_000) this.log({ e: "tick_slow", ms, marketsMs }); // exits, goals and floors run once per tick
    }
  }

  private async step(s: StrategyRow, markets: Map<string, MarketState>, closedNow: Set<string>, nowMs: number, correctedNow = new Map<string, number>()) {
    const spec = this.specOf(s);
    const m = markets.get(spec.market);
    if (!m) return;
    const price = scaledToUsd(m.feed.price);
    const nowSec = BigInt(Math.floor(nowMs / 1000));
    if (dayKey(nowMs) !== s.dayKey) Object.assign(s, { dayKey: dayKey(nowMs), dayPnlUsd: 0 });

    if (s.mode === "live") await this.reconcile(s, m, nowMs);

    // "stop at a time": close the open trade and pause
    const stopAt = (s.tweaks ?? []).find((t) => t.kind === "close_by" && t.status === "active");
    if (stopAt && nowMs >= Number(stopAt.params.at)) {
      const when = new Date(Number(stopAt.params.at)).toISOString().slice(11, 16);
      if (s.position && !(await this.closePos(s, m, `the stop time you set (${when} UTC)`, nowMs))) return; // live close failed: retry next tick
      s.tweaks = (s.tweaks ?? []).filter((t) => t !== stopAt);
      s.tweakVersion = (s.tweakVersion ?? 0) + 1;
      this.change(s, "the agent", `Stop time ${when} UTC reached: closed any open trade and paused.`, nowMs);
      this.pause(s, `stopped at ${when} UTC, the time you set`);
      return;
    }

    // cash-out goal and loss floor
    if (s.goal && (await this.watchGoal(s, m, nowMs))) return;
    const pos = s.position as Pos | null | undefined;

    // exits: every tick, also while paused
    if (pos) {
      pos.peakPrice = Math.max(pos.peakPrice, price);
      pos.troughPrice = Math.min(pos.troughPrice, price);
      if (s.mode === "paper") {
        const live = positionPnl(this.progPos(pos), m.feed.price, nowSec);
        const ema = positionPnl(this.progPos(pos), m.feed.ema, nowSec);
        if (liquidationPnl(live, ema, BigInt(pos.collateral), BigInt(pos.notional), m.market.maintenanceBps) !== null) {
          this.settle(s, pos, -pos.collateralUsd, 0, price, "liquidated: the loss reached the maintenance margin", nowMs);
          return;
        }
      }
      const x = this.d.brain.exitCheck(spec, pos, price, nowMs);
      if (x.close) {
        await this.closePos(s, m, x.reason, nowMs);
        return;
      }
      const hkey = `${spec.market}:${spec.timeframe}`;
      const hc = this.candles.get(hkey);
      if (closedNow.has(hkey) && hc?.closed.length && s.status === "running") this.check(s, { candleAt: hc.closed.at(-1)!.t, outcome: "holding", side: pos.side, reason: this.holdReason(spec, pos, price), source: "live" }, nowMs);
      return;
    }

    // entries: only on a closed bar of the strategy's timeframe, only while running
    if (s.status !== "running") return;
    const key = `${spec.market}:${spec.timeframe}`;
    const c = this.candles.get(key);
    if (!c) return void this.warm(spec.market, spec.timeframe);
    let source: Check["source"];
    if (closedNow.has(key)) source = "live";
    else if (correctedNow.has(key)) {
      // the market's own candle arrived: re-check it only if it is still the newest one, it is still early in the
      // next candle, and the first check (on our live-built candle) found nothing
      const at = correctedNow.get(key)!;
      const tfMs = TF_MS[spec.timeframe];
      const fresh = c.closed.at(-1)?.t === at && nowMs - (at + tfMs) < Math.min(tfMs / 3, 300_000);
      if (!fresh || s.lastCheck?.candleAt !== at || s.lastCheck.outcome !== "no_signal") return;
      source = "market";
    } else return;
    const candleAt = c.closed.at(-1)?.t ?? Math.floor(nowMs / TF_MS[spec.timeframe]) * TF_MS[spec.timeframe] - TF_MS[spec.timeframe];
    const sig = this.d.brain.entrySignal(spec, c.closed);
    const gate = this.d.brain.canEnter(spec, { dayPnlUsd: s.dayPnlUsd ?? 0, lastLossAt: s.lastLossAt, lossStreak: s.lossStreak ?? 0 }, nowMs);
    if (!gate.ok) {
      this.check(s, { candleAt, outcome: "blocked", side: sig.side, reason: sig.side ? `${gate.reason} (${sig.reason})` : gate.reason, source }, nowMs);
      if (sig.side) this.note(s, `${sig.side} signal blocked: ${gate.reason}`);
      return;
    }
    if (!sig.side) {
      this.check(s, { candleAt, outcome: sig.waiting ? "waiting" : "no_signal", side: null, reason: sig.reason, source }, nowMs);
      return;
    }
    try {
      const skipped = await this.openPos(s, m, sig.side, source === "market" ? `${sig.reason} (re-checked on the market's own candle)` : sig.reason, nowMs);
      this.check(s, skipped ? { candleAt, outcome: "skipped", side: sig.side, reason: `${sig.side} signal skipped: ${skipped}`, source } : { candleAt, outcome: "opened", side: sig.side, reason: sig.reason, source }, nowMs);
    } catch (e) {
      this.check(s, { candleAt, outcome: "failed", side: sig.side, reason: `${sig.side} signal, but the trade failed: ${plainReason(e) ?? "the transaction did not go through"}`, source }, nowMs);
      throw e;
    }
  }

  /** Ends the strategy when its money reaches the goal or falls to the floor (closing the open trade first).
   *  Returns true when it acted. */
  private async watchGoal(s: StrategyRow, m: MarketState, nowMs: number): Promise<boolean> {
    const g = s.goal!;
    if (s.status === "ended") return false;
    const money = this.money(s, nowMs);
    const pos = s.position as Pos | null | undefined;
    const cushion = pos ? pos.notionalUsd * GOAL_CUSHION : 0;
    const kind: "goal" | "floor" | null =
      g.takeHomeUsd !== null && money.nowUsd - cushion >= g.takeHomeUsd ? "goal" : g.floorUsd !== null && money.nowUsd <= g.floorUsd + cushion ? "floor" : null;
    if (!kind) return false;
    if (!pos && s.status !== "running") return false;
    const target = kind === "goal" ? g.takeHomeUsd! : g.floorUsd!;
    let closed = "";
    let tx: string | null = null;
    if (pos) {
      const r = await this.closePos(s, m, kind === "goal" ? `cash-out goal of $${target.toFixed(2)} reached` : `loss floor of $${target.toFixed(2)} reached`, nowMs);
      if (!r) return true; // a live close failed: exits keep trying next tick
      closed = `Closed the ${this.specOf(s).market} ${pos.side}. `;
      tx = [...this.d.store.d.trades].reverse().find((t) => t.strategyId === s.id && t.action === "close")?.tx ?? null;
    }
    const amount = this.money(s, nowMs).nowUsd;
    const where = s.mode === "live" ? "The money is in your wallet. " : "Practice money. ";
    const text =
      kind === "goal"
        ? `Goal reached: $${amount.toFixed(2)} (goal $${target.toFixed(2)}). ${closed}${where}The strategy has stopped.`
        : `Loss floor reached: $${amount.toFixed(2)} (floor $${target.toFixed(2)}). ${closed}${where}The strategy has stopped.`;
    s.payout = { kind, at: nowMs, amountUsd: amount, targetUsd: target, text, tx };
    s.status = "ended";
    s.updatedAt = nowMs;
    this.d.store.log(s.wallet, s.name, text);
    this.change(s, "the agent", text, nowMs);
    this.log({ e: "payout", strategy: s.id, mode: s.mode, kind, amountUsd: amount, targetUsd: target });
    this.d.store.save();
    return true;
  }

  /** Adds a line to the strategy's change log (newest first). */
  change(s: StrategyRow, by: string, text: string, nowMs = Date.now()) {
    s.changes = [{ at: nowMs, by, text }, ...(s.changes ?? [])].slice(0, 50);
    this.d.store.save();
  }

  private holdReason(spec: Spec & { exits?: { stop_loss_pct?: number; take_profit_pct?: number } }, pos: Pos, price: number): string {
    const dir = pos.side === "long" ? 1 : -1;
    const move = ((price / pos.entryPrice - 1) * 100 * dir).toFixed(2);
    const fmt = (p: number) => `$${p >= 100 ? p.toFixed(2) : p >= 1 ? p.toFixed(4) : p.toPrecision(4)}`;
    const sl = spec.exits?.stop_loss_pct;
    const tp = spec.exits?.take_profit_pct;
    const parts = [`Holding a ${pos.side} from ${fmt(pos.entryPrice)}: now ${fmt(price)} (${Number(move) >= 0 ? "+" : ""}${move}%).`];
    if (sl) parts.push(`Stop-loss at ${fmt(pos.entryPrice * (1 - (dir * sl) / 100))}.`);
    if (tp) parts.push(`Take-profit at ${fmt(pos.entryPrice * (1 + (dir * tp) / 100))}.`);
    return parts.join(" ");
  }

  /** Opens a trade; returns why it was skipped, or null when it opened. Throws if a live trade failed. */
  private async openPos(s: StrategyRow, m: MarketState, side: Side, reason: string, nowMs: number): Promise<string | null> {
    const spec = this.specOf(s);
    if (isSpotLive(s, spec.market)) return this.openSpot(s, spec, side, reason, nowMs);
    const sideN = side === "long" ? LONG : SHORT;
    const collateral = toUnits(spec.entry.collateral_usd);
    const levBps = Math.round(spec.entry.leverage * 10_000);
    const nowSec = BigInt(Math.floor(nowMs / 1000));
    const q = quoteOpen(m.market, m.feed, sideN, collateral, BigInt(levBps), nowSec);
    if (!q.ok) {
      this.note(s, `skipped a ${side} entry: ${q.message}`);
      return q.message ?? "the market refused this size right now";
    }
    const feeUsd = usd(q.fee);
    let tx: string | undefined;
    if (s.mode === "paper") {
      if (!s.paper || s.paper.cashUsd < usd(collateral) + feeUsd) {
        this.note(s, "skipped an entry: not enough practice money left");
        return "not enough practice money left";
      }
      s.paper.cashUsd -= usd(collateral) + feeUsd;
    } else {
      const slip = BigInt(spec.entry.max_slippage_bps ?? 50);
      const acceptable = sideN === LONG ? q.entry + bpsOf(q.entry, slip) : q.entry - bpsOf(q.entry, slip);
      tx = await this.d.live.open(this.d.toPubkey(s.wallet), await this.d.agentSigner(s.wallet), m, side, collateral, levBps, acceptable);
    }
    const entryPrice = scaledToUsd(q.entry);
    const size = q.entry > 0n ? (q.notional * 10n ** 12n) / q.entry : 0n;
    const pos: Pos = {
      side, entryPrice, openedAt: nowMs, peakPrice: entryPrice, troughPrice: entryPrice,
      collateralUsd: usd(collateral), notionalUsd: usd(q.notional), openFeeUsd: feeUsd,
      size: size.toString(), notional: q.notional.toString(), collateral: collateral.toString(), maxProfit: q.maxProfit.toString(),
      borrowBpsPerHour: q.borrowBpsPerHour, openedAtSec: nowSec.toString(), tx,
    };
    s.position = pos as unknown as Record<string, unknown>;
    s.failures = 0;
    const tweaks = (s.tweaks ?? []).filter((t) => t.status === "active").map((t) => t.label);
    this.trade(s, { action: "open", side, price: entryPrice, collateralUsd: pos.collateralUsd, notionalUsd: pos.notionalUsd, feeUsd, pnlUsd: 0, reason, at: nowMs, tx, ...(tweaks.length ? { tweaks } : {}) });
    return null;
  }

  /** Real-money spot buy through the owner's spot wallet. Long only; the size is the strategy's collateral (1x). */
  private async openSpot(s: StrategyRow, spec: Spec, side: Side, reason: string, nowMs: number): Promise<string | null> {
    if (side !== "long") {
      this.note(s, "skipped a short entry: real-money spot trades can only buy (long)");
      return "spot can only buy (long)";
    }
    if (!this.d.spot) throw new UserError("Real-money spot trading is not available right now.");
    const f = await this.d.spot.buy(s.wallet, spec.market, spec.entry.collateral_usd, Math.min(Math.max(spec.entry.max_slippage_bps ?? 300, 100), 500));
    if (f.tokensRaw <= 0n) throw new Error("the buy confirmed but no tokens arrived");
    const pos: Pos = {
      side, entryPrice: f.priceUsd, openedAt: nowMs, peakPrice: f.priceUsd, troughPrice: f.priceUsd,
      collateralUsd: f.usd, notionalUsd: f.usd, openFeeUsd: 0,
      size: "0", notional: toUnits(f.usd).toString(), collateral: toUnits(f.usd).toString(), maxProfit: "0",
      borrowBpsPerHour: 0, openedAtSec: String(Math.floor(nowMs / 1000)), tx: f.tx,
      spot: { tokensRaw: f.tokensRaw.toString(), decimals: f.decimals, checkedAt: nowMs },
    };
    s.position = pos as unknown as Record<string, unknown>;
    s.failures = 0;
    const tweaks = (s.tweaks ?? []).filter((t) => t.status === "active").map((t) => t.label);
    this.trade(s, { action: "open", side, price: f.priceUsd, collateralUsd: f.usd, notionalUsd: f.usd, feeUsd: 0, pnlUsd: 0, reason, at: nowMs, tx: f.tx, ...(tweaks.length ? { tweaks } : {}) });
    return null;
  }

  /** Returns a short result text, or null if a live close failed. */
  private async closePos(s: StrategyRow, m: MarketState, reason: string, nowMs = Date.now()): Promise<string | null> {
    const pos = s.position as Pos | null | undefined;
    if (!pos) return "no open position";
    if (pos.spot) {
      if (nowMs < (pos.spot.retryAt ?? 0)) return null; // a failed sell waits a little before the next try
      if (!this.d.spot) {
        this.fail(s, new Error("spot trading is not available right now"));
        return null;
      }
      try {
        const f = await this.d.spot.sell(s.wallet, this.specOf(s).market, Math.min(Math.max(this.specOf(s).entry.max_slippage_bps ?? 300, 300), 1_500));
        // chain truth: the SOL that arrived (network costs included) against what the buy cost
        return this.settle(s, pos, f.usd - pos.collateralUsd, 0, f.priceUsd || scaledToUsd(m.feed.price), reason, nowMs, f.tx);
      } catch (e) {
        pos.spot.retryAt = nowMs + SPOT_RETRY_MS;
        this.fail(s, e);
        return null;
      }
    }
    const nowSec = BigInt(Math.floor(nowMs / 1000));
    const fee = bpsOf(BigInt(pos.notional), BigInt(m.market.tradingFeeBps));
    const pnl = closePnl(positionPnl(this.progPos(pos), m.feed.price, nowSec), positionPnl(this.progPos(pos), m.feed.ema, nowSec));
    const equity = BigInt(pos.collateral) + pnl;
    const feeTaken = fee < equity ? fee : equity > 0n ? equity : 0n;
    let pnlUsd = usd(pnl);
    let tx: string | undefined;
    if (s.mode === "live") {
      try {
        const r = await this.d.live.close(this.d.toPubkey(s.wallet), await this.d.agentSigner(s.wallet), m);
        tx = r.tx;
        // chain truth: what actually arrived in the owner's wallet
        pnlUsd = r.receivedUsd + usd(feeTaken) - pos.collateralUsd;
      } catch (e) {
        this.fail(s, e);
        return null;
      }
    }
    return this.settle(s, pos, pnlUsd, usd(feeTaken), scaledToUsd(m.feed.price), reason, nowMs, tx);
  }

  private settle(s: StrategyRow, pos: Pos, pnlUsd: number, feeUsd: number, price: number, reason: string, nowMs: number, tx?: string) {
    if (s.mode === "paper" && s.paper) s.paper.cashUsd += Math.max(pos.collateralUsd + pnlUsd - feeUsd, 0);
    const net = pnlUsd - feeUsd - pos.openFeeUsd;
    s.dayPnlUsd = (s.dayPnlUsd ?? 0) + net;
    if (net < 0) s.lastLossAt = nowMs;
    s.lossStreak = net < 0 ? (s.lossStreak ?? 0) + 1 : 0;
    s.position = null;
    s.failures = 0;
    this.trade(s, { action: "close", side: pos.side, price, collateralUsd: pos.collateralUsd, notionalUsd: pos.notionalUsd, feeUsd, pnlUsd, reason, at: nowMs, tx });
    return `${net >= 0 ? "+" : "−"}$${Math.abs(net).toFixed(2)} after fees (${reason})`;
  }

  /** Live: the chain decides. A position that vanished was closed outside the engine (liquidation, or the owner). */
  private async reconcile(s: StrategyRow, m: MarketState, nowMs: number) {
    const pos = s.position as Pos | null | undefined;
    if (!pos) return;
    if (pos.spot) {
      // the tokens must still be in the spot wallet (checked every 30 s, not every tick: each check is a chain read)
      if (!this.d.spot || nowMs - (pos.spot.checkedAt ?? pos.openedAt) < SPOT_RECONCILE_MS) return;
      pos.spot.checkedAt = nowMs;
      const held = await this.d.spot.holding(s.wallet, this.specOf(s).market).catch(() => null);
      if (held === 0n && nowMs - pos.openedAt > 60_000) {
        this.settle(s, pos, 0, 0, scaledToUsd(m.feed.price), "the tokens left the agent wallet (sold or withdrawn outside the agent); see your wallet for the result", nowMs);
        // the owner took over: no new buys until they resume it
        this.pause(s, "the tokens left the agent wallet outside the agent. Resume it to trade again.");
      } else if (held !== null && held !== BigInt(pos.spot.tokensRaw)) {
        pos.spot.tokensRaw = held.toString();
      }
      return;
    }
    const onChain = await this.d.live.position(this.d.toPubkey(s.wallet), m);
    if (onChain && onChain.openedAt.toString() !== pos.openedAtSec) {
      // adopt the chain's exact numbers for the position we opened
      Object.assign(pos, { size: onChain.size.toString(), notional: onChain.notional.toString(), collateral: onChain.collateral.toString(), maxProfit: onChain.maxProfit.toString(), borrowBpsPerHour: onChain.borrowBpsPerHour, openedAtSec: onChain.openedAt.toString(), entryPrice: scaledToUsd(onChain.entryPrice) });
    }
    if (!onChain && nowMs - pos.openedAt > 15_000) {
      this.settle(s, pos, 0, 0, scaledToUsd(m.feed.price), "closed outside the agent (liquidation or by the owner); see your wallet for the result", nowMs);
    }
  }

  private progPos(p: Pos) {
    return { side: p.side === "long" ? LONG : SHORT, size: BigInt(p.size), notional: BigInt(p.notional), collateral: BigInt(p.collateral), maxProfit: BigInt(p.maxProfit), openedAt: BigInt(p.openedAtSec), borrowBpsPerHour: p.borrowBpsPerHour };
  }

  private async warm(market: string, tf: Spec["timeframe"]) {
    const key = `${market}:${tf}`;
    if (this.candles.has(key) || this.warming.has(key)) return;
    // Candles start from live prices right away (a strategy that needs few bars can trade now); real history is
    // merged in front when its download finishes (slow on the free data API). Short history = no signal yet.
    const c = new Candles(TF_MS[tf]);
    this.candles.set(key, c);
    const p = (async () => {
      try {
        const bars = await this.d.brain.history(market, tf, WARMUP_BARS);
        const first = c.closed[0]?.t ?? Math.floor(Date.now() / TF_MS[tf]) * TF_MS[tf];
        c.closed = [...bars.filter((b) => b.t < first), ...c.closed].slice(-WARMUP_BARS * 2);
        this.log({ e: "warmup_done", market, tf, bars: c.closed.length });
      } catch (e) {
        this.log({ e: "warmup_failed", market, tf, err: String(e) }); // indicators fill up from live prices instead
      }
    })().finally(() => this.warming.delete(key));
    this.warming.set(key, p);
    await p;
  }

  private trade(s: StrategyRow, t: Omit<TradeRow, "id" | "strategyId" | "wallet" | "mode" | "market">) {
    this.realized(s);
    s.realizedUsd![s.mode] = (s.realizedUsd![s.mode] ?? 0) + t.pnlUsd - t.feeUsd;
    const row: TradeRow = { id: newId("trd"), strategyId: s.id, wallet: s.wallet, mode: s.mode, market: this.specOf(s).market, ...t };
    this.d.store.d.trades.push(row);
    if (this.d.store.d.trades.length > 20_000) this.d.store.d.trades.splice(0, 1000);
    const pnl = t.action === "open" ? "" : ` ${t.pnlUsd - t.feeUsd >= 0 ? "+" : "−"}$${Math.abs(t.pnlUsd - t.feeUsd).toFixed(2)}`;
    this.d.store.log(s.wallet, s.name, `${s.mode === "live" ? "LIVE" : "practice"} ${t.action} ${t.side} ${row.market} @ $${t.price.toFixed(2)}${pnl} — ${t.reason}`);
    this.log({ e: "trade", strategy: s.id, mode: s.mode, action: t.action, side: t.side, market: row.market, price: t.price, tx: t.tx });
  }

  private note(s: StrategyRow, text: string) {
    const last = [...this.d.store.d.activity].reverse().find((a) => a.wallet === s.wallet && a.source === s.name);
    if (last?.text === text && Date.now() - last.at < 3_600_000) return; // don't repeat the same note every bar
    this.d.store.log(s.wallet, s.name, text);
  }

  private fail(s: StrategyRow, e: unknown) {
    s.failures = (s.failures ?? 0) + 1;
    this.log({ e: "strategy_error", strategy: s.id, failures: s.failures, err: String(e) });
    const plain = plainReason(e) ?? "a trade failed";
    this.note(s, `${plain} (attempt ${s.failures} of ${MAX_FAILURES})`);
    if (s.failures >= MAX_FAILURES && s.status === "running") this.pause(s, `paused after ${MAX_FAILURES} failed attempts: ${plain}. Exits keep running.`);
    this.d.store.save();
  }
}
