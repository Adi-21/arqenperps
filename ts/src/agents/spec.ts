// The perps strategy spec: the ONLY thing the agent engine reads. An AI (or a person) writes it,
// this schema checks it, describeSpec() turns it into plain English for the owner to approve, and
// the same spec then drives the backtest, practice mode and live trading on Arqen Maker markets.
import { z } from "zod";
import { PRESETS, TOKENS } from "../arqen-markets";
import type { MarketParams } from "../sdk";
import { isVenueMarket, normalizeVenueMarket, VENUE_PARAMS, venueLabel } from "./venue-ids";

/** Every token Arqen lists (src/arqen-markets.ts TOKENS). Majors trade up to 5x, the rest up to 3x. */
export const MARKETS = ["BTC", "ETH", "SOL", "BONK", "WIF", "JUP", "PENGU", "FARTCOIN"] as const;
for (const m of MARKETS) if (!TOKENS.some((t) => t.symbol === m)) throw new Error(`${m} is not in TOKENS`);
export const marketSymbols = (): readonly Market[] => MARKETS;

export const Market = z.enum(MARKETS, { errorMap: () => ({ message: `Market must be one of ${MARKETS.join(", ")}.` }) });
export type Market = z.infer<typeof Market>;

/** A Solana token address (base58 mint). */
export const MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
export const isArqenMarket = (m: string): m is Market => (MARKETS as readonly string[]).includes(m);
/** What a strategy trades: an Arqen perps market (BTC, ETH, SOL, …) or any Solana token by its address (any DEX or
 *  launchpad). Tokens backtest and practice on their own pool's prices; real money only on Arqen markets. An address
 *  of a token Arqen lists becomes its market symbol. */
export const MarketOrToken = z
  .string({ required_error: "Market is required.", invalid_type_error: "Market must be text." })
  .trim()
  .transform((m) => (isArqenMarket(m.toUpperCase()) ? m.toUpperCase() : (normalizeVenueMarket(m) ?? TOKENS.find((t) => t.mint === m && isArqenMarket(t.symbol))?.symbol ?? m)))
  .refine((m) => isArqenMarket(m) || isVenueMarket(m) || MINT_RE.test(m), { message: `Market must be one of ${MARKETS.join(", ")}, a Solana token address, or a Hyperliquid / Aster perp like HL:BTC or ASTER:ETH.` });

/** Rules used for a token that is not an Arqen market (backtest and practice only): up to 3x, 0.1% fee each way. */
export const TOKEN_PARAMS: MarketParams = { ...PRESETS.standard, maxProfitBps: 100_000 };
export const paramsFor = (m: string): MarketParams => (isArqenMarket(m) ? MARKET_PARAMS[m] : isVenueMarket(m) ? VENUE_PARAMS : TOKEN_PARAMS);

export const Timeframe = z.enum(["1m", "5m", "15m", "1h"], { errorMap: () => ({ message: "Timeframe must be 1m, 5m, 15m or 1h." }) });
export type Timeframe = z.infer<typeof Timeframe>;

export const Direction = z.enum(["long", "short", "both"], { errorMap: () => ({ message: "Direction must be long, short or both." }) });
export type Direction = z.infer<typeof Direction>;

export const TIMEFRAME_MS: Record<Timeframe, number> = { "1m": 60_000, "5m": 300_000, "15m": 900_000, "1h": 3_600_000 };

/** Settings of each market = its token's launch preset (BTC, ETH, SOL "bold" = up to 5x; the rest "standard" = up to 3x). */
export const MARKET_PARAMS: Record<Market, MarketParams> = Object.fromEntries(
  MARKETS.map((s) => [s, PRESETS[TOKENS.find((t) => t.symbol === s)!.preset]]),
) as Record<Market, MarketParams>;

/** A number with plain-English range errors. */
const num = (label: string, min: number, max: number, unit = "") =>
  z
    .number({ invalid_type_error: `${label} must be a number.`, required_error: `${label} is required.` })
    .refine(Number.isFinite, `${label} must be a number.`)
    .refine((v) => v >= min && v <= max, `${label} must be between ${min}${unit} and ${max}${unit}.`);
