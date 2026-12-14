import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { usdToScaled } from "../math";
import { Engine, type Bar, type Brain, type LiveExec, type MarketState, type PosView } from "./engine";
import { keypairSigner } from "./signer";
import type { SpotExec, SpotFill } from "./spot";
import { Store, UserError, type StrategyRow } from "./store";

const T0 = Date.UTC(2026, 11, 14, 12, 0, 0);
const owner = Keypair.generate().publicKey.toBase58();
const MINT = Keypair.generate().publicKey.toBase58();

function market(price: number): MarketState {
  const now = BigInt(Math.floor(Date.now() / 1000));
  return {
    symbol: MINT,
    address: new PublicKey(MINT),
    market: {
      maxLeverageBps: 30_000, maintenanceBps: 100, maxOiBps: 10_000, maxPositionBps: 10_000, maxProfitBps: 1_000_000, tradingFeeBps: 10, borrowBpsPerHour: 0,
      riskMaxLeverageBps: 0, riskMaxOiBps: 0, paused: false, lpLiquidity: 10n ** 15n, collateralHeld: 0n, reserved: 0n, protocolFees: 0n,
      longNotional: 0n, shortNotional: 0n, longSize: 0n, shortSize: 0n, openPositions: 0, collateralMint: PublicKey.default, feed: PublicKey.default,
    },
    feed: { price: usdToScaled(price.toFixed(12)), conf: 0n, ema: usdToScaled(price.toFixed(12)), publishTs: now, sources: 2, testFeed: false },
  } as unknown as MarketState;
}

const brain = (over: Partial<Brain> = {}): Brain => ({
  entrySignal: () => ({ side: "long", reason: "test signal" }),
  exitCheck: (_s, p: PosView, price) => (price >= p.entryPrice * 1.1 ? { close: true, reason: "take profit" } : price <= p.entryPrice * 0.9 ? { close: true, reason: "stop loss" } : { close: false, reason: "" }),
  canEnter: () => ({ ok: true, reason: "" }),
  history: async () => [] as Bar[],
  ...over,
});

const noLive: LiveExec = {
  open: async () => assert.fail("perps live must not be used for a token"),
  close: async () => assert.fail("perps live must not be used for a token"),
  position: async () => null,
};

function setup(o: { brain?: Brain; spot?: Partial<SpotExec>; direction?: string } = {}) {
  const store = new Store(null);
  let m = market(0.01);
  const calls: string[] = [];
  let held = 0n;
  const fill = (over: Partial<SpotFill>): SpotFill => ({ tx: "sig", tokensRaw: 0n, decimals: 6, lamports: 0n, usd: 0, priceUsd: 0, ...over });
  const spot: SpotExec = {
    address: async () => "W",
    ensure: async () => "W",
    // $20 buys 1,960 tokens at $0.0102 each (price moved up a little + costs)
    buy: async (_o, mint, usd, slip) => (calls.push(`buy ${mint === MINT} ${usd} ${slip}`), (held = 1_960_000_000n), fill({ tx: "sigBuy", tokensRaw: held, lamports: 100_000_000n, usd: 20, priceUsd: 20 / 1960 })),
    sell: async (_o, _mint, slip) => (calls.push(`sell ${slip}`), (held = 0n), fill({ tx: "sigSell", tokensRaw: 1_960_000_000n, lamports: 110_000_000n, usd: 22, priceUsd: 22 / 1960 })),
    holding: async () => held,
    view: async () => assert.fail("not used"),
    withdraw: async () => assert.fail("not used"),
    ...o.spot,
  };
  const engine = new Engine({ store, brain: o.brain ?? brain(), markets: async () => new Map([[MINT, m]]), live: noLive, spot, agentSigner: async () => keypairSigner(Keypair.generate()), toPubkey: (s) => new PublicKey(s), log: () => {} });
  const s: StrategyRow = {
    id: "str_s", wallet: owner, name: "spot", version: 1, specHash: "h", mode: "live", status: "stopped", createdBy: "test", createdAt: T0, updatedAt: T0, failures: 0,
    spec: { name: "spot", market: MINT, timeframe: "1m", direction: o.direction ?? "long", entry: { collateral_usd: 20, leverage: 1, max_slippage_bps: 200 }, risk: { capital_usd: 100 } },
  };
  store.d.strategies.push(s);
  return { store, engine, s, calls, setPrice: (p: number) => (m = market(p)), setHeld: (h: bigint) => (held = h) };
}

