// The market read: what the candles say right now, in plain words, and how similar past setups played out.
// Pure (no network): the same function feeds the AI tool, the app's "Agent's read" card, the outlook signal and the
// outlook filter, so a backtest, practice and live trading all read the market the same way.
//
//   trend       21- and 55-candle exponential averages and where the price sits against them
//   momentum    RSI(14) zone and whether the MACD histogram (12/26/9) is rising or falling
//   volatility  ATR(14) as % of price vs its own recent range; Bollinger width squeeze
//   levels      nearest swing high above / swing low below the price (last 120 candles)
//   pattern     the last candle's shape (engulfing, hammer, shooting star, doji, inside, strong)
//   outlook     "setup" = trend × RSI zone × momentum (18 kinds). Over the last `sampleBars` candles, every time the
//               same setup appeared, did the price rise or fall `horizon` candles later? Only outcomes that were
//               already known at the newest candle count (no look-ahead). It is a base rate, not a promise.
import type { Bar } from "./signals";
import { ema, rsi } from "./indicators";

export type Tf = "1m" | "5m" | "15m" | "1h";
const TF_MIN: Record<Tf, number> = { "1m": 1, "5m": 5, "15m": 15, "1h": 60 };

/** Candles the averages need before their values stop depending on where the slice starts. */
export const READ_WARMUP = 240;
const LEVEL_BARS = 120;
const SWING = 3;
/** The read shows a lean only from this many similar setups up. */
export const READ_MIN_SAMPLES = 10;

export interface OutlookStats {
  /** "up|mid|rising" — the setup key of the newest candle. */
  key: string;
  setup: string;
  samples: number;
  /** % of similar setups where the price was higher `horizon` candles later. */
  upPct: number;
  /** % where it was lower. */
  downPct: number;
  /** Average move `horizon` candles later, in %. */
  avgMovePct: number;
  horizon: number;
  sampleBars: number;
}

export interface MarketRead {
  market: string;
  timeframe: Tf;
  at: number;
  price: number;
  trend: { dir: "up" | "down" | "sideways"; text: string };
  momentum: { rsi: number; dir: "rising" | "falling"; text: string };
  volatility: { atrPct: number; state: "quiet" | "normal" | "wild"; squeeze: boolean; text: string };
  levels: { support: number | null; resistance: number | null; supportPct: number | null; resistancePct: number | null; text: string };
  pattern: { name: string | null; side: "up" | "down" | null; text: string };
  outlook: { lean: "up" | "down" | "none"; upPct: number; downPct: number; samples: number; avgMovePct: number; horizon: number; text: string };
  range: { low: number; high: number; text: string };
  /** How often this read's lean was right over recent candles (same rules, only data known at the time). */
  track: { calls: number; right: number; rightPct: number; candles: number; text: string };
  setup: string;
  summary: string;
  candles: { t: number; o: number; h: number; l: number; c: number }[];
}

// ---------- features ----------

type Trend = "up" | "down" | "flat";
type Zone = "low" | "mid" | "high";

interface Features {
  close: number[];
  e21: number[];
  e55: number[];
  rsi: number[];
  hist: number[];
}

function features(bars: readonly Bar[]): Features {
  const close = bars.map((b) => b.c);
  const e12 = ema(close, 12);
  const e26 = ema(close, 26);
  const macd = close.map((_, i) => e12[i]! - e26[i]!);
  const first = macd.findIndex((v) => Number.isFinite(v));
  const sig = first < 0 ? [] : ema(macd.slice(first), 9);
  const hist = macd.map((m, i) => (first < 0 || i < first ? NaN : m - (sig[i - first] ?? NaN)));
  return { close, e21: ema(close, 21), e55: ema(close, 55), rsi: rsi(close, 14), hist };
}

