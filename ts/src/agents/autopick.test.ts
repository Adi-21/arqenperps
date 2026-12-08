import assert from "node:assert/strict";
import { test } from "node:test";
import { pickFromScanner } from "./server";
import type { TokenView } from "./tokens";

const tok = (symbol: string, liquidityUsd: number, volume24hUsd: number, priceUsd: number | null = 1): TokenView => ({
  mint: `${symbol}1111111111111111111111111111111`.slice(0, 32), symbol, name: symbol, priceUsd, liquidityUsd, volume24hUsd, change24hPct: 0,
  pools: [{ address: "P", dex: "Pump.fun", dexKind: "launchpad", quote: "SOL", liquidityUsd, volume24hUsd, createdAt: null } as unknown as TokenView["pools"][number]], arqenMarket: null,
});

test("auto-pick: skips thin or unpriced tokens; fresh launches → most traded, other lists → first in list", () => {
  const list = [tok("THIN", 500, 9_000), tok("NOPRICE", 90_000, 9_000, null), tok("A", 60_000, 1_000), tok("B", 70_000, 5_000)];
  assert.equal(pickFromScanner(list, 50_000, "trending")?.symbol, "A");
  assert.equal(pickFromScanner(list, 50_000, "new")?.symbol, "B");
  assert.equal(pickFromScanner(list, 100_000, "trending"), null);
});
