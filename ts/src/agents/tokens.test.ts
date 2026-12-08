import assert from "node:assert/strict";
import { test } from "node:test";
import { poolOf } from "./candles";
import { describeSpec } from "./english";
import { parseSpec } from "./spec";
import { choosePricePool, ensurePricePool, rankMovers, scanner, searchToken, setFetchForTests, SOL_MINT, tokensFromPools, USDC_MINT, venueOf, type ApiPoolList } from "./tokens";

const WOOF = "7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr";
const NEW = "NeWtoKeN1111111111111111111111111111111pump";
const tok = (mint: string, symbol: string) => ({ id: `solana_${mint}`, type: "token", attributes: { address: mint, name: symbol, symbol } });
const pool = (address: string, base: string, quote: string, dex: string, liq: number, vol: number, extra: Record<string, unknown> = {}) => ({
  id: `solana_${address}`,
  attributes: { address, base_token_price_usd: "0.5", quote_token_price_usd: "150", reserve_in_usd: String(liq), volume_usd: { h24: String(vol) }, price_change_percentage: { h24: "12.5" }, pool_created_at: "2026-12-09T00:00:00Z", ...extra },
  relationships: { base_token: { data: { id: `solana_${base}` } }, quote_token: { data: { id: `solana_${quote}` } }, dex: { data: { id: dex } } },
});
const FIXTURE: ApiPoolList = {
  data: [
    pool("PoolRay1111111111111111111111111111111111111", WOOF, SOL_MINT, "raydium", 900_000, 50_000),
    pool("PoolOrca111111111111111111111111111111111111", WOOF, USDC_MINT, "orca", 200_000, 10_000),
    pool("PoolPump111111111111111111111111111111111111", NEW, SOL_MINT, "pump-fun", 30_000, 80_000, { pool_created_at: "2026-12-09T00:50:00Z" }),
  ],
  included: [tok(WOOF, "WOOF"), tok(NEW, "NEW"), tok(SOL_MINT, "SOL"), tok(USDC_MINT, "USDC")],
};

test("venues: launchpads vs DEXes, unknown ids get a readable name", () => {
  assert.deepEqual(venueOf("pump-fun"), { name: "Pump.fun", kind: "launchpad" });
  assert.equal(venueOf("raydium-launchlab").kind, "launchpad");
  assert.equal(venueOf("meteora-dbc").kind, "launchpad");
  assert.deepEqual(venueOf("orca"), { name: "Orca", kind: "dex" });
  assert.deepEqual(venueOf("some-new-dex"), { name: "Some New Dex", kind: "dex" });
  assert.equal(venueOf("stonkfun").kind, "launchpad");
});

test("token names from creators are cleaned (no control or text-direction characters)", async () => {
  const { cleanText } = await import("./tokens");
  assert.equal(cleanText("\u202eBAG\u0007", 20), "BAG");
  assert.equal(cleanText("x".repeat(30), 20).length, 20);
});

test("pools grouped per token, deepest first; price pool = deepest USDC/SOL pool with trading", () => {
  const ts = tokensFromPools(FIXTURE);
  const woof = ts.find((t) => t.mint === WOOF)!;
  assert.equal(woof.pools.length, 2);
  assert.equal(woof.pools[0]!.dex, "Raydium");
  assert.equal(woof.liquidityUsd, 1_100_000);
  assert.equal(woof.arqenMarket, null);
  assert.equal(choosePricePool(woof.pools)!.quoteKind, "SOL");
  assert.equal(choosePricePool([{ ...woof.pools[0]!, volume24hUsd: 0 }, woof.pools[1]!])!.quoteKind, "USDC"); // dead pool skipped
  assert.equal(poolOf(WOOF).pool, "PoolRay1111111111111111111111111111111111111"); // remembered for candles
});

test("search by address, scanner by venue, movers need liquidity", async () => {
  const urls: string[] = [];
  setFetchForTests(async (u) => { urls.push(u); return FIXTURE; });
  const found = await searchToken(WOOF);
  assert.equal(found.length, 1);
  assert.match(urls[0]!, new RegExp(`/networks/solana/tokens/${WOOF}/pools`));
  await searchToken(WOOF);
  assert.equal(urls.length, 1, "cached");
  const launch = await scanner("new", "launchpads", Date.parse("2026-12-09T01:00:00Z"));
  assert.deepEqual(launch.map((t) => [t.symbol, t.pools[0]!.dex, t.ageMinutes]), [["NEW", "Pump.fun", 10]]);
  const dexes = await scanner("new", "dexes");
  assert.deepEqual(dexes.map((t) => t.symbol), ["WOOF"]);
  assert.deepEqual(rankMovers(tokensFromPools(FIXTURE)).map((t) => t.symbol), ["WOOF"]);
  await assert.rejects(() => scanner("hot" as "new"), /List must be new, trending or movers/);
});

test("a token strategy names the token and its venue in plain English", async () => {
  setFetchForTests(async () => FIXTURE);
  await ensurePricePool(WOOF);
  const r = parseSpec({ name: "Woof dip", market: WOOF, timeframe: "15m", signal: { type: "rsi" }, entry: { collateral_usd: 10, leverage: 1 }, exits: { stop_loss_pct: 10 }, risk: { capital_usd: 100, daily_loss_limit_usd: 20 } });
  assert.ok(r.ok);
  const lines = describeSpec(r.spec);
  assert.match(lines[0]!, /trades WOOF \(token 7GCi…W2hr\) on Solana using prices from its Raydium pool/);
  assert.match(lines[0]!, /Backtest and practice only/);
});

test("catalog: every strategy is a valid spec; perps ones are on Arqen markets", async () => {
  const { CATALOG } = await import("./catalog");
  const { isArqenMarket } = await import("./spec");
  assert.ok(CATALOG.length >= 6);
  assert.equal(new Set(CATALOG.map((c) => c.id)).size, CATALOG.length);
  for (const c of CATALOG) {
    const r = parseSpec(c.spec);
    assert.ok(r.ok, `${c.id}: ${r.ok ? "" : r.errors.join("; ")}`);
    if (c.category === "perps") assert.ok(!c.needsToken && isArqenMarket(r.spec.market));
    if (c.needsToken) {
      // the app swaps in the picked token's address (long, 1x for launchpad picks)
      const t = parseSpec({ ...c.spec, market: "4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R", direction: "long", entry: { ...c.spec.entry, leverage: 1 } });
      assert.ok(t.ok, `${c.id} with a token: ${t.ok ? "" : t.errors.join("; ")}`);
    }
  }
});
