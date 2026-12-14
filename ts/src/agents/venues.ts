// Practice perps on Hyperliquid and Aster (venue-ids.ts): the list of perps each venue has, live prices every 2 s,
// and candles for backtests and indicators, all from the venues' public market-data APIs (no account, no key).
// Requests carry only a coin and a time; nothing about the user.
import { createHash } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { usdToScaled } from "../math";
import type { MarketState } from "./engine";
import type { Bar } from "./signals";
import { TIMEFRAME_MS, type Timeframe } from "./spec";
import { UserError, type Store } from "./store";
import { isVenueMarket, parseVenueMarket, VENUE_MAJORS, VENUE_MAX_LEVERAGE, VENUE_NAMES, VENUE_PARAMS, type Venue } from "./venue-ids";

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

const HL_INFO = "https://api.hyperliquid.xyz/info";
const ASTER_API = "https://fapi.asterdex.com/fapi/v1";
const LIST_TTL_MS = 10 * 60_000;
const PRICE_MS = 2_000;
const HL_PAGE = 5_000; // Hyperliquid returns at most 5,000 candles a call (and keeps only the latest 5,000)
const ASTER_PAGE = 1_500;

export interface VenueCoin {
  /** Upper-case coin, as in "HL:BTC". */
  coin: string;
  /** The venue's own name for it ("BTC" on Hyperliquid, "BTCUSDT" on Aster). */
  symbol: string;
  maxLeverage: number;
}

export class VenueFeed {
  private lists = new Map<Venue, { at: number; byCoin: Map<string, VenueCoin> }>();
  private listing = new Map<Venue, Promise<Map<string, VenueCoin>>>();

  constructor(private readonly f: Fetch = (u, i) => fetch(u, i)) {}

