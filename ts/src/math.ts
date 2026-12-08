// The program's money math (programs/arqen-maker/src/math.rs), mirrored exactly in bigint so the
// app can quote a trade before signing and the keeper can find liquidations without guessing.
// Keep in step with the Rust; src/math.test.ts checks the same cases.

export const PRICE_SCALE = 10n ** 12n;
export const BPS = 10_000n;
export const LONG = 0;
export const SHORT = 1;
export const MAX_ORACLE_AGE_SECS = 30n;
export const MAX_CONF_BPS = 200n;
export const MAX_EMA_DEVIATION_BPS = 1_500n;
export const MAX_ENTRY_GAP_COST_BPS = 1_000n;
export const MAX_SKEW_SHARE_BPS = 5_000n;
export const STALE_EXIT_SECS = 3_600n;
export const LIQUIDATION_FEE_BPS = 100n;
export const MIN_COLLATERAL = 1_000_000n;
export const EMA_WINDOW_SECS = 120n;

const min = (a: bigint, b: bigint) => (a < b ? a : b);
const max = (a: bigint, b: bigint) => (a > b ? a : b);
const clamp = (v: bigint, lo: bigint, hi: bigint) => max(lo, min(v, hi));
const abs = (v: bigint) => (v < 0n ? -v : v);

export const valueAt = (size: bigint, price: bigint) => (size * price) / PRICE_SCALE;
export const sizeFor = (notional: bigint, price: bigint) => (notional * PRICE_SCALE) / price;
export const bpsOf = (amount: bigint, bps: bigint) => (amount * bps) / BPS;

export function rawPnl(side: number, size: bigint, notional: bigint, price: bigint): bigint {
  const v = valueAt(size, price);
  return side === LONG ? v - notional : notional - v;
}

export function borrowFee(notional: bigint, bpsPerHour: bigint, elapsed: bigint): bigint {
  return (notional * bpsPerHour * max(elapsed, 0n)) / (3_600n * BPS);
}

export interface PositionLike {
  side: number;
  size: bigint;
  notional: bigint;
  collateral: bigint;
  maxProfit: bigint;
  openedAt: bigint;
  borrowBpsPerHour: number;
}

export function positionPnl(p: PositionLike, price: bigint, now: bigint): bigint {
  const raw = rawPnl(p.side, p.size, p.notional, price);
  const fee = borrowFee(p.notional, BigInt(p.borrowBpsPerHour), now - p.openedAt);
  return clamp(raw - fee, -p.collateral, p.maxProfit);
}

export const closePnl = (live: bigint, ema: bigint) => (live <= 0n ? live : min(live, max(ema, 0n)));
export const emergencyPnl = (live: bigint, ema: bigint) => min(min(live, ema), 0n);

/** Liquidatable only when BOTH prices put equity at/below maintenance; settles at the live price. */
export function liquidationPnl(live: bigint, ema: bigint, collateral: bigint, notional: bigint, maintenanceBps: number): bigint | null {
  const maint = (notional * BigInt(maintenanceBps)) / BPS;
  return collateral + live <= maint && collateral + ema <= maint ? live : null;
}

export const entryPrice = (side: number, live: bigint, ema: bigint) => (side === LONG ? max(live, ema) : min(live, ema));

/** Highest leverage (bps) the entry-gap rule allows right now, capped by the market's limit. */
export function maxLeverageNow(side: number, live: bigint, ema: bigint, marketMaxBps: bigint): bigint {
  const gap = abs(entryPrice(side, live, ema) - live);
  if (gap === 0n) return marketMaxBps;
  return min(marketMaxBps, (live * MAX_ENTRY_GAP_COST_BPS) / gap);
}

/** The price at which BOTH the live price and the 2-minute average would make the position
 *  liquidatable (ignoring the small borrow fee). */
export function liquidationPrice(p: { side: number; size: bigint; notional: bigint; collateral: bigint }, maintenanceBps: number): bigint {
  const maint = (p.notional * BigInt(maintenanceBps)) / BPS;
  if (p.size === 0n) return 0n;
  if (p.side === LONG) return max(((p.notional + maint - p.collateral) * PRICE_SCALE) / p.size, 0n);
  return ((p.collateral + p.notional - maint) * PRICE_SCALE) / p.size;
}

export interface MarketLike {
  maxLeverageBps: number;
  maintenanceBps: number;
  maxOiBps: number;
  maxPositionBps: number;
  maxProfitBps: number;
  tradingFeeBps: number;
  borrowBpsPerHour: number;
  riskMaxLeverageBps: number;
  riskMaxOiBps: number;
  paused: boolean;
  lpLiquidity: bigint;
  collateralHeld: bigint;
  reserved: bigint;
  protocolFees: bigint;
  longNotional: bigint;
  shortNotional: bigint;
  longSize: bigint;
  shortSize: bigint;
  openPositions: number;
}

export interface FeedLike {
  price: bigint;
  conf: bigint;
  ema: bigint;
  publishTs: bigint;
  sources: number;
  testFeed: boolean;
}

export function poolOpenPnl(m: MarketLike, price: bigint): bigint {
  const long = valueAt(m.longSize, price) - m.longNotional;
  const short = m.shortNotional - valueAt(m.shortSize, price);
  return clamp(long + short, -m.collateralHeld, m.reserved);
}

export function poolNav(m: MarketLike, price: bigint): bigint {
  if (m.openPositions === 0) return m.lpLiquidity;
  return max(m.lpLiquidity - poolOpenPnl(m, price), 0n);
}

export const freeLiquidity = (m: MarketLike) => max(m.lpLiquidity - m.reserved, 0n);

