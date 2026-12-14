// The Arqen Agents tool set for any AI tool over MCP (Claude, ChatGPT, Codex, Cursor, …). Safety rules:
// every tool is scope-checked, every action is labelled with the AI tool that did it, and real
// money is never started here — request_live_trading files a request that the owner approves by signing the
// on-chain agent grant in the Arqen app. Approval is refused if the rules changed after the request.
import { z, type ZodRawShape } from "zod";
import { createHash } from "node:crypto";
import { newId, UserError, type LiveRequest, type Scope, type Store, type StrategyRow } from "./store";
import { isArqenMarket, type PerpStrategySpec } from "./spec";
import { isVenueMarket, venueLabel } from "./venue-ids";
import { venueFeed } from "./venues";
import type { SpotExec } from "./spot";
import { applyTweaks, describeTweak, effectOf, isRiskier, paramsOf, TweakInput, type Tweak } from "./tweaks";
import { scanner, searchToken } from "./tokens";

/** What the tools need from the strategy code (spec, plain English, backtest) and the chain. */
export interface AgentCore {
  parseSpec(spec: unknown): { ok: true; spec: Record<string, unknown> & { name: string; market: string } } | { ok: false; errors: string[] };
  describe(spec: unknown): string[];
  warnings(spec: unknown): string[];
  presets(): Array<{ id: string; title: string; spec: unknown } & Record<string, unknown>>;
  backtest(spec: unknown, days: number): Promise<Record<string, unknown> & { trades: unknown[] }>;
  markets(): Promise<Array<Record<string, unknown>>>;
  /** The market read for a market and timeframe (trend, momentum, levels, how similar setups played out). */
  read?(market: string, timeframe: string, horizon: number): Promise<Record<string, unknown>>;
  wallet(owner: string, agent: string | null): Promise<Record<string, unknown>>;
}

export interface ToolCtx {
  store: Store;
  core: AgentCore;
  /** Starts/stops strategies in the engine. */
  engine: {
    start(s: StrategyRow): void;
    pause(s: StrategyRow, reason: string): void;
    end(s: StrategyRow): Promise<string>;
    view?(s: StrategyRow): Record<string, unknown> | null;
    /** The engine's last decisions, next check time and market read for a strategy. */
    insight?(s: StrategyRow): Record<string, unknown>;
    /** What it trades now: saved rules + active changes. */
    specOf?(s: StrategyRow): unknown;
    /** Its money if everything closed now, after every fee. */
    money?(s: StrategyRow): { nowUsd: number } & object;
    /** Close the open trade; the strategy keeps running. */
    closeNow?(s: StrategyRow, by: string): Promise<string>;
    /** Add a line to the strategy's change log. */
    change?(s: StrategyRow, by: string, text: string): void;
  };
  /** The owner's agent address, or null before the first live approval. */
  agentOf(wallet: string): string | null;
  /** Real-money spot trading on Solana tokens (absent = not offered). */
  spot?: SpotExec;
  /** Beta testers only: who may use spot (absent = every owner). */
  spotAllowed?: (wallet: string) => boolean;
}

/** Spot trading for this owner, or null when it isn't offered to them (yet). */
export const spotFor = (ctx: ToolCtx, wallet: string): SpotExec | null => (ctx.spot && (!ctx.spotAllowed || ctx.spotAllowed(wallet)) ? ctx.spot : null);

/** The app's main data call reads both wallets at once and never waits more than 3 s on the agent wallet. */
const SPOT_OVERVIEW_MS = 3_000;
async function walletsOf(ctx: ToolCtx, owner: string) {
  const sx = spotFor(ctx, owner);
  const [wallet, spotWallet] = await Promise.all([
    ctx.core.wallet(owner, ctx.agentOf(owner)).catch(() => null),
    sx
      ? new Promise<Awaited<ReturnType<SpotExec["view"]>> | null>((resolve) => {
          const t = setTimeout(() => resolve(null), SPOT_OVERVIEW_MS);
          sx.view(owner).then(
            (v) => (clearTimeout(t), resolve(v)),
            () => (clearTimeout(t), resolve(null)),
          );
        })
      : Promise.resolve(undefined),
  ]);
  return { wallet, spotWallet };
}

/** `owner` = the signed-in owner in the Arqen app (an AI tool never is). */
export interface Caller { wallet: string; source: string; scopes: readonly Scope[]; owner?: boolean }
export interface ToolOut { summary: string; data?: Record<string, unknown>; isError?: boolean }
export interface Tool<S extends ZodRawShape = ZodRawShape> {
  name: string;
  title: string;
  description: string;
  scope: Scope;
  input: S;
  readOnly?: boolean;
  run(ctx: ToolCtx, who: Caller, args: z.objectOutputType<S, z.ZodTypeAny>): Promise<ToolOut>;
}