const int = (label: string, min: number, max: number, unit = "") =>
  num(label, min, max, unit).refine(Number.isInteger, `${label} must be a whole number.`);

/** Settings of the market read when it decides trades (the outlook signal and the outlook filter). */
const OutlookFields = (edge: number) => ({
  horizon: int("Read horizon", 1, 48, " candles").default(4),
  min_edge_pct: num("Read edge", 51, 95, "%").default(edge),
  min_samples: int("Read samples", 5, 500).default(20),
  sample_bars: int("Read history", 100, 2_000, " candles").default(500),
});

const MaKind = z.enum(["sma", "ema"], { errorMap: () => ({ message: "Average type must be sma or ema." }) });

export const Signal = z.discriminatedUnion(
  "type",
  [
    /** Long when a candle closes above the highest high of the previous `lookback` candles; short below the lowest low. */
    z.object({ type: z.literal("breakout"), lookback: int("Breakout lookback", 2, 500, " candles").default(20) }).strict(),
    /** Long when the fast average crosses above the slow one; short when it crosses below. */
    z.object({ type: z.literal("ma_cross"), fast: int("Fast average", 2, 200, " candles"), slow: int("Slow average", 3, 500, " candles"), kind: MaKind.default("ema") }).strict(),
    /** Long when RSI is at or below `below`; short when at or above `above`. */
    z.object({ type: z.literal("rsi"), period: int("RSI period", 2, 100, " candles").default(14), below: num("RSI buy level", 1, 99).default(30), above: num("RSI sell level", 1, 99).default(70) }).strict(),
    /** Long when price rose at least `min_move_pct` over the last `bars` candles; short when it fell that much. */
    z.object({ type: z.literal("momentum"), bars: int("Momentum window", 1, 500, " candles"), min_move_pct: num("Momentum move", 0.01, 100, "%") }).strict(),
    /** Opens on a fixed clock: every `bars` candles (counted from 00:00 UTC, 1 Jan 1970). */
    z.object({ type: z.literal("every"), bars: int("Repeat interval", 1, 10_000, " candles") }).strict(),
    /** The market read: long when at least `min_edge_pct`% of similar past setups (trend, RSI zone, momentum) rose
     *  `horizon` candles later, seen at least `min_samples` times in the last `sample_bars` candles; short when they fell. */
    z.object({ type: z.literal("outlook"), ...OutlookFields(58) }).strict(),
  ],
  { errorMap: (issue, ctx) => (issue.code === "invalid_union_discriminator" ? { message: "Signal type must be breakout, ma_cross, rsi, momentum, every or outlook." } : { message: ctx.defaultError }) },
);
export type Signal = z.infer<typeof Signal>;