const trendAt = (f: Features, i: number): Trend => {
  const [c, a, b] = [f.close[i]!, f.e21[i]!, f.e55[i]!];
  if (c > a && a > b) return "up";
  if (c < a && a < b) return "down";
  return "flat";
};
const zoneAt = (f: Features, i: number): Zone => (f.rsi[i]! < 40 ? "low" : f.rsi[i]! > 60 ? "high" : "mid");
const momAt = (f: Features, i: number): "rising" | "falling" => (f.hist[i]! >= f.hist[i - 1]! ? "rising" : "falling");
const ready = (f: Features, i: number) => i >= 1 && [f.e55[i], f.rsi[i], f.hist[i], f.hist[i - 1]].every((v) => Number.isFinite(v));
const keyAt = (f: Features, i: number) => `${trendAt(f, i)}|${zoneAt(f, i)}|${momAt(f, i)}`;

const ZONE_TEXT: Record<Zone, string> = { low: "RSI under 40", mid: "RSI 40–60", high: "RSI over 60" };
const TREND_TEXT: Record<Trend, string> = { up: "trend up", down: "trend down", flat: "no clear trend" };
export const setupText = (key: string) => {
  const [t, z, m] = key.split("|") as [Trend, Zone, string];
  return `${TREND_TEXT[t]}, ${ZONE_TEXT[z]}, momentum ${m}`;
};

/** Bars the outlook needs: its sample, the horizon, and the averages' warm-up. */
export const outlookBars = (horizon: number, sampleBars: number) => sampleBars + horizon + READ_WARMUP;

/** How the newest candle's setup played out before. Uses only `bars` (newest last); no look-ahead. */
export function outlookStats(bars: readonly Bar[], horizon: number, sampleBars: number): OutlookStats {
  const slice = bars.slice(-outlookBars(horizon, sampleBars));
  const f = features(slice);
  const n = slice.length;
  const last = n - 1;
  const empty = { samples: 0, upPct: 0, downPct: 0, avgMovePct: 0, horizon, sampleBars };
  if (n < 2 || !ready(f, last)) return { key: "", setup: "not enough candles yet", ...empty };
  const key = keyAt(f, last);
  let samples = 0;
  let ups = 0;
  let downs = 0;
  let sum = 0;
  // j's outcome is close[j + horizon]: known only when j + horizon <= last
  for (let j = Math.max(1, last - horizon - sampleBars + 1); j <= last - horizon; j++) {
    if (!ready(f, j) || keyAt(f, j) !== key) continue;
    const move = f.close[j + horizon]! / f.close[j]! - 1;
    samples++;
    if (move > 0) ups++;
    else if (move < 0) downs++;
    sum += move;
  }
  const pct = (k: number) => (samples ? Math.round((k / samples) * 1000) / 10 : 0);
  return { key, setup: setupText(key), samples, upPct: pct(ups), downPct: pct(downs), avgMovePct: samples ? Math.round((sum / samples) * 1e5) / 1e3 : 0, horizon, sampleBars };
}

// ---------- the full read ----------

function atrSeries(bars: readonly Bar[], n = 14): number[] {
  const out = new Array<number>(bars.length).fill(NaN);
  let a = NaN;
  for (let i = 1; i < bars.length; i++) {
    const b = bars[i]!;
    const tr = Math.max(b.h - b.l, Math.abs(b.h - bars[i - 1]!.c), Math.abs(b.l - bars[i - 1]!.c));
    if (i < n) a = Number.isNaN(a) ? tr : a + tr;
    else if (i === n) a = (a + tr) / n;
    else a = (a * (n - 1) + tr) / n;
    if (i >= n) out[i] = a;
  }
  return out;
}

/** Candles the volatility state looks at (ATR warm-up + its 200-candle comparison). */
export const VOL_BARS = 240;

/** How wild the market is now: the newest candle's ATR(14) as % of price, ranked against the last 200.
 *  Uses exactly the last VOL_BARS candles, so the backtest and live trading get the same answer. */
export function volatilityState(bars: readonly Bar[]): { state: "quiet" | "normal" | "wild"; atrPct: number; rank: number } | null {
  const w = bars.slice(-VOL_BARS);
  if (w.length < 40) return null;
  const atr = atrSeries(w);
  const pcts = atr.map((a, k) => (a / w[k]!.c) * 100).filter((x) => Number.isFinite(x));
  const atrPct = pcts.at(-1);
  if (atrPct === undefined) return null;
  const rank = pctRank(pcts.slice(-200), atrPct);
  return { state: rank < 0.3 ? "quiet" : rank > 0.8 ? "wild" : "normal", atrPct: Math.round(atrPct * 1000) / 1000, rank };
}

