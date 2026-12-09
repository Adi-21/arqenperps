import { test } from "node:test";
import assert from "node:assert/strict";
import { backtest } from "./backtest";
import { describeSpec } from "./english";
import { marketRead, outlookStats, READ_WARMUP } from "./read";
import { entrySignal, historyNeeded, type Bar } from "./signals";
import { parseSpec } from "./spec";
import { randomWalk, rng, spec } from "./fixtures.test-util";

const M15 = 900_000;

/** A steady trend: `drift` per candle plus small noise. */
function trend(n: number, drift: number, seed = 3, start = 100): Bar[] {
  const r = rng(seed);
  const out: Bar[] = [];
  let p = start;
  for (let i = 0; i < n; i++) {
    const o = p;
    const c = o * (1 + drift + (r() - 0.5) * 0.001);
    out.push({ t: i * M15, o, h: Math.max(o, c) * 1.0005, l: Math.min(o, c) * 0.9995, c });
    p = c;
  }
  return out;
}

test("read: a steady rise reads as an uptrend that leans up, with sample counts and plain words", () => {
  const r = marketRead("SOL", "15m", trend(900, 0.001));
  assert.equal(r.trend.dir, "up");
  assert.equal(r.outlook.lean, "up");
  assert.ok(r.outlook.samples >= 10 && r.outlook.samples <= 500, String(r.outlook.samples));
  assert.ok(r.outlook.upPct > 90, String(r.outlook.upPct));
  assert.match(r.outlook.text, /^Leans up: this setup \(trend up, .*\) came up \d+ times in the last 500 candles; 1 hour later the price was higher/);
  assert.match(r.outlook.text, /not a promise/);
  assert.equal(r.candles.length, 60);
  assert.equal(r.at, r.candles.at(-1)!.t + M15);
  assert.ok(r.range.low < r.price && r.price < r.range.high);
  assert.match(r.summary, /^SOL 15m: uptrend, RSI \d+ (rising|falling), leans up/);
});

test("read: a steady fall reads as a downtrend that leans down", () => {
  const r = marketRead("SOL", "15m", trend(900, -0.001));
  assert.equal(r.trend.dir, "down");
  assert.equal(r.outlook.lean, "down");
  assert.ok(r.outlook.downPct > 90);
});

test("read: too few candles is a plain error; levels sit on both sides of the price", () => {
  assert.throws(() => marketRead("SOL", "15m", trend(50, 0.001)), /needs at least 80/);
  const r = marketRead("SOL", "15m", randomWalk(700, M15, 11));
  if (r.levels.resistance !== null) assert.ok(r.levels.resistance > r.price && r.levels.resistancePct! > 0);
  if (r.levels.support !== null) assert.ok(r.levels.support < r.price && r.levels.supportPct! < 0);
  assert.ok(["quiet", "normal", "wild"].includes(r.volatility.state));
});

test("read: candle shapes", () => {
  const base = randomWalk(300, M15, 5);
  const t = base.at(-1)!.t;
  const engulf = [...base, { t: t + M15, o: 101, h: 101.2, l: 99.8, c: 100 }, { t: t + 2 * M15, o: 99.9, h: 101.6, l: 99.7, c: 101.5 }];
  assert.equal(marketRead("SOL", "15m", engulf).pattern.name, "bullish engulfing");
  const doji = [...base, { t: t + M15, o: 100, h: 101, l: 99, c: 100.01 }];
  assert.equal(marketRead("SOL", "15m", doji).pattern.name, "doji");
});

test("outlook stats count only outcomes already known and at most sample_bars setups", () => {
  const bars = randomWalk(900, M15, 21);
  const a = outlookStats(bars, 4, 200);
  assert.ok(a.samples <= 200);
  // the last 4 candles' setups have no outcome yet: changing nothing but the setup window keeps the same counts
  const b = outlookStats(bars.slice(-(200 + 4 + READ_WARMUP)), 4, 200);
  assert.deepEqual(a, b);
});

