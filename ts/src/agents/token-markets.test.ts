import { test } from "node:test";
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";
import { quoteOpen, LONG } from "../math";
import { Engine, type Bar, type Brain, type LiveExec } from "./engine";
import { keypairSigner } from "./signer";
import { Store, type StrategyRow } from "./store";
import { practiceMarket, TokenMarkets } from "./token-markets";
import { Keypair } from "@solana/web3.js";

const WOOF = "7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr";
const row = (over: Partial<StrategyRow>): StrategyRow => ({
  id: "str_t", wallet: Keypair.generate().publicKey.toBase58(), name: "t", version: 1, specHash: "h", mode: "paper", status: "running", createdBy: "test", createdAt: 0, updatedAt: 0, failures: 0,
  spec: { name: "t", market: WOOF, timeframe: "1m", entry: { collateral_usd: 10, leverage: 1, max_slippage_bps: 100 }, risk: { capital_usd: 100 } }, ...over,
});

test("a practice market for a tiny-priced token quotes like a real one (3x cap, fee), never limited by pool size", () => {
  const now = Math.floor(Date.now() / 1000);
  const m = practiceMarket(WOOF, 0.00001768, now)!;
  assert.equal(m.symbol, WOOF);
  const q = quoteOpen(m.market, m.feed, LONG, 50_000_000n, 30_000n, BigInt(now));
  assert.ok(q.ok, q.message);
  assert.equal(q.fee, 150_000n); // 0.1% of $150
  assert.equal(quoteOpen(m.market, m.feed, LONG, 10_000_000n, 40_000n, BigInt(now)).ok, false); // 4x > 3x
  assert.equal(practiceMarket("not-a-key", 1, now), null);
});

test("only tokens with running practice get prices; Arqen markets and live strategies are left alone", async () => {
  const store = new Store(null);
  store.d.strategies.push(row({}), row({ id: "s2", spec: { market: "SOL" } }), row({ id: "s3", status: "stopped", spec: { market: "So11111111111111111111111111111111111111112" } }));
  const asked: string[][] = [];
  const tm = new TokenMarkets(store, async (mints) => (asked.push(mints), new Map([[WOOF, 0.5]])));
  const out = await tm.add(new Map(), 1_000_000);
  assert.deepEqual(asked, [[WOOF]]);
  assert.ok(out.get(WOOF));
  await tm.add(new Map(), 1_005_000);
  assert.equal(asked.length, 1, "refreshes at most every 15 s");
});

test("a slow price source never holds the engine's loop for more than a moment", async () => {
  const store = new Store(null);
  store.d.strategies.push(row({}));
  let release: () => void = () => {};
  const tm = new TokenMarkets(store, () => new Promise((r) => { release = () => r(new Map([[WOOF, 0.5]])); }));
  const t = Date.now();
  const out = await tm.add(new Map(), 1_000_000);
  assert.ok(Date.now() - t < 1_000, `waited ${Date.now() - t} ms`);
  assert.equal(out.get(WOOF), undefined, "no price yet: the token just waits for a later tick");
  release();
  await new Promise((r) => setTimeout(r, 5));
  assert.ok((await tm.add(new Map(), 1_001_000)).get(WOOF), "the refresh lands on a later tick");
});

test("engine practices a token strategy end to end on its practice market", async () => {
  const store = new Store(null);
  const s = row({ status: "stopped" });
  store.d.strategies.push(s);
  let price = 0.5;
  const tm = new TokenMarkets(store, async () => new Map([[WOOF, price]]));
  const brain: Brain = {
    entrySignal: () => ({ side: "long", reason: "test signal" }),
    exitCheck: (_s, p, px) => (px >= p.entryPrice * 1.02 ? { close: true, reason: "take profit" } : { close: false, reason: "" }),
    canEnter: () => ({ ok: true, reason: "" }),
    history: async () => [] as Bar[],
  };
  const live: LiveExec = { open: async () => { throw new Error("no live"); }, close: async () => { throw new Error("no live"); }, position: async () => null };
  let clock = Date.now();
  const engine = new Engine({ store, brain, markets: () => tm.add(new Map(), clock), live, agentSigner: async () => keypairSigner(Keypair.generate()), toPubkey: (x) => new PublicKey(x), log: () => {} });
  engine.start(s);
  await new Promise((r) => setTimeout(r, 5));
  const t0 = clock;
  await engine.tick(t0);
  await engine.tick((clock = t0 + 61_000));
  assert.equal(store.d.trades.filter((t) => t.action === "open").length, 1, "opened a practice trade");
  price = 0.52;
  await engine.tick((clock = t0 + 80_000)); // next refresh (15 s) picks up the new price
  await new Promise((r) => setTimeout(r, 5));
  await engine.tick((clock = t0 + 81_000));
  assert.equal(store.d.trades.filter((t) => t.action === "close").length, 1, "closed at take profit");
});