function bandWidth(close: readonly number[], i: number, n = 20): number {
  if (i < n - 1) return NaN;
  const w = close.slice(i - n + 1, i + 1);
  const m = w.reduce((x, y) => x + y, 0) / n;
  const sd = Math.sqrt(w.reduce((x, y) => x + (y - m) ** 2, 0) / n);
  return (4 * sd) / m;
}

const pctRank = (xs: number[], v: number) => (xs.length ? xs.filter((x) => x < v).length / xs.length : 0.5);

function levels(bars: readonly Bar[], price: number) {
  const w = bars.slice(-LEVEL_BARS);
  const highs: number[] = [];
  const lows: number[] = [];
  for (let i = SWING; i < w.length - SWING; i++) {
    const around = w.slice(i - SWING, i + SWING + 1);
    if (w[i]!.h >= Math.max(...around.map((b) => b.h))) highs.push(w[i]!.h);
    if (w[i]!.l <= Math.min(...around.map((b) => b.l))) lows.push(w[i]!.l);
  }
  const above = highs.filter((h) => h > price);
  const below = lows.filter((l) => l < price);
  const resistance = above.length ? Math.min(...above) : w.length ? (Math.max(...w.map((b) => b.h)) > price ? Math.max(...w.map((b) => b.h)) : null) : null;
  const support = below.length ? Math.max(...below) : w.length ? (Math.min(...w.map((b) => b.l)) < price ? Math.min(...w.map((b) => b.l)) : null) : null;
  return { support, resistance };
}

function pattern(bars: readonly Bar[], atr: number, trend: Trend): MarketRead["pattern"] {
  const cur = bars.at(-1)!;
  const prev = bars.at(-2);
  const body = Math.abs(cur.c - cur.o);
  const range = cur.h - cur.l || 1e-12;
  const upper = cur.h - Math.max(cur.o, cur.c);
  const lower = Math.min(cur.o, cur.c) - cur.l;
  const bull = cur.c > cur.o;
  if (prev) {
    const pBody = Math.abs(prev.c - prev.o);
    const pBull = prev.c > prev.o;
    if (bull && !pBull && pBody > 0 && cur.c >= Math.max(prev.o, prev.c) && cur.o <= Math.min(prev.o, prev.c) && body > pBody)
      return { name: "bullish engulfing", side: "up", text: "The last candle swallowed the red one before it: buyers took over." };
    if (!bull && pBull && pBody > 0 && cur.o >= Math.max(prev.o, prev.c) && cur.c <= Math.min(prev.o, prev.c) && body > pBody)
      return { name: "bearish engulfing", side: "down", text: "The last candle swallowed the green one before it: sellers took over." };
  }
  if (body <= range * 0.1) return { name: "doji", side: null, text: "The last candle opened and closed at almost the same price: buyers and sellers are undecided." };
  if (lower >= 2 * body && upper <= body && trend !== "up")
    return { name: "hammer", side: "up", text: "Long lower wick: the price dipped and was bought back up." };
  if (upper >= 2 * body && lower <= body && trend !== "down")
    return { name: "shooting star", side: "down", text: "Long upper wick: the price spiked and was sold back down." };
  if (prev && cur.h < prev.h && cur.l > prev.l) return { name: "inside candle", side: null, text: "The last candle stayed inside the one before it: the market is pausing." };
  if (body >= range * 0.7 && range >= 1.5 * atr)
    return bull
      ? { name: "strong up candle", side: "up", text: "A large green candle that closed near its high." }
      : { name: "strong down candle", side: "down", text: "A large red candle that closed near its low." };
  return { name: null, side: null, text: "An ordinary candle: no clear shape." };
}

