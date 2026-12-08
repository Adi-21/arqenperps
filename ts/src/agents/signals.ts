// Indicators and the agent's trading rules. Everything here is pure: the same functions run the
// backtest, practice mode and live trading, so what was tested is exactly what trades.
//
//   entrySignal()  on each candle close: should a new trade open, and which side?
//   exitCheck()    on every price tick: should the open trade close?
//   canEnter()     risk gates: daily loss limit and the cooldown after a losing trade.
//   barExit()      exitCheck() walked through one candle, worst case first (for candles without ticks).
//   decide()       all of the above for one closed candle.
import { TIMEFRAME_MS, type PerpStrategySpec } from "./spec";

/** One candle. `t` = open time in ms (UTC); prices in USD. */
export interface Bar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v?: number;
}

export type Side = "long" | "short";

// ---------- indicators (arrays aligned with the input; NaN until there is enough data) ----------

export function sma(values: readonly number[], n: number): number[] {
  const out = new Array<number>(values.length).fill(NaN);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i]!;
    if (i >= n) sum -= values[i - n]!;
    if (i >= n - 1) out[i] = sum / n;
  }
  return out;
}

/** Exponential average, seeded with the simple average of the first n values; weight 2/(n+1). */
export function ema(values: readonly number[], n: number): number[] {
  const out = new Array<number>(values.length).fill(NaN);
  if (values.length < n) return out;
  const k = 2 / (n + 1);
  let e = values.slice(0, n).reduce((a, b) => a + b, 0) / n;
  out[n - 1] = e;
  for (let i = n; i < values.length; i++) {
    e += (values[i]! - e) * k;
    out[i] = e;
  }
  return out;
}

/** Wilder's RSI: first averages are simple means of `period` changes, then (prev × (period−1) + now) / period. */
export function rsi(values: readonly number[], period: number): number[] {
  const out = new Array<number>(values.length).fill(NaN);
  if (values.length <= period) return out;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = values[i]! - values[i - 1]!;
    if (d > 0) gain += d;
    else loss -= d;
  }
  gain /= period;
  loss /= period;
  const val = () => (loss === 0 ? (gain === 0 ? 50 : 100) : 100 - 100 / (1 + gain / loss));
  out[period] = val();
  for (let i = period + 1; i < values.length; i++) {
    const d = values[i]! - values[i - 1]!;
    gain = (gain * (period - 1) + Math.max(d, 0)) / period;
    loss = (loss * (period - 1) + Math.max(-d, 0)) / period;
    out[i] = val();
  }
  return out;
}

/** Highest of the last n values, including the current one. */
export function highest(values: readonly number[], n: number): number[] {
  return values.map((_, i) => (i < n - 1 ? NaN : Math.max(...values.slice(i - n + 1, i + 1))));
}

export function lowest(values: readonly number[], n: number): number[] {
  return values.map((_, i) => (i < n - 1 ? NaN : Math.min(...values.slice(i - n + 1, i + 1))));
}

/** Percent change over n values: (now / n-ago − 1) × 100. */
export function pctChange(values: readonly number[], n: number): number[] {
  return values.map((v, i) => (i < n ? NaN : (v / values[i - n]! - 1) * 100));
}

// ---------- formatting for reasons ----------