async function opened(engine: Engine, s: StrategyRow) {
  engine.start(s);
  await new Promise((r) => setTimeout(r, 5));
  await engine.tick(T0);
  await engine.tick(T0 + 61_000);
}

test("spot live: buys through the agent wallet (never the perps path), position from the real fill", async () => {
  const { engine, s, calls, store } = setup();
  await opened(engine, s);
  assert.deepEqual(calls, ["buy true 20 200"]);
  const pos = s.position as { entryPrice: number; collateralUsd: number; spot: { tokensRaw: string } };
  assert.ok(Math.abs(pos.entryPrice - 20 / 1960) < 1e-12);
  assert.equal(pos.collateralUsd, 20);
  assert.equal(pos.spot.tokensRaw, "1960000000");
  const t = store.d.trades.at(-1)!;
  assert.equal(t.action, "open");
  assert.equal(t.tx, "sigBuy");
  assert.equal(t.mode, "live");
  const v = engine.view(s)!;
  assert.equal(v.kind, "spot");
  assert.equal(v.leverage, 1);
  assert.equal(v.liquidationPrice, null);
});

test("spot live: take profit sells everything; P&L = SOL back − SOL paid (chain truth)", async () => {
  const { engine, s, calls, store, setPrice } = setup();
  await opened(engine, s);
  setPrice(0.0115); // +12.7 % over the fill price
  await engine.tick(T0 + 62_000);
  assert.equal(s.position, null);
  assert.equal(calls.at(-1), "sell 300"); // sells allow at least 3 % slippage so exits get out
  const close = store.d.trades.at(-1)!;
  assert.equal(close.action, "close");
  assert.equal(close.tx, "sigSell");
  assert.ok(Math.abs(close.pnlUsd - 2) < 1e-9, String(close.pnlUsd));
  assert.equal(close.feeUsd, 0);
  assert.equal(engine.money(s).realizedUsd, 2);
});

test("spot live: open P&L is the price move on what was paid", async () => {
  const { engine, s, setPrice } = setup();
  await opened(engine, s);
  setPrice((20 / 1960) * 1.05);
  await engine.tick(T0 + 62_000);
  const money = engine.money(s);
  assert.ok(Math.abs((money.openPnlUsd ?? 0) - 1) < 0.01, String(money.openPnlUsd));
});

test("spot live: a short signal never sells what it doesn't hold", async () => {
  const { engine, s, calls } = setup({ brain: brain({ entrySignal: () => ({ side: "short", reason: "down" }) }) });
  await opened(engine, s);
  assert.deepEqual(calls, []);
  assert.ok(!s.position);
  assert.equal(s.lastCheck?.outcome, "skipped");
});

test("spot live: a refused buy shows the plain reason and opens nothing", async () => {
  const { engine, s } = setup({ spot: { buy: async () => { throw new UserError("buy over the $100 per-day limit"); } } });
  await opened(engine, s);
  assert.ok(!s.position);
  assert.match(s.lastCheck!.reason, /per-day limit/);
});

test("spot live: a failed sell waits 10 s before trying again, then closes", async () => {
  let fails = 1;
  let tries = 0;
  const { engine, s, setPrice } = setup();
  const sellOk = (engine as unknown as { d: { spot: SpotExec } }).d.spot.sell;
  (engine as unknown as { d: { spot: SpotExec } }).d.spot.sell = async (...a) => {
    tries++;
    if (fails-- > 0) throw new Error("network");
    return sellOk(...a);
  };
  await opened(engine, s);
  setPrice(0.0115);
  await engine.tick(T0 + 62_000); // fails
  assert.ok(s.position);
  await engine.tick(T0 + 63_000); // within 10 s: no new try
  assert.ok(s.position);
  assert.equal(tries, 1);
  await engine.tick(T0 + 73_000);
  assert.equal(s.position, null);
});

test("spot live: tokens gone from the wallet (withdrawn by the owner) → the trade is closed, no sell", async () => {
  const { engine, s, calls, store, setHeld } = setup();
  await opened(engine, s);
  setHeld(0n);
  // under 60 s after the buy: not yet (the chain may lag)
  await engine.tick(T0 + 61_000 + 31_000);
  assert.ok(s.position);
  await engine.tick(T0 + 61_000 + 65_000);
  assert.equal(s.position, null);
  assert.ok(!calls.some((c) => c.startsWith("sell")));
  assert.match(store.d.trades.at(-1)!.reason, /left the agent wallet/);
  assert.equal(s.status, "paused", "the owner took over: no new buys until resumed");
  assert.equal(calls.filter((c) => c.startsWith("buy")).length, 1);
});
