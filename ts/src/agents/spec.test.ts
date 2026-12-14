import { test } from "node:test";
import assert from "node:assert/strict";
import { liquidationDistancePct, MARKET_PARAMS, paramsFor, isArqenMarket, marketSymbols, parseSpec } from "./spec";
import { BASE, merge, spec } from "./fixtures.test-util";

const errorsOf = (patch: Record<string, unknown>) => {
  const r = parseSpec(merge(patch));
  assert.equal(r.ok, false, "expected a refusal");
  return r.ok ? [] : r.errors;
};
const refuses = (patch: Record<string, unknown>, re: RegExp) => {
  const errs = errorsOf(patch);
  assert.ok(errs.some((e) => re.test(e)), `no error matching ${re}: ${JSON.stringify(errs)}`);
};

test("a good spec parses, with defaults filled in", () => {
  const r = parseSpec(BASE);
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.equal(r.spec.version, 1);
  assert.equal(r.spec.risk.max_open_positions, 1);
  const minimal = spec({
    timeframe: undefined,
    direction: undefined,
    entry: { collateral_usd: 10, leverage: 2.55, max_slippage_bps: undefined },
    risk: { capital_usd: 100, daily_loss_limit_usd: 10, cooldown_minutes: undefined },
  });
  assert.equal(minimal.entry.leverage, 2.55);
  assert.equal(minimal.timeframe, "15m");
  assert.equal(minimal.direction, "long");
  assert.equal(minimal.entry.max_slippage_bps, 20);
  assert.equal(minimal.risk.cooldown_minutes, 0);
});

test("every Arqen token is a market; leverage cap follows its preset", () => {
  assert.deepEqual([...marketSymbols()], ["BTC", "ETH", "SOL", "BONK", "WIF", "JUP", "PENGU", "FARTCOIN"]);
  assert.equal(MARKET_PARAMS.SOL.maxLeverageBps, 50_000);
  assert.equal(MARKET_PARAMS.BONK.maxLeverageBps, 30_000);
  assert.ok(spec({ market: "WIF", entry: { leverage: 3 } }));
  refuses({ market: "BONK", entry: { leverage: 4 } }, /^BONK allows at most 3x leverage\.$/);
  refuses({ market: "DOGE" }, /^Market must be one of BTC, ETH, SOL, BONK, WIF, JUP, PENGU, FARTCOIN, a Solana token address, or a Hyperliquid \/ Aster perp like HL:BTC or ASTER:ETH\.$/);
});

test("any Solana token by address: backtest/practice rules (up to 3x); Arqen token addresses become their market", () => {
  const mint = "7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr";
  const s = spec({ market: mint, entry: { leverage: 2 } });
  assert.equal(s.market, mint);
  refuses({ market: mint, entry: { leverage: 4 } }, /^This token allows at most 3x leverage\.$/);
  assert.equal(spec({ market: "So11111111111111111111111111111111111111112" }).market, "SOL");
  assert.equal(spec({ market: "sol" }).market, "SOL");
  assert.equal(paramsFor(mint).maxLeverageBps, 30_000);
  assert.ok(isArqenMarket("SOL") && !isArqenMarket(mint));
});

test("refusals, in plain words", () => {
  refuses({ entry: { leverage: 6 } }, /^Leverage must be between 1x and 5x\.$/);
  refuses({ entry: { leverage: 2.555 } }, /at most 2 decimals/);
  refuses({ entry: { collateral_usd: 0.5 } }, /^Collateral must be between 1 USDC and 1000000 USDC\.$/);
  refuses({ entry: { collateral_usd: 600 } }, /^Collateral per trade \(\$600\) is more than your capital \(\$500\)\.$/);
  refuses({ exits: { stop_loss_pct: undefined } }, /^Stop-loss is required\.$/);
  refuses({ risk: { capital_usd: 500, daily_loss_limit_usd: undefined } }, /^Daily loss limit is required\.$/);
  refuses({ risk: { max_open_positions: 2 } }, /^Only one open trade per market is allowed\.$/);
  refuses({ signal: { type: "ma_cross", fast: 30, slow: 10 } }, /fast average must be shorter/);
  refuses({ signal: { type: "rsi", period: 14, below: 70, above: 30 } }, /RSI buy level must be below/);
  refuses({ signal: { type: "every", bars: 4 }, direction: "both" }, /needs one direction/);
  refuses({ signal: { type: "fibonacci" } }, /^Signal type must be breakout, ma_cross, rsi, momentum, every or outlook\.$/);
  refuses({ exits: { stop_loss_pct: 2, take_profit: [{ at_pct: 3, sell_pct: 50 }] } }, /^Unknown setting: take_profit\.$/);
  refuses({ timeframe: "4h" }, /^Timeframe must be 1m, 5m, 15m or 1h\.$/);
  refuses({ name: "" }, /^Give the strategy a name\.$/);
});

test("stop-loss must act before liquidation", () => {
  // SOL (maintenance 10%): at 5x liquidation comes after a 1/5 − 10% = 10% move.
  assert.ok(Math.abs(liquidationDistancePct(5, MARKET_PARAMS.SOL) - 10) < 1e-9);
  assert.ok(Math.abs(liquidationDistancePct(3, MARKET_PARAMS.SOL) - 23.333333) < 1e-5);
  refuses({ entry: { leverage: 5 }, exits: { stop_loss_pct: 10 } }, /^At 5x the position is liquidated after a 10% move, so a 10% stop-loss would never act\./);
  assert.ok(spec({ entry: { leverage: 5 }, exits: { stop_loss_pct: 9.9 } }));
  // BONK (maintenance 15%) at 3x: 33.33% − 15% = 18.33%.
  refuses({ market: "BONK", exits: { stop_loss_pct: 19 } }, /liquidated after a 18\.33% move/);
});

test("checks against a market's live settings", () => {
  const live = { ...MARKET_PARAMS.SOL, maxLeverageBps: 20_000 };
  const r = parseSpec(BASE, live);
  assert.equal(r.ok, false);
  if (!r.ok) assert.deepEqual(r.errors, ["SOL allows at most 2x leverage."]);
});
