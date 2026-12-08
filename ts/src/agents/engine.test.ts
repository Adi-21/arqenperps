import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { usdToScaled } from "../math";
import { Engine, type Bar, type Brain, type LiveExec, type MarketState, type PosView } from "./engine";
import { keypairSigner } from "./signer";
import { Store, type StrategyRow } from "./store";

const T0 = Date.UTC(2026, 11, 8, 12, 0, 0);
const owner = Keypair.generate().publicKey;
const agent = Keypair.generate();

function market(price: number, ema = price): MarketState {
  const now = BigInt(Math.floor(Date.now() / 1000));
  return {
    symbol: "SOL",
    address: PublicKey.unique(),
    market: {
      maxLeverageBps: 50_000, maintenanceBps: 100, maxOiBps: 10_000, maxPositionBps: 2_000, maxProfitBps: 30_000, tradingFeeBps: 10, borrowBpsPerHour: 0,
      riskMaxLeverageBps: 0, riskMaxOiBps: 0, paused: false, lpLiquidity: 1_000_000_000_000n, collateralHeld: 0n, reserved: 0n, protocolFees: 0n,
      longNotional: 0n, shortNotional: 0n, longSize: 0n, shortSize: 0n, openPositions: 0, collateralMint: PublicKey.unique(), feed: PublicKey.unique(),
    },
    feed: { price: usdToScaled(price), conf: 0n, ema: usdToScaled(ema), publishTs: now, sources: 3, testFeed: false },
  };
}

/** Long on every closed bar; close at +2 % or −5 %. */
const brain = (over: Partial<Brain> = {}): Brain => ({
  entrySignal: () => ({ side: "long", reason: "test signal" }),
  exitCheck: (_s, p: PosView, price) => (price >= p.entryPrice * 1.02 ? { close: true, reason: "take profit" } : price <= p.entryPrice * 0.95 ? { close: true, reason: "stop loss" } : { close: false, reason: "" }),
  canEnter: () => ({ ok: true, reason: "" }),
  history: async () => [] as Bar[],
  ...over,
});

function setup(o: { brain?: Brain; live?: Partial<LiveExec>; mode?: "paper" | "live" } = {}) {
  const store = new Store(null);
  let m = market(100);
  const calls: string[] = [];
  const live: LiveExec = {
    open: async (_o, _a, _m, side, collateral, lev, acceptable) => (calls.push(`open ${side} ${collateral} ${lev} ${acceptable}`), "sigOpen"),
    close: async () => (calls.push("close"), { tx: "sigClose", receivedUsd: 10.18 }),
    position: async () => null,
    ...o.live,
  };
  const engine = new Engine({ store, brain: o.brain ?? brain(), markets: async () => new Map([["SOL", m]]), live, agentSigner: async () => keypairSigner(agent), toPubkey: (s) => new PublicKey(s), log: () => {} });
  const s: StrategyRow = {
    id: "str_1", wallet: owner.toBase58(), name: "t", version: 1, specHash: "h", mode: o.mode ?? "paper", status: "stopped", createdBy: "test", createdAt: T0, updatedAt: T0, failures: 0,
    spec: { name: "t", market: "SOL", timeframe: "1m", entry: { collateral_usd: 10, leverage: 2, max_slippage_bps: 50 }, risk: { capital_usd: 100 } },
  };
  store.d.strategies.push(s);
  return { store, engine, s, calls, setPrice: (p: number, ema = p) => (m = market(p, ema)) };
}

test("practice: opens on a closed bar with the program's fee on top, closes at take profit with exact P&L", async () => {
  const { engine, s, store, setPrice } = setup();
  engine.start(s);
  await new Promise((r) => setTimeout(r, 5)); // warm-up (empty history)
  await engine.tick(T0);
  await engine.tick(T0 + 61_000); // first bar closes → long
  const pos = s.position as Record<string, number>;
  assert.equal(pos.entryPrice, 100);
  assert.equal(pos.notionalUsd, 20);
  assert.equal(pos.openFeeUsd, 0.02); // 10 bps of $20
  assert.equal(s.paper!.cashUsd, 100 - 10 - 0.02);
  setPrice(101);
  await engine.tick(T0 + 62_000);
  assert.ok(s.position);
  setPrice(102);
  await engine.tick(T0 + 63_000);
  assert.equal(s.position, null);
  // +2 % on $20 notional = +$0.40, close fee 10 bps = $0.02
  const close = store.d.trades.at(-1)!;
  assert.equal(close.action, "close");
  assert.ok(Math.abs(close.pnlUsd - 0.4) < 1e-6, String(close.pnlUsd));
  assert.ok(Math.abs(close.feeUsd - 0.02) < 1e-9);
  assert.ok(Math.abs(s.paper!.cashUsd - (100 - 0.02 + 0.4 - 0.02)) < 1e-6);
  assert.ok(Math.abs(s.dayPnlUsd! - 0.36) < 1e-6);
  assert.ok(store.d.activity.some((a) => /practice close long SOL/.test(a.text)));
});

