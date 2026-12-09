// Changes to a running strategy ("tweaks"): extra rules laid on top of the saved rules, added and removed while the
// agent trades, no pause. The agent always trades the saved rules + the active tweaks (the "effective spec"); removing
// a tweak brings the saved rule back. Exit tweaks reach the open trade at the next price tick; entry tweaks apply from
// the next candle close. Every tweak maps onto normal spec fields, so the backtest, the plain-English rules and the
// spec checks (e.g. stop-loss inside the liquidation distance) cover tweaked strategies too.
//
// Safety: the owner (the Arqen app) applies any change at once. An AI tool applies a change that makes the strategy
// safer at once; a riskier change on a real-money strategy waits for the owner's tap (status "pending").
import { z } from "zod";
import type { PerpStrategySpec } from "./spec";

const num = (label: string, min: number, max: number, unit = "") =>
  z
    .number({ invalid_type_error: `${label} must be a number.`, required_error: `${label} is required.` })
    .refine(Number.isFinite, `${label} must be a number.`)
    .refine((v) => v >= min && v <= max, `${label} must be between ${min}${unit} and ${max}${unit}.`);
const int = (label: string, min: number, max: number, unit = "") => num(label, min, max, unit).refine(Number.isInteger, `${label} must be a whole number.`);

export const TweakInput = z.discriminatedUnion(
  "kind",
  [
    z.object({ kind: z.literal("breakeven"), after_pct: num("Break-even trigger", 0.1, 50, "%"), lock_pct: num("Locked profit", 0, 20, "%").default(0) }).strict(),
    z.object({ kind: z.literal("trailing"), pct: num("Trailing stop", 0.1, 90, "%") }).strict(),
    z.object({ kind: z.literal("stop"), pct: num("Stop-loss", 0.1, 90, "%") }).strict(),
    z.object({ kind: z.literal("take_profit"), pct: num("Take-profit", 0.1, 1_000, "%") }).strict(),
    z.object({ kind: z.literal("max_hold"), minutes: int("Max hold", 1, 43_200, " minutes") }).strict(),
    z.object({ kind: z.literal("close_by"), at: z.number({ invalid_type_error: "The stop time must be a time in milliseconds." }).int() }).strict(),
    z.object({ kind: z.literal("read_agrees"), min_edge_pct: num("Read edge", 51, 95, "%").default(55), horizon: int("Read horizon", 1, 48, " candles").default(4) }).strict(),
    z.object({ kind: z.literal("with_trend"), ma: int("Trend average", 2, 500, " candles").default(50) }).strict(),
    z.object({ kind: z.literal("direction"), side: z.enum(["long", "short", "both"], { errorMap: () => ({ message: "Direction must be long, short or both." }) }) }).strict(),
    z.object({ kind: z.literal("hours"), from_utc: int("Start hour", 0, 23), to_utc: int("End hour", 1, 24) }).strict(),
    z.object({ kind: z.literal("skip_wild") }).strict(),
    z.object({ kind: z.literal("rest"), losses: int("Losses before a rest", 1, 10), minutes: int("Rest", 5, 1_440, " minutes").default(60) }).strict(),
    z.object({ kind: z.literal("size"), collateral_usd: num("Size per trade", 1, 10_000_000, " USDC") }).strict(),
  ],
  {
    errorMap: (issue, ctx) =>
      issue.code === "invalid_union_discriminator"
        ? { message: "Change kind must be breakeven, trailing, stop, take_profit, max_hold, close_by, read_agrees, with_trend, direction, hours, skip_wild, rest or size." }
        : { message: ctx.defaultError },
  },
);
export type TweakInput = z.infer<typeof TweakInput>;
export type TweakKind = TweakInput["kind"];

export interface Tweak {
  id: string;
  kind: TweakKind;
  params: Record<string, number | string>;
  label: string;
  detail: string;
  addedAt: number;
  addedBy: string;
  status: "active" | "pending";
  effect: "now" | "next_entry";
  safer: boolean;
}