export const PerpStrategySpecObject = z
  .object({
    version: z.literal(1).default(1),
    name: z.string({ required_error: "Give the strategy a name." }).trim().min(1, "Give the strategy a name.").max(60, "Name can be at most 60 characters."),
    market: MarketOrToken,
    timeframe: Timeframe.default("15m"),
    direction: Direction.default("long"),
    signal: Signal,
    /** Longs only while the close is above this average; shorts only while below. */
    trend_filter: z.object({ ma: int("Trend average", 2, 500, " candles"), kind: MaKind.default("sma") }).strict().optional(),
    /** Only enters when the market read agrees with the signal's side (any signal type). */
    outlook_filter: z.object(OutlookFields(55)).strict().optional(),
    /** Only opens new trades in these UTC hours: [from_utc, to_utc); from > to wraps past midnight. */
    entry_hours: z.object({ from_utc: int("Start hour", 0, 23), to_utc: int("End hour", 1, 24) }).strict().optional(),
    /** Skips new trades while candles move more than in 80% of the last 200 (a wild market). */
    skip_wild: z.boolean({ invalid_type_error: "Skip wild markets must be true or false." }).optional(),
    entry: z
      .object({
        collateral_usd: num("Collateral", 1, 1_000_000, " USDC"),
        leverage: num("Leverage", 1, 5, "x").refine((v) => Math.abs(Math.round(v * 100) - v * 100) < 1e-9, "Leverage can have at most 2 decimals."),
        max_slippage_bps: int("Max slippage", 1, 1_000, " bps").default(20),
      })
      .strict(),
    exits: z
      .object({
        /** Price move against the trade, in percent of the entry price. Required. */
        stop_loss_pct: num("Stop-loss", 0.1, 90, "%"),
        /** Price move in favour of the trade that closes it, in percent. Closes the whole position. */
        take_profit_pct: num("Take-profit", 0.1, 1_000, "%").optional(),
        /** Closes when price gives back this much from its best level since entry. */
        trailing_stop_pct: num("Trailing stop", 0.1, 90, "%").optional(),
        max_hold_minutes: int("Max hold", 1, 43_200, " minutes").optional(),
        /** Once the price has moved this much in the trade's favour, the stop moves to the entry price… */
        breakeven_after_pct: num("Break-even trigger", 0.1, 50, "%").optional(),
        /** …plus this much profit locked in (0 = exactly the entry price). */
        breakeven_lock_pct: num("Locked profit", 0, 20, "%").optional(),
      })
      .strict(),
    risk: z
      .object({
        capital_usd: num("Capital", 1, 10_000_000, " USDC"),
        max_open_positions: z.literal(1, { errorMap: () => ({ message: "Only one open trade per market is allowed." }) }).default(1),
        daily_loss_limit_usd: num("Daily loss limit", 1, 10_000_000, " USDC"),
        cooldown_minutes: int("Cooldown", 0, 10_080, " minutes").default(0),
        /** After this many losing trades in a row, rest before the next one… */
        rest_after_losses: int("Losses before a rest", 1, 10).optional(),
        /** …for this long (default 60 minutes). */
        rest_minutes: int("Rest", 5, 1_440, " minutes").optional(),
      })
      .strict(),
  })
  .strict();

/** How far (in % of the entry price) the price can move against a position before it can be liquidated:
 *  equity = collateral × (1 − leverage × move) hits maintenance × notional at move = 1/leverage − maintenance. */
export const liquidationDistancePct = (leverage: number, params: MarketParams) =>
  Math.round((1 / leverage - params.maintenanceBps / 10_000) * 100 * 1e6) / 1e6;

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Cross-field rules, shared by the schema and by checks against a market's live settings. */
export function specProblems(s: z.infer<typeof PerpStrategySpecObject>, params: MarketParams = paramsFor(s.market)): { path: (string | number)[]; message: string }[] {
  const out: { path: (string | number)[]; message: string }[] = [];
  const maxLev = params.maxLeverageBps / 10_000;
  if (s.entry.leverage > maxLev) out.push({ path: ["entry", "leverage"], message: `${isArqenMarket(s.market) ? s.market : isVenueMarket(s.market) ? `Practice on the ${venueLabel(s.market)}` : "This token"} allows at most ${maxLev}x leverage.` });
  if (s.entry.collateral_usd > s.risk.capital_usd)
    out.push({ path: ["entry", "collateral_usd"], message: `Collateral per trade ($${s.entry.collateral_usd}) is more than your capital ($${s.risk.capital_usd}).` });
  const liq = liquidationDistancePct(s.entry.leverage, params);
  if (s.exits.stop_loss_pct >= liq)
    out.push({
      path: ["exits", "stop_loss_pct"],
      message: `At ${s.entry.leverage}x the position is liquidated after a ${round2(liq)}% move, so a ${s.exits.stop_loss_pct}% stop-loss would never act. Use a stop-loss below ${round2(liq)}% or lower the leverage.`,
    });
  if (s.signal.type === "ma_cross" && s.signal.fast >= s.signal.slow)
    out.push({ path: ["signal", "fast"], message: "The fast average must be shorter than the slow one." });
  if (s.signal.type === "rsi" && s.signal.below >= s.signal.above)
    out.push({ path: ["signal", "below"], message: "The RSI buy level must be below the RSI sell level." });
  if (s.exits.breakeven_lock_pct !== undefined && s.exits.breakeven_after_pct === undefined)
    out.push({ path: ["exits", "breakeven_lock_pct"], message: "Locked profit needs a break-even trigger." });
  if (s.exits.breakeven_after_pct !== undefined && (s.exits.breakeven_lock_pct ?? 0) >= s.exits.breakeven_after_pct)
    out.push({ path: ["exits", "breakeven_lock_pct"], message: "The locked profit must be smaller than the move that triggers the break-even stop." });
  if (s.entry_hours && s.entry_hours.from_utc === s.entry_hours.to_utc % 24)
    out.push({ path: ["entry_hours"], message: "The start and end hour must be different." });
  if (s.risk.rest_minutes !== undefined && s.risk.rest_after_losses === undefined)
    out.push({ path: ["risk", "rest_minutes"], message: "A rest needs the number of losses that starts it." });
  if (s.signal.type === "every" && s.direction === "both")
    out.push({ path: ["direction"], message: "A repeating entry needs one direction: long or short." });
  return out;
}