export const specHash = (spec: unknown) => createHash("sha256").update(JSON.stringify(spec)).digest("hex").slice(0, 16);
const MAX_TRADES_SHOWN = 25;
const tool = <S extends ZodRawShape>(t: Tool<S>) => t as unknown as Tool;
const effective = (ctx: ToolCtx, s: StrategyRow) => (ctx.engine.specOf ? ctx.engine.specOf(s) : s.spec);
const view = (s: StrategyRow, ctx: ToolCtx) => ({
  id: s.id, name: s.name, version: s.version, mode: s.mode, status: s.status, pausedReason: s.pausedReason ?? null,
  rules: ctx.core.describe(effective(ctx, s)), spec: s.spec, effectiveSpec: effective(ctx, s),
  tweaks: (s.tweaks ?? []).filter((t) => t.status === "active"), pendingTweaks: (s.tweaks ?? []).filter((t) => t.status === "pending"),
  goal: s.goal ?? null, money: ctx.engine.money ? ctx.engine.money(s) : null, payout: s.payout ?? null, changes: s.changes ?? [],
  position: ctx.engine.view ? ctx.engine.view(s) : (s.position ?? null), paper: s.paper ?? null,
  liveRequest: s.liveRequest ? { status: s.liveRequest.status, caps: s.liveRequest.caps, requestedBy: s.liveRequest.requestedBy } : null,
  ...(ctx.engine.insight ? ctx.engine.insight(s) : { lastCheck: s.lastCheck ?? null, recentChecks: s.checks ?? [], nextCheckAt: null, read: null }),
});
const tradesOf = (ctx: ToolCtx, wallet: string, id?: string) =>
  ctx.store.d.trades.filter((t) => t.wallet === wallet && (!id || t.strategyId === id)).slice(-MAX_TRADES_SHOWN).reverse();

const SpecArg = { spec: z.record(z.unknown()).describe("A perps strategy spec. See list_presets for the exact format.") };
const IdArg = { strategy_id: z.string().describe("Strategy id from list_strategies") };

const logChange = (ctx: ToolCtx, s: StrategyRow, by: string, text: string) => {
  if (ctx.engine.change) ctx.engine.change(s, by, text);
  else s.changes = [{ at: Date.now(), by, text }, ...(s.changes ?? [])].slice(0, 50);
  ctx.store.log(s.wallet, by, `${s.name}: ${text}`);
};

/** Checks saved rules + these tweaks; returns the effective spec or the problems in plain words. */
function checkMix(ctx: ToolCtx, s: StrategyRow, tweaks: Tweak[]): { ok: true; spec: PerpStrategySpec } | { ok: false; errors: string[] } {
  const p = ctx.core.parseSpec(applyTweaks(s.spec as PerpStrategySpec, tweaks));
  return p.ok ? { ok: true, spec: p.spec as unknown as PerpStrategySpec } : p;
}

/** The approved per-trade limit of a real-money strategy, if any. */
const perTradeCap = (s: StrategyRow) => (s.mode === "live" && s.liveRequest?.status === "approved" ? s.liveRequest.caps.perTradeUsd : null);

/** Add (or replace, same kind) a change on a strategy. The owner's apply at once; an AI tool's riskier change on real
 *  money waits for the owner. */
export function addTweak(ctx: ToolCtx, who: Caller, s: StrategyRow, input: TweakInput, now = Date.now()): { tweak: Tweak; pending: boolean } {
  if (s.status === "ended") throw new UserError("This strategy has ended. Save it again to change it.");
  const spec = s.spec as PerpStrategySpec;
  if (input.kind === "close_by" && !(input.at > now + 30_000 && input.at <= now + 7 * 86_400_000)) throw new UserError("Pick a stop time between a minute and 7 days from now.");
  if (input.kind === "size") {
    if (input.collateral_usd > spec.risk.capital_usd) throw new UserError(`Size per trade ($${input.collateral_usd}) can't be more than the strategy's capital ($${spec.risk.capital_usd}).`);
    const cap = perTradeCap(s);
    if (cap !== null && input.collateral_usd > cap) throw new UserError(`Size per trade ($${input.collateral_usd}) is above the $${cap} per trade you signed. Approve higher limits in the Arqen app first.`);
  }
  if (input.kind === "hours" && input.from_utc === input.to_utc % 24) throw new UserError("The start and end hour must be different.");
  const { label, detail } = describeTweak(input);
  const active = (s.tweaks ?? []).filter((t) => t.status === "active");
  const next: Tweak[] = [...active.filter((t) => t.kind !== input.kind)];
  const tweak: Tweak = { id: newId("twk"), kind: input.kind, params: paramsOf(input), label, detail, addedAt: now, addedBy: who.source, status: "active", effect: effectOf(input.kind), safer: true };
  const before = checkMix(ctx, s, active);
  const after = checkMix(ctx, s, [tweak, ...next]);
  if (!after.ok) throw new UserError(after.errors.join(" "));
  tweak.safer = input.kind === "close_by" || (before.ok && !isRiskier(before.spec, after.spec));
  const pending = !who.owner && s.mode === "live" && !tweak.safer;
  if (pending) {
    tweak.status = "pending";
    s.tweaks = [tweak, ...(s.tweaks ?? []).filter((t) => !(t.status === "pending" && t.kind === input.kind))];
    logChange(ctx, s, who.source, `asked for "${label}" (riskier on real money: waiting for your approval in the Arqen app)`);
  } else {
    s.tweaks = [tweak, ...(s.tweaks ?? []).filter((t) => t.kind !== input.kind || t.status === "pending")];
    s.tweakVersion = (s.tweakVersion ?? 0) + 1;
    logChange(ctx, s, who.source, `added "${label}" (${tweak.effect === "now" ? "applies to the open trade now" : "applies from the next entry"})`);
  }
  s.updatedAt = now;
  ctx.store.save();
  return { tweak, pending };
}