/** 7 significant digits: enough for any price, small in tool output. */
const sig7 = (p: number) => +p.toPrecision(7);
const money = (p: number) => `$${p >= 1000 ? p.toLocaleString("en-US", { maximumFractionDigits: 2 }) : p >= 1 ? p.toFixed(p >= 100 ? 2 : 4) : p.toPrecision(4)}`;
const signed = (v: number, d = 2) => `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(d)}%`;
export function spanText(tf: Tf, candles: number): string {
  const min = TF_MIN[tf] * candles;
  if (min < 60) return `${min} minutes`;
  const h = min / 60;
  return h === 1 ? "1 hour" : Number.isInteger(h) ? `${h} hours` : `${h.toFixed(1)} hours`;
}

export interface ReadOptions {
  horizon?: number;
  sampleBars?: number;
}

/** Candles the track record looks back over. */
export const TRACK_BARS = 200;

const leanOf = (st: OutlookStats): "up" | "down" | "none" =>
  st.samples < READ_MIN_SAMPLES ? "none" : st.upPct >= 55 && st.avgMovePct > 0 ? "up" : st.downPct >= 55 && st.avgMovePct < 0 ? "down" : "none";

/** Over the last TRACK_BARS candles whose outcome is known: when the read leaned, was it right? */
function trackRecord(bars: readonly Bar[], horizon: number, sampleBars: number): { calls: number; right: number; candles: number } {
  const need = outlookBars(horizon, sampleBars);
  const last = bars.length - 1;
  let calls = 0;
  let right = 0;
  let candles = 0;
  for (let j = Math.max(need - 1, last - horizon - TRACK_BARS + 1); j <= last - horizon; j++) {
    candles++;
    const lean = leanOf(outlookStats(bars.slice(Math.max(0, j + 1 - need), j + 1), horizon, sampleBars));
    if (lean === "none") continue;
    calls++;
    const move = bars[j + horizon]!.c - bars[j]!.c;
    if ((lean === "up" && move > 0) || (lean === "down" && move < 0)) right++;
  }
  return { calls, right, candles };
}

