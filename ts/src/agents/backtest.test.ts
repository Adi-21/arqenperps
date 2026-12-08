import { test } from "node:test";
import assert from "node:assert/strict";
import { backtest } from "./backtest";
import { MARKET_PARAMS } from "./spec";
import type { Bar } from "./signals";
import { H, randomWalk, spec } from "./fixtures.test-util";

const near = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);
const SOL = MARKET_PARAMS.SOL; // fee 10 bps per side, borrow 1 bps per hour, maintenance 10%, profit cap 300%
const noSlip = { slippageBps: 0 };

/** A long opened at bar 0's close (fixed-clock entry), 1-hour candles, no take-profit/trailing/max hold. */
const once = (over: Record<string, unknown> = {}) =>
  spec({
    timeframe: "1h",
    direction: "long",
    signal: { type: "every", bars: 1000 },
    entry: { collateral_usd: 100, leverage: 2, max_slippage_bps: 20 },
    exits: { stop_loss_pct: 10, take_profit_pct: undefined, trailing_stop_pct: undefined, max_hold_minutes: undefined },
    risk: { capital_usd: 1000, daily_loss_limit_usd: 100, cooldown_minutes: 0 },
    ...over,
  });

test("rising market: long profit = price gain − exact fees − borrow", () => {
  const bars: Bar[] = Array.from({ length: 11 }, (_, k) => ({ t: k * H, o: 100 + k, h: 101 + k, l: 100 + k, c: 101 + k }));
  const r = backtest(once(), bars, SOL, noSlip);
  assert.equal(r.trades.length, 1);
  const t = r.trades[0]!;
  assert.equal(t.exit, "end_of_test");
  assert.equal(t.entryTime, 1 * H); // signal at bar 0's close → fills at bar 1's open
  assert.equal(t.entryPrice, 101);
  assert.equal(t.exitPrice, 111);
  // notional 200; size 200/101; held 10 h
  const gain = (200 / 101) * 111 - 200;
  const borrow = 200 * 0.0001 * 10;
  const fees = 0.2 + 0.2;
  near(t.borrowUsd, borrow);
  near(t.feesUsd, fees);
  near(t.pnlUsd, gain - borrow - fees);
  near(r.pnlUsd, gain - borrow - fees);
  near(r.feesUsd, fees);
  near(r.borrowUsd, borrow);
  near(r.equity[r.equity.length - 1]!.equity, 1000 + r.pnlUsd);
  assert.equal(r.winRate, 100);
  assert.equal(r.bars, 11);
  assert.equal(r.from, 0);
  assert.equal(r.to, 11 * H);

  // With the spec's 20 bps slippage both fills are worse.
  const s = backtest(once(), bars, SOL);
  near(s.trades[0]!.entryPrice, 101 * 1.002);
  near(s.trades[0]!.exitPrice, 111 * 0.998);
  assert.ok(s.pnlUsd < r.pnlUsd);
});

test("stop-loss hit; the stop wins over a take-profit in the same candle", () => {
  const sp = once({ exits: { stop_loss_pct: 2, take_profit_pct: 3, trailing_stop_pct: undefined, max_hold_minutes: undefined } });
  const bars: Bar[] = [
    { t: 0, o: 100, h: 100, l: 100, c: 100 },
    { t: H, o: 100, h: 104, l: 97, c: 101 },
    { t: 2 * H, o: 101, h: 101, l: 101, c: 101 },
  ];
  const r = backtest(sp, bars, SOL, noSlip);
  assert.equal(r.trades.length, 1);
  const t = r.trades[0]!;
  assert.equal(t.exit, "stop_loss");
  near(t.exitPrice, 98);
  assert.equal(t.exitTime, 2 * H);
  // size 2; raw −4; borrow 200 × 1 bp × 1 h = 0.02; fees 0.2 + 0.2
  near(t.pnlUsd, -4 - 0.02 - 0.4);
  assert.equal(r.winRate, 0);
});

test("take-profit closes the whole position at the target", () => {
  const sp = once({ exits: { stop_loss_pct: 2, take_profit_pct: 3, trailing_stop_pct: undefined, max_hold_minutes: undefined } });
  const bars: Bar[] = [
    { t: 0, o: 100, h: 100, l: 100, c: 100 },
    { t: H, o: 100, h: 104, l: 99, c: 103.5 },
  ];
  const t = backtest(sp, bars, SOL, noSlip).trades[0]!;
  assert.equal(t.exit, "take_profit");
  near(t.exitPrice, 103);
  near(t.pnlUsd, 6 - 0.02 - 0.4);
});

test("a gap through the liquidation price liquidates at the open, with the 1% reward", () => {
  // 5x on $100: notional 500, size 5 at 100; liquidation ≈ 90 (equity = 10% of notional); stop 5% would be 95.
  const sp = once({ entry: { collateral_usd: 100, leverage: 5, max_slippage_bps: 20 }, exits: { stop_loss_pct: 5, take_profit_pct: undefined, trailing_stop_pct: undefined, max_hold_minutes: undefined } });
  const bars: Bar[] = [
    { t: 0, o: 100, h: 100, l: 100, c: 100 },
    { t: H, o: 100, h: 100.5, l: 99, c: 100 },
    { t: 2 * H, o: 85, h: 86, l: 84, c: 85 },
  ];
  const r = backtest(sp, bars, SOL, noSlip);
  assert.equal(r.liquidations, 1);
  const t = r.trades[0]!;
  assert.equal(t.exit, "liquidation");
  assert.equal(t.exitPrice, 85);
  // borrow 500 × 1 bp × 1 h = 0.05; P/L −75.05 → equity 24.95; close fee 0.5; reward 5 → paid back 19.45
  near(t.borrowUsd, 0.05);
  near(t.feesUsd, 0.5 + 0.5 + 5);
  near(t.pnlUsd, 19.45 - 100 - 0.5);
  near(r.pnlUsd, 19.45 - 100 - 0.5);
});