export function nextEma(ema: bigint, price: bigint, dt: bigint): bigint {
  if (ema === 0n) return price;
  const w = min((max(dt, 0n) * BPS) / EMA_WINDOW_SECS, BPS);
  const e = ema + ((price - ema) * w) / BPS;
  return max(e, 1n);
}

export type QuoteProblem =
  | "paused"
  | "stale"
  | "uncertain"
  | "unstable"
  | "leverage"
  | "collateral"
  | "size"
  | "open_interest"
  | "skew"
  | "liquidity";

export interface OpenQuote {
  ok: boolean;
  problem?: QuoteProblem;
  /** Plain-language reason, safe to show a trader. */
  message?: string;
  entry: bigint;
  notional: bigint;
  fee: bigint;
  maxProfit: bigint;
  liquidationPrice: bigint;
  borrowBpsPerHour: number;
  maxLeverageBps: bigint;
}

const PROBLEM_TEXT: Record<QuoteProblem, string> = {
  paused: "This market is paused for new positions. You can still close.",
  stale: "Waiting for a fresh price. Try again in a few seconds.",
  uncertain: "Venues disagree on the price right now. Try again in a moment.",
  unstable: "Price is moving fast. Lower your leverage or wait for it to settle.",
  leverage: "Leverage is above what this market allows right now.",
  collateral: "Minimum collateral is $1.",
  size: "Too large for this pool. Try a smaller size.",
  open_interest: "This market is full right now. Try a smaller size.",
  skew: "Too many traders are on this side. The other side is open.",
  liquidity: "The pool can't cover this position's maximum payout. Try a smaller size.",
};

/** Exactly the checks open_position runs, so the app can say what's wrong before asking to sign. */
export function quoteOpen(m: MarketLike, f: FeedLike, side: number, collateral: bigint, leverageBps: bigint, now: bigint): OpenQuote {
  const marketMax = BigInt(m.riskMaxLeverageBps > 0 ? Math.min(m.riskMaxLeverageBps, m.maxLeverageBps) : m.maxLeverageBps);
  const notional = bpsOf(collateral, leverageBps);
  const entry = f.price > 0n ? entryPrice(side, f.price, f.ema) : 0n;
  const size = entry > 0n ? sizeFor(notional, entry) : 0n;
  const base: OpenQuote = {
    ok: false,
    entry,
    notional,
    fee: bpsOf(notional, BigInt(m.tradingFeeBps)),
    maxProfit: bpsOf(collateral, BigInt(m.maxProfitBps)),
    liquidationPrice: liquidationPrice({ side, size, notional, collateral }, m.maintenanceBps),
    borrowBpsPerHour: m.borrowBpsPerHour,
    maxLeverageBps: f.price > 0n ? maxLeverageNow(side, f.price, f.ema, marketMax) : 0n,
  };
  const fail = (problem: QuoteProblem): OpenQuote => ({ ...base, problem, message: PROBLEM_TEXT[problem] });
  if (m.paused) return fail("paused");
  if (collateral < MIN_COLLATERAL) return fail("collateral");
  if (f.price === 0n || f.ema === 0n || now - f.publishTs > MAX_ORACLE_AGE_SECS) return fail("stale");
  if (f.conf * BPS > f.price * MAX_CONF_BPS) return fail("uncertain");
  if (abs(f.price - f.ema) * BPS > f.ema * MAX_EMA_DEVIATION_BPS) return fail("unstable");
  if (leverageBps > marketMax) return fail("leverage");
  if (leverageBps > base.maxLeverageBps) return fail("unstable");
  const nav = min(poolNav(m, f.price), poolNav(m, f.ema));
  if (nav === 0n || notional * BPS > nav * BigInt(m.maxPositionBps)) return fail("size");
  const maxOi = BigInt(m.riskMaxOiBps > 0 ? Math.min(m.riskMaxOiBps, m.maxOiBps) : m.maxOiBps);
  if ((m.longNotional + m.shortNotional + notional) * BPS > nav * maxOi) return fail("open_interest");
  const skewLimit = (nav * maxOi * MAX_SKEW_SHARE_BPS) / (BPS * BPS);
  const l2 = side === LONG ? m.longNotional + notional : m.longNotional;
  const s2 = side === SHORT ? m.shortNotional + notional : m.shortNotional;
  const before = abs(m.longNotional - m.shortNotional);
  const after = abs(l2 - s2);
  if (after > before && after > skewLimit) return fail("skew");
  if (freeLiquidity(m) < base.maxProfit) return fail("liquidity");
  const heavy = side === LONG ? l2 > s2 : s2 > l2;
  let rate = m.borrowBpsPerHour;
  if (heavy && skewLimit > 0n && rate > 0) rate += Number((BigInt(rate) * min(after, skewLimit)) / skewLimit);
  return { ...base, ok: true, borrowBpsPerHour: rate };
}

/** USD (decimal string or number) → price × 10^12, exactly, without float rounding of strings. */
export function usdToScaled(x: string | number): bigint {
  let s = typeof x === "number" ? x.toPrecision(15) : x.trim();
  if (/e/i.test(s)) s = Number(s).toFixed(20);
  const m = /^(\d*)(?:\.(\d*))?$/.exec(s);
  if (!m) throw new Error(`bad price ${x}`);
  const int = m[1] || "0";
  const frac = ((m[2] ?? "") + "000000000000").slice(0, 12);
  return BigInt(int) * PRICE_SCALE + BigInt(frac);
}

export const scaledToUsd = (p: bigint) => Number(p) / 1e12;
