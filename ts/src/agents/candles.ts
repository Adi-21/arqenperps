// Real Solana price history for backtests and indicator warm-up, from GeckoTerminal's public API
// (no key; about 30 calls a minute, shared by everything on the same connection). With
// COINGECKO_API_KEY set (COINGECKO_PRO=1 for a paid key) the same data comes from CoinGecko's
// on-chain API instead, with a higher limit. Calls are paced, retried politely on "busy", and cached
// on disk in ts/.cache/candles/. Requests carry only a pool address and a time; nothing about the user.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { TOKENS } from "../arqen-markets";
import { isArqenMarket, TIMEFRAME_MS, type Market, type Timeframe } from "./spec";
import { knownToken } from "./token-registry";
import type { Bar } from "./signals";
import { isVenueMarket, venueLabel } from "./venue-ids";
import { venueFeed } from "./venues";

export interface PoolChoice {
  /** Pool address on Solana. */
  pool: string;
  dex: string;
  /** What the pool prices the token in. SOL-quoted history is turned into USD with SOL/USDC candles. */
  quote: "USDC" | "SOL";
  /** USD liquidity and 24 h volume when chosen. */
  liquidityUsd: number;
  volume24hUsd: number;
}

/**
 * One pool per market, picked on 2026-12-08 from public pool listings: the pool against USDC or SOL
 * with the most USD liquidity, skipping pools with almost no trading (they give gappy candles).
 * Where the USDC pool was far shallower than the SOL pool, the SOL pool is used.
 */
export const POOLS: Record<Market, PoolChoice> = {
  SOL: { pool: "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE", dex: "Orca", quote: "USDC", liquidityUsd: 14_095_649, volume24hUsd: 67_881_993 },
  BTC: { pool: "HxA6SKW5qA4o12fjVgTpXdq2YnZ5Zv1s7SB4FFomsyLM", dex: "Orca", quote: "USDC", liquidityUsd: 2_894_045, volume24hUsd: 14_153_549 },
  // WETH/USDC was only $127k deep; WETH/SOL is $3.4M.
  ETH: { pool: "HktfL7iwGKT5QHjywQkcDnZXScoh811k7akrMZJkCcEF", dex: "Orca", quote: "SOL", liquidityUsd: 3_395_209, volume24hUsd: 9_929_766 },
  BONK: { pool: "31p1hptjhFo6ZD8oBqkfutNXQKGGPyi7YcEAfsyKW777", dex: "Meteora DLMM", quote: "USDC", liquidityUsd: 185_393, volume24hUsd: 240_733 },
  WIF: { pool: "EP2ib6dYdEeqD8MfE2ezHCxX3kP3K2eLKkirfPm5eyMx", dex: "Raydium", quote: "SOL", liquidityUsd: 3_381_908, volume24hUsd: 197_948 },
  JUP: { pool: "C8Gr6AUuq9hEdSYJzoEpNcdjpojPZwqG5MtQbeouNNwg", dex: "Meteora DLMM", quote: "SOL", liquidityUsd: 1_364_414, volume24hUsd: 866_661 },
  // The deepest PENGU/USDC pool ($1.3M) traded under $1k a day.
  PENGU: { pool: "FAqh648xeeaTqL7du49sztp9nfj5PjRQrfvaMccyd9cz", dex: "Orca", quote: "SOL", liquidityUsd: 1_830_115, volume24hUsd: 86_203 },
  FARTCOIN: { pool: "Bzc9NZfMqkXR6fz1DBph7BDf9BroyEf6pnzESP7v5iiw", dex: "Raydium", quote: "SOL", liquidityUsd: 3_641_128, volume24hUsd: 510_200 },
};

const KEY = process.env.COINGECKO_API_KEY;
const PRO = process.env.COINGECKO_PRO === "1";
const API = KEY ? `https://${PRO ? "pro-api" : "api"}.coingecko.com/api/v3/onchain` : "https://api.geckoterminal.com/api/v2";
const HEADERS: Record<string, string> = { accept: "application/json", ...(KEY ? { [PRO ? "x-cg-pro-api-key" : "x-cg-demo-api-key"]: KEY } : {}) };
const CACHE_DIR = process.env.CANDLE_CACHE_DIR ? process.env.CANDLE_CACHE_DIR.replace(/\/?$/, "/") : fileURLToPath(new URL("../../.cache/candles/", import.meta.url));
const PAGE = 1000;