const money = (p: number) => `$${p >= 1000 ? p.toLocaleString("en-US", { maximumFractionDigits: 2 }) : p >= 1 ? p.toFixed(p >= 100 ? 2 : 4) : p.toPrecision(4)}`;
const amount = (v: number) => `$${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const pct = (p: number) => `${Math.round(p * 100) / 100}%`;
const hhmm = (ms: number) => new Date(ms).toISOString().slice(11, 16);

// ---------- entries ----------

/** Candles the rules need to warm up (signal, trend filter). */
export function warmupBars(spec: PerpStrategySpec): number {
  const s = spec.signal;
  const need =
    s.type === "breakout" ? s.lookback + 1 : s.type === "ma_cross" ? s.slow + 1 : s.type === "rsi" ? s.period + 1 : s.type === "momentum" ? s.bars + 1 : 1;
  return Math.max(need, spec.trend_filter?.ma ?? 0);
}

/** Candles of history to load. Averages are computed over exactly this many recent candles, so backtest,
 *  practice and live get identical values whatever longer history they hold. */
export function historyNeeded(spec: PerpStrategySpec): number {
  return Math.min(4 * warmupBars(spec) + 20, 3_000);
}

const avg = (kind: "sma" | "ema", v: readonly number[], n: number) => (kind === "ema" ? ema(v, n) : sma(v, n));

/** Evaluate on a candle close. `closedBars` = finished candles, oldest first; only the last historyNeeded() are used. */
export function entrySignal(spec: PerpStrategySpec, closedBars: readonly Bar[]): { side: Side | null; reason: string } {
  const bars = closedBars.slice(-historyNeeded(spec));
  const need = warmupBars(spec);
  if (bars.length < need) return { side: null, reason: `Waiting for ${need} candles of history (have ${bars.length}).` };
  const n = bars.length;
  const last = bars[n - 1]!;
  const closes = bars.map((b) => b.c);
  const s = spec.signal;
  let side: Side | null = null;
  let why = "";

  if (s.type === "breakout") {
    const prev = bars.slice(n - 1 - s.lookback, n - 1);
    const hi = Math.max(...prev.map((b) => b.h));
    const lo = Math.min(...prev.map((b) => b.l));
    if (last.c > hi) [side, why] = ["long", `closed at ${money(last.c)}, above the ${s.lookback}-candle high of ${money(hi)}`];
    else if (last.c < lo) [side, why] = ["short", `closed at ${money(last.c)}, below the ${s.lookback}-candle low of ${money(lo)}`];
    else why = `${money(last.c)} is inside the ${s.lookback}-candle range ${money(lo)}–${money(hi)}`;
  } else if (s.type === "ma_cross") {
    const f = avg(s.kind, closes, s.fast);
    const sl = avg(s.kind, closes, s.slow);
    const [f0, f1, s0, s1] = [f[n - 2]!, f[n - 1]!, sl[n - 2]!, sl[n - 1]!];
    if (f0 <= s0 && f1 > s1) [side, why] = ["long", `the ${s.fast}-candle average crossed above the ${s.slow}-candle average`];
    else if (f0 >= s0 && f1 < s1) [side, why] = ["short", `the ${s.fast}-candle average crossed below the ${s.slow}-candle average`];
    else why = `no crossing of the ${s.fast}- and ${s.slow}-candle averages`;
  } else if (s.type === "rsi") {
    const r = rsi(closes, s.period)[n - 1]!;
    if (r <= s.below) [side, why] = ["long", `RSI ${r.toFixed(1)} is at or below ${s.below}`];
    else if (r >= s.above) [side, why] = ["short", `RSI ${r.toFixed(1)} is at or above ${s.above}`];
    else why = `RSI ${r.toFixed(1)} is between ${s.below} and ${s.above}`;
  } else if (s.type === "momentum") {
    const ch = pctChange(closes, s.bars)[n - 1]!;
    if (ch >= s.min_move_pct) [side, why] = ["long", `price rose ${pct(ch)} over ${s.bars} candles`];
    else if (ch <= -s.min_move_pct) [side, why] = ["short", `price fell ${pct(-ch)} over ${s.bars} candles`];
    else why = `price moved ${pct(ch)} over ${s.bars} candles, less than ${pct(s.min_move_pct)}`;
  } else {
    const k = Math.floor(last.t / TIMEFRAME_MS[spec.timeframe]);
    if (k % s.bars === 0) [side, why] = [spec.direction === "short" ? "short" : "long", `scheduled entry (every ${s.bars} candles)`];
    else why = `next scheduled entry in ${s.bars - (k % s.bars)} candles`;
  }

  if (!side) return { side: null, reason: `No entry: ${why}.` };
  if (spec.direction !== "both" && side !== spec.direction)
    return { side: null, reason: `No entry: ${why}, but this strategy only goes ${spec.direction}.` };
  if (spec.trend_filter) {
    const { ma, kind } = spec.trend_filter;
    const m = avg(kind, closes, ma)[n - 1]!;
    if (side === "long" && !(last.c > m)) return { side: null, reason: `No entry: ${why}, but price is not above its ${ma}-candle average (${money(m)}).` };
    if (side === "short" && !(last.c < m)) return { side: null, reason: `No entry: ${why}, but price is not below its ${ma}-candle average (${money(m)}).` };
  }
  return { side, reason: `Open ${side}: ${why}.` };
}

// ---------- exits ----------

export interface PositionState {
  side: Side;
  entryPrice: number;
  /** ms */
  openedAt: number;
  /** Highest price since entry (longs' trailing stop). */
  peakPrice: number;
  /** Lowest price since entry (shorts' trailing stop). */
  troughPrice: number;
}

export type ExitKind = "stop_loss" | "trailing_stop" | "take_profit" | "max_hold";

export interface ExitCheck {
  close: boolean;
  reason: string;
  kind?: ExitKind;
  /** The trigger price that was crossed (stops and take-profit). */
  level?: number;
}

/** Evaluate on every price tick. Order: stop-loss, trailing stop, take-profit, max hold. */
export function exitCheck(spec: PerpStrategySpec, pos: PositionState, price: number, nowMs: number): ExitCheck {
  const long = pos.side === "long";
  const x = spec.exits;
  const stop = pos.entryPrice * (long ? 1 - x.stop_loss_pct / 100 : 1 + x.stop_loss_pct / 100);
  if (long ? price <= stop : price >= stop)
    return { close: true, kind: "stop_loss", level: stop, reason: `Stop-loss: price ${money(price)} moved ${pct(x.stop_loss_pct)} against the entry ${money(pos.entryPrice)}.` };
  if (x.trailing_stop_pct !== undefined) {
    const best = long ? Math.max(pos.peakPrice, price) : Math.min(pos.troughPrice, price);
    const trail = best * (long ? 1 - x.trailing_stop_pct / 100 : 1 + x.trailing_stop_pct / 100);
    if (long ? price <= trail : price >= trail)
      return { close: true, kind: "trailing_stop", level: trail, reason: `Trailing stop: price ${money(price)} gave back ${pct(x.trailing_stop_pct)} from its best ${money(best)}.` };
  }
  if (x.take_profit_pct !== undefined) {
    const tp = pos.entryPrice * (long ? 1 + x.take_profit_pct / 100 : 1 - x.take_profit_pct / 100);
    if (long ? price >= tp : price <= tp)
      return { close: true, kind: "take_profit", level: tp, reason: `Take-profit: price ${money(price)} moved ${pct(x.take_profit_pct)} in favour of the entry ${money(pos.entryPrice)}.` };
  }
  if (x.max_hold_minutes !== undefined && nowMs - pos.openedAt >= x.max_hold_minutes * 60_000)
    return { close: true, kind: "max_hold", reason: `Max hold: open for ${x.max_hold_minutes} minutes.` };
  return { close: false, reason: "Hold." };
}

/** The prices a candle passes through, worst case for the position first: open, the adverse extreme,
 *  the favourable extreme, close. So if a stop and a take-profit both fall inside one candle, the stop wins. */
export function barTicks(side: Side, bar: Bar, barMs: number): { price: number; t: number }[] {
  const [bad, good] = side === "long" ? [bar.l, bar.h] : [bar.h, bar.l];
  return [
    { price: bar.o, t: bar.t },
    { price: bad, t: bar.t },
    { price: good, t: bar.t },
    { price: bar.c, t: bar.t + barMs },
  ];
}

/** Track the best prices seen since entry. */
export function advance(pos: PositionState, price: number): PositionState {
  return { ...pos, peakPrice: Math.max(pos.peakPrice, price), troughPrice: Math.min(pos.troughPrice, price) };
}

export interface BarExit extends ExitCheck {
  /** Where it fills: the trigger level, or the open if the candle opened past it. */
  price?: number;
  at?: number;
  /** Position state after the candle (best prices updated). */
  pos: PositionState;
}

/** exitCheck() over one finished candle, worst case first. */
export function barExit(spec: PerpStrategySpec, pos: PositionState, bar: Bar): BarExit {
  const barMs = TIMEFRAME_MS[spec.timeframe];
  let p = pos;
  const ticks = barTicks(pos.side, bar, barMs);
  for (let i = 0; i < ticks.length; i++) {
    const tick = ticks[i]!;
    const ex = exitCheck(spec, p, tick.price, tick.t);
    if (ex.close) return { ...ex, price: i === 0 || ex.level === undefined ? tick.price : ex.level, at: tick.t, pos: p };
    p = advance(p, tick.price);
  }
  return { close: false, reason: "Hold.", pos: p };
}

// ---------- risk gates ----------

export interface RiskState {
  /** Realised profit/loss so far in the UTC day of `nowMs`, after fees. */
  dayPnlUsd: number;
  /** When the last losing trade closed (ms), if any. */
  lastLossAt: number | null;
}

export const utcDay = (ms: number) => Math.floor(ms / 86_400_000);

export function canEnter(spec: PerpStrategySpec, risk: RiskState, nowMs: number): { ok: boolean; reason: string } {
  const limit = spec.risk.daily_loss_limit_usd;
  if (risk.dayPnlUsd <= -limit)
    return { ok: false, reason: `Daily loss limit reached: lost ${amount(-risk.dayPnlUsd)} today (limit ${amount(limit)}). New trades resume at 00:00 UTC.` };
  const cd = spec.risk.cooldown_minutes * 60_000;
  if (cd > 0 && risk.lastLossAt !== null && nowMs < risk.lastLossAt + cd)
    return { ok: false, reason: `Cooling down after a loss until ${hhmm(risk.lastLossAt + cd)} UTC.` };
  return { ok: true, reason: "OK" };
}

// ---------- one closed candle ----------

export type Action = "open_long" | "open_short" | "close" | "hold";

export interface Decision {
  action: Action;
  reason: string;
  /** For close: where it fills (see barExit). Opens fill at the next candle's open. */
  price?: number;
  kind?: ExitKind;
}

/** What to do after the last candle in `bars` closed. With an open position only exits are checked
 *  (one trade per market); when flat, the risk gates and then the entry signal. */
export function decide(spec: PerpStrategySpec, bars: readonly Bar[], position: PositionState | null, risk?: RiskState): Decision {
  const last = bars[bars.length - 1];
  if (!last) return { action: "hold", reason: "No candles yet." };
  if (position) {
    const ex = barExit(spec, position, last);
    return ex.close ? { action: "close", reason: ex.reason, price: ex.price, kind: ex.kind } : { action: "hold", reason: "Holding: no exit rule triggered." };
  }
  if (risk) {
    const gate = canEnter(spec, risk, last.t + TIMEFRAME_MS[spec.timeframe]);
    if (!gate.ok) return { action: "hold", reason: gate.reason };
  }
  const sig = entrySignal(spec, bars);
  return sig.side ? { action: sig.side === "long" ? "open_long" : "open_short", reason: sig.reason } : { action: "hold", reason: sig.reason };
}
