// The RPC pacer: never more than N in flight, never faster than the rate, trades first.
import assert from "node:assert/strict";
import { test } from "node:test";
import { costOf, createLimiter, pacedFetch } from "./keeper/paced";

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("costOf: a batch counts as its size; only send/confirm-path methods are urgent", () => {
  assert.deepEqual(costOf('{"jsonrpc":"2.0","id":"1","method":"sendTransaction","params":[]}'), { weight: 1, urgent: true });
  assert.deepEqual(costOf('[{"method":"getTransaction"},{"method":"getTransaction"},{"method":"getTransaction"}]'), { weight: 3, urgent: true });
  assert.deepEqual(costOf('{"method":"getProgramAccounts"}'), { weight: 1, urgent: false });
  assert.deepEqual(costOf(undefined), { weight: 1, urgent: false });
});

test("limiter: concurrency cap holds", async () => {
  const l = createLimiter(1_000, 2);
  let inFlight = 0;
  let peak = 0;
  const job = () =>
    l.run({ weight: 1, urgent: false, go: async () => {
      peak = Math.max(peak, ++inFlight);
      await tick(15);
      inFlight--;
    } });
  await Promise.all(Array.from({ length: 8 }, job));
  assert.equal(peak, 2);
});

test("limiter: rate cap holds (10/s → 15 calls take ≥ 0.5 s)", async () => {
  const l = createLimiter(10, 50);
  const t0 = Date.now();
  await Promise.all(Array.from({ length: 15 }, () => l.run({ weight: 1, urgent: false, go: async () => undefined })));
  assert.ok(Date.now() - t0 >= 450, `took ${Date.now() - t0} ms`);
});

test("limiter: urgent calls jump the queue", async () => {
  const l = createLimiter(1_000, 1);
  const order: string[] = [];
  const mk = (name: string, urgent: boolean) => l.run({ weight: 1, urgent, go: async () => { order.push(name); await tick(5); } });
  await Promise.all([mk("read1", false), mk("read2", false), mk("read3", false), mk("send", true)]);
  assert.deepEqual(order, ["read1", "send", "read2", "read3"]);
});

test("limiter: a failing call frees its slot and rejects only its caller", async () => {
  const l = createLimiter(1_000, 1);
  await assert.rejects(l.run({ weight: 1, urgent: false, go: async () => { throw new Error("boom"); } }), /boom/);
  assert.equal(await l.run({ weight: 1, urgent: false, go: async () => 7 }), 7);
});

test("limiter: pause holds new calls until it ends", async () => {
  const l = createLimiter(1_000, 4);
  l.pause(200);
  const t0 = Date.now();
  await l.run({ weight: 1, urgent: true, go: async () => undefined });
  assert.ok(Date.now() - t0 >= 180, `started after ${Date.now() - t0} ms`);
});

test("pacedFetch: a 429 pauses everyone, then the same call is retried and succeeds", async () => {
  const l = createLimiter(1_000, 4);
  let calls = 0;
  const fake = (async () => new Response("{}", { status: ++calls === 1 ? 429 : 200 })) as unknown as typeof fetch;
  const t0 = Date.now();
  const r = await pacedFetch(l, fake)("https://rpc", { method: "POST", body: '{"method":"getSlot"}' });
  assert.equal(r.status, 200);
  assert.equal(calls, 2);
  assert.ok(Date.now() - t0 >= 1_900, `retried after ${Date.now() - t0} ms`);
});

test("pacedFetch: gives up after its retries and hands back the 429", async () => {
  const l = createLimiter(1_000, 4);
  let calls = 0;
  const fake = (async () => (calls++, new Response("{}", { status: 429 }))) as unknown as typeof fetch;
  const r = await pacedFetch(l, fake, 0)("https://rpc", { method: "POST", body: "{}" });
  assert.equal(r.status, 429);
  assert.equal(calls, 1);
});