/** Arqen market symbol → its token mint; any other value is already a Solana token address. */
export const mintOf = (m: string) => (isArqenMarket(m) ? TOKENS.find((t) => t.symbol === m)!.mint : m);

/** The pool a market's (or any looked-up token's) candles come from. Tokens get theirs from tokens.ts (ensurePricePool). */
export function poolOf(m: string): PoolChoice {
  if (isArqenMarket(m)) return POOLS[m];
  const p = knownToken(m)?.pricePool;
  if (!p) throw new Error(`No price pool chosen yet for token ${m}.`);
  return { pool: p.address, dex: p.dex, quote: p.quoteKind, liquidityUsd: p.liquidityUsd, volume24hUsd: p.volume24hUsd };
}

// ---------- pure helpers ----------

/** Fill missing candles (no trades in that period) with flat ones at the previous close, so every
 *  candle count in the rules means the same length of time. */
export function fillGaps(bars: readonly Bar[], tfMs: number): Bar[] {
  const out: Bar[] = [];
  for (const b of bars) {
    const prev = out[out.length - 1];
    if (prev) for (let t = prev.t + tfMs; t < b.t; t += tfMs) out.push({ t, o: prev.c, h: prev.c, l: prev.c, c: prev.c, v: 0 });
    out.push(b);
  }
  return out;
}

/** Combine candles into a longer timeframe (e.g. 1m → 15m). Buckets start at multiples of `toMs`. */
export function aggregate(bars: readonly Bar[], toMs: number): Bar[] {
  const out: Bar[] = [];
  for (const b of bars) {
    const t = Math.floor(b.t / toMs) * toMs;
    const cur = out[out.length - 1];
    if (cur && cur.t === t) {
      cur.h = Math.max(cur.h, b.h);
      cur.l = Math.min(cur.l, b.l);
      cur.c = b.c;
      cur.v = (cur.v ?? 0) + (b.v ?? 0);
    } else out.push({ t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v ?? 0 });
  }
  return out;
}

/** Token candles priced in SOL → USD, using SOL/USDC candles at the same times. Open and close use SOL's
 *  open and close; high and low use SOL's mid price, widened so the candle still contains its open and close. */
export function convertToUsd(tokenInSol: readonly Bar[], solUsd: readonly Bar[]): Bar[] {
  const sol = new Map(solUsd.map((b) => [b.t, b]));
  const out: Bar[] = [];
  for (const b of tokenInSol) {
    const s = sol.get(b.t);
    if (!s) continue;
    const o = b.o * s.o;
    const c = b.c * s.c;
    const mid = (s.o + s.c) / 2;
    out.push({ t: b.t, o, h: Math.max(b.h * mid, o, c), l: Math.min(b.l * mid, o, c), c, v: b.v });
  }
  return out;
}

// ---------- network ----------

let nextCallAt = 0;
/** Extra spacing learned from the upstream's 429s: grows when it says slow down, shrinks back on success. */
let learnedGapMs = 0;
const MAX_GAP_MS = 12_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let inFlight = 0;
/** Market-data calls waiting or running right now (the scanner's background refresh yields to them). */
export const marketDataBusy = () => inFlight;

interface Job {
  url: string;
  delayMs: number;
  background: boolean;
  attempt: number;
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
}
const jobs: Job[] = [];
let pumping = false;
/** Upstream answers since start (logged once a minute when anything was rate limited). */
const upstream = { ok: 0, limited: 0, failed: 0 };
let statsTimer: NodeJS.Timeout | null = null;

/**
 * One paced queue for every call to the market-data API (candles, token search, scanner, practice prices).
 * Calls go out one at a time, `delayMs` apart, so concurrent callers never burst past the upstream limit.
 * Background work (the engine's warm-up and price polls) waits behind anything a person is waiting for
 * (backtests, token search, the scanner).
 */
