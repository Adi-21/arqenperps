import { test } from "node:test";
import assert from "node:assert/strict";
import { describeSpec } from "./english";
import { spec } from "./fixtures.test-util";

test("the description carries every number in the spec", () => {
  const s = spec();
  const text = describeSpec(s).join("\n");
  for (const needle of [
    "SOL",
    "15-minute",
    "20 candles", // breakout lookback
    "$50", // collateral
    "3x",
    "$150", // position size
    "0.2%", // 20 bps slippage
    "moves 2% against", // stop-loss
    "6% of the $50", // stop-loss on collateral at 3x
    "$3,", // $ loss at the stop
    "23.33%", // liquidation distance at 3x, 10% maintenance
    "4% in its favour", // take-profit
    "12% on the collateral",
    "1.5% from its best", // trailing
    "720 minutes (12 hours)",
    "$500", // capital
    "$25", // daily loss limit
    "30 minutes after a losing trade",
    "0.1% of the position size", // fee
    "$0.15 each way",
    "0.01% of the position size per hour",
    "300% of its collateral ($150)",
  ])
    assert.ok(text.includes(needle), `missing "${needle}" in:\n${text}`);
});

test("each signal and the trend filter read plainly", () => {
  const cross = describeSpec(spec({ direction: "long", signal: { type: "ma_cross", fast: 9, slow: 21, kind: "ema" }, trend_filter: { ma: 200, kind: "sma" } })).join("\n");
  assert.match(cross, /Opens a long when the 9-candle exponential average crosses above the 21-candle exponential average\./);
  assert.doesNotMatch(cross, /Opens a short/);
  assert.match(cross, /above its 200-candle simple average/);

  const r = describeSpec(spec({ signal: { type: "rsi", period: 14, below: 25, above: 75 } })).join("\n");
  assert.match(r, /14-candle RSI is at or below 25/);
  assert.match(r, /at or above 75/);

  const m = describeSpec(spec({ direction: "short", signal: { type: "momentum", bars: 4, min_move_pct: 1.25 } })).join("\n");
  assert.match(m, /Opens a short when the price has fallen 1.25% or more over the last 4 candles\./);

  const e = describeSpec(spec({ direction: "long", signal: { type: "every", bars: 8 } })).join("\n");
  assert.match(e, /Opens a long every 8 candles/);

  const bare = describeSpec(spec({ exits: { stop_loss_pct: 2, take_profit_pct: undefined, trailing_stop_pct: undefined, max_hold_minutes: undefined }, risk: { cooldown_minutes: 0 } })).join("\n");
  assert.doesNotMatch(bare, /Take-profit|Trailing|still open after|Waits/);
});