/** Kinds that act on the open trade (at the next price tick); the rest act from the next candle close. */
const NOW: ReadonlySet<TweakKind> = new Set(["breakeven", "trailing", "stop", "take_profit", "max_hold", "close_by"]);
export const effectOf = (k: TweakKind): Tweak["effect"] => (NOW.has(k) ? "now" : "next_entry");

const n = (v: number) => v.toLocaleString("en-US", { maximumFractionDigits: 2 });
const hh = (h: number) => `${String(h % 24).padStart(2, "0")}:00`;
const hhmm = (ms: number) => new Date(ms).toISOString().slice(11, 16);
function dur(min: number): string {
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}

export function paramsOf(t: TweakInput): Record<string, number | string> {
  const { kind: _k, ...p } = t;
  return p as Record<string, number | string>;
}

/** Chip text and one plain sentence. */
export function describeTweak(t: TweakInput): { label: string; detail: string } {
  switch (t.kind) {
    case "breakeven":
      return t.lock_pct > 0
        ? { label: `Lock +${n(t.lock_pct)}% after +${n(t.after_pct)}%`, detail: `Once the price moves ${n(t.after_pct)}% in the trade's favour, the stop moves to the entry price plus ${n(t.lock_pct)}%.` }
        : { label: `Break-even at +${n(t.after_pct)}%`, detail: `Once the price moves ${n(t.after_pct)}% in the trade's favour, the stop moves to the entry price, so the trade can only lose its fees.` };
    case "trailing":
      return { label: `Trailing stop ${n(t.pct)}%`, detail: `Closes the trade if the price gives back ${n(t.pct)}% from its best level since the trade opened.` };
    case "stop":
      return { label: `Stop-loss ${n(t.pct)}%`, detail: `Closes the trade if the price moves ${n(t.pct)}% against the entry.` };
    case "take_profit":
      return { label: `Take-profit ${n(t.pct)}%`, detail: `Closes the whole trade when the price moves ${n(t.pct)}% in its favour.` };
    case "max_hold":
      return { label: `Max hold ${dur(t.minutes)}`, detail: `Closes any trade still open after ${dur(t.minutes)}.` };
    case "close_by":
      return { label: `Stop at ${hhmm(t.at)} UTC`, detail: `At ${hhmm(t.at)} UTC on ${new Date(t.at).toISOString().slice(0, 10)}, closes the open trade and pauses the agent.` };
    case "read_agrees":
      return { label: `Market read agrees (${n(t.min_edge_pct)}%)`, detail: `Only opens a trade when at least ${n(t.min_edge_pct)}% of similar past setups moved the same way over the next ${t.horizon} candles.` };
    case "with_trend":
      return { label: `With the ${t.ma}-candle trend`, detail: `Only goes long while the price is above its ${t.ma}-candle average, and only short while it is below.` };
    case "direction":
      return t.side === "both"
        ? { label: "Longs and shorts", detail: "Opens longs and shorts." }
        : { label: t.side === "long" ? "Longs only" : "Shorts only", detail: `Only opens ${t.side}s.` };
    case "hours":
      return { label: `Trades ${hh(t.from_utc)}–${hh(t.to_utc)} UTC`, detail: `Only opens new trades between ${hh(t.from_utc)} and ${hh(t.to_utc)} UTC. Open trades keep their exits outside these hours.` };
    case "skip_wild":
      return { label: "Skip wild markets", detail: "Skips new trades while candles move more than in 80% of the last 200 candles." };
    case "rest":
      return { label: `Rest ${dur(t.minutes)} after ${t.losses} loss${t.losses === 1 ? "" : "es"}`, detail: `After ${t.losses} losing trade${t.losses === 1 ? "" : "s"} in a row, waits ${dur(t.minutes)} before the next trade.` };
    case "size":
      return { label: `$${n(t.collateral_usd)} per trade`, detail: `Puts up $${n(t.collateral_usd)} per trade (same leverage).` };
  }
}

/** The tweak as it was entered (for re-applying a stored tweak). */
export const inputOf = (t: Pick<Tweak, "kind" | "params">): TweakInput => ({ kind: t.kind, ...t.params }) as TweakInput;

