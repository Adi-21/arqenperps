import { test } from "node:test";
import assert from "node:assert/strict";
import { barExit, canEnter, decide, ema, entrySignal, exitCheck, highest, lowest, pctChange, rsi, sma, type Bar, type PositionState } from "./signals";
import { fromCloses, H, spec } from "./fixtures.test-util";

const near = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);
const nanThen = (arr: number[], k: number) => arr.slice(0, k).forEach((v) => assert.ok(Number.isNaN(v)));

test("indicators match hand-computed values", () => {
  const s = sma([1, 2, 3, 4, 5], 3);
  nanThen(s, 2);
  assert.deepEqual(s.slice(2), [2, 3, 4]);

  // seed = mean(2,4,6) = 4; k = 0.5 → 4 + 0.5·(8−4) = 6 → 6 + 0.5·(4−6) = 5
  const e = ema([2, 4, 6, 8, 4], 3);
  nanThen(e, 2);
  assert.deepEqual(e.slice(2), [4, 6, 5]);

  // changes +1, −0.5, +1 → avg gain 2/3, loss 1/6 → RS 4 → 80
  // +0.5 → gain 11/18, loss 2/18 → RS 5.5 → 84.615…; −1 → gain 11/27, loss 11/27 → 50
  const r = rsi([10, 11, 10.5, 11.5, 12, 11], 3);
  nanThen(r, 3);
  near(r[3]!, 80);
  near(r[4]!, 100 - 100 / 6.5);
  near(r[5]!, 50);
  assert.equal(rsi([1, 2, 3, 4], 3)[3], 100);
  assert.equal(rsi([5, 5, 5, 5], 3)[3], 50);

  assert.deepEqual(highest([3, 1, 4, 1, 5], 3).slice(2), [4, 4, 5]);
  assert.deepEqual(lowest([3, 1, 4, 1, 5], 3).slice(2), [1, 1, 1]);
  const pc = pctChange([100, 110, 99], 1);
  near(pc[1]!, 10);
  near(pc[2]!, -10);
});

const flat = (n: number, tf: number, p = 100): Bar[] => Array.from({ length: n }, (_, i) => ({ t: i * tf, o: p, h: p + 1, l: p - 1, c: p }));
const M15 = 900_000;

test("entrySignal: breakout both ways, direction and trend filters, warm-up", () => {
  const s = spec();
  const base = flat(20, M15);
  const up = [...base, { t: 20 * M15, o: 100, h: 102.5, l: 100, c: 102 }];
  const down = [...base, { t: 20 * M15, o: 100, h: 100, l: 97, c: 98 }];
  assert.equal(entrySignal(s, up).side, "long");
  assert.match(entrySignal(s, up).reason, /above the 20-candle high of \$101/);
  assert.equal(entrySignal(s, down).side, "short");
  assert.equal(entrySignal(s, base).side, null);
  assert.match(entrySignal(s, base.slice(0, 10)).reason, /Waiting for 21 candles of history \(have 10\)/);

  const longOnly = spec({ direction: "long" });
  assert.equal(entrySignal(longOnly, down).side, null);
  assert.match(entrySignal(longOnly, down).reason, /only goes long/);

  // Trend filter: a 30-candle average of a market that was at 110 stays above 102 → no long.
  const trend = spec({ trend_filter: { ma: 30, kind: "sma" } });
  const fromHigh = [...flat(10, M15, 110), ...flat(20, M15).map((b) => ({ ...b, t: b.t + 10 * M15 })), { t: 30 * M15, o: 100, h: 102.5, l: 100, c: 102 }];
  assert.equal(entrySignal(trend, fromHigh).side, null);
  assert.match(entrySignal(trend, fromHigh).reason, /not above its 30-candle average/);
});

test("entrySignal: average cross, RSI, momentum, fixed clock", () => {
  // fast(2)/slow(3) sma: at [5,5,5,5,4] fast 4.5 ≤ slow 4.67; at …,7 fast 5.5 > slow 5.33 → cross up
  const cross = spec({ signal: { type: "ma_cross", fast: 2, slow: 3, kind: "sma" } });
  assert.equal(entrySignal(cross, fromCloses([5, 5, 5, 5, 4, 7], M15)).side, "long");
  assert.equal(entrySignal(cross, fromCloses([5, 5, 5, 5, 6, 3], M15)).side, "short");

  const r = spec({ signal: { type: "rsi", period: 3, below: 30, above: 70 } });
  assert.equal(entrySignal(r, fromCloses([10, 9, 8, 7, 6], M15)).side, "long");
  assert.equal(entrySignal(r, fromCloses([6, 7, 8, 9, 10], M15)).side, "short");

  const mo = spec({ signal: { type: "momentum", bars: 3, min_move_pct: 2 } });
  assert.equal(entrySignal(mo, fromCloses([100, 100.5, 101, 103], M15)).side, "long");
  assert.equal(entrySignal(mo, fromCloses([100, 100.5, 101, 101.9], M15)).side, null);

  const ev = spec({ direction: "short", signal: { type: "every", bars: 4 } });
  assert.equal(entrySignal(ev, [{ t: 8 * M15, o: 1, h: 1, l: 1, c: 1 }]).side, "short");
  assert.equal(entrySignal(ev, [{ t: 9 * M15, o: 1, h: 1, l: 1, c: 1 }]).side, null);
});

