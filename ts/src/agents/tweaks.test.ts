import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { usdToScaled } from "../math";
import { backtest } from "./backtest";
import { Engine, type Brain, type LiveExec, type MarketState } from "./engine";
import { describeSpec } from "./english";
import { canEnter, entrySignal, exitCheck, stopLevel, type Bar } from "./signals";
import { keypairSigner } from "./signer";
import { MARKET_PARAMS, parseSpec, type PerpStrategySpec } from "./spec";
import { Store, type StrategyRow } from "./store";
import { addTweak, approveTweak, removeTweak, TOOLS, runTool, type AgentCore, type Caller, type ToolCtx } from "./tools";
import { applyTweaks, isRiskier, TweakInput } from "./tweaks";
import { fromCloses, randomWalk, spec } from "./fixtures.test-util";

const H = 3_600_000;
const pos = (side: "long" | "short", entry: number, peak = entry, trough = entry) => ({ side, entryPrice: entry, openedAt: 0, peakPrice: peak, troughPrice: trough });

test("break-even stop: moves to the entry once the price moved far enough, never away from the trade", () => {
  const s = spec({ exits: { stop_loss_pct: 2, take_profit_pct: undefined, trailing_stop_pct: undefined, max_hold_minutes: undefined, breakeven_after_pct: 1 } });
  assert.deepEqual(stopLevel(s, pos("long", 100, 100.5)), { level: 98, kind: "stop_loss" });
  assert.deepEqual(stopLevel(s, pos("long", 100, 101)), { level: 100, kind: "breakeven_stop" });
  const x = exitCheck(s, pos("long", 100, 101.5), 99.99, 0);
  assert.equal(x.kind, "breakeven_stop");
  assert.match(x.reason, /^Break-even stop: price \$99\.9900 came back to the entry \$100\.00 after moving 1% in the trade's favour\.$/);
  assert.equal(exitCheck(s, pos("long", 100, 100.9), 99, 0).close, false);
  // shorts mirror it; a lock keeps some profit
  const lock = spec({ exits: { stop_loss_pct: 2, take_profit_pct: undefined, trailing_stop_pct: undefined, max_hold_minutes: undefined, breakeven_after_pct: 2, breakeven_lock_pct: 0.5 } });
  assert.deepEqual(stopLevel(lock, pos("short", 100, 100, 97.9)), { level: 99.5, kind: "breakeven_stop" });
  assert.match(exitCheck(lock, pos("short", 100, 100, 97.9), 99.6, 0).reason, /^Profit lock:/);
  assert.ok(describeSpec(lock).some((l) => /^Profit lock: once the price moves 2% in the trade's favour, the stop moves to the entry price plus 0\.5%\.$/.test(l)));
  assert.ok(!parseSpec({ ...lock, exits: { ...lock.exits, breakeven_lock_pct: 3 } }).ok, "lock must be below the trigger");
});

test("backtest: a break-even stop turns a round trip into a fees-only loss", () => {
  const sp = spec({
    timeframe: "1h", direction: "long", signal: { type: "every", bars: 1000 }, trend_filter: undefined,
    entry: { collateral_usd: 100, leverage: 2, max_slippage_bps: 20 },
    exits: { stop_loss_pct: 5, take_profit_pct: undefined, trailing_stop_pct: undefined, max_hold_minutes: undefined },
    risk: { capital_usd: 1000, daily_loss_limit_usd: 500, cooldown_minutes: 0 },
  });
  // signal at the first close, fills at 100, rallies to 102, falls back to 96
  const bars: Bar[] = fromCloses([100, 100, 102, 99, 96], H);
  const plain = backtest(sp, bars, MARKET_PARAMS.SOL, { slippageBps: 0 });
  const be = backtest({ ...sp, exits: { ...sp.exits, breakeven_after_pct: 1 } }, bars, MARKET_PARAMS.SOL, { slippageBps: 0 });
  assert.equal(be.trades[0]!.exit, "breakeven_stop");
  assert.equal(be.trades[0]!.exitPrice, 100);
  assert.ok(be.trades[0]!.pnlUsd > plain.trades[0]!.pnlUsd);
  assert.ok(be.trades[0]!.pnlUsd < 0 && be.trades[0]!.pnlUsd > -1, String(be.trades[0]!.pnlUsd)); // fees + borrow only
});

test("trading hours and rest after losses gate new entries (backtest and live share it)", () => {
  const s = spec({ entry_hours: { from_utc: 22, to_utc: 6 }, risk: { capital_usd: 500, daily_loss_limit_usd: 25, cooldown_minutes: 0, rest_after_losses: 2, rest_minutes: 90 } });
  const at = (h: number) => Date.UTC(2026, 11, 10, h, 30);
  assert.equal(canEnter(s, { dayPnlUsd: 0, lastLossAt: null }, at(23)).ok, true);
  assert.equal(canEnter(s, { dayPnlUsd: 0, lastLossAt: null }, at(3)).ok, true);
  assert.equal(canEnter(s, { dayPnlUsd: 0, lastLossAt: null }, at(12)).reason, "Outside your trading hours (22:00–06:00 UTC).");
  const lost = at(1) - 30 * 60_000;
  assert.equal(canEnter(s, { dayPnlUsd: -2, lastLossAt: lost, lossStreak: 2 }, at(1)).reason, "Resting after 2 losing trades in a row until 02:30 UTC.");
  assert.equal(canEnter(s, { dayPnlUsd: -2, lastLossAt: lost, lossStreak: 1 }, at(1)).ok, true);
  assert.equal(canEnter(s, { dayPnlUsd: -2, lastLossAt: lost, lossStreak: 2 }, at(3)).ok, true);
  assert.ok(describeSpec(s).includes("Only opens new trades between 22:00 and 06:00 UTC."));
  assert.ok(describeSpec(s).includes("After 2 losing trades in a row, rests 90 minutes (1 hour 30 min) before the next trade."));
});

test("skip wild markets: a huge last candle blocks the entry with a plain reason", () => {
  const calm = randomWalk(400, 900_000, 4);
  const last = calm.at(-1)!;
  const wild = [...calm, { t: last.t + 900_000, o: last.c, h: last.c * 1.12, l: last.c * 0.99, c: last.c * 1.1 }];
  const s = spec({ direction: "long", signal: { type: "momentum", bars: 1, min_move_pct: 1 }, trend_filter: undefined, skip_wild: true });
  const r = entrySignal(s, wild);
  assert.equal(r.side, null);
  assert.match(r.reason, /but the market is wild right now \(candles move about [\d.]+%, more than in \d+% of the last 200\)\.$/);
  assert.equal(entrySignal({ ...s, skip_wild: undefined }, wild).side, "long");
});

test("tweaks lay on the saved rules; riskier vs safer is judged on the result", () => {
  const base = spec();
  const t = (x: unknown) => ({ ...TweakInput.parse(x), status: "active" as const, params: (({ kind: _k, ...p }) => p)(TweakInput.parse(x) as Record<string, unknown>) as Record<string, number | string> });
  const eff = (xs: unknown[]) => parseSpec(applyTweaks(base, xs.map(t))) as { ok: true; spec: PerpStrategySpec };
  const tighter = eff([{ kind: "stop", pct: 1 }, { kind: "breakeven", after_pct: 1 }, { kind: "read_agrees" }]);
  assert.equal(tighter.spec.exits.stop_loss_pct, 1);
  assert.equal(tighter.spec.outlook_filter?.min_edge_pct, 55);
  assert.equal(isRiskier(base, tighter.spec), false);
  assert.equal(isRiskier(tighter.spec, base), true, "removing them is riskier");
  assert.equal(isRiskier(base, eff([{ kind: "stop", pct: 3 }]).spec), true);
  assert.equal(isRiskier(base, eff([{ kind: "size", collateral_usd: 80 }]).spec), true);
  assert.equal(isRiskier(base, eff([{ kind: "size", collateral_usd: 20 }]).spec), false);
  assert.equal(isRiskier(base, eff([{ kind: "direction", side: "long" }]).spec), false, "both → long narrows");
  assert.equal(isRiskier(eff([{ kind: "direction", side: "long" }]).spec, base), true);
  assert.equal(isRiskier(base, eff([{ kind: "take_profit", pct: 9 }]).spec), false, "take-profit is neither");
  assert.equal(isRiskier(base, eff([{ kind: "hours", from_utc: 8, to_utc: 20 }]).spec), false);
  // a stop beyond liquidation is refused by the normal spec check
  const bad = parseSpec(applyTweaks(base, [t({ kind: "stop", pct: 40 })]));
  assert.ok(!bad.ok && bad.errors.some((e) => /liquidated/.test(e)));
});

// ---------- tools: who may change what ----------

function toolCtx(mode: "paper" | "live" = "paper") {
  const store = new Store(null);
  const core = { parseSpec: (x: unknown) => parseSpec(x), describe: (x: unknown) => describeSpec(x as PerpStrategySpec) } as unknown as AgentCore;
  const ctx: ToolCtx = { store, core, engine: { start() {}, pause() {}, end: async () => "" }, agentOf: () => null };
  const sp = spec();
  const s: StrategyRow = {
    id: "str_t", wallet: "W", name: "SOL breakout", spec: sp, version: 1, specHash: "h", mode, status: "running", createdBy: "t", createdAt: 0, updatedAt: 0, failures: 0,
    ...(mode === "live" ? { liveRequest: { id: "req", version: 1, specHash: "h", requestedAt: 0, requestedBy: "t", status: "approved" as const, caps: { perTradeUsd: 60, perDayUsd: 200, maxLeverage: 3, budgetUsd: 500, days: 7 } } } : {}),
  };
  store.d.strategies.push(s);
  return { ctx, s };
}
const owner: Caller = { wallet: "W", source: "Arqen app", scopes: ["read", "build", "paper", "request_live"], owner: true };
const claude: Caller = { wallet: "W", source: "Claude", scopes: ["read", "build", "paper", "request_live"] };

test("the owner's changes apply at once; an AI's riskier change on real money waits for the owner", () => {
  const { ctx, s } = toolCtx("live");
  const safe = addTweak(ctx, claude, s, TweakInput.parse({ kind: "breakeven", after_pct: 1 }));
  assert.equal(safe.pending, false);
  assert.equal(safe.tweak.safer, true);
  const risky = addTweak(ctx, claude, s, TweakInput.parse({ kind: "stop", pct: 3 }));
  assert.equal(risky.pending, true);
  assert.equal(s.tweaks!.filter((t) => t.status === "active").length, 1);
  assert.throws(() => approveTweak(ctx, claude, s, risky.tweak.id), /Only the owner can approve/);
  approveTweak(ctx, owner, s, risky.tweak.id);
  assert.deepEqual(s.tweaks!.map((t) => [t.kind, t.status]), [["stop", "active"], ["breakeven", "active"]]);
  // an AI can't remove a safety change on real money; the owner can
  assert.throws(() => removeTweak(ctx, claude, s, safe.tweak.id), /makes this real-money strategy riskier/);
  removeTweak(ctx, owner, s, safe.tweak.id);
  assert.equal(s.tweaks!.length, 1);
  // size above the signed per-trade limit is refused outright
  assert.throws(() => addTweak(ctx, owner, s, TweakInput.parse({ kind: "size", collateral_usd: 80 })), /above the \$60 per trade you signed/);
  assert.ok(s.changes!.some((c) => c.by === "Claude" && /waiting for your approval/.test(c.text)));
  assert.ok(ctx.store.d.activity.some((a) => /approved "Stop-loss 3%" from Claude/.test(a.text)));
});

test("practice: an AI's riskier change applies at once; same kind replaces; bad mixes are refused in plain words", () => {
  const { ctx, s } = toolCtx("paper");
  assert.equal(addTweak(ctx, claude, s, TweakInput.parse({ kind: "stop", pct: 3 })).pending, false);
  addTweak(ctx, claude, s, TweakInput.parse({ kind: "stop", pct: 1.5 }));
  assert.deepEqual(s.tweaks!.map((t) => t.label), ["Stop-loss 1.5%"]);
  assert.throws(() => addTweak(ctx, owner, s, TweakInput.parse({ kind: "stop", pct: 40 })), /liquidated after a/);
  assert.throws(() => addTweak(ctx, owner, s, TweakInput.parse({ kind: "close_by", at: Date.now() - 1 })), /between a minute and 7 days/);
});

test("set_goal: floor below the goal; an AI can't lower the floor on real money", async () => {
  const { ctx, s } = toolCtx("live");
  const set = TOOLS.find((t) => t.name === "set_goal")!;
  assert.match((await runTool(ctx, owner, set, { strategy_id: s.id, take_home_usd: 600, floor_usd: 700 })).summary, /floor must be below/);
  const ok = await runTool(ctx, owner, set, { strategy_id: s.id, take_home_usd: 600, floor_usd: 450 });
  assert.equal(ok.isError, undefined);
  assert.deepEqual([s.goal!.takeHomeUsd, s.goal!.floorUsd], [600, 450]);
  assert.match((await runTool(ctx, claude, set, { strategy_id: s.id, take_home_usd: 600, floor_usd: 400 })).summary, /needs the owner/);
  assert.equal((await runTool(ctx, claude, set, { strategy_id: s.id, take_home_usd: 650, floor_usd: 470 })).isError, undefined, "raising the floor is fine");
});

// ---------- engine: goal, floor, stop time, close now ----------

const T0 = Date.UTC(2026, 11, 10, 12, 0, 0);
/** Fresh for every tick in these tests (published a day after T0). */
function market(price: number): MarketState {
  return {
    symbol: "SOL", address: PublicKey.unique(),
    market: {
      maxLeverageBps: 50_000, maintenanceBps: 100, maxOiBps: 10_000, maxPositionBps: 2_000, maxProfitBps: 30_000, tradingFeeBps: 10, borrowBpsPerHour: 0,
      riskMaxLeverageBps: 0, riskMaxOiBps: 0, paused: false, lpLiquidity: 1_000_000_000_000n, collateralHeld: 0n, reserved: 0n, protocolFees: 0n,
      longNotional: 0n, shortNotional: 0n, longSize: 0n, shortSize: 0n, openPositions: 0, collateralMint: PublicKey.unique(), feed: PublicKey.unique(),
    },
    feed: { price: usdToScaled(price), conf: 0n, ema: usdToScaled(price), publishTs: BigInt(Math.floor(T0 / 1000) + 86_400), sources: 3, testFeed: false },
  } as MarketState;
}

function engineSetup() {
  const store = new Store(null);
  let m = market(100);
  const brain: Brain = {
    entrySignal: (sp, bars) => entrySignal(sp as PerpStrategySpec, bars),
    exitCheck: (sp, p, price, now) => exitCheck(sp as PerpStrategySpec, p, price, now),
    canEnter: (sp, st, now) => canEnter(sp as PerpStrategySpec, { dayPnlUsd: st.dayPnlUsd, lastLossAt: st.lastLossAt ?? null, lossStreak: st.lossStreak }, now),
    history: async () => [],
  };
  const live: LiveExec = { open: async () => "sig", close: async () => ({ tx: "sig", receivedUsd: 0 }), position: async () => null };
  const engine = new Engine({ store, brain, markets: async () => new Map([["SOL", m]]), live, agentSigner: async () => keypairSigner(Keypair.generate()), toPubkey: (x) => new PublicKey(x), log: () => {} });
  const sp = spec({
    timeframe: "1m", direction: "long", signal: { type: "every", bars: 1 }, trend_filter: undefined,
    entry: { collateral_usd: 10, leverage: 2, max_slippage_bps: 20 },
    exits: { stop_loss_pct: 5, take_profit_pct: undefined, trailing_stop_pct: undefined, max_hold_minutes: undefined },
    risk: { capital_usd: 100, daily_loss_limit_usd: 50, cooldown_minutes: 0 },
  });
  const s: StrategyRow = { id: "str_e", wallet: Keypair.generate().publicKey.toBase58(), name: "t", spec: sp, version: 1, specHash: "h", mode: "paper", status: "stopped", createdBy: "t", createdAt: T0, updatedAt: T0, failures: 0 };
  store.d.strategies.push(s);
  const ctx: ToolCtx = { store, core: { parseSpec: (x: unknown) => parseSpec(x), describe: () => [] } as unknown as AgentCore, engine, agentOf: () => null };
  return { engine, s, store, ctx, setPrice: (p: number) => (m = market(p)) };
}

async function openLong(e: ReturnType<typeof engineSetup>) {
  e.engine.start(e.s);
  await new Promise((r) => setTimeout(r, 5));
  await e.engine.tick(T0);
  await e.engine.tick(T0 + 61_000);
  assert.ok(e.s.position, `opened a long at 100: ${JSON.stringify(e.s.lastCheck)}`);
}

test("goal: closes the trade and ends the strategy once its money (after every fee) reaches the goal", async () => {
  const e = engineSetup();
  await openLong(e);
  e.s.goal = { takeHomeUsd: 100.3, floorUsd: 90, setAt: T0, setBy: "Arqen app" };
  e.setPrice(101.5); // +$0.30 − $0.02 close fee − $0.02 open fee = $100.26: not yet
  await e.engine.tick(T0 + 62_000);
  assert.equal(e.engine.money(e.s).nowUsd, 100.26);
  assert.ok(e.s.position);
  e.setPrice(101.8); // $100.32, minus the 1-cent cushion = $100.31 ≥ $100.30
  await e.engine.tick(T0 + 63_000);
  assert.equal(e.s.position, null);
  assert.equal(e.s.status, "ended");
  assert.equal(e.s.payout!.kind, "goal");
  assert.equal(e.s.payout!.amountUsd, 100.32);
  assert.ok(e.s.payout!.amountUsd >= 100.3);
  assert.match(e.s.payout!.text, /^Goal reached: \$100\.32 \(goal \$100\.30\)\. Closed the SOL long\. Practice money\. The strategy has stopped\.$/);
  assert.ok(e.store.d.activity.some((a) => a.text === e.s.payout!.text));
});

test("floor: closes and ends when the money falls to the floor", async () => {
  const e = engineSetup();
  await openLong(e);
  e.s.goal = { takeHomeUsd: null, floorUsd: 99.5, setAt: T0, setBy: "Arqen app" };
  e.setPrice(97.5);
  await e.engine.tick(T0 + 62_000);
  assert.equal(e.s.status, "ended");
  assert.equal(e.s.payout!.kind, "floor");
  assert.equal(e.s.payout!.amountUsd, 99.46);
});

test("set_goal refuses a target the strategy has already passed", async () => {
  const e = engineSetup();
  await openLong(e);
  const set = TOOLS.find((t) => t.name === "set_goal")!;
  assert.match((await runTool(e.ctx, { ...owner, wallet: e.s.wallet }, set, { strategy_id: e.s.id, take_home_usd: 99, floor_usd: null })).summary, /already has \$99\.96\. Pick a take-home goal above that/);
  assert.match((await runTool(e.ctx, { ...owner, wallet: e.s.wallet }, set, { strategy_id: e.s.id, take_home_usd: null, floor_usd: 100 })).summary, /Pick a loss floor below that/);
  assert.equal(e.s.goal, undefined);
});

test("a tighter stop added mid-trade closes the open trade on the next tick; trades remember the changes", async () => {
  const e = engineSetup();
  addTweak(e.ctx, owner, e.s, TweakInput.parse({ kind: "read_agrees" }));
  removeTweak(e.ctx, owner, e.s, e.s.tweaks![0]!.id); // back to the saved rules
  await openLong(e);
  e.setPrice(98.9);
  await e.engine.tick(T0 + 62_000);
  assert.ok(e.s.position, "saved 5% stop: still open");
  addTweak(e.ctx, owner, e.s, TweakInput.parse({ kind: "stop", pct: 1 }));
  assert.equal((e.engine.view(e.s) as { stopPrice: number }).stopPrice, 99);
  await e.engine.tick(T0 + 63_000);
  assert.equal(e.s.position, null);
  assert.match(e.store.d.trades.at(-1)!.reason, /^Stop-loss: price \$98\.9000 moved 1% against the entry/);
  assert.equal(e.s.status, "running");
  await e.engine.tick(T0 + 121_000); // next candle: a new trade, opened under the change
  assert.deepEqual(e.store.d.trades.at(-1)!.tweaks, ["Stop-loss 1%"]);
});

test("stop at a time closes and pauses; close now keeps the agent running", async () => {
  const e = engineSetup();
  await openLong(e);
  await e.engine.closeNow(e.s, "Arqen app");
  assert.equal(e.s.position, null);
  assert.equal(e.s.status, "running");
  await e.engine.tick(T0 + 121_000);
  assert.ok(e.s.position, "opens again on its next signal");
  e.s.tweaks = [{ id: "twk_x", kind: "close_by", params: { at: T0 + 150_000 }, label: "Stop at 12:02 UTC", detail: "", addedAt: T0, addedBy: "Arqen app", status: "active", effect: "now", safer: true }];
  await e.engine.tick(T0 + 151_000);
  assert.equal(e.s.position, null);
  assert.equal(e.s.status, "paused");
  assert.match(e.s.pausedReason!, /^stopped at 12:02 UTC, the time you set$/);
  assert.equal(e.s.tweaks.length, 0);
});