test("no look-ahead: changing later candles never changes earlier trades", () => {
  const sp = spec({ timeframe: "15m", signal: { type: "breakout", lookback: 10 }, trend_filter: undefined });
  const tf = 900_000;
  const a = randomWalk(400, tf, 7);
  const k = 250;
  const b = a.map((bar, i) => (i < k ? bar : { ...bar, o: bar.o * 1.3, h: bar.h * 1.4, l: bar.l * 1.2, c: bar.c * 1.3 }));
  const ra = backtest(sp, a);
  const rb = backtest(sp, b);
  const cut = a[k]!.t;
  const before = (r: typeof ra) => r.trades.filter((t) => t.exitTime <= cut);
  assert.ok(before(ra).length >= 3, `want some trades before the cut, got ${before(ra).length}`);
  assert.deepEqual(before(rb), before(ra));
  assert.deepEqual(rb.equity.slice(0, k), ra.equity.slice(0, k));
  assert.notDeepEqual(rb.trades, ra.trades);
});

/** Every hour opens a long at 100 that stops out at 99 in the same hour: −$1.21 each. */
const losers = (n: number): Bar[] => Array.from({ length: n }, (_, k) => ({ t: k * H, o: 100, h: 100, l: 98.9, c: 99 }));
const loserSpec = (risk: Record<string, unknown>) =>
  once({
    signal: { type: "every", bars: 1 },
    entry: { collateral_usd: 100, leverage: 1, max_slippage_bps: 20 },
    exits: { stop_loss_pct: 1, take_profit_pct: undefined, trailing_stop_pct: undefined, max_hold_minutes: undefined },
    risk: { capital_usd: 1000, cooldown_minutes: 0, ...risk },
  });

test("daily loss limit stops new trades until 00:00 UTC", () => {
  const r = backtest(loserSpec({ daily_loss_limit_usd: 3 }), losers(48), SOL, noSlip);
  for (const t of r.trades) near(t.pnlUsd, -1 - 0.01 - 0.2);
  const day = (t: number) => Math.floor(t / (24 * H));
  assert.deepEqual(
    r.trades.map((t) => t.entryTime / H),
    [1, 2, 3, 24, 25, 26],
  );
  assert.deepEqual([...new Set(r.trades.map((t) => day(t.entryTime)))], [0, 1]);
  assert.ok(r.blocked.dailyLoss > 0);
});

test("cooldown after a loss", () => {
  const r = backtest(loserSpec({ daily_loss_limit_usd: 1000, cooldown_minutes: 120 }), losers(12), SOL, noSlip);
  // loss booked at the candle close (2h) → next entry decided at 4h's close... fills at 4h
  assert.deepEqual(
    r.trades.map((t) => t.entryTime / H),
    [1, 4, 7, 10],
  );
  assert.ok(r.blocked.cooldown > 0);
});

test("max drawdown and win rate on a mixed run", () => {
  const r = backtest(spec({ timeframe: "15m", signal: { type: "breakout", lookback: 10 } }), randomWalk(600, 900_000, 3));
  assert.ok(r.trades.length > 0);
  assert.ok(r.maxDrawdownPct >= 0 && r.maxDrawdownPct < 100);
  assert.ok(r.winRate >= 0 && r.winRate <= 100);
  near(r.pnlUsd, r.trades.reduce((s, t) => s + t.pnlUsd, 0), 1e-6);
  near(r.returnPct, (r.pnlUsd / 500) * 100);
});

test("startAt: earlier candles only warm up indicators; no trades or equity before it", async () => {
  const { backtest } = await import("./backtest");
  const { parseSpec } = await import("./spec");
  const r0 = parseSpec({ name: "t", market: "SOL", timeframe: "1m", direction: "long", signal: { type: "every", bars: 1 }, entry: { collateral_usd: 10, leverage: 2 }, exits: { stop_loss_pct: 5, take_profit_pct: 1 }, risk: { capital_usd: 100, daily_loss_limit_usd: 50 } });
  assert.ok(r0.ok, JSON.stringify(r0));
  const bars = Array.from({ length: 200 }, (_, i) => ({ t: i * 60_000, o: 100 + i * 0.2, h: 100.5 + i * 0.2, l: 99.8 + i * 0.2, c: 100.2 + i * 0.2 }));
  const startAt = 100 * 60_000;
  const r = backtest(r0.spec, bars, undefined, { startAt });
  assert.ok(r.trades.length > 0);
  assert.ok(r.trades.every((t) => t.entryTime >= startAt), "no entries before startAt");
  assert.ok(r.equity.every((e) => e.t >= startAt));
  assert.equal(r.from, startAt);
});
