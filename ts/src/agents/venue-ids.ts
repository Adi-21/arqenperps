// Perps on other venues, practice only: a strategy's market can be "HL:BTC" (Hyperliquid) or "ASTER:ETH" (Aster).
// Any perp the venue lists works; the majors are featured. Prices and candles come from the venue's public API;
// trades use practice (test) USDC with the rules below. No dependencies here (spec.ts imports this file).
import { PRESETS } from "../arqen-markets";
import type { MarketParams } from "../sdk";

export type Venue = "HL" | "ASTER";
export const VENUE_NAMES: Record<Venue, string> = { HL: "Hyperliquid", ASTER: "Aster" };
export const VENUE_MAJORS = ["BTC", "ETH", "SOL", "HYPE", "XRP", "BNB", "DOGE", "SUI", "AVAX", "LINK"] as const;

const LOOSE = /^(HL|HYPERLIQUID|ASTER)[:/ -]([A-Za-z0-9]{1,24})(?:-?PERP|USDT)?$/i;
const STRICT = /^(HL|ASTER):([A-Z0-9]{1,24})$/;

/** "hl:btc", "Hyperliquid:BTC", "aster/ethusdt" → "HL:BTC", "HL:BTC", "ASTER:ETH"; anything else → null. */
export function normalizeVenueMarket(m: string): string | null {
  const x = LOOSE.exec(m.trim());
  if (!x) return null;
  const venue: Venue = x[1]!.toUpperCase().startsWith("H") ? "HL" : "ASTER";
  let coin = x[2]!.toUpperCase();
  if (venue === "ASTER" && coin.length > 4 && coin.endsWith("USDT")) coin = coin.slice(0, -4);
  return `${venue}:${coin}`;
}

export const isVenueMarket = (m: string): boolean => STRICT.test(m);

export function parseVenueMarket(m: string): { venue: Venue; coin: string } | null {
  const x = STRICT.exec(m);
  return x ? { venue: x[1] as Venue, coin: x[2]! } : null;
}

/** "BTC perp on Hyperliquid". */
export function venueLabel(m: string): string {
  const p = parseVenueMarket(m);
  return p ? `${p.coin} perp on ${VENUE_NAMES[p.venue]}` : m;
}

/**
 * Practice rules on venue markets: up to 5x (less if the venue allows less), 0.05% fee each way (a typical taker fee),
 * 2% maintenance margin, no funding or borrow (not simulated yet). Practice money only.
 */
export const VENUE_PARAMS: MarketParams = { ...PRESETS.bold, maintenanceBps: 200, tradingFeeBps: 5, borrowBpsPerHour: 0, maxProfitBps: 100_000 };
export const VENUE_MAX_LEVERAGE = VENUE_PARAMS.maxLeverageBps / 10_000;