export function getJson(url: string, delayMs = 2_100, background = false): Promise<unknown> {
  inFlight++;
  return new Promise<unknown>((resolve, reject) => {
    jobs.push({ url, delayMs, background, attempt: 0, resolve, reject });
    void pump();
  }).finally(() => {
    inFlight--;
  });
}

async function pump(): Promise<void> {
  if (pumping) return;
  pumping = true;
  if (!statsTimer) {
    statsTimer = setInterval(() => {
      if (upstream.limited || upstream.failed) console.log(JSON.stringify({ t: new Date().toISOString(), e: "market_data", ...upstream, queued: jobs.length, gapMs: Math.round(learnedGapMs) }));
      upstream.ok = upstream.limited = upstream.failed = 0;
    }, 60_000);
    statsTimer.unref?.();
  }
  try {
    while (jobs.length) {
      const i = jobs.findIndex((j) => !j.background);
      const job = jobs.splice(i >= 0 ? i : 0, 1)[0]!;
      const wait = nextCallAt - Date.now();
      if (wait > 0) await sleep(wait);
      nextCallAt = Date.now() + Math.max(job.delayMs, learnedGapMs);
      try {
        const res = await fetch(job.url, { headers: HEADERS });
        if (res.status === 429 || res.status >= 500) {
          upstream.limited++;
          // slow the whole queue down (it's one shared upstream limit), then retry this call first
          learnedGapMs = Math.min(MAX_GAP_MS, Math.max(job.delayMs, learnedGapMs) * 1.5);
          const after = Number(res.headers.get("retry-after"));
          nextCallAt = Date.now() + (Number.isFinite(after) && after > 0 ? Math.min(after, 60) * 1000 : Math.max(5_000, learnedGapMs * 2) * (job.attempt + 1));
          if (++job.attempt >= 6) job.reject(new Error("Price history is busy right now. Try again in a minute."));
          else jobs.unshift(job); // its turn again once the wait is over
          continue;
        }
        if (!res.ok) {
          upstream.failed++;
          job.reject(new Error(`Price history is unavailable right now (HTTP ${res.status}).`));
          continue;
        }
        upstream.ok++;
        learnedGapMs = learnedGapMs > job.delayMs ? learnedGapMs * 0.97 : 0; // creep back toward the configured pace
        job.resolve(await res.json());
      } catch (e) {
        upstream.failed++;
        job.reject(e);
      }
    }
  } finally {
    pumping = false;
  }
}

const TF_PATH: Record<Timeframe, [string, number]> = { "1m": ["minute", 1], "5m": ["minute", 5], "15m": ["minute", 15], "1h": ["hour", 1] };

/** One page of candles ending before `beforeSec`, oldest first, priced in USD or in the pool's quote token. */
async function page(market: string, tf: Timeframe, beforeSec: number, inQuote: boolean, delayMs: number, background = false): Promise<Bar[]> {
  const [period, agg] = TF_PATH[tf];
  const q = new URLSearchParams({ aggregate: String(agg), before_timestamp: String(beforeSec), limit: String(PAGE), currency: inQuote ? "token" : "usd", token: mintOf(market) });
  const body = (await getJson(`${API}/networks/solana/pools/${poolOf(market).pool}/ohlcv/${period}?${q}`, delayMs, background)) as {
    data?: { attributes?: { ohlcv_list?: [number, number, number, number, number, number][] } };
  };
  const rows = body.data?.attributes?.ohlcv_list ?? [];
  const tfMs = TIMEFRAME_MS[tf];
  return rows
    .map(([ts, o, h, l, c, v]) => ({ t: Math.floor((ts * 1000) / tfMs) * tfMs, o: +o, h: +h, l: +l, c: +c, v: +v }))
    .filter((b) => [b.o, b.h, b.l, b.c].every((x) => Number.isFinite(x) && x > 0))
    .sort((a, b) => a.t - b.t);
}

export interface FetchOptions {
  /** Pause between calls, ms (default 2,100 ≈ 28 calls a minute). */
  delayMs?: number;
  /** Skip the disk cache. */
  noCache?: boolean;
  /** Engine warm-up: waits behind calls a person is waiting for (backtests, search). */
  background?: boolean;
  now?: number;
}

