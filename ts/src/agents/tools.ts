// The Arqen Agents tool set for any AI tool over MCP (Claude, ChatGPT, Codex, Cursor, …). Safety rules:
// every tool is scope-checked, every action is labelled with the AI tool that did it, and real
// money is never started here — request_live_trading files a request that the owner approves by signing the
// on-chain agent grant in the Arqen app. Approval is refused if the rules changed after the request.
import { z, type ZodRawShape } from "zod";
import { createHash } from "node:crypto";
import { newId, UserError, type LiveRequest, type Scope, type Store, type StrategyRow } from "./store";
import { isArqenMarket } from "./spec";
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
  };
  /** The owner's agent address, or null before the first live approval. */
  agentOf(wallet: string): string | null;
}

export interface Caller { wallet: string; source: string; scopes: readonly Scope[] }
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
const view = (s: StrategyRow, ctx: ToolCtx) => ({
  id: s.id, name: s.name, version: s.version, mode: s.mode, status: s.status, pausedReason: s.pausedReason ?? null,
  rules: ctx.core.describe(s.spec), spec: s.spec, position: ctx.engine.view ? ctx.engine.view(s) : (s.position ?? null), paper: s.paper ?? null,
  liveRequest: s.liveRequest ? { status: s.liveRequest.status, caps: s.liveRequest.caps, requestedBy: s.liveRequest.requestedBy } : null,
  ...(ctx.engine.insight ? ctx.engine.insight(s) : { lastCheck: s.lastCheck ?? null, recentChecks: s.checks ?? [], nextCheckAt: null, read: null }),
});
const tradesOf = (ctx: ToolCtx, wallet: string, id?: string) =>
  ctx.store.d.trades.filter((t) => t.wallet === wallet && (!id || t.strategyId === id)).slice(-MAX_TRADES_SHOWN).reverse();

const SpecArg = { spec: z.record(z.unknown()).describe("A perps strategy spec. See list_presets for the exact format.") };
const IdArg = { strategy_id: z.string().describe("Strategy id from list_strategies") };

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
        wallet: await ctx.core.wallet(who.wallet, ctx.agentOf(who.wallet)).catch(() => null),
      };
      return { summary: `${ss.length} strategies (${ss.filter((s) => s.status === "running").length} running). Practice P&L $${data.practicePnlUsd}, live P&L $${data.livePnlUsd}.`, data };
    },
  }),
  tool({
    name: "list_markets", title: "Markets", scope: "read", readOnly: true, input: {},
    description: "The perps markets on Arqen (Solana): live price, the most leverage allowed, fees and pool size.",
    async run(ctx) {
      const markets = await ctx.core.markets();
      return { summary: `${markets.length} markets.`, data: { markets } };
    },
  }),
  tool({
    name: "analyze_market", title: "Market read", scope: "read", readOnly: true,
    input: {
      market: z.string().min(1).max(64).describe("An Arqen market (BTC, ETH, SOL, BONK, WIF, JUP, ...) or a Solana token address"),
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
    description: "Your wallet, the agent key that trades for you, and the limits you signed on chain (per trade, per day, leverage, expiry).",
    async run(ctx, who) {
      const data = await ctx.core.wallet(who.wallet, ctx.agentOf(who.wallet));
      return { summary: data.grant ? "Your agent has an on-chain permission with limits." : "Your agent has no on-chain permission yet: it can only practice.", data };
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
      Object.assign(s, { spec: p.spec, name: p.spec.name, version: s.version + 1, specHash: specHash(p.spec), updatedAt: Date.now() });
      if (s.liveRequest?.status === "pending") s.liveRequest.status = "stale";
      ctx.store.log(who.wallet, who.source, `updated strategy ${s.name} to v${s.version}`);
      return { summary: `Saved version ${s.version}.`, data: view(s, ctx) };
    },
  }),
  tool({
    name: "start_paper_trading", title: "Start practice", scope: "paper", input: IdArg,
    description: "Runs the strategy with practice money on live prices (Arqen markets, or any Solana token from its own DEX or launchpad pools), real fees and real rules. No real money.",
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
    description: "Files a request to trade real money with these limits. It does NOT start live trading: the owner reviews the exact rules and signs the limits on chain in the Arqen app. Never say live trading started unless get_strategy shows mode live.",
    async run(ctx, who, a) {
      const s = ctx.store.strategy(who.wallet, a.strategy_id);
      if (!isArqenMarket(String((s.spec as { market?: string }).market))) throw new UserError("Real-money trading for this token isn't open yet. Practice and backtest work.");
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
