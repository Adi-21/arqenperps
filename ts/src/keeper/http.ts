// The keeper's small HTTP API for the app:
//   GET  /health                 feeds, keeper stats
//   GET  /markets                every market + its feed + consensus detail (JSON-safe)
//   GET  /activity?market=       recent opens/closes/liquidations with transaction links
//   POST /sponsor/{open,close,deposit,withdraw,create-market}
//        → a transaction WE build, fee + rent paid by the sponsor, partially signed; the user's
//          wallet adds its signature. The sponsor only ever signs transactions this server built,
//          so it can't be tricked into paying for anything else.
//   POST /submit                 forward a signed transaction (only ones touching this program)
//   POST /faucet                 devnet test USDC (refused on mainnet)
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Connection, Keypair, PublicKey, Transaction, TransactionInstruction, ComputeBudgetProgram } from "@solana/web3.js";
import { decodeEvents } from "../borsh";
import { ASSOCIATED_TOKEN_PROGRAM_ID, PROGRAM_ID, ata, decode, fetchOne, fetchPositionsOf, ix, keysOf, marketKeys, pda, plainError, type Config, type Market, type MarketParams, type Position } from "../sdk";
import { SponsorBudget, limitsFromEnv } from "./budget";
import { submitRaw, withBudget } from "./chain";
import type { Keeper } from "./keeper";
import { createAtaIdempotent, mintTo, tokenBalance } from "./spl";

const MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
/** The program's smallest first deposit (constants.rs MIN_FIRST_DEPOSIT): a sponsored launch must seed at least this. */
const MIN_SEED = 10_000_000n;

const json = (v: unknown) =>
  JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x instanceof PublicKey ? x.toBase58() : x));

export interface ApiOptions {
  port: number;
  sponsor?: Keypair;
  faucetMint?: PublicKey;
  allowedOrigins: string[];
}

class RateLimit {
  private hits = new Map<string, number[]>();
  constructor(
    private max: number,
    private windowMs: number,
  ) {}
  ok(key: string): boolean {
    const now = Date.now();
    const xs = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (xs.length >= this.max) return false;
    xs.push(now);
    this.hits.set(key, xs);
    if (this.hits.size > 50_000) this.hits.clear();
    return true;
  }
  /** Give back the last hit (the action it allowed didn't happen). */
  undo(key: string): void {
    this.hits.get(key)?.pop();
  }
}