export function removeTweak(ctx: ToolCtx, who: Caller, s: StrategyRow, id: string): Tweak {
  const t = (s.tweaks ?? []).find((x) => x.id === id);
  if (!t) throw new UserError("That change isn't on this strategy any more.");
  const rest = (s.tweaks ?? []).filter((x) => x !== t);
  if (t.status === "active") {
    const before = checkMix(ctx, s, (s.tweaks ?? []).filter((x) => x.status === "active"));
    const after = checkMix(ctx, s, rest.filter((x) => x.status === "active"));
    if (!after.ok) throw new UserError(`Removing "${t.label}" would break the rules: ${after.errors.join(" ")}`);
    const riskier = t.kind === "close_by" || (before.ok && isRiskier(before.spec, after.spec));
    if (!who.owner && s.mode === "live" && riskier) throw new UserError(`Removing "${t.label}" makes this real-money strategy riskier. The owner can remove it in the Arqen app.`);
    s.tweakVersion = (s.tweakVersion ?? 0) + 1;
  }
  s.tweaks = rest;
  s.updatedAt = Date.now();
  logChange(ctx, s, who.source, t.status === "pending" ? `dismissed "${t.label}"` : `removed "${t.label}" (back to the saved rule)`);
  ctx.store.save();
  return t;
}

/** The owner approves a change an AI tool asked for. */
export function approveTweak(ctx: ToolCtx, who: Caller, s: StrategyRow, id: string): Tweak {
  if (!who.owner) throw new UserError("Only the owner can approve this, in the Arqen app.");
  const t = (s.tweaks ?? []).find((x) => x.id === id && x.status === "pending");
  if (!t) throw new UserError("That request isn't waiting any more.");
  const active = (s.tweaks ?? []).filter((x) => x.status === "active" && x.kind !== t.kind);
  const after = checkMix(ctx, s, [{ ...t, status: "active" }, ...active]);
  if (!after.ok) throw new UserError(after.errors.join(" "));
  t.status = "active";
  t.addedAt = Date.now();
  s.tweaks = (s.tweaks ?? []).filter((x) => x === t || x.kind !== t.kind || x.status === "pending");
  s.tweakVersion = (s.tweakVersion ?? 0) + 1;
  logChange(ctx, s, who.source, `approved "${t.label}" from ${t.addedBy}`);
  ctx.store.save();
  return t;
}

/** Real money on a Solana token: spot from the owner's agent wallet, inside the beta limits the signer enforces. */
async function requestSpot(ctx: ToolCtx, who: Caller, s: StrategyRow, a: { per_trade_usd: number; per_day_usd: number; budget_usd: number; days: number }): Promise<ToolOut> {
  const sx = spotFor(ctx, who.wallet);
  if (!sx) throw new UserError("Real-money trading for this token isn't open yet. Practice and backtest work.");
  const spec = s.spec as { entry?: { leverage?: number; collateral_usd?: number }; direction?: string };
  if ((spec.entry?.leverage ?? 1) !== 1) throw new UserError("Real money on a token is spot trading: no leverage. Set entry.leverage to 1, then ask again.");
  if ((spec.direction ?? "long") !== "long") throw new UserError("Spot trading can only buy. Set direction to \"long\", then ask again.");
  const lim = (await sx.view(who.wallet)).limits ?? { perTradeUsd: 25, perDayUsd: 100, maxWalletUsd: 250, swapsPerDay: 150 };
  const perTrade = Math.min(a.per_trade_usd, lim.perTradeUsd);
  const perDay = Math.min(a.per_day_usd, lim.perDayUsd);
  const budget = Math.min(a.budget_usd, lim.maxWalletUsd);
  if (perTrade > perDay || perDay > budget) throw new UserError("Limits must be per trade ≤ per day ≤ budget.");
  const size = spec.entry?.collateral_usd ?? 0;
  if (size > perTrade) throw new UserError(`Each buy is $${size}, above the $${perTrade} per-trade limit. Lower entry.collateral_usd to $${perTrade} or less, then ask again.`);
  const req: LiveRequest = {
    id: newId("req"), kind: "spot", version: s.version, specHash: s.specHash, requestedAt: Date.now(), requestedBy: who.source, status: "pending",
    caps: { perTradeUsd: perTrade, perDayUsd: perDay, maxLeverage: 1, budgetUsd: budget, days: a.days },
  };
  s.liveRequest = req;
  ctx.store.log(who.wallet, who.source, `requested real-money spot trading for ${s.name} (≤$${perTrade}/trade, ≤$${perDay}/day)`);
  const capped = perTrade < a.per_trade_usd || perDay < a.per_day_usd || budget < a.budget_usd ? " (lowered to the beta limits)" : "";
  return {
    summary: `Request filed${capped}. The owner approves it in the Arqen app, where they add SOL to their agent wallet: buys only, $${perTrade} per trade, $${perDay} per day, at most $${lim.maxWalletUsd} in the wallet. Every trade is checked against an independent price before it is signed.`,
    data: { request: req },
  };
}

