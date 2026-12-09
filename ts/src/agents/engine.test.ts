import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { usdToScaled } from "../math";
import { Engine, type Bar, type Brain, type EngineDeps, type LiveExec, type MarketState, type PosView } from "./engine";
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

function setup(o: { brain?: Brain; live?: Partial<LiveExec>; mode?: "paper" | "live"; deps?: Partial<EngineDeps> } = {}) {
  const store = new Store(null);
  let m = market(100);
  const calls: string[] = [];
  const live: LiveExec = {
    open: async (_o, _a, _m, side, collateral, lev, acceptable) => (calls.push(`open ${side} ${collateral} ${lev} ${acceptable}`), "sigOpen"),
    close: async () => (calls.push("close"), { tx: "sigClose", receivedUsd: 10.18 }),
    position: async () => null,
    ...o.live,
  };
  const engine = new Engine({ store, brain: o.brain ?? brain(), markets: async () => new Map([["SOL", m]]), live, agentSigner: async () => keypairSigner(agent), toPubkey: (s) => new PublicKey(s), log: () => {}, ...o.deps });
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

test("every candle close is recorded: no signal, blocked (with the signal it blocked), opened, holding", async () => {
  let signal: "long" | null = null;
  let gate = true;
  const { engine, s, store } = setup({
    brain: brain({
      entrySignal: () => (signal ? { side: signal, reason: "Open long: test." } : { side: null, reason: "No entry: inside the range." }),
      canEnter: () => (gate ? { ok: true, reason: "OK" } : { ok: false, reason: "Daily loss limit reached." }),
    }),
  });
  engine.start(s);
  await new Promise((r) => setTimeout(r, 5));
  await engine.tick(T0);
  await engine.tick(T0 + 61_000);
  assert.equal(s.lastCheck?.outcome, "no_signal");
  assert.equal(s.lastCheck?.reason, "No entry: inside the range.");
  assert.equal(s.lastCheck?.candleAt, T0);
  signal = "long";
  gate = false;
  await engine.tick(T0 + 121_000);
  assert.equal(s.lastCheck?.outcome, "blocked");
  assert.equal(s.lastCheck?.side, "long");
  assert.match(s.lastCheck!.reason, /^Daily loss limit reached\. \(Open long: test\.\)$/);
  assert.ok(store.d.activity.some((a) => a.text === "long signal blocked: Daily loss limit reached."));
  gate = true;
  await engine.tick(T0 + 181_000);
  assert.equal(s.lastCheck?.outcome, "opened");
  assert.ok(s.position);
  await engine.tick(T0 + 241_000);
  assert.equal(s.lastCheck?.outcome, "holding");
  assert.match(s.lastCheck!.reason, /^Holding a long from \$100\.00: now \$100\.00/);
  assert.deepEqual(s.checks!.map((c) => c.outcome), ["holding", "opened", "blocked", "no_signal"]);
  const ins = engine.insight(s);
  assert.equal(ins.recentChecks.length, 4);
  assert.equal(ins.nextCheckAt! % 60_000, 0);
});

test("a candle corrected from market data re-checks a strategy the live candle didn't trigger", async () => {
  const fetched: string[] = [];
  const { engine, s, store } = setup({
    brain: brain({
      // long only when the newest finished candle closed above 105 (the market's own candle did; ours didn't)
      entrySignal: (_s, bars) => (bars.at(-1)!.c > 105 ? { side: "long", reason: "Open long: closed above 105." } : { side: null, reason: "No entry: closed at or below 105." }),
      recent: async (market, tf) => {
        fetched.push(`${market}:${tf}`);
        return [{ t: T0, o: 100, h: 106, l: 99, c: 105.5 }];
      },
    }),
    deps: { correctDelayMs: 0 },
  });
  (s.spec as { timeframe: string }).timeframe = "5m";
  engine.start(s);
  await new Promise((r) => setTimeout(r, 5));
  await engine.tick(T0);
  await engine.tick(T0 + 300_500); // the 5m candle closes at 100 on our price
  assert.equal(s.lastCheck?.outcome, "no_signal");
  assert.equal(s.lastCheck?.source, "live");
  await new Promise((r) => setTimeout(r, 10)); // the market's candle arrives
  assert.deepEqual(fetched, ["SOL:5m"]);
  await engine.tick(T0 + 301_500);
  assert.equal(s.lastCheck?.outcome, "opened");
  assert.equal(s.lastCheck?.source, "market");
  assert.match(store.d.trades.at(-1)!.reason, /re-checked on the market's own candle/);
});

test("1-minute candles are not corrected (saves market data); no re-check without a correction", async () => {
  let calls = 0;
  const { engine, s } = setup({ brain: brain({ entrySignal: () => ({ side: null, reason: "No entry." }), recent: async () => (calls++, []) }), deps: { correctDelayMs: 0 } });
  engine.start(s);
  await new Promise((r) => setTimeout(r, 5));
  await engine.tick(T0);
  await engine.tick(T0 + 61_000);
  await new Promise((r) => setTimeout(r, 10));
  await engine.tick(T0 + 62_000);
  assert.equal(calls, 0);
  assert.equal(s.checks?.length, 1);
});
