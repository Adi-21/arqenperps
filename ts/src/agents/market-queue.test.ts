import assert from "node:assert/strict";
import { test } from "node:test";
import { getJson } from "./candles";

test("market-data calls go out one at a time, and background calls wait behind people", async () => {
  const sent: { url: string; at: number }[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    sent.push({ url: String(url), at: Date.now() });
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const bg = [1, 2, 3].map((i) => getJson(`https://x/bg${i}`, 40, true));
    const fg = [1, 2].map((i) => getJson(`https://x/fg${i}`, 40));
    await Promise.all([...bg, ...fg]);
    const order = sent.map((s) => s.url.replace("https://x/", ""));
    // the first background call may already be on its way; the people's calls go before the rest
    assert.deepEqual(order.slice(-2), ["bg2", "bg3"]);
    assert.ok(order.indexOf("fg1") < order.indexOf("bg2") && order.indexOf("fg2") < order.indexOf("bg2"));
    for (let i = 1; i < sent.length; i++) assert.ok(sent[i]!.at - sent[i - 1]!.at >= 35, `calls ${i - 1}→${i} too close`);
  } finally {
    globalThis.fetch = real;
  }
});
