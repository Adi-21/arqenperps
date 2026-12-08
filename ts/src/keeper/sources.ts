// Multi-venue price consensus for long-tail tokens.
//
// A "venue" is a DEX (Orca, Raydium, Meteora, PumpSwap, …). For each DEX we take its deepest pool
// for the token, read that pool's price from two independent indexers (DexScreener and CoinGecko's
// on-chain API, GeckoTerminal), and add Jupiter's routed price as one more independent source.
// The feed price is the median; only sources within 2 % of it count as agreeing; we publish only
// when at least two agree. One thin pool or one indexer glitch can't move the price, and if the
// venues disagree we publish nothing: the program then refuses new trades and liquidations until
// the price is clean again (fail closed).

import { usdToScaled } from "../math";

export interface VenueQuote {
  venue: string; // dex id, or "jupiter"
  pool?: string;
  price: bigint; // USD × 10^12
  liquidityUsd: number;
  reporters: string[];
}

export interface Consensus {
  price: bigint;
  conf: bigint;
  sources: number;
  agreeing: VenueQuote[];
  rejected: VenueQuote[];
  topLiquidityUsd: number;
}

const AGREE_BPS = 200n; // 2 %
const MIN_POOL_LIQUIDITY_USD = Number(process.env.MIN_POOL_LIQUIDITY_USD ?? 5_000);
const TIMEOUT_MS = 4_000;

async function getJson(url: string, headers: Record<string, string> = {}): Promise<unknown> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(url, { headers: { accept: "application/json", ...headers }, signal: ctrl.signal });
    if (!r.ok) throw new Error(`${r.status}`);
    return await r.json();
  } finally {
    clearTimeout(t);
  }
}

interface PoolQuote {
  dex: string;
  pool: string;
  price: bigint;
  liquidityUsd: number;
  reporter: string;
}

export async function dexscreenerPools(mint: string): Promise<PoolQuote[]> {
  const rows = (await getJson(`https://api.dexscreener.com/token-pairs/v1/solana/${mint}`)) as Array<{
    dexId: string;
    pairAddress: string;
    baseToken: { address: string };
    priceUsd?: string;
    liquidity?: { usd?: number };
  }>;
  return rows
    .filter((p) => p.baseToken?.address === mint && p.priceUsd && (p.liquidity?.usd ?? 0) > 0)
    .map((p) => ({ dex: p.dexId, pool: p.pairAddress, price: usdToScaled(p.priceUsd!), liquidityUsd: p.liquidity?.usd ?? 0, reporter: "dexscreener" }));
}

export async function geckoterminalPools(mint: string): Promise<PoolQuote[]> {
  const key = process.env.COINGECKO_API_KEY;
  // With a CoinGecko key use the Pro/Demo on-chain API; without one, the public GeckoTerminal API
  // (same CoinGecko on-chain data, 30 calls/min).
  const url = key
    ? `https://${process.env.COINGECKO_PRO === "1" ? "pro-api" : "api"}.coingecko.com/api/v3/onchain/networks/solana/tokens/${mint}/pools?page=1`
    : `https://api.geckoterminal.com/api/v2/networks/solana/tokens/${mint}/pools?page=1`;
  const headers: Record<string, string> = key ? { [process.env.COINGECKO_PRO === "1" ? "x-cg-pro-api-key" : "x-cg-demo-api-key"]: key } : {};
  const body = (await getJson(url, headers)) as {
    data?: Array<{
      attributes: { address: string; base_token_price_usd?: string; reserve_in_usd?: string };
      relationships: { dex: { data: { id: string } }; base_token: { data: { id: string } } };
    }>;
  };
  return (body.data ?? [])
    .filter((p) => p.relationships.base_token.data.id === `solana_${mint}` && p.attributes.base_token_price_usd)
    .map((p) => ({
      dex: normalizeDex(p.relationships.dex.data.id),
      pool: p.attributes.address,
      price: usdToScaled(p.attributes.base_token_price_usd!),
      liquidityUsd: Number(p.attributes.reserve_in_usd ?? 0),
      reporter: "coingecko",
    }));
}

/** GeckoTerminal splits some DEXes by pool type (raydium-clmm, meteora-damm-v2…); DexScreener
 *  doesn't. Same program family = same venue. */
function normalizeDex(id: string): string {
  return id.replace(/-(clmm|cpmm|amm|v2|v3|damm.*|dlmm|whirlpool)$/i, "");
}