test("outlook signal: long in a steady rise, nothing for a short-only strategy, needs its history", () => {
  const s = spec({ direction: "both", signal: { type: "outlook" }, trend_filter: undefined });
  assert.equal(s.signal.type === "outlook" && s.signal.min_edge_pct, 58);
  assert.equal(historyNeeded(s), 500 + 4 + READ_WARMUP);
  const up = trend(900, 0.001);
  const r = entrySignal(s, up);
  assert.equal(r.side, "long");
  assert.match(r.reason, /^Open long: this setup \(trend up, .*\) came up \d+ times in the last 500 candles and the price was higher 1 hour later/);
  const shortOnly = entrySignal(spec({ direction: "short", signal: { type: "outlook" }, trend_filter: undefined }), up);
  assert.equal(shortOnly.side, null);
  const early = entrySignal(s, up.slice(0, 100));
  assert.equal(early.side, null);
  assert.equal(early.waiting, true);
});

test("outlook filter: a breakout against the read is refused, one with it goes through", () => {
  const f = { horizon: 4, min_edge_pct: 55, min_samples: 20, sample_bars: 500 };
  const s = spec({ direction: "both", signal: { type: "momentum", bars: 3, min_move_pct: 0.01 }, trend_filter: undefined, outlook_filter: f });
  const down = trend(900, -0.001);
  const r = entrySignal(s, down);
  assert.equal(r.side, "short"); // momentum short, the read agrees
  assert.match(r.reason, /the market read agrees/);
  // a sharp one-candle pop at the end of a downtrend: momentum says long, the read says down
  const last = down.at(-1)!;
  const pop = [...down.slice(0, -1), { ...last, c: last.o * 1.003, h: last.o * 1.004 }];
  const p = entrySignal(s, pop);
  if (p.side === null) assert.match(p.reason, /but the market read doesn't agree/);
  else assert.equal(p.side, "short");
});

test("outlook: valid spec, plain English, backtest without look-ahead", () => {
  const bad = parseSpec({ ...spec({ signal: { type: "outlook" } }), signal: { type: "outlook", min_edge_pct: 40 } });
  assert.ok(!bad.ok && bad.errors.some((e) => /Read edge must be between 51% and 95%/.test(e)));
  const s = spec({ direction: "both", signal: { type: "outlook", horizon: 4, min_edge_pct: 55, min_samples: 10, sample_bars: 200 }, trend_filter: undefined, outlook_filter: { horizon: 8 } });
  const lines = describeSpec(s);
  assert.ok(lines.some((l) => /^Opens a long when at least 55% of similar past setups \(same trend, RSI zone and momentum\) rose over the next 4 candles, seen at least 10 times in the last 200 candles\.$/.test(l)));
  assert.ok(lines.some((l) => /^Only enters when the market read agrees: at least 55% of similar past setups moved the same way over the next 8 candles/.test(l)));

  const a = randomWalk(1400, M15, 9);
  const k = 1100;
  const b = a.map((bar, i) => (i < k ? bar : { ...bar, o: bar.o * 1.3, h: bar.h * 1.4, l: bar.l * 1.2, c: bar.c * 1.3 }));
  const t0 = Date.now();
  const ra = backtest(s, a);
  assert.ok(Date.now() - t0 < 5_000, "backtest is fast enough");
  const rb = backtest(s, b);
  const cut = a[k]!.t;
  const before = (r: typeof ra) => r.trades.filter((t) => t.exitTime < cut); // a trade can exit at the changed candle's open
  assert.ok(before(ra).length >= 1, `want trades before the cut, got ${before(ra).length}`);
  assert.deepEqual(before(rb), before(ra));
});

test("track record: how often the read's lean was right, using only what was known then", () => {
  const up = marketRead("SOL", "15m", trend(1200, 0.001));
  assert.ok(up.track.calls > 50, String(up.track.calls));
  assert.ok(up.track.rightPct > 90, String(up.track.rightPct));
  assert.equal(up.track.candles, 200);
  assert.match(up.track.text, /^Track record: over the last 200 candles the read leaned \d+ times and was right [\d.]+% of the time \(1 hour later\)\.$/);
  const short = marketRead("SOL", "15m", trend(300, 0.001));
  assert.equal(short.track.calls, 0);
  assert.match(short.track.text, /not enough history yet/);
});