const pos = (side: "long" | "short", entry = 100, openedAt = 0): PositionState => ({ side, entryPrice: entry, openedAt, peakPrice: entry, troughPrice: entry });

test("exitCheck on ticks: stop, trailing, take-profit, max hold (long and short)", () => {
  const s = spec(); // stop 2%, take-profit 4%, trailing 1.5%, max hold 720 min
  assert.deepEqual(exitCheck(s, pos("long"), 100, 0), { close: false, reason: "Hold." });
  const sl = exitCheck(s, pos("long"), 98, 0);
  assert.equal(sl.kind, "stop_loss");
  near(sl.level!, 98);
  assert.equal(exitCheck(s, pos("long"), 98.5, 0).kind, "trailing_stop");
  assert.equal(exitCheck(s, { ...pos("long"), peakPrice: 103 }, 101.4, 0).kind, "trailing_stop");
  assert.equal(exitCheck(s, { ...pos("long"), peakPrice: 103 }, 101.5, 0).close, false);
  assert.equal(exitCheck(s, pos("long"), 104, 0).kind, "take_profit");
  assert.equal(exitCheck(s, pos("long"), 100, 720 * 60_000 - 1).close, false);
  assert.equal(exitCheck(s, pos("long"), 100, 720 * 60_000).kind, "max_hold");

  assert.equal(exitCheck(s, pos("short"), 102, 0).kind, "stop_loss");
  assert.equal(exitCheck(s, pos("short"), 101.5, 0).kind, "trailing_stop");
  assert.equal(exitCheck(s, pos("short"), 96, 0).kind, "take_profit");
});

test("barExit: stop wins when stop and take-profit share a candle; gaps fill at the open", () => {
  const s = spec({ exits: { stop_loss_pct: 2, take_profit_pct: 4, trailing_stop_pct: undefined, max_hold_minutes: undefined } });
  const both = barExit(s, pos("long"), { t: 0, o: 100, h: 105, l: 97, c: 101 });
  assert.equal(both.kind, "stop_loss");
  near(both.price!, 98);
  const gap = barExit(s, pos("long"), { t: 0, o: 95, h: 96, l: 94, c: 95 });
  assert.equal(gap.kind, "stop_loss");
  assert.equal(gap.price, 95);
  const tp = barExit(s, pos("long"), { t: 0, o: 100, h: 104.5, l: 99, c: 104 });
  assert.equal(tp.kind, "take_profit");
  near(tp.price!, 104);
  const shortTp = barExit(s, pos("short"), { t: 0, o: 100, h: 101, l: 95, c: 96 });
  assert.equal(shortTp.kind, "take_profit");
  near(shortTp.price!, 96);

  // Trailing: the high (103) comes before the close, which then sits below 103 × 0.98.
  const t = spec({ exits: { stop_loss_pct: 5, take_profit_pct: undefined, trailing_stop_pct: 2, max_hold_minutes: undefined } });
  const tr = barExit(t, pos("long"), { t: 0, o: 100, h: 103, l: 99.5, c: 100.5 });
  assert.equal(tr.kind, "trailing_stop");
  near(tr.price!, 103 * 0.98);
  const hold = barExit(t, pos("long"), { t: 0, o: 100, h: 103, l: 99.5, c: 101.5 });
  assert.equal(hold.close, false);
  assert.equal(hold.pos.peakPrice, 103);
});

test("canEnter: daily loss limit and cooldown", () => {
  const s = spec(); // limit $25, cooldown 30 min
  assert.deepEqual(canEnter(s, { dayPnlUsd: -24.99, lastLossAt: null }, 0), { ok: true, reason: "OK" });
  const lim = canEnter(s, { dayPnlUsd: -25, lastLossAt: null }, 0);
  assert.equal(lim.ok, false);
  assert.match(lim.reason, /Daily loss limit reached: lost \$25\.00 today \(limit \$25\.00\)/);
  const cd = canEnter(s, { dayPnlUsd: -1, lastLossAt: 10 * H }, 10 * H + 29 * 60_000);
  assert.equal(cd.ok, false);
  assert.match(cd.reason, /until 10:30 UTC/);
  assert.equal(canEnter(s, { dayPnlUsd: -1, lastLossAt: 10 * H }, 10 * H + 30 * 60_000).ok, true);
});

test("decide: opens, holds on risk gates, closes on exits", () => {
  const s = spec();
  const bars = [...flat(20, M15), { t: 20 * M15, o: 100, h: 102.5, l: 100, c: 102 }];
  assert.equal(decide(s, bars, null).action, "open_long");
  assert.equal(decide(s, bars, null, { dayPnlUsd: 0, lastLossAt: null }).action, "open_long");
  const blocked = decide(s, bars, null, { dayPnlUsd: -30, lastLossAt: null });
  assert.equal(blocked.action, "hold");
  assert.match(blocked.reason, /Daily loss limit/);
  const close = decide(s, [{ t: 0, o: 100, h: 100.2, l: 97.5, c: 98 }], pos("long"));
  assert.equal(close.action, "close");
  assert.equal(close.kind, "stop_loss");
  near(close.price!, 98);
  assert.equal(decide(s, [{ t: 0, o: 100, h: 100.5, l: 99.5, c: 100 }], pos("long")).action, "hold");
  assert.equal(decide(s, [], null).action, "hold");
});