  private async json(url: string, body?: unknown): Promise<unknown> {
    const r = await this.f(url, body === undefined
      ? { signal: AbortSignal.timeout(10_000) }
      : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
    if (!r.ok) throw new Error(`market data answered ${r.status}`);
    return r.json();
  }

  /** Every perp the venue lists now (cached 10 min). */
  async list(venue: Venue): Promise<Map<string, VenueCoin>> {
    const c = this.lists.get(venue);
    if (c && Date.now() - c.at < LIST_TTL_MS) return c.byCoin;
    const inflight = this.listing.get(venue);
    if (inflight) return inflight;
    const p = (async () => {
      const byCoin = new Map<string, VenueCoin>();
      if (venue === "HL") {
        const meta = (await this.json(HL_INFO, { type: "meta" })) as { universe?: Array<{ name: string; maxLeverage?: number; isDelisted?: boolean }> };
        for (const u of meta.universe ?? []) if (!u.isDelisted && u.name) byCoin.set(u.name.toUpperCase(), { coin: u.name.toUpperCase(), symbol: u.name, maxLeverage: u.maxLeverage ?? 1 });
      } else {
        const info = (await this.json(`${ASTER_API}/exchangeInfo`)) as { symbols?: Array<{ symbol: string; baseAsset: string; quoteAsset: string; status: string; contractType: string; requiredMarginPercent?: string }> };
        for (const s of info.symbols ?? []) {
          if (s.status !== "TRADING" || s.contractType !== "PERPETUAL" || s.quoteAsset !== "USDT") continue;
          const im = Number(s.requiredMarginPercent);
          byCoin.set(s.baseAsset.toUpperCase(), { coin: s.baseAsset.toUpperCase(), symbol: s.symbol, maxLeverage: im > 0 ? Math.floor(100 / im) : 20 });
        }
      }
      if (!byCoin.size) throw new Error(`${VENUE_NAMES[venue]} listed no markets`);
      this.lists.set(venue, { at: Date.now(), byCoin });
      return byCoin;
    })().finally(() => this.listing.delete(venue));
    this.listing.set(venue, p);
    return p;
  }

  /** The venue's coin for "HL:BTC"; a plain reason when the venue doesn't list it. */
  async find(market: string): Promise<VenueCoin & { venue: Venue }> {
    const p = parseVenueMarket(market);
    if (!p) throw new UserError(`"${market}" isn't a Hyperliquid or Aster market (write it like HL:BTC or ASTER:ETH).`);
    const list = await this.list(p.venue).catch(() => {
      throw new UserError(`${VENUE_NAMES[p.venue]}'s market list isn't reachable right now. Try again in a minute.`);
    });
    const c = list.get(p.coin);
    if (!c) throw new UserError(`${VENUE_NAMES[p.venue]} doesn't list a ${p.coin} perp. Use list_markets to see what it has.`);
    return { ...c, venue: p.venue };
  }

  /** Current prices of every listed perp on the venue, by coin. */
  async prices(venue: Venue): Promise<Map<string, number>> {
    const list = await this.list(venue);
    const out = new Map<string, number>();
    if (venue === "HL") {
      const mids = (await this.json(HL_INFO, { type: "allMids" })) as Record<string, string>;
      for (const c of list.values()) {
        const n = Number(mids[c.symbol]);
        if (Number.isFinite(n) && n > 0) out.set(c.coin, n);
      }
    } else {
      const rows = (await this.json(`${ASTER_API}/ticker/price`)) as Array<{ symbol: string; price: string }>;
      const bySymbol = new Map([...list.values()].map((c) => [c.symbol, c.coin]));
      for (const r of rows) {
        const coin = bySymbol.get(r.symbol);
        const n = Number(r.price);
        if (coin && Number.isFinite(n) && n > 0) out.set(coin, n);
      }
    }
    return out;
  }

  /** Closed USD candles from `fromMs` to the newest finished one (as much as the venue keeps). */
  async candles(market: string, tf: Timeframe, fromMs: number, nowMs = Date.now()): Promise<Bar[]> {
    const c = await this.find(market);
    const tfMs = TIMEFRAME_MS[tf];
    const lastClosed = Math.floor(nowMs / tfMs) * tfMs - tfMs;
    const byT = new Map<number, Bar>();
    let start = Math.floor(fromMs / tfMs) * tfMs;
    for (let guard = 0; start <= lastClosed && guard < 40; guard++) {
      let rows: Bar[];
      if (c.venue === "HL") {
        const end = Math.min(lastClosed + tfMs - 1, start + HL_PAGE * tfMs - 1);
        const got = (await this.json(HL_INFO, { type: "candleSnapshot", req: { coin: c.symbol, interval: tf, startTime: start, endTime: end } })) as Array<{ t: number; o: string; h: string; l: string; c: string; v: string }>;
        rows = got.map((k) => ({ t: k.t, o: +k.o, h: +k.h, l: +k.l, c: +k.c, v: +k.v }));
        // the venue keeps only its latest candles: nothing back means nothing older exists, so jump to what it has
        if (!rows.length) {
          if (end >= lastClosed) break;
          start = end + 1;
          continue;
        }
      } else {
        const q = new URLSearchParams({ symbol: c.symbol, interval: tf, startTime: String(start), endTime: String(lastClosed + tfMs - 1), limit: String(ASTER_PAGE) });
        const got = (await this.json(`${ASTER_API}/klines?${q}`)) as Array<[number, string, string, string, string, string]>;
        rows = got.map((k) => ({ t: k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5] }));
        if (!rows.length) break;
      }
      for (const b of rows) if (b.t <= lastClosed && [b.o, b.h, b.l, b.c].every((x) => Number.isFinite(x) && x > 0)) byT.set(b.t, b);
      const newest = Math.max(...rows.map((b) => b.t));
      if (newest < start) break;
      start = newest + tfMs;
    }
    return [...byT.values()].sort((a, b) => a.t - b.t);
  }

  /** The featured majors with their live price, per venue (for list_markets). */
  async majors(): Promise<Array<{ market: string; venue: string; coin: string; priceUsd: number | null; maxLeverage: number }>> {
    const out: Array<{ market: string; venue: string; coin: string; priceUsd: number | null; maxLeverage: number }> = [];
    for (const venue of ["HL", "ASTER"] as const) {
      const [list, px] = await Promise.all([this.list(venue).catch(() => null), this.prices(venue).catch(() => null)]);
      if (!list) continue;
      for (const coin of VENUE_MAJORS) {
        const c = list.get(coin);
        if (c) out.push({ market: `${venue}:${coin}`, venue: VENUE_NAMES[venue], coin, priceUsd: px?.get(coin) ?? null, maxLeverage: Math.min(VENUE_MAX_LEVERAGE, c.maxLeverage) });
      }
    }
    return out;
  }
}

