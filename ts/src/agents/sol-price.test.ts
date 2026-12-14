// The SOL price for the agent wallet (sizing buys, showing the wallet in dollars): fast and never stuck behind the
// shared market-data queue. Jupiter's price first, then the slower source with a time limit, then the last known price.
import { test } from "node:test";
import assert from "node:assert/strict";
import { solPriceSource } from "./sol-price";

const WSOL = "So11111111111111111111111111111111111111112";
const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const jup = (usd: number | null, calls: string[] = []) => async (url: string) => {
  calls.push(url);
  if (usd === null) return { ok: false, status: 503, json: async () => ({}) };
  return { ok: true, status: 200, json: async () => ({ [WSOL]: { usdPrice: usd } }) };
};
const never = () => new Promise<Map<string, number>>(() => {});

test("Jupiter's price, then cached for 30 s (one call for many readers)", async () => {
  const calls: string[] = [];
  let t = 1_000_000;
  const p = solPriceSource({ fetch: jup(150, calls), fallback: never, now: () => t });
  const [a, b] = await Promise.all([p([WSOL]), p([WSOL])]);
  assert.equal(a.get(WSOL), 150);
  assert.equal(b.get(WSOL), 150);
  assert.equal(calls.length, 1);
  assert.match(calls[0]!, /lite-api\.jup\.ag\/price\/v3\?ids=So111/);
  t += 20_000;
  await p([WSOL]);
  assert.equal(calls.length, 1, "still cached");
  t += 15_000;
  await p([WSOL]);
  assert.equal(calls.length, 2, "refreshed after 30 s");
});

test("with a Jupiter key: the keyed host and header", async () => {
  const seen: Array<{ url: string; key?: string }> = [];
  const p = solPriceSource({
    fetch: async (url, init) => (seen.push({ url, key: init?.headers?.["x-api-key"] }), { ok: true, status: 200, json: async () => ({ [WSOL]: { usdPrice: 151 } }) }),
    fallback: never,
    jupKey: "k1",
  });
  assert.equal((await p([WSOL])).get(WSOL), 151);
  assert.match(seen[0]!.url, /^https:\/\/api\.jup\.ag\/price\/v3/);
  assert.equal(seen[0]!.key, "k1");
});

test("Jupiter down: the fallback source answers", async () => {
  const p = solPriceSource({ fetch: jup(null), fallback: async () => new Map([[WSOL, 149]]) });
  assert.equal((await p([WSOL])).get(WSOL), 149);
});

test("both slow or down: a time limit, then the last known price (up to 10 minutes old), else empty", async () => {
  let t = 1_000_000;
  let up = true;
  const p = solPriceSource({ fetch: async (u) => (up ? jup(152)(u) : new Promise(() => {})), fallback: never, now: () => t, timeoutMs: 50 });
  assert.equal((await p([WSOL])).get(WSOL), 152);
  up = false;
  t += 60_000;
  const t0 = Date.now();
  assert.equal((await p([WSOL])).get(WSOL), 152, "last known price");
  assert.ok(Date.now() - t0 < 1_000, "did not wait on the stuck sources");
  t += 11 * 60_000;
  assert.equal((await p([WSOL])).has(WSOL), false, "too old: no price rather than a wrong one");
});

test("a nonsense price is ignored", async () => {
  const p = solPriceSource({ fetch: jup(0), fallback: async () => new Map([[WSOL, 148]]) });
  assert.equal((await p([WSOL])).get(WSOL), 148);
});

test("other mints go to the fallback source unchanged", async () => {
  const asked: string[][] = [];
  const p = solPriceSource({ fetch: jup(150), fallback: async (m) => (asked.push(m), new Map([[BONK, 0.00001]])) });
  const got = await p([WSOL, BONK]);
  assert.equal(got.get(WSOL), 150);
  assert.equal(got.get(BONK), 0.00001);
  assert.deepEqual(asked, [[BONK]]);
});