export const PerpStrategySpec = PerpStrategySpecObject.superRefine((s, ctx) => {
  for (const p of specProblems(s)) ctx.addIssue({ code: "custom", path: p.path, message: p.message });
});
export type PerpStrategySpec = z.infer<typeof PerpStrategySpec>;
export type PerpStrategySpecInput = z.input<typeof PerpStrategySpec>;

const LABELS: Record<string, string> = {
  name: "Name",
  market: "Market",
  signal: "Signal",
  entry: "Entry settings",
  exits: "Exit settings",
  risk: "Risk settings",
  collateral_usd: "Collateral",
  leverage: "Leverage",
  stop_loss_pct: "Stop-loss",
  capital_usd: "Capital",
  daily_loss_limit_usd: "Daily loss limit",
  bars: "Candle count",
  fast: "Fast average",
  slow: "Slow average",
  min_move_pct: "Momentum move",
  ma: "Trend average",
  horizon: "Read horizon",
  min_edge_pct: "Read edge",
  min_samples: "Read samples",
  sample_bars: "Read history",
  outlook_filter: "Market read filter",
  breakeven_after_pct: "Break-even trigger",
  breakeven_lock_pct: "Locked profit",
  entry_hours: "Trading hours",
  from_utc: "Start hour",
  to_utc: "End hour",
  skip_wild: "Skip wild markets",
  rest_after_losses: "Losses before a rest",
  rest_minutes: "Rest",
};

/** Zod issues → plain sentences a trader can act on. */
export function specErrors(err: z.ZodError): string[] {
  return err.issues.map((i) => {
    const key = String([...i.path].reverse().find((p) => typeof p === "string") ?? "");
    const label = LABELS[key] ?? (key || "Strategy");
    if (i.code === "invalid_type" && i.received === "undefined") return `${label} is required.`;
    if (i.code === "unrecognized_keys") return `Unknown setting${i.keys.length > 1 ? "s" : ""}: ${i.keys.join(", ")}.`;
    if (i.code === "invalid_type") return `${label} has the wrong type.`;
    return i.message;
  });
}

export type ParseResult = { ok: true; spec: PerpStrategySpec } | { ok: false; errors: string[] };

/** Validate a spec; with `params`, also check it against a market's live settings (e.g. a lower max leverage). */
export function parseSpec(input: unknown, params?: MarketParams): ParseResult {
  const r = PerpStrategySpec.safeParse(input);
  if (!r.success) return { ok: false, errors: specErrors(r.error) };
  if (params) {
    const extra = specProblems(r.data, params);
    if (extra.length) return { ok: false, errors: extra.map((p) => p.message) };
  }
  return { ok: true, spec: r.data };
}