export async function jupiterPrices(mints: string[]): Promise<Map<string, { price: bigint; liquidityUsd: number }>> {
  const out = new Map<string, { price: bigint; liquidityUsd: number }>();
  if (mints.length === 0) return out;
  const body = (await getJson(`https://lite-api.jup.ag/price/v3?ids=${mints.join(",")}`)) as Record<string, { usdPrice?: number; liquidity?: number }>;
  for (const [mint, v] of Object.entries(body ?? {})) {
    if (v?.usdPrice && v.usdPrice > 0) out.set(mint, { price: usdToScaled(v.usdPrice), liquidityUsd: v.liquidity ?? 0 });
  }
  return out;
}

const median = (xs: bigint[]): bigint => {
  const s = [...xs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const n = s.length;
  if (n === 0) return 0n;
  return n % 2 ? s[(n - 1) / 2]! : (s[n / 2 - 1]! + s[n / 2]!) / 2n;
};

/** Group pool quotes by venue (deepest pool per DEX, price = median of the indexers that
 *  reported that pool), add Jupiter, and find the agreeing set. */
export function consensus(pools: PoolQuote[], jupiter?: { price: bigint; liquidityUsd: number }): Consensus {
  const byPool = new Map<string, PoolQuote[]>();
  for (const q of pools) {
    if (q.liquidityUsd < MIN_POOL_LIQUIDITY_USD) continue;
    const arr = byPool.get(q.pool) ?? [];
    arr.push(q);
    byPool.set(q.pool, arr);
  }
  const bestPerDex = new Map<string, VenueQuote>();
  for (const [pool, qs] of byPool) {
    const liq = Math.max(...qs.map((q) => q.liquidityUsd));
    const v: VenueQuote = { venue: qs[0]!.dex, pool, price: median(qs.map((q) => q.price)), liquidityUsd: liq, reporters: [...new Set(qs.map((q) => q.reporter))] };
    const cur = bestPerDex.get(v.venue);
    if (!cur || v.liquidityUsd > cur.liquidityUsd) bestPerDex.set(v.venue, v);
  }
  const venues = [...bestPerDex.values()];
  if (jupiter) venues.push({ venue: "jupiter", price: jupiter.price, liquidityUsd: jupiter.liquidityUsd, reporters: ["jupiter"] });
  const topLiquidityUsd = Math.max(0, ...venues.filter((v) => v.venue !== "jupiter").map((v) => v.liquidityUsd));
  const mid = median(venues.map((v) => v.price));
  const agreeing: VenueQuote[] = [];
  const rejected: VenueQuote[] = [];
  for (const v of venues) {
    const d = v.price > mid ? v.price - mid : mid - v.price;
    (mid > 0n && d * 10_000n <= mid * AGREE_BPS ? agreeing : rejected).push(v);
  }
  const price = median(agreeing.map((v) => v.price));
  const conf = agreeing.reduce((m, v) => {
    const d = v.price > price ? v.price - price : price - v.price;
    return d > m ? d : m;
  }, 0n);
  return { price, conf, sources: agreeing.length, agreeing, rejected, topLiquidityUsd };
}

// CoinGecko's public on-chain API allows ~30 calls/min: refresh each token's pools at most every
// GECKO_EVERY_MS and reuse the last answer in between (it's one of several sources, not the only one).
const geckoCache = new Map<string, { at: number; pools: PoolQuote[] }>();
const geckoEveryMs = () => Number(process.env.GECKO_EVERY_MS ?? 20_000); // read per call: a host process may set it
const GECKO_MAX_AGE_MS = 60_000;
const geckoMaxAgeMs = () => Math.max(GECKO_MAX_AGE_MS, 2 * geckoEveryMs());

async function geckoCached(mint: string): Promise<PoolQuote[]> {
  const c = geckoCache.get(mint);
  const now = Date.now();
  if (c && now - c.at < geckoEveryMs()) return c.pools;
  try {
    const pools = await geckoterminalPools(mint);
    geckoCache.set(mint, { at: now, pools });
    return pools;
  } catch {
    return c && now - c.at < geckoMaxAgeMs() ? c.pools : [];
  }
}

/** One mint's consensus from all sources; any single source failing just removes it. */
export async function priceOf(mint: string, jup?: Map<string, { price: bigint; liquidityUsd: number }>): Promise<Consensus> {
  const [ds, gt] = await Promise.allSettled([dexscreenerPools(mint), geckoCached(mint)]);
  const pools = [...(ds.status === "fulfilled" ? ds.value : []), ...(gt.status === "fulfilled" ? gt.value : [])];
  return consensus(pools, jup?.get(mint));
}
