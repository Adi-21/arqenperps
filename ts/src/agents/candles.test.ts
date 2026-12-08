import { test } from "node:test";
import assert from "node:assert/strict";
import { aggregate, convertToUsd, fillGaps, POOLS } from "./candles";
import { MARKETS } from "./spec";

const M = 60_000;

test("every market has a pool", () => {
  for (const m of MARKETS) assert.match(POOLS[m].pool, /^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
});

test("fillGaps adds flat candles at the previous close", () => {
  const out = fillGaps(
    [
      { t: 0, o: 1, h: 2, l: 1, c: 2 },
      { t: 3 * M, o: 3, h: 3, l: 3, c: 3 },
    ],
    M,
  );
  assert.deepEqual(
    out.map((b) => [b.t / M, b.o, b.c]),
    [
      [0, 1, 2],
      [1, 2, 2],
      [2, 2, 2],
      [3, 3, 3],
    ],
  );
});

test("aggregate 1m → 5m", () => {
  const ones = Array.from({ length: 7 }, (_, i) => ({ t: (i + 3) * M, o: i + 1, h: i + 1.5, l: i + 0.5, c: i + 1.2, v: 1 }));
  const out = aggregate(ones, 5 * M);
  assert.deepEqual(out, [
    { t: 0, o: 1, h: 2.5, l: 0.5, c: 2.2, v: 2 }, // minutes 3,4
    { t: 5 * M, o: 3, h: 7.5, l: 2.5, c: 7.2, v: 5 }, // minutes 5–9
  ]);
});

test("SOL-priced candles → USD with SOL/USDC candles at the same times", () => {
  const tok = [
    { t: 0, o: 0.002, h: 0.0022, l: 0.0019, c: 0.0021 },
    { t: M, o: 0.0021, h: 0.0021, l: 0.0021, c: 0.0021 },
  ];
  const sol = [{ t: 0, o: 100, h: 102, l: 99, c: 101 }];
  const out = convertToUsd(tok, sol);
  assert.equal(out.length, 1); // no SOL candle at t = 1m → dropped
  const b = out[0]!;
  assert.ok(Math.abs(b.o - 0.2) < 1e-12);
  assert.ok(Math.abs(b.c - 0.2121) < 1e-12);
  assert.ok(Math.abs(b.h - 0.0022 * 100.5) < 1e-12);
  assert.ok(Math.abs(b.l - 0.0019 * 100.5) < 1e-12);
  assert.ok(b.l <= Math.min(b.o, b.c) && b.h >= Math.max(b.o, b.c));
});