/** Shared by the engine, backtests and the market list (one cache, one set of calls). */
export const venueFeed = new VenueFeed();

/** A stable stand-in address for a venue market (the engine keys markets by address too). */
const keyOf = (market: string) => new PublicKey(createHash("sha256").update(`arqen-venue:${market}`).digest());
const UNLIMITED_POOL = 10n ** 15n;

/** The practice market for a venue perp at a price observed at `publishSec`. */
export function venueMarketState(market: string, usd: number, publishSec: number, venueMaxLeverage = VENUE_MAX_LEVERAGE): MarketState | null {
  if (!isVenueMarket(market)) return null;
  const price = usdToScaled(usd.toFixed(12));
  if (price <= 0n) return null;
  const key = keyOf(market);
  const none = PublicKey.default;
  const maxLev = Math.max(1, Math.min(VENUE_MAX_LEVERAGE, Math.floor(venueMaxLeverage)));
  return {
    symbol: market,
    address: key,
    market: {
      authority: none, baseMint: key, collateralMint: none, feed: none, vault: none, lpMint: none,
      ...VENUE_PARAMS, maxLeverageBps: maxLev * 10_000, riskMaxLeverageBps: 0, riskMaxOiBps: 0, paused: false,
      lpLiquidity: UNLIMITED_POOL, collateralHeld: 0n, reserved: 0n, protocolFees: 0n, longNotional: 0n, shortNotional: 0n, longSize: 0n, shortSize: 0n,
      openPositions: 0, totalVolume: 0n, totalFees: 0n, realizedTraderPnl: 0n, createdAt: 0n, bump: 0, vaultBump: 0, lpBump: 0,
    } as MarketState["market"],
    feed: { baseMint: key, label: [], price, conf: 0n, ema: price, publishTs: BigInt(publishSec), sources: 2, testFeed: false, bump: 0 } as unknown as MarketState["feed"],
  };
}

/** Practice markets for every venue perp a strategy is running on (or holds a position in), priced every 2 s. */
export class VenueMarkets {
  private prices = new Map<string, { usd: number; at: number }>();
  private loading = new Map<Venue, Promise<void>>();
  private lastLoad = new Map<Venue, number>();

  constructor(private readonly store: Store, private readonly feed: VenueFeed = venueFeed) {}

  wanted(): string[] {
    const out = new Set<string>();
    for (const s of this.store.d.strategies) {
      const m = String((s.spec as { market?: string }).market ?? "");
      if (isVenueMarket(m) && (s.status === "running" || (s.status === "paused" && s.position))) out.add(m);
    }
    return [...out];
  }

  async add(base: Map<string, MarketState>, nowMs = Date.now()): Promise<Map<string, MarketState>> {
    const want = this.wanted();
    if (!want.length) return base;
    const venues = new Set(want.map((m) => parseVenueMarket(m)!.venue));
    for (const v of venues) {
      if (nowMs - (this.lastLoad.get(v) ?? 0) < PRICE_MS || this.loading.has(v)) continue;
      this.lastLoad.set(v, nowMs);
      const p = this.feed
        .prices(v)
        .then((m) => { for (const [coin, usd] of m) this.prices.set(`${v}:${coin}`, { usd, at: nowMs }); })
        .catch(() => undefined) // a missed refresh only delays entries (stale prices are refused)
        .finally(() => this.loading.delete(v));
      this.loading.set(v, p);
    }
    // first price for a new market: wait a moment (never long; the engine's loop runs every second)
    const waiting = [...venues].filter((v) => this.loading.has(v) && want.some((m) => m.startsWith(`${v}:`) && !this.prices.has(m)));
    if (waiting.length) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([Promise.all(waiting.map((v) => this.loading.get(v))), new Promise<void>((r) => { timer = setTimeout(r, 250); })]);
      clearTimeout(timer);
    }
    const out = new Map(base);
    for (const m of want) {
      const p = this.prices.get(m);
      const pv = parseVenueMarket(m)!;
      const lev = (await this.feed.list(pv.venue).catch(() => null))?.get(pv.coin)?.maxLeverage;
      const st = p ? venueMarketState(m, p.usd, Math.floor(p.at / 1000), lev) : null;
      if (st) out.set(m, st);
    }
    return out;
  }
}
