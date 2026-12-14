// Practice on any Solana token (any DEX or launchpad): a practice-only market per token that has a running practice
// strategy, priced from CoinGecko on-chain data (the token's pools) every 15 s. Rules = TOKEN_PARAMS (up to 3x,
// 0.1% fee each way); the pool side is unlimited because only practice money moves. Real-money spot strategies on a
// token read their price here too, but they trade through the spot wallet (spot.ts), never these practice rules.
import { PublicKey } from "@solana/web3.js";
import { usdToScaled } from "../math";
import { getJson, MARKET_DATA_API } from "./candles";
import type { MarketState } from "./engine";
import { isArqenMarket, TOKEN_PARAMS } from "./spec";
import { isVenueMarket } from "./venue-ids";
import type { Store } from "./store";

const REFRESH_MS = 15_000;
/** Longest the engine's 1 s loop waits for a token price refresh. The price source is slow when it is busy
 *  (10 s+ between calls), and waiting longer would hold up the exits, goals and floors of every strategy. */
const MAX_WAIT_MS = 250;
const UNLIMITED_POOL = 10n ** 15n; // $1B in 6-decimal USDC: practice fills are never limited by pool size
const BATCH = 30;

export type PriceFetch = (mints: string[]) => Promise<Map<string, number>>;

/** Current USD prices for up to 30 tokens per call. */
export const fetchTokenPrices: PriceFetch = async (mints) => {
  const out = new Map<string, number>();
  for (let i = 0; i < mints.length; i += BATCH) {
    const chunk = mints.slice(i, i + BATCH);
    const body = (await getJson(`${MARKET_DATA_API}/simple/networks/solana/token_price/${chunk.join(",")}`, undefined, true)) as { data?: { attributes?: { token_prices?: Record<string, string | null> } } };
    for (const [mint, p] of Object.entries(body.data?.attributes?.token_prices ?? {})) {
      const n = Number(p);
      if (Number.isFinite(n) && n > 0) out.set(mint, n);
    }
  }
  return out;
};

/** The practice market for a token at a price observed at `publishSec`. */
export function practiceMarket(mint: string, usd: number, publishSec: number): MarketState | null {
  let key: PublicKey;
  try {
    key = new PublicKey(mint);
  } catch {
    return null;
  }
  const price = usdToScaled(usd.toFixed(12));
  if (price <= 0n) return null;
  const none = PublicKey.default;
  return {
    symbol: mint,
    address: key,
    market: {
      authority: none, baseMint: key, collateralMint: none, feed: none, vault: none, lpMint: none,
      ...TOKEN_PARAMS, riskMaxLeverageBps: 0, riskMaxOiBps: 0, paused: false,
      lpLiquidity: UNLIMITED_POOL, collateralHeld: 0n, reserved: 0n, protocolFees: 0n, longNotional: 0n, shortNotional: 0n, longSize: 0n, shortSize: 0n,
      openPositions: 0, totalVolume: 0n, totalFees: 0n, realizedTraderPnl: 0n, createdAt: 0n, bump: 0, vaultBump: 0, lpBump: 0,
    } as MarketState["market"],
    feed: { baseMint: key, label: [], price, conf: 0n, ema: price, publishTs: BigInt(publishSec), sources: 2, testFeed: false, bump: 0 } as unknown as MarketState["feed"],
  };
}

export class TokenMarkets {
  private prices = new Map<string, { usd: number; at: number }>();
  private loading: Promise<void> | null = null;
  private lastLoad = 0;

  constructor(private readonly store: Store, private readonly fetchPrices: PriceFetch = fetchTokenPrices) {}

  /** Tokens (not Arqen markets) with a running practice strategy or an open practice position. */
  wanted(): string[] {
    const out = new Set<string>();
    for (const s of this.store.d.strategies) {
      const m = String((s.spec as { market?: string }).market ?? "");
      if (isArqenMarket(m) || isVenueMarket(m) || !m) continue; // practice and real-money spot strategies on tokens (venue perps: venues.ts)
      if (s.status === "running" || (s.status === "paused" && s.position)) out.add(m);
    }
    return [...out];
  }

  /** Arqen markets plus a practice market for every wanted token with a fresh price. */
  async add(base: Map<string, MarketState>, nowMs = Date.now()): Promise<Map<string, MarketState>> {
    const want = this.wanted();
    if (!want.length) return base;
    if (nowMs - this.lastLoad >= REFRESH_MS && !this.loading) {
      this.lastLoad = nowMs;
      this.loading = this.fetchPrices(want)
        .then((m) => { for (const [k, v] of m) this.prices.set(k, { usd: v, at: nowMs }); })
        .catch(() => undefined) // a missed refresh only delays entries (prices older than 30 s are refused)
        .finally(() => { this.loading = null; });
    }
    // a new token, or a price about to go stale (trades refuse prices over 30 s old): wait a moment for the refresh,
    // never long (a token without a fresh price just waits for a later tick)
    if (this.loading && want.some((w) => nowMs - (this.prices.get(w)?.at ?? -Infinity) > 20_000)) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([this.loading, new Promise<void>((r) => { timer = setTimeout(r, MAX_WAIT_MS); })]);
      clearTimeout(timer);
    }
    const out = new Map(base);
    for (const mint of want) {
      const p = this.prices.get(mint);
      const st = p ? practiceMarket(mint, p.usd, Math.floor(p.at / 1000)) : null;
      if (st) out.set(mint, st);
    }
    return out;
  }
}