/** Closed candles of the pool's own pricing (USD for USDC pools, SOL for SOL pools) covering [fromMs, now). */
async function rawCandles(market: string, tf: Timeframe, fromMs: number, opts: FetchOptions): Promise<Bar[]> {
  const tfMs = TIMEFRAME_MS[tf];
  const now = opts.now ?? Date.now();
  const lastClosed = Math.floor(now / tfMs) * tfMs - tfMs; // open time of the newest finished candle
  const pool = poolOf(market);
  const inQuote = pool.quote === "SOL";
  const file = `${CACHE_DIR}${market}-${pool.pool}-${tf}-${inQuote ? "sol" : "usd"}.json`;
  let cached: Bar[] = [];
  if (!opts.noCache) cached = await readFile(file, "utf8").then((s) => JSON.parse(s) as Bar[], () => []);

  const byT = new Map(cached.map((b) => [b.t, b]));
  const delay = opts.delayMs ?? 2_100;
  // Walk back from `beforeMs` until `stopMs` is covered or the pool's history ends.
  const walk = async (beforeMs: number, stopMs: number) => {
    let before = Math.floor(beforeMs / 1000);
    for (;;) {
      const rows = await page(market, tf, before, inQuote, delay, opts.background);
      for (const b of rows) if (b.t <= lastClosed) byT.set(b.t, b);
      const oldest = rows[0]?.t;
      if (oldest === undefined || oldest <= stopMs || Math.floor(oldest / 1000) >= before) break;
      before = Math.floor(oldest / 1000);
    }
  };
  const first = cached[0]?.t;
  const last = cached[cached.length - 1]?.t;
  if (last === undefined || first === undefined) await walk(lastClosed + tfMs, fromMs);
  else {
    if (last < lastClosed) await walk(lastClosed + tfMs, last);
    if (first > fromMs) await walk(first, fromMs);
  }
  const all = [...byT.values()].sort((a, b) => a.t - b.t);
  if (!opts.noCache && all.length) {
    await mkdir(CACHE_DIR, { recursive: true });
    await writeFile(file, JSON.stringify(all));
  }
  return fillGaps(all, tfMs).filter((b) => b.t >= fromMs && b.t <= lastClosed);
}

/** Closed USD candles for a market from `fromMs` (aligned to the timeframe) to the newest finished candle. */
export async function fetchCandles(market: string, tf: Timeframe, fromMs: number, opts: FetchOptions = {}): Promise<Bar[]> {
  const tfMs = TIMEFRAME_MS[tf];
  const from = Math.floor(fromMs / tfMs) * tfMs;
  if (isVenueMarket(market)) return venueFeed.candles(market, tf, from, opts.now); // Hyperliquid / Aster perp candles
  const bars = await rawCandles(market, tf, from, opts);
  if (poolOf(market).quote === "USDC") return bars;
  return convertToUsd(bars, await rawCandles("SOL", tf, from, opts));
}

/** The last `count` finished candles, newest last (indicator warm-up for practice and live). */
export async function history(market: string, tf: Timeframe, count: number, opts: FetchOptions = {}): Promise<Bar[]> {
  const tfMs = TIMEFRAME_MS[tf];
  const now = opts.now ?? Date.now();
  const bars = await fetchCandles(market, tf, Math.floor(now / tfMs) * tfMs - (count + 1) * tfMs, { ...opts, now });
  return bars.slice(-count);
}

/** Current USD price of a market's token. */
export async function lastPrice(market: string, opts: Pick<FetchOptions, "delayMs"> = {}): Promise<number> {
  if (isVenueMarket(market)) {
    const c = await venueFeed.find(market);
    const p = (await venueFeed.prices(c.venue)).get(c.coin);
    if (!p) throw new Error(`No current price for the ${venueLabel(market)}.`);
    return p;
  }
  const mint = mintOf(market);
  const body = (await getJson(`${API}/simple/networks/solana/token_price/${mint}`, opts.delayMs ?? 2_100)) as {
    data?: { attributes?: { token_prices?: Record<string, string> } };
  };
  const p = Number(body.data?.attributes?.token_prices?.[mint]);
  if (!Number.isFinite(p) || p <= 0) throw new Error(`No current price for ${market}.`);
  return p;
}

export { marketSymbols } from "./spec";
export { API as MARKET_DATA_API };