/** The market read for the newest finished candle in `bars` (oldest first). Throws if there are too few candles. */
export function marketRead(market: string, timeframe: Tf, bars: readonly Bar[], o: ReadOptions = {}): MarketRead {
  const horizon = o.horizon ?? 4;
  const sampleBars = o.sampleBars ?? 500;
  const all = bars.slice(-outlookBars(horizon, sampleBars));
  const forTrack = bars.slice(-(outlookBars(horizon, sampleBars) + TRACK_BARS + horizon));
  if (all.length < 80) throw new Error(`Only ${all.length} candles so far; the read needs at least 80.`);
  const f = features(all);
  const i = all.length - 1;
  const last = all[i]!;
  const price = last.c;
  const tfMs = TF_MIN[timeframe] * 60_000;

  const tr = trendAt(f, i);
  const trend: MarketRead["trend"] = {
    dir: tr === "flat" ? "sideways" : tr,
    text:
      tr === "up"
        ? `Uptrend: ${money(price)} is above its 21-candle average (${money(f.e21[i]!)}), which is above the 55-candle average (${money(f.e55[i]!)}).`
        : tr === "down"
          ? `Downtrend: ${money(price)} is below its 21-candle average (${money(f.e21[i]!)}), which is below the 55-candle average (${money(f.e55[i]!)}).`
          : `Sideways: the price and its 21- and 55-candle averages (${money(f.e21[i]!)}, ${money(f.e55[i]!)}) don't line up in one direction.`,
  };

  const r = Math.round(f.rsi[i]! * 10) / 10;
  const mdir = momAt(f, i);
  const zone = r >= 70 ? "overbought" : r <= 30 ? "oversold" : r >= 60 ? "strong" : r <= 40 ? "weak" : "neutral";
  const momentum: MarketRead["momentum"] = { rsi: r, dir: mdir, text: `RSI ${r} (${zone}); momentum is ${mdir === "rising" ? "picking up" : "fading"}.` };

  const atr = atrSeries(all);
  const vs = volatilityState(all) ?? { state: "normal" as const, atrPct: Math.round(((atr[i] ?? 0) / price) * 100 * 1000) / 1000, rank: 0.5 };
  const { state, atrPct } = vs;
  const widths = all.map((_, k) => bandWidth(f.close, k)).filter((x) => Number.isFinite(x)).slice(-120);
  const squeeze = widths.length >= 40 && pctRank(widths, widths.at(-1)!) <= 0.15;
  const volatility: MarketRead["volatility"] = {
    atrPct,
    state,
    squeeze,
    text: `${state === "quiet" ? "Quiet" : state === "wild" ? "Wild" : "Normal"}: a candle moves about ${atrPct.toFixed(2)}% on average.${squeeze ? " The range is unusually tight (a squeeze); a bigger move often follows." : ""}`,
  };

  const lv = levels(all, price);
  const dist = (x: number | null) => (x === null ? null : Math.round((x / price - 1) * 10_000) / 100);
  const levelsOut: MarketRead["levels"] = {
    support: lv.support === null ? null : sig7(lv.support),
    resistance: lv.resistance === null ? null : sig7(lv.resistance),
    supportPct: dist(lv.support),
    resistancePct: dist(lv.resistance),
    text: [
      lv.resistance !== null ? `Resistance ${money(lv.resistance)} (${signed(dist(lv.resistance)!)})` : "No resistance above in the last 120 candles (at a high)",
      lv.support !== null ? `support ${money(lv.support)} (${signed(dist(lv.support)!)})` : "no support below in the last 120 candles (at a low)",
    ].join(", ") + ".",
  };

  const pat = pattern(all, atr[i] ?? 0, tr);

  const st = outlookStats(all, horizon, sampleBars);
  const span = spanText(timeframe, horizon);
  const enough = st.samples >= READ_MIN_SAMPLES;
  const lean = leanOf(st);
  const outlookText = !enough
    ? `Not enough history for this setup (${st.setup}): seen ${st.samples} time${st.samples === 1 ? "" : "s"} in the last ${sampleBars} candles; the read needs ${READ_MIN_SAMPLES}.`
    : `${lean === "up" ? "Leans up" : lean === "down" ? "Leans down" : "No clear lean"}: this setup (${st.setup}) came up ${st.samples} times in the last ${sampleBars} candles; ${span} later the price was higher ${st.upPct}% of the time and lower ${st.downPct}% (average ${signed(st.avgMovePct)}). Past setups, not a promise.`;
  const outlook: MarketRead["outlook"] = { lean, upPct: st.upPct, downPct: st.downPct, samples: st.samples, avgMovePct: st.avgMovePct, horizon, text: outlookText };

  const swing = (atrPct / 100) * Math.sqrt(horizon);
  const range = { low: sig7(price * (1 - swing)), high: sig7(price * (1 + swing)), text: "" };
  range.text = `A typical ${span} range from here: ${money(range.low)}–${money(range.high)}.`;

  const tr0 = trackRecord(forTrack, horizon, sampleBars);
  const rightPct = tr0.calls ? Math.round((tr0.right / tr0.calls) * 1000) / 10 : 0;
  const track = {
    ...tr0,
    rightPct,
    text: tr0.candles < 20
      ? "Track record: not enough history yet."
      : tr0.calls
        ? `Track record: over the last ${tr0.candles} candles the read leaned ${tr0.calls} times and was right ${rightPct}% of the time (${span} later).`
        : `Track record: over the last ${tr0.candles} candles the read never leaned either way.`,
  };

  const sym = market.length > 12 ? `${market.slice(0, 4)}…` : market;
  const summary = `${sym} ${timeframe}: ${trend.dir === "sideways" ? "sideways" : `${trend.dir}trend`}, RSI ${Math.round(r)} ${mdir}, ${lean === "none" ? "no clear lean" : `leans ${lean} (${lean === "up" ? st.upPct : st.downPct}% of ${st.samples} similar setups)`}${lv.resistance !== null ? `, resistance ${money(lv.resistance)}` : ""}.`;

  return {
    market,
    timeframe,
    at: last.t + tfMs,
    price: sig7(price),
    trend,
    momentum,
    volatility,
    levels: levelsOut,
    pattern: pat,
    outlook,
    range,
    track,
    setup: st.setup,
    summary,
    candles: all.slice(-60).map(({ t, o: op, h, l, c }) => ({ t, o: sig7(op), h: sig7(h), l: sig7(l), c: sig7(c) })),
  };
}