const TweakArg = { ...{ strategy_id: z.string().describe("Strategy id from list_strategies") }, tweak: TweakInput.describe("The change, e.g. {kind:'breakeven', after_pct:1} or {kind:'read_agrees'}") };

export const TOOLS: Tool[] = [
  tool({
    name: "get_overview", title: "Overview", scope: "read", readOnly: true, input: {},
    description: "Your strategies, practice and live results, open positions and your agent wallet in one view.",
    async run(ctx, who) {
      const ss = ctx.store.strategiesOf(who.wallet);
      const pnl = (mode: string) => ctx.store.d.trades.filter((t) => t.wallet === who.wallet && t.mode === mode).reduce((a, t) => a + t.pnlUsd - t.feeUsd, 0);
      const data = {
        strategies: ss.map((s) => ({ id: s.id, name: s.name, mode: s.mode, status: s.status, market: (s.spec as { market?: string }).market })),
        practicePnlUsd: +pnl("paper").toFixed(2), livePnlUsd: +pnl("live").toFixed(2),
        openPositions: ss.filter((s) => s.position).map((s) => ({ strategy: s.name, strategyId: s.id, mode: s.mode, market: (s.spec as { market?: string }).market, ...(ctx.engine.view ? ctx.engine.view(s) : s.position) })),
        ...(await walletsOf(ctx, who.wallet)),
      };
      return { summary: `${ss.length} strategies (${ss.filter((s) => s.status === "running").length} running). Practice P&L $${data.practicePnlUsd}, live P&L $${data.livePnlUsd}.`, data };
    },
  }),
  tool({
    name: "list_markets", title: "Markets", scope: "read", readOnly: true, input: {},
    description: "The perps markets on Arqen (Solana): live price, the most leverage allowed, fees and pool size. Plus the major perps on Hyperliquid and Aster (practice USDC only): any other perp those venues list works too, written as HL:<COIN> or ASTER:<COIN>.",
    async run(ctx) {
      const markets = await ctx.core.markets();
      const practicePerps = await venueFeed.majors().catch(() => []);
      return {
        summary: `${markets.length} Arqen markets; ${practicePerps.length} featured Hyperliquid / Aster perps for practice (any listed perp works: HL:<COIN>, ASTER:<COIN>).`,
        data: { markets, practicePerps, practicePerpsRules: "Practice USDC only: up to 5x (less if the venue allows less), 0.05% fee each way, liquidation at 2% maintenance margin, funding not simulated. Prices and candles from the venue." },
      };
    },
  }),
  tool({
    name: "analyze_market", title: "Market read", scope: "read", readOnly: true,
    input: {
      market: z.string().min(1).max(64).describe("An Arqen market (BTC, ETH, SOL, BONK, WIF, JUP, ...), a Solana token address, or a Hyperliquid / Aster perp (HL:BTC, ASTER:ETH)"),
      timeframe: z.enum(["1m", "5m", "15m", "1h"]).default("15m").describe("Candle size"),
      horizon: z.number().int().min(1).max(48).default(4).describe("How many candles ahead the outlook looks"),
    },
    description: "Reads the market's candles: trend, momentum (RSI), volatility, support and resistance, the last candle's shape, and how similar past setups played out over the next few candles (with how many times it was seen). Use it before building or changing a strategy, and to explain what the agent sees. It is a base rate from history, not a promise.",
    async run(ctx, _who, a) {
      if (!ctx.core.read) throw new UserError("The market read is not available here.");
      const r = await ctx.core.read(a.market, a.timeframe, a.horizon);
      const lines = ["trend", "momentum", "volatility", "levels", "pattern", "outlook", "track", "range"].map((k) => String((r[k] as { text?: string } | undefined)?.text ?? "")).filter(Boolean);
      return { summary: [String(r.summary ?? ""), ...lines].join("\n"), data: r };
    },
  }),
  tool({
    name: "search_token", title: "Find a token", scope: "read", readOnly: true,
    input: { query: z.string().min(1).max(64).describe("A Solana token address, or a name/symbol like BONK") },
    description: "Finds any Solana token and every pool it trades in (Raydium, Orca, Meteora, Pump.fun, PumpSwap, LaunchLab, ...) with price, liquidity and 24 h volume. Use its address as the strategy's market to backtest or practice it.",
    async run(_ctx, _who, a) {
      const tokens = await searchToken(a.query);
      const line = (t: (typeof tokens)[number]) => `${t.symbol} ${t.mint}: $${t.priceUsd ?? "?"}, liquidity $${t.liquidityUsd}, ${t.pools.length} pools (${[...new Set(t.pools.map((p) => p.dex))].join(", ")})${t.arqenMarket ? ", real money on Arqen" : ""}`;
      return { summary: tokens.length ? tokens.slice(0, 5).map(line).join("; ") : "No Solana token found.", data: { tokens } };
    },
  }),
  tool({
    name: "scan_tokens", title: "Token scanner", scope: "read", readOnly: true,
    input: {
      list: z.enum(["new", "trending", "movers"]).default("trending").describe("new = just launched pools, trending = most active now, movers = biggest 24 h moves with $50k+ liquidity"),
      venue: z.enum(["all", "launchpads", "dexes"]).default("all").describe("launchpads = Pump.fun, LaunchLab, Meteora DBC, ...; dexes = Raydium, Orca, Meteora, PumpSwap, ..."),
    },
    description: "Lists new, trending or moving Solana tokens across DEXes and launchpads, with venue, age, liquidity and volume. Pick one, then backtest a strategy on its address.",
    async run(_ctx, _who, a) {
      const tokens = await scanner(a.list, a.venue);
      return { summary: `${tokens.length} tokens (${a.list}, ${a.venue}).`, data: { tokens } };
    },
  }),
  tool({
    name: "list_presets", title: "Strategy examples", scope: "read", readOnly: true, input: {},
    description: "Ready-made Solana strategies (launchpad, DEX and perps) in the exact spec format. Start from one of these; token strategies take the token address you pick with search_token or scan_tokens.",
    async run(ctx) {
      const presets = ctx.core.presets();
      return { summary: `${presets.length} examples.`, data: { presets } };
    },
  }),
  tool({
    name: "list_strategies", title: "Strategies", scope: "read", readOnly: true, input: {},
    description: "Your saved strategies with their rules in plain English and their status.",
    async run(ctx, who) {
      const ss = ctx.store.strategiesOf(who.wallet).map((s) => view(s, ctx));
      return { summary: `${ss.length} strategies.`, data: { strategies: ss } };
    },
  }),
  tool({
    name: "get_strategy", title: "Strategy", scope: "read", readOnly: true, input: IdArg,
    description: "One strategy: its rules, status, open position, practice account, recent trades, the agent's last checks (what it decided on each candle close and why, including signals that were blocked), when it checks next, and its market read.",
    async run(ctx, who, a) {
      const s = ctx.store.strategy(who.wallet, a.strategy_id);
      return { summary: `${s.name}: ${s.mode} ${s.status}.`, data: { ...view(s, ctx), trades: tradesOf(ctx, who.wallet, s.id) } };
    },
  }),
  tool({
    name: "list_trades", title: "Trades", scope: "read", readOnly: true, input: { strategy_id: z.string().optional() },
    description: "Recent trades (practice and live), newest first.",
    async run(ctx, who, a) {
      const trades = tradesOf(ctx, who.wallet, a.strategy_id);
      return { summary: `${trades.length} trades.`, data: { trades } };
    },
  }),
  tool({
    name: "get_wallet", title: "Agent wallet", scope: "read", readOnly: true, input: {},
    description: "Your wallet, the agent key that trades for you, and the limits you signed on chain (per trade, per day, leverage, expiry). Also your agent wallet for real-money token trading: its address (deposit SOL there), SOL and token balances, and today's use of the limits.",
    async run(ctx, who) {
      const data: Record<string, unknown> = await ctx.core.wallet(who.wallet, ctx.agentOf(who.wallet));
      const sx = spotFor(ctx, who.wallet);
      const spot = sx ? await sx.view(who.wallet).catch(() => null) : null;
      if (spot) data.spotWallet = spot;
      const spotLine = spot?.wallet ? ` Agent wallet for tokens: ${spot.wallet} (${spot.sol.toFixed(4)} SOL).` : "";
      return { summary: (data.grant ? "Your agent has an on-chain permission with limits." : "Your agent has no on-chain permission yet: it can only practice.") + spotLine, data };
    },
  }),
  tool({
    name: "preview_strategy", title: "Preview rules", scope: "build", readOnly: true, input: SpecArg,
    description: "Checks a spec and returns its exact rules in plain English plus warnings. Show these lines to the user before saving.",
    async run(ctx, _who, a) {
      const p = ctx.core.parseSpec(a.spec);
      if (!p.ok) return { summary: `Not valid yet:\n- ${p.errors.join("\n- ")}`, isError: true };
      return { summary: ctx.core.describe(p.spec).map((l) => `- ${l}`).join("\n"), data: { rules: ctx.core.describe(p.spec), warnings: ctx.core.warnings(p.spec), spec: p.spec } };
    },
  }),
  tool({
    name: "test_strategy", title: "Backtest", scope: "build", readOnly: true,
    input: { ...SpecArg, days: z.number().min(1).max(30).default(7).describe("How many days of real Solana market history to replay") },
    description: "Replays the strategy on real Solana market history with real fees, borrow and liquidation rules. Returns P&L, drawdown, win rate and trades. Uses the same rule code as live trading.",
    async run(ctx, _who, a) {
      const p = ctx.core.parseSpec(a.spec);
      if (!p.ok) return { summary: `Not valid yet:\n- ${p.errors.join("\n- ")}`, isError: true };
      const r = await ctx.core.backtest(p.spec, a.days);
      return { summary: `Backtest over ${a.days} days: ${JSON.stringify({ pnlUsd: r.pnlUsd, returnPct: r.returnPct, maxDrawdownPct: r.maxDrawdownPct, winRate: r.winRate, trades: r.trades.length })}`, data: { ...r, trades: r.trades.slice(-MAX_TRADES_SHOWN) } };
    },
  }),
  tool({
    name: "create_strategy", title: "Save strategy", scope: "build", input: SpecArg,
    description: "Saves a strategy (practice mode, not running). Start it with start_paper_trading.",
    async run(ctx, who, a) {
      const p = ctx.core.parseSpec(a.spec);
      if (!p.ok) return { summary: `Not valid yet:\n- ${p.errors.join("\n- ")}`, isError: true };
      const s: StrategyRow = {
        id: newId("str"), wallet: who.wallet, name: p.spec.name, spec: p.spec, version: 1, specHash: specHash(p.spec), mode: "paper", status: "stopped",
        createdBy: who.source, createdAt: Date.now(), updatedAt: Date.now(), failures: 0,
      };
      ctx.store.d.strategies.push(s);
      ctx.store.log(who.wallet, who.source, `created strategy ${s.name}`);
      return { summary: `Saved "${s.name}" (${s.id}).`, data: view(s, ctx) };
    },
  }),
  tool({
    name: "update_strategy", title: "Edit strategy", scope: "build", input: { ...IdArg, ...SpecArg },
    description: "Saves new rules as a new version. A running strategy must be paused first. Any pending live request becomes stale.",
    async run(ctx, who, a) {
      const s = ctx.store.strategy(who.wallet, a.strategy_id);
      if (s.status === "running") throw new UserError("Pause the strategy before changing its rules.");
      const p = ctx.core.parseSpec(a.spec);
      if (!p.ok) return { summary: `Not valid yet:\n- ${p.errors.join("\n- ")}`, isError: true };
      const active = (s.tweaks ?? []).filter((t) => t.status === "active");
      if (active.length) {
        const mix = ctx.core.parseSpec(applyTweaks(p.spec as unknown as PerpStrategySpec, active));
        if (!mix.ok) return { summary: `These rules don't fit the changes on this strategy (${active.map((t) => t.label).join(", ")}). Remove those changes first:\n- ${mix.errors.join("\n- ")}`, isError: true };
      }
      Object.assign(s, { spec: p.spec, name: p.spec.name, version: s.version + 1, specHash: specHash(p.spec), updatedAt: Date.now() });
      if (s.liveRequest?.status === "pending") s.liveRequest.status = "stale";
      ctx.store.log(who.wallet, who.source, `updated strategy ${s.name} to v${s.version}`);
      return { summary: `Saved version ${s.version}.`, data: view(s, ctx) };
    },
  }),
  tool({
    name: "start_paper_trading", title: "Start practice", scope: "paper", input: IdArg,
    description: "Runs the strategy with practice money on live prices (Arqen markets, any Solana token from its own DEX or launchpad pools, or a Hyperliquid / Aster perp), real fees and real rules. No real money.",
    async run(ctx, who, a) {
      const s = ctx.store.strategy(who.wallet, a.strategy_id);
      if (s.mode === "live") throw new UserError("This strategy trades real money; resume it from the Arqen app.");
      ctx.engine.start(s);
      ctx.store.log(who.wallet, who.source, `started practice for ${s.name}`);
      return { summary: `"${s.name}" is practicing with $${s.paper?.cashUsd ?? "?"} of practice money.`, data: view(s, ctx) };
    },
  }),
  tool({
    name: "pause_strategy", title: "Pause", scope: "paper", input: IdArg,
    description: "Stops new trades. Open positions keep their stop-loss and take-profit exits.",
    async run(ctx, who, a) {
      const s = ctx.store.strategy(who.wallet, a.strategy_id);
      ctx.engine.pause(s, `paused by ${who.source}`);
      ctx.store.log(who.wallet, who.source, `paused ${s.name}`);
      return { summary: `"${s.name}" is paused. Exits keep running.`, data: view(s, ctx) };
    },
  }),
  tool({
    name: "request_live_trading", title: "Ask for real money", scope: "request_live",
    input: {
      ...IdArg,
      per_trade_usd: z.number().positive().describe("Most collateral the agent may use in one trade"),
      per_day_usd: z.number().positive().describe("Most collateral the agent may use in 24 hours"),
      budget_usd: z.number().positive().describe("Total USDC the agent may ever move from the wallet (the token allowance)"),
      days: z.number().int().min(1).max(30).default(7).describe("The permission expires after this many days"),
    },
    description: "Files a request to trade real money with these limits. It does NOT start live trading: the owner reviews the exact rules and approves them in the Arqen app. Arqen markets: the owner signs the limits on chain. Any other Solana token: spot trading from the owner's agent wallet (buys only, no leverage, paid in SOL; beta limits $25 per trade, $100 per day, $250 in the wallet). Never say live trading started unless get_strategy shows mode live.",
    async run(ctx, who, a) {
      const s = ctx.store.strategy(who.wallet, a.strategy_id);
      const market = String((s.spec as { market?: string }).market);
      if (isVenueMarket(market)) throw new UserError(`The ${venueLabel(market)} runs with practice USDC only for now. Real money runs on Arqen markets and Solana tokens.`);
      if (!isArqenMarket(market)) return requestSpot(ctx, who, s, a);
      const lev = Number((s.spec as { entry?: { leverage?: number } }).entry?.leverage ?? 1);
      if (a.per_trade_usd > a.per_day_usd || a.per_day_usd > a.budget_usd) throw new UserError("Limits must be per trade ≤ per day ≤ budget.");
      const req: LiveRequest = {
        id: newId("req"), version: s.version, specHash: s.specHash, requestedAt: Date.now(), requestedBy: who.source, status: "pending",
        caps: { perTradeUsd: a.per_trade_usd, perDayUsd: a.per_day_usd, maxLeverage: lev, budgetUsd: a.budget_usd, days: a.days },
      };
      s.liveRequest = req;
      ctx.store.log(who.wallet, who.source, `requested live trading for ${s.name} (≤$${a.per_trade_usd}/trade, ≤$${a.per_day_usd}/day, ${lev}x)`);
      return { summary: `Request filed. The owner approves it in the Arqen app by signing these limits on chain: $${a.per_trade_usd} per trade, $${a.per_day_usd} per day, up to ${lev}x, $${a.budget_usd} total, for ${a.days} days.`, data: { request: req } };
    },
  }),
  tool({
    name: "add_tweak", title: "Change a running strategy", scope: "paper", input: TweakArg,
    description:
      "Adds one extra rule on top of the saved rules while the strategy runs (no pause). Exit changes reach the open trade at once; entry changes apply from the next candle. Kinds: breakeven {after_pct, lock_pct}, trailing {pct}, stop {pct}, take_profit {pct}, max_hold {minutes}, close_by {at ms}, read_agrees {min_edge_pct, horizon}, with_trend {ma}, direction {side}, hours {from_utc, to_utc}, skip_wild {}, rest {losses, minutes}, size {collateral_usd}. Adding the same kind again replaces it. On a real-money strategy a change that adds risk waits for the owner's approval in the Arqen app.",
    async run(ctx, who, a) {
      const s = ctx.store.strategy(who.wallet, a.strategy_id);
      const r = addTweak(ctx, who, s, a.tweak);
      return {
        summary: r.pending
          ? `"${r.tweak.label}" adds risk to a real-money strategy, so it is waiting for the owner to approve it in the Arqen app. Nothing changed yet.`
          : `Added "${r.tweak.label}" to "${s.name}": ${r.tweak.detail} ${r.tweak.effect === "now" ? "It applies to the open trade now." : "It applies from the next entry."}`,
        data: view(s, ctx),
      };
    },
  }),
  tool({
    name: "remove_tweak", title: "Remove a change", scope: "paper", input: { ...IdArg, tweak_id: z.string().describe("Change id from get_strategy (tweaks or pendingTweaks)") },
    description: "Removes a change from a running strategy (the saved rule comes back), or dismisses a change still waiting for approval. On real money, removing a change that keeps risk down needs the owner.",
    async run(ctx, who, a) {
      const s = ctx.store.strategy(who.wallet, a.strategy_id);
      const t = removeTweak(ctx, who, s, a.tweak_id);
      return { summary: `Removed "${t.label}" from "${s.name}".`, data: view(s, ctx) };
    },
  }),
  tool({
    name: "set_goal", title: "Cash-out goal", scope: "paper",
    input: {
      ...IdArg,
      take_home_usd: z.number().positive().nullable().describe("When the strategy's money (capital + its profit and loss, after every fee, as if closed now) reaches this, close and stop. null clears it."),
      floor_usd: z.number().min(0).nullable().describe("When it falls to this, close and stop. null clears it."),
    },
    description: "Sets the cash-out goal and the loss floor in this strategy's money (capital + its results after every fee, as if everything closed now). Reaching either closes the open trade and stops the strategy. The goal triggers a little above the target so the payout reaches it; a sudden price jump can fill below the floor.",
    async run(ctx, who, a) {
      const s = ctx.store.strategy(who.wallet, a.strategy_id);
      if (s.status === "ended") throw new UserError("This strategy has ended.");
      if (a.take_home_usd !== null && a.floor_usd !== null && a.floor_usd >= a.take_home_usd) throw new UserError("The loss floor must be below the take-home goal.");
      const old = s.goal;
      const riskier = old?.floorUsd != null && (a.floor_usd === null || a.floor_usd < old.floorUsd);
      if (!who.owner && s.mode === "live" && riskier) throw new UserError("Lowering or removing the loss floor of a real-money strategy needs the owner, in the Arqen app.");
      const money: { nowUsd?: number } = ctx.engine.money ? ctx.engine.money(s) : {};
      // a target already passed would close everything at once: make the owner say "close" instead
      if (typeof money.nowUsd === "number") {
        if (a.take_home_usd !== null && a.take_home_usd <= money.nowUsd) throw new UserError(`"${s.name}" already has $${money.nowUsd.toFixed(2)}. Pick a take-home goal above that, or close the trade now.`);
        if (a.floor_usd !== null && a.floor_usd >= money.nowUsd) throw new UserError(`"${s.name}" has $${money.nowUsd.toFixed(2)} now. Pick a loss floor below that, or close the trade now.`);
      }
      s.goal = a.take_home_usd === null && a.floor_usd === null ? undefined : { takeHomeUsd: a.take_home_usd, floorUsd: a.floor_usd, setAt: Date.now(), setBy: who.source };
      const f = (x: number | null) => (x === null ? "none" : `$${x.toFixed(2)}`);
      logChange(ctx, s, who.source, s.goal ? `set the goal: take home ${f(a.take_home_usd)}, floor ${f(a.floor_usd)}` : "cleared the goal and floor");
      ctx.store.save();
      const now = typeof money.nowUsd === "number" ? ` It has $${money.nowUsd.toFixed(2)} now.` : "";
      return { summary: s.goal ? `Goal set for "${s.name}": take home ${f(a.take_home_usd)}, floor ${f(a.floor_usd)}.${now}` : `Goal cleared for "${s.name}".`, data: view(s, ctx) };
    },
  }),
  tool({
    name: "close_trade", title: "Close the open trade", scope: "paper", input: IdArg,
    description: "Closes the strategy's open trade at market now. The strategy keeps running and can open a new trade on its next signal.",
    async run(ctx, who, a) {
      const s = ctx.store.strategy(who.wallet, a.strategy_id);
      if (!ctx.engine.closeNow) throw new UserError("Closing a single trade isn't available here.");
      const msg = await ctx.engine.closeNow(s, who.source);
      logChange(ctx, s, who.source, "closed the open trade (the agent keeps running)");
      return { summary: msg, data: view(s, ctx) };
    },
  }),
  tool({
    name: "end_strategy", title: "End strategy", scope: "paper", input: IdArg,
    description: "Closes the open position at market and stops the strategy for good.",
    async run(ctx, who, a) {
      const s = ctx.store.strategy(who.wallet, a.strategy_id);
      const r = await ctx.engine.end(s);
      ctx.store.log(who.wallet, who.source, `ended ${s.name}`);
      return { summary: r, data: view(s, ctx) };
    },
  }),
];

export async function runTool(ctx: ToolCtx, who: Caller, t: Tool, args: unknown): Promise<ToolOut> {
  if (!who.scopes.includes(t.scope)) return { summary: `This connection is not allowed to ${t.scope === "request_live" ? "request real money" : t.scope}. Change it in the Arqen app.`, isError: true };
  const parsed = z.object(t.input).safeParse(args ?? {});
  if (!parsed.success) return { summary: `Bad input: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`, isError: true };
  try {
    return await t.run(ctx, who, parsed.data);
  } catch (e) {
    if (e instanceof UserError) return { summary: e.message, isError: true };
    console.error(JSON.stringify({ t: new Date().toISOString(), e: "tool_error", tool: t.name, err: String(e) }));
    return { summary: "Something went wrong on our side. Nothing was changed; try again.", isError: true };
  }
}