test("practice: long entry uses the higher of live and average price, like the program", async () => {
  const { engine, s, setPrice } = setup();
  engine.start(s);
  await new Promise((r) => setTimeout(r, 5));
  setPrice(100, 100.5);
  await engine.tick(T0);
  await engine.tick(T0 + 61_000);
  assert.equal((s.position as Record<string, number>).entryPrice, 100.5);
});

test("practice: liquidation when both prices reach the maintenance margin", async () => {
  const { engine, s, store, setPrice } = setup({ brain: brain({ exitCheck: () => ({ close: false, reason: "" }) }) });
  (s.spec as { entry: { leverage: number } }).entry.leverage = 5;
  engine.start(s);
  await new Promise((r) => setTimeout(r, 5));
  await engine.tick(T0);
  await engine.tick(T0 + 61_000);
  setPrice(80); // −20 % at 5x = −100 %
  await engine.tick(T0 + 62_000);
  assert.equal(s.position, null);
  assert.match(store.d.trades.at(-1)!.reason, /liquidated/);
  assert.ok(Math.abs(s.paper!.cashUsd - (100 - 10 - 0.05)) < 1e-6);
});

test("paused: no new entries, but exits keep running", async () => {
  const { engine, s, setPrice } = setup();
  engine.start(s);
  await new Promise((r) => setTimeout(r, 5));
  await engine.tick(T0);
  await engine.tick(T0 + 61_000);
  assert.ok(s.position);
  engine.pause(s, "test");
  setPrice(94);
  await engine.tick(T0 + 62_000);
  assert.equal(s.position, null, "stop loss still fired while paused");
  await engine.tick(T0 + 121_000);
  assert.equal(s.position, null, "no new entry while paused");
});

test("live: opens through the agent with a slippage-bounded price, closes, P&L from what arrived", async () => {
  let onChain: Awaited<ReturnType<LiveExec["position"]>> = null;
  const { engine, s, calls, setPrice, store } = setup({ mode: "live", live: { position: async () => onChain } });
  engine.start(s);
  await new Promise((r) => setTimeout(r, 5));
  await engine.tick(T0);
  await engine.tick(T0 + 61_000);
  assert.match(calls[0]!, /^open long 10000000 20000 100500000000000$/); // $100 + 50 bps
  const p = s.position as Record<string, string>;
  onChain = { side: 0, collateral: 10_000_000n, notional: 20_000_000n, size: BigInt(p.size!), entryPrice: usdToScaled(100), maxProfit: 30_000_000n, openedAt: BigInt(p.openedAtSec!), borrowBpsPerHour: 0 };
  setPrice(102);
  await engine.tick(T0 + 62_000);
  assert.deepEqual(calls.slice(1), ["close"]);
  const c = store.d.trades.at(-1)!;
  assert.equal(c.tx, "sigClose");
  assert.ok(Math.abs(c.pnlUsd - (10.18 + 0.02 - 10)) < 1e-6);
});

test("live: a position that vanished on chain is recorded as closed outside the agent", async () => {
  const { engine, s, store } = setup({ mode: "live" });
  engine.start(s);
  await new Promise((r) => setTimeout(r, 5));
  await engine.tick(T0);
  await engine.tick(T0 + 61_000);
  assert.ok(s.position);
  (s.position as Record<string, number>).openedAt = T0; // older than 15 s
  await engine.tick(T0 + 90_000);
  assert.equal(s.position, null);
  assert.match(store.d.trades.at(-1)!.reason, /outside the agent/);
});

test("three failed trades pause the strategy with a plain reason; one live strategy per market", async () => {
  const { engine, s, store } = setup({ mode: "live", live: { open: async () => { throw new Error("Over the agent's daily limit"); } } });
  engine.start(s);
  await new Promise((r) => setTimeout(r, 5));
  for (let i = 0; i < 4; i++) await engine.tick(T0 + i * 61_000);
  assert.equal(s.status, "paused");
  assert.match(s.pausedReason!, /daily limit/);
  const s2 = { ...s, id: "str_2", status: "stopped" as const };
  store.d.strategies.push(s2);
  s.status = "running";
  assert.throws(() => engine.start(s2), /already trades SOL/);
});