export function startApi(conn: Connection, keeper: Keeper, o: ApiOptions) {
  const sponsorLimit = new RateLimit(30, 60_000);
  const faucetLimit = new RateLimit(1, 10 * 60_000);
  // One open page polls ~60 times a minute; reads are cached below, so this only stops floods.
  const ipLimit = new RateLimit(600, 60_000);
  // What the sponsor can be made to spend (fees + rent of accounts users can close and keep): budget.ts.
  const budget = new SponsorBudget(limitsFromEnv());
  const spend = (wallet: PublicKey, newAccounts: number, market = false) => {
    const no = budget.take(wallet.toBase58(), newAccounts, market);
    if (no) {
      console.warn(JSON.stringify({ e: "sponsor_budget", wallet: wallet.toBase58(), newAccounts, market, refused: no }));
      throw new UserError(no);
    }
  };
  const missing = async (account: PublicKey) => ((await conn.getAccountInfo(account)) ? 0 : 1);
  let genesis: string | null = null;
  // Shared reads: any number of app clients polling at once cost the RPC the same as one
  // (one request in flight per key, answer reused for a short time).
  const cache = new Map<string, { at: number; p: Promise<unknown> }>();
  function shared<T>(key: string, ttlMs: number, fn: () => Promise<T>): Promise<T> {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < ttlMs) return hit.p as Promise<T>;
    if (cache.size > 5_000) cache.clear();
    const p = fn();
    cache.set(key, { at: Date.now(), p });
    p.catch(() => cache.get(key)?.p === p && cache.delete(key));
    return p;
  }
  // Events from transactions this API submitted, per market: they show instantly (no history
  // poll lag) and survive RPCs that prune old history. Merged with on-chain history by signature.
  type Row = { market?: string; signature: string; blockTime: number; event: string };
  const recent = new Map<string, Row[]>();
  const remember = (signature: string, events: Array<{ name: string; data: Record<string, unknown> }>) => {
    const now = Math.floor(Date.now() / 1000);
    for (const ev of events) {
      if (!["PositionOpened", "PositionClosed", "LiquidityChanged", "MarketCreated"].includes(ev.name)) continue;
      const market = String(ev.data.market ?? "");
      if (!market) continue;
      const list = recent.get(market) ?? [];
      list.unshift({ ...ev.data, event: ev.name, signature, blockTime: now } as Row);
      recent.set(market, list.slice(0, 100));
    }
  };

  const marketRow = (address: PublicKey) => keeper.markets.find((m) => m.address.equals(address));

  async function loadMarket(address: string): Promise<{ address: PublicKey; account: Market }> {
    const pk = new PublicKey(address);
    const cached = marketRow(pk);
    if (cached) return cached;
    const m = await fetchOne<Market>(conn, "Market", pk);
    if (!m) throw new UserError("Unknown market.");
    return { address: pk, account: m };
  }

  async function sponsored(ixs: TransactionInstruction[], cu: number, feeAccounts: PublicKey[]): Promise<{ tx: string; lastValidBlockHeight: number }> {
    if (!o.sponsor) throw new UserError("Gas sponsorship is off. Pay with SOL from your wallet.");
    const all = await withBudget(conn, ixs, { cuLimit: cu, feeAccounts, minMicroLamports: 5_000, maxMicroLamports: 500_000 });
    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
    const tx = new Transaction({ feePayer: o.sponsor.publicKey, blockhash, lastValidBlockHeight }).add(...all);
    tx.partialSign(o.sponsor);
    return { tx: tx.serialize({ requireAllSignatures: false }).toString("base64"), lastValidBlockHeight };
  }

  /** One wallet's view: USDC balance, open positions, LP shares per market. */
  async function accountOf(owner: PublicKey) {
    const collateral = keeper.config?.collateralMint;
    const lpAtas = keeper.markets.map((m) => ata(owner, m.account.lpMint));
    const [positions, infos, sol] = await Promise.all([
      fetchPositionsOf(conn, owner),
      conn.getMultipleAccountsInfo([...(collateral ? [ata(owner, collateral)] : []), ...lpAtas]),
      conn.getBalance(owner),
    ]);
    const usdcInfo = collateral ? infos[0] : null;
    const lpInfos = collateral ? infos.slice(1) : infos;
    return {
      owner,
      usdc: usdcInfo ? tokenBalance(usdcInfo.data) : 0n,
      sol,
      positions: positions.map((p) => ({ address: p.address, position: p.account })),
      lp: keeper.markets
        .map((m, i) => ({ market: m.address, shares: lpInfos[i] ? tokenBalance(lpInfos[i]!.data) : 0n }))
        .filter((x) => x.shares > 0n),
    };
  }

  const routes: Record<string, (body: Record<string, unknown>, req: IncomingMessage) => Promise<unknown>> = {
    "GET /health": async () => ({
      ok: Date.now() - keeper.stats.lastTickAt < 30_000,
      keeper: keeper.keeper.publicKey,
      sponsor: o.sponsor?.publicKey ?? null,
      // SOL left for price posts (keeper) and users' gas + rent (sponsor); "low" under 0.1 SOL.
      balances: await shared("balances", 30_000, async () => {
        const [k, sp] = await Promise.all([conn.getBalance(keeper.keeper.publicKey), o.sponsor ? conn.getBalance(o.sponsor.publicKey) : Promise.resolve(null)]);
        return { keeperSol: k / 1e9, sponsorSol: sp == null ? null : sp / 1e9, low: k < 1e8 || (sp != null && sp < 1e8) };
      }).catch(() => null),
      stats: keeper.stats,
      feeds: keeper.feeds.map((f) => ({
        address: f.address,
        baseMint: f.account.baseMint,
        consensus: summary(keeper.consensus.get(f.account.baseMint.toBase58())),
      })),
    }),

    "GET /markets": () => shared("markets", 1_500, async () => {
      const n = keeper.markets.length;
      const infos = n ? await conn.getMultipleAccountsInfo([...keeper.markets.map((m) => m.account.feed), ...keeper.markets.map((m) => m.account.lpMint)]) : [];
      const feedInfos = infos.slice(0, n);
      const lpInfos = infos.slice(n);
      const config = keeper.config;
      return {
        programId: PROGRAM_ID,
        collateralMint: config?.collateralMint ?? null,
        protocolFeeShareBps: config?.protocolFeeShareBps ?? null,
        sponsor: o.sponsor?.publicKey ?? null,
        faucet: !!o.faucetMint,
        now: Math.floor(Date.now() / 1000),
        markets: keeper.markets.map((m, i) => {
          const info = feedInfos[i];
          const feedRow = keeper.feeds.find((f) => f.address.equals(m.account.feed));
          const feed = info ? feedRow && { ...feedRow.account, ...decodeFeedSafe(info.data) } : null;
          const lp = lpInfos[i];
          const lpSupply = lp ? Buffer.from(lp.data).readBigUInt64LE(36) : 0n;
          return { address: m.address, market: m.account, feed, lpSupply, consensus: summary(keeper.consensus.get(m.account.baseMint.toBase58())) };
        }),
      };
    }),

    "GET /activity": async (_b, req) => {
      const url = new URL(req.url ?? "/", "http://x");
      const only = url.searchParams.get("market");
      const markets = only ? [new PublicKey(only)] : keeper.markets.map((m) => m.address);
      const rows: unknown[] = [];
      for (const mk of markets.slice(0, 20)) rows.push(...(await activityOf(mk)));
      rows.sort((a, b) => Number((b as { blockTime: number }).blockTime) - Number((a as { blockTime: number }).blockTime));
      return { events: rows.slice(0, 100) };
    },

    "GET /feeds": async () => ({
      feeds: keeper.feeds.map((f) => ({
        address: f.address,
        feed: f.account,
        markets: keeper.markets.filter((m) => m.account.feed.equals(f.address)).map((m) => ({ address: m.address, authority: m.account.authority })),
        consensus: summary(keeper.consensus.get(f.account.baseMint.toBase58())),
      })),
    }),

    "GET /account": async (_b, req) => {
      const owner = new PublicKey(new URL(req.url ?? "/", "http://x").searchParams.get("owner") ?? "");
      return shared(`account:${owner.toBase58()}`, 1_500, () => accountOf(owner));
    },

    "POST /sponsor/pause": async (b) => {
      const operator = new PublicKey(str(b.operator));
      const m = await loadMarket(str(b.market));
      if (!sponsorLimit.ok(operator.toBase58())) throw new UserError("Too many requests. Wait a minute.");
      if (!m.account.authority.equals(operator)) throw new UserError("Only the market's owner can pause it here.");
      spend(operator, 0);
      return sponsored([ix.setPaused(operator, m.address, !!b.paused)], 30_000, [m.address]);
    },

    "POST /sponsor/open": async (b) => {
      const trader = new PublicKey(str(b.trader));
      const m = await loadMarket(str(b.market));
      const side = Number(b.side);
      if (side !== 0 && side !== 1) throw new UserError("Pick long or short.");
      const collateral = BigInt(str(b.collateral));
      const leverageBps = Number(b.leverageBps);
      const acceptable = BigInt(str(b.acceptablePrice ?? "0"));
      if (!sponsorLimit.ok(trader.toBase58())) throw new UserError("Too many requests. Wait a minute.");
      if (await conn.getAccountInfo(pda.position(m.address, trader))) throw new UserError("You already have a position in this market. Close it first.");
      spend(trader, 0); // the position's rent comes back to the sponsor when it closes
      const k = keysOf(m.address, m.account);
      return sponsored([ix.openPosition(trader, o.sponsor!.publicKey, k, side, collateral, leverageBps, acceptable)], 120_000, [m.address]);
    },

    "POST /sponsor/close": async (b) => {
      const trader = new PublicKey(str(b.trader));
      const m = await loadMarket(str(b.market));
      if (!sponsorLimit.ok(trader.toBase58())) throw new UserError("Too many requests. Wait a minute.");
      const p = await fetchOne<Position>(conn, "Position", pda.position(m.address, trader));
      if (!p) throw new UserError("No open position in this market.");
      spend(trader, 0);
      return sponsored([ix.closePosition(trader, keysOf(m.address, m.account), p.rentPayer)], 100_000, [m.address]);
    },

    "POST /sponsor/deposit": async (b) => {
      const owner = new PublicKey(str(b.owner));
      const m = await loadMarket(str(b.market));
      if (!sponsorLimit.ok(owner.toBase58())) throw new UserError("Too many requests. Wait a minute.");
      // The program opens the depositor's LP token account (sponsor pays) the first time.
      spend(owner, await missing(ata(owner, m.account.lpMint)));
      return sponsored([ix.depositLiquidity(owner, o.sponsor!.publicKey, keysOf(m.address, m.account), BigInt(str(b.amount)))], 120_000, [m.address]);
    },

    "POST /sponsor/withdraw": async (b) => {
      const owner = new PublicKey(str(b.owner));
      const m = await loadMarket(str(b.market));
      if (!sponsorLimit.ok(owner.toBase58())) throw new UserError("Too many requests. Wait a minute.");
      const k = keysOf(m.address, m.account);
      spend(owner, await missing(ata(owner, k.collateralMint)));
      // The LP's USDC account might not exist yet (e.g. a fresh wallet): create it in the same tx.
      return sponsored([createAtaIdempotent(o.sponsor!.publicKey, owner, k.collateralMint), ix.withdrawLiquidity(owner, k, BigInt(str(b.shares)))], 100_000, [m.address]);
    },

    "POST /sponsor/create-market": async (b) => {
      const authority = new PublicKey(str(b.authority));
      const baseMint = new PublicKey(str(b.baseMint));
      if (!sponsorLimit.ok(authority.toBase58())) throw new UserError("Too many requests. Wait a minute.");
      const cfg = keeper.config ?? (await fetchOne<Config>(conn, "Config", pda.config()));
      if (!cfg) throw new UserError("Program not set up yet.");
      if (!(await conn.getAccountInfo(pda.feed(baseMint)))) throw new UserError("This token doesn't have a verified price feed yet. Ask Arqen to add it.");
      const params = b.params as MarketParams;
      const k = marketKeys(baseMint, authority, cfg.collateralMint);
      if (await conn.getAccountInfo(k.market)) throw new UserError("You already launched a market for this token.");
      // A free launch must come with its pool's first money (no empty markets on the sponsor's rent).
      const seed = b.seedLiquidity ? BigInt(str(b.seedLiquidity)) : 0n;
      if (seed < MIN_SEED) throw new UserError("Seed the pool with at least $10 to launch.");
      spend(authority, 1, true);
      const ixs = [ix.createMarket(authority, o.sponsor!.publicKey, k, params), ix.depositLiquidity(authority, o.sponsor!.publicKey, k, seed)];
      return { ...(await sponsored(ixs, 300_000, [])), market: k.market };
    },

    "POST /submit": async (b) => {
      const raw = Buffer.from(str(b.tx), "base64");
      const tx = Transaction.from(raw);
      const allowed = [PROGRAM_ID, ComputeBudgetProgram.programId, ASSOCIATED_TOKEN_PROGRAM_ID];
      if (tx.instructions.length === 0 || !tx.instructions.some((i) => i.programId.equals(PROGRAM_ID)) || tx.instructions.some((i) => !allowed.some((a) => a.equals(i.programId)))) {
        throw new UserError("Only Arqen Maker transactions can be sent here.");
      }
      const lvbh = Number(b.lastValidBlockHeight ?? 0) || (await conn.getLatestBlockhash("confirmed")).lastValidBlockHeight;
      try {
        const signature = await submitRaw(conn, raw, tx.recentBlockhash!, lvbh, 30_000);
        const t = await conn.getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 }).catch(() => null);
        const events = decodeEvents(t?.meta?.logMessages ?? []);
        remember(signature, events);
        for (const sg of tx.signatures) cache.delete(`account:${sg.publicKey.toBase58()}`);
        // New market or pause: show it right away instead of on the next 30 s refresh.
        if (events.some((e) => e.name === "MarketCreated" || e.name === "MarketPaused")) await keeper.refresh(true).catch(() => undefined);
        return { signature, events };
      } catch (e) {
        const logs = (e as { logs?: string[] }).logs ?? [];
        // Operators see why (program error line); the user sees one plain sentence.
        console.error(JSON.stringify({ e: "submit_failed", err: (e as Error).message?.slice(0, 200), logs: logs.filter((l) => /Error|failed/i.test(l)).slice(-3) }));
        throw new UserError(plainError(e, logs));
      }
    },

    "POST /faucet": async (b) => {
      if (!o.faucetMint || !o.sponsor) throw new UserError("Faucet is off.");
      genesis ??= await conn.getGenesisHash();
      if (genesis === MAINNET_GENESIS) throw new UserError("No faucet on mainnet.");
      const wallet = new PublicKey(str(b.wallet));
      if (!faucetLimit.ok(wallet.toBase58())) throw new UserError("One faucet drip per 10 minutes.");
      let signature: string;
      try {
        const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
        const tx = new Transaction({ feePayer: o.sponsor.publicKey, blockhash, lastValidBlockHeight }).add(
          createAtaIdempotent(o.sponsor.publicKey, wallet, o.faucetMint),
          mintTo(o.faucetMint, ata(wallet, o.faucetMint), o.sponsor.publicKey, 1_000_000_000n),
        );
        tx.sign(o.sponsor);
        signature = await submitRaw(conn, tx.serialize(), blockhash, lastValidBlockHeight);
      } catch (e) {
        faucetLimit.undo(wallet.toBase58()); // nothing was sent: let them try again now
        throw e;
      }
      cache.delete(`account:${wallet.toBase58()}`);
      return { signature, amount: "1000000000" };
    },
  };

  function merged(key: string, rows: unknown[]): unknown[] {
    const seen = new Set(rows.map((r) => `${(r as Row).signature}:${(r as Row).event}`));
    return [...(recent.get(key) ?? []).filter((r) => !seen.has(`${r.signature}:${r.event}`)), ...rows];
  }

  // On-chain history per market, read incrementally: each poll lists recent signatures (one
  // call) and fetches only transactions not seen before, skipping ones this API submitted
  // (their events are already in `recent`). A failed poll serves what we already have.
  const history = new Map<string, { rows: Row[]; seen: Set<string> }>();
  async function loadHistory(key: string, market: PublicKey): Promise<Row[]> {
    const h = history.get(key) ?? { rows: [], seen: new Set<string>() };
    history.set(key, h);
    const sigs = await conn.getSignaturesForAddress(market, { limit: 40 }, "confirmed");
    const mine = new Set((recent.get(key) ?? []).map((r) => r.signature));
    const fresh = sigs.filter((x) => !x.err && !h.seen.has(x.signature) && !mine.has(x.signature)).slice(0, 12);
    if (fresh.length === 0) return h.rows;
    const txs = await conn.getTransactions(fresh.map((x) => x.signature), { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
    txs.forEach((t, i) => {
      if (!t) return; // not served yet: try again next poll
      h.seen.add(fresh[i]!.signature);
      for (const ev of decodeEvents(t.meta?.logMessages ?? [])) {
        if (!["PositionOpened", "PositionClosed", "LiquidityChanged", "MarketCreated"].includes(ev.name)) continue;
        h.rows.push({ ...ev.data, event: ev.name, signature: fresh[i]!.signature, blockTime: fresh[i]!.blockTime ?? 0 } as Row);
      }
    });
    h.rows.sort((a, b) => b.blockTime - a.blockTime);
    h.rows = h.rows.slice(0, 200);
    if (h.seen.size > 5_000) h.seen = new Set(h.rows.map((r) => r.signature));
    return h.rows;
  }

  async function activityOf(market: PublicKey): Promise<unknown[]> {
    const key = market.toBase58();
    const rows = await shared(`history:${key}`, 5_000, () => loadHistory(key, market)).catch(() => history.get(key)?.rows ?? []);
    return merged(key, rows);
  }

  const server = createServer(async (req, res) => {
    const origin = req.headers.origin ?? "";
    if (o.allowedOrigins.includes("*") || o.allowedOrigins.includes(origin)) {
      res.setHeader("access-control-allow-origin", origin || "*");
      res.setHeader("vary", "origin");
      res.setHeader("access-control-allow-headers", "content-type");
      res.setHeader("access-control-allow-methods", "GET,POST,OPTIONS");
    }
    if (req.method === "OPTIONS") return end(res, 204, "");
    // Behind the Cloudflare Tunnel: cf-connecting-ip is set by Cloudflare (a client can't forge it,
    // unlike the first x-forwarded-for entry). Direct (local) runs fall back to the socket.
    const ip = (req.headers["cf-connecting-ip"] as string | undefined)?.trim() || req.socket.remoteAddress || "?";
    if (!ipLimit.ok(ip)) return end(res, 429, json({ error: "Too many requests. Wait a minute." }));
    const path = (req.url ?? "/").split("?")[0];
    const route = routes[`${req.method} ${path}`];
    if (!route) return end(res, 404, json({ error: "Not found" }));
    try {
      const body = req.method === "POST" ? await readBody(req) : {};
      end(res, 200, json(await route(body, req)));
    } catch (e) {
      // Plain words only: never raw program logs or stack traces.
      const msg = e instanceof UserError ? e.message : "Something went wrong. Nothing was charged; try again.";
      if (!(e instanceof UserError)) console.error(JSON.stringify({ e: "api_error", path, err: (e as Error).message?.slice(0, 300) }));
      end(res, e instanceof UserError ? 400 : 500, json({ error: msg }));
    }
  });
  server.listen(o.port);
  return server;
}

class UserError extends Error {}

function str(v: unknown): string {
  if (typeof v === "string" && v.length > 0 && v.length < 2_000) return v;
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  throw new UserError("Missing or bad field.");
}

function end(res: ServerResponse, status: number, body: string) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(body);
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 64_000) throw new UserError("Request too large.");
    chunks.push(c as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
  } catch {
    throw new UserError("Bad JSON.");
  }
}

function summary(c: ReturnType<Keeper["consensus"]["get"]>) {
  if (!c) return null;
  return {
    price: c.price,
    conf: c.conf,
    sources: c.sources,
    venues: c.agreeing.map((v) => ({ venue: v.venue, price: v.price, liquidityUsd: Math.round(v.liquidityUsd), reporters: v.reporters })),
    rejected: c.rejected.map((v) => ({ venue: v.venue, price: v.price })),
    topLiquidityUsd: Math.round(c.topLiquidityUsd),
    at: c.at,
  };
}

function decodeFeedSafe(data: Uint8Array) {
  try {
    return decode.feed(data);
  } catch {
    return {};
  }
}