/** Saved rules + active tweaks, as a raw spec (check it with parseSpec before trading on it). */
export function applyTweaks(base: PerpStrategySpec, tweaks: readonly Pick<Tweak, "kind" | "params" | "status">[]): Record<string, unknown> {
  const s = structuredClone(base) as PerpStrategySpec & Record<string, unknown>;
  for (const tw of tweaks) {
    if (tw.status !== "active") continue;
    const t = inputOf(tw);
    switch (t.kind) {
      case "breakeven":
        s.exits.breakeven_after_pct = t.after_pct;
        s.exits.breakeven_lock_pct = t.lock_pct;
        break;
      case "trailing":
        s.exits.trailing_stop_pct = t.pct;
        break;
      case "stop":
        s.exits.stop_loss_pct = t.pct;
        break;
      case "take_profit":
        s.exits.take_profit_pct = t.pct;
        break;
      case "max_hold":
        s.exits.max_hold_minutes = t.minutes;
        break;
      case "close_by":
        break; // the engine acts on it; not a trading rule
      case "read_agrees":
        s.outlook_filter = { horizon: t.horizon, min_edge_pct: t.min_edge_pct, min_samples: base.outlook_filter?.min_samples ?? 20, sample_bars: base.outlook_filter?.sample_bars ?? 500 };
        break;
      case "with_trend":
        s.trend_filter = { ma: t.ma, kind: base.trend_filter?.kind ?? "sma" };
        break;
      case "direction":
        s.direction = t.side;
        break;
      case "hours":
        s.entry_hours = { from_utc: t.from_utc, to_utc: t.to_utc };
        break;
      case "skip_wild":
        s.skip_wild = true;
        break;
      case "rest":
        s.risk.rest_after_losses = t.losses;
        s.risk.rest_minutes = t.minutes;
        break;
      case "size":
        s.entry.collateral_usd = t.collateral_usd;
        break;
    }
  }
  return s;
}

const hoursLen = (h?: { from_utc: number; to_utc: number }) => (h ? (h.to_utc - h.from_utc + 24) % 24 || 24 : 24);
const loose = (a: number | undefined, b: number | undefined, largerIsLooser = true) =>
  a !== undefined && (b === undefined || (largerIsLooser ? b > a + 1e-12 : b < a - 1e-12));

/** Does going from rules A to rules B take more risk anywhere? (Take-profit changes count as neither.) */
export function isRiskier(a: PerpStrategySpec, b: PerpStrategySpec, closeByRemoved = false): boolean {
  if (closeByRemoved) return true;
  if (b.exits.stop_loss_pct > a.exits.stop_loss_pct + 1e-12) return true;
  if (b.entry.collateral_usd > a.entry.collateral_usd + 1e-9) return true;
  if (b.entry.leverage > a.entry.leverage) return true;
  if (loose(a.exits.breakeven_after_pct, b.exits.breakeven_after_pct)) return true;
  if (loose(a.exits.breakeven_lock_pct, b.exits.breakeven_lock_pct, false) && b.exits.breakeven_after_pct !== undefined) return true;
  if (loose(a.exits.trailing_stop_pct, b.exits.trailing_stop_pct)) return true;
  if (loose(a.exits.max_hold_minutes, b.exits.max_hold_minutes)) return true;
  if (a.outlook_filter && (!b.outlook_filter || b.outlook_filter.min_edge_pct < a.outlook_filter.min_edge_pct)) return true;
  if (a.trend_filter && !b.trend_filter) return true;
  if (a.direction !== b.direction && !(a.direction === "both" && b.direction !== "both")) return true;
  if (hoursLen(b.entry_hours) > hoursLen(a.entry_hours)) return true;
  if (a.skip_wild && !b.skip_wild) return true;
  if (a.risk.rest_after_losses !== undefined) {
    if (b.risk.rest_after_losses === undefined || b.risk.rest_after_losses > a.risk.rest_after_losses) return true;
    if ((b.risk.rest_minutes ?? 60) < (a.risk.rest_minutes ?? 60)) return true;
  }
  return false;
}
