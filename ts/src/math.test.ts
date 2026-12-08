// The same cases as programs/arqen-maker/src/math.rs tests: the TS mirror must agree with the chain.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  LONG, SHORT, borrowFee, closePnl, emergencyPnl, entryPrice, liquidationPnl, maxLeverageNow, nextEma,
  positionPnl, sizeFor, usdToScaled, liquidationPrice, PRICE_SCALE,
} from "./math";

const P = 2_000_000n;
const pos = (side: number, collateral: bigint, lev: bigint, price: bigint, capBps: bigint, rate = 0) => {
  const notional = collateral * lev;
  return { side, size: sizeFor(notional, price), notional, collateral, maxProfit: (collateral * capBps) / 10_000n, openedAt: 0n, borrowBpsPerHour: rate };
};

test("long and short pnl", () => {
  const up = (P * 110n) / 100n;
  assert.equal(positionPnl(pos(LONG, 100_000_000n, 3n, P, 30_000n), up, 0n), 30_000_000n);
  assert.equal(positionPnl(pos(SHORT, 100_000_000n, 3n, P, 30_000n), up, 0n), -30_000_000n);
});

test("caps hold both ways", () => {
  const l = pos(LONG, 100_000_000n, 5n, P, 5_000n);
  assert.equal(positionPnl(l, P * 3n, 0n), 50_000_000n);
  assert.equal(positionPnl(l, P / 10n, 0n), -100_000_000n);
});

test("borrow fee", () => {
  assert.equal(borrowFee(500_000_000n, 1n, 36_000n), 500_000n);
  assert.equal(positionPnl(pos(LONG, 100_000_000n, 5n, P, 30_000n, 1), P, 36_000n), -500_000n);
});

test("settlement rules", () => {
  assert.equal(closePnl(50n, 20n), 20n);
  assert.equal(closePnl(50n, -10n), 0n);
  assert.equal(closePnl(-30n, 10n), -30n);
  assert.equal(emergencyPnl(50n, 20n), 0n);
  assert.equal(emergencyPnl(10n, -30n), -30n);
  assert.equal(liquidationPnl(-80_000_000n, -20_000_000n, 100_000_000n, 500_000_000n, 1_000), null);
  assert.equal(liquidationPnl(-80_000_000n, -60_000_000n, 100_000_000n, 500_000_000n, 1_000), -80_000_000n);
});

test("entry gap → max leverage", () => {
  assert.equal(entryPrice(LONG, 100n, 102n), 102n);
  assert.equal(entryPrice(SHORT, 100n, 102n), 100n);
  assert.equal(maxLeverageNow(LONG, 100n, 102n, 50_000n), 50_000n);
  assert.equal(maxLeverageNow(LONG, 100n, 105n, 50_000n), 20_000n);
  assert.equal(maxLeverageNow(SHORT, 100n, 105n, 50_000n), 50_000n);
});

test("ema", () => {
  assert.equal(nextEma(0n, 100n, 5n), 100n);
  assert.equal(nextEma(100n, 200n, 60n), 150n);
  assert.equal(nextEma(100n, 200n, 500n), 200n);
});

test("usd parsing is exact", () => {
  assert.equal(usdToScaled("2"), 2n * PRICE_SCALE);
  assert.equal(usdToScaled("0.000012345678"), 12_345_678n);
  assert.equal(usdToScaled(1.5e-8), 15_000n);
  assert.equal(usdToScaled(187.42), 187_420_000_000_000n);
});

test("liquidation price", () => {
  // $100 at 5x long from $2: maintenance $50 → liquidated at −10 % = $1.80
  const l = pos(LONG, 100_000_000n, 5n, 2n * PRICE_SCALE, 20_000n);
  assert.equal(liquidationPrice(l, 1_000), 1_800_000_000_000n);
  const s = pos(SHORT, 100_000_000n, 5n, 2n * PRICE_SCALE, 20_000n);
  assert.equal(liquidationPrice(s, 1_000), 2_200_000_000_000n);
});
