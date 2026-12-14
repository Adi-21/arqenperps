// Glue between the strategy rules (spec, plain English, signals, backtest, candles) and the engine + AI tools.
// Specs are checked and backtested against the market's real on-chain settings when known (else the Arqen preset).
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { MarketParams } from "../sdk";
import { backtest as runBacktest } from "./backtest";
import { fetchCandles, history, poolOf } from "./candles";
import type { Brain, Engine, MarketState } from "./engine";
import { describeSpec, marketLabel } from "./english";
import type { LiveAgent } from "./live";
import { Markets } from "./markets";
import { ensurePricePool } from "./tokens";
import { CATALOG } from "./catalog";
import { canEnter, entrySignal, exitCheck, historyNeeded } from "./signals";
import { marketRead, outlookBars, TRACK_BARS, type Tf } from "./read";
import { isArqenMarket, liquidationDistancePct, paramsFor, parseSpec, TIMEFRAME_MS, type PerpStrategySpec, type Timeframe } from "./spec";
import { isVenueMarket, venueLabel, VENUE_NAMES, parseVenueMarket } from "./venue-ids";
import { UserError } from "./store";
import type { AgentCore } from "./tools";

const DAY_MS = 86_400_000;
const MAX_TRADES_RETURNED = 50;
const EQUITY_POINTS = 120;

export function makeBrain(): Brain {
  return {
    entrySignal: (spec, bars) => entrySignal(spec as PerpStrategySpec, bars),
    exitCheck: (spec, pos, price, nowMs) => exitCheck(spec as PerpStrategySpec, pos, price, nowMs),
    canEnter: (spec, st, nowMs) => canEnter(spec as PerpStrategySpec, { dayPnlUsd: st.dayPnlUsd, lastLossAt: st.lastLossAt ?? null, lossStreak: st.lossStreak ?? 0 }, nowMs),
    history: async (market, tf, bars) => {
      await ensurePricePool(market);
      return history(market, tf as Timeframe, bars, { background: true }); // waits behind backtests and search
    },
    // the newest finished candles, ahead of background polling (a strategy may enter on them)
    recent: (market, tf, bars) => history(market, tf as Timeframe, bars),
  };
}

/** The live market's own settings, if the engine has seen it. */
function paramsOf(live: Map<string, MarketState>, market: string): MarketParams | undefined {
  const m = live.get(market)?.market;
  if (!m) return undefined;
  const maxLev = m.riskMaxLeverageBps > 0 ? Math.min(m.riskMaxLeverageBps, m.maxLeverageBps) : m.maxLeverageBps;
  return { maxLeverageBps: maxLev, maintenanceBps: m.maintenanceBps, maxOiBps: m.maxOiBps, maxPositionBps: m.maxPositionBps, maxProfitBps: m.maxProfitBps, tradingFeeBps: m.tradingFeeBps, borrowBpsPerHour: m.borrowBpsPerHour };
}

function loadPresets(): Array<{ id: string; title: string; spec: unknown }> {
  try {
    const dir = fileURLToPath(new URL("../../examples/", import.meta.url));
    return readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => {
        const spec = JSON.parse(readFileSync(dir + f, "utf8")) as { name?: string };
        return { id: f.replace(/\.json$/, ""), title: spec.name ?? f, spec };
      });
  } catch {
    return [];
  }
}

export function warningsFor(s: PerpStrategySpec, params: MarketParams): string[] {
  const out: string[] = [];
  const liq = liquidationDistancePct(s.entry.leverage, params);
  if (s.exits.stop_loss_pct > liq * 0.7) out.push(`The stop-loss (${s.exits.stop_loss_pct}%) is close to the liquidation distance (${liq}%) at ${s.entry.leverage}x. A fast move could liquidate before the stop fills.`);
  if (!s.exits.take_profit_pct && !s.exits.trailing_stop_pct && !s.exits.max_hold_minutes) out.push("No take-profit, trailing stop or max hold: winning trades only close when you end the strategy.");
  if (s.entry.leverage >= 4) out.push(`High leverage: a ${liq}% move against you is a liquidation.`);
  if (s.risk.capital_usd < s.entry.collateral_usd * 3) out.push("Your capital covers fewer than 3 trades.");
  if (s.timeframe === "1m") out.push("1-minute candles trade often, so fees add up quickly.");
  return out;
}

function poolNote(market: string): string {
  if (isVenueMarket(market)) return `Real candles of the ${venueLabel(market)} from ${VENUE_NAMES[parseVenueMarket(market)!.venue]}, replayed with practice rules: 0.05% fee each way, liquidation at 2% maintenance margin, funding not counted.`;
  const p = poolOf(market);
  return `Real on-chain trades from the ${p.dex} pool ${p.pool} (${p.quote}-priced${p.quote === "SOL" ? ", turned into USD" : ""}), replayed with ${isArqenMarket(market) ? "this market's" : "Arqen's token"} fees, borrow, profit cap and liquidation rules.`;
}

export function makeCore(d: { markets: Markets; live: LiveAgent; engine: Engine }): AgentCore {
  // the Solana catalog first (the app shows the same list), then the extra examples on disk
  const presets = [...CATALOG.map(({ name, ...c }) => ({ ...c, title: name, name })), ...loadPresets().filter((e) => !CATALOG.some((c) => c.id === e.id))];
  let backtestQueue: Promise<unknown> = Promise.resolve(); // one history download at a time (public data API limits)
  const inflight = new Map<string, Promise<Awaited<ReturnType<typeof fetchCandles>>>>();

  const parse = (input: unknown) => {
    const market = (input as { market?: string } | null)?.market;
    const params = market ? paramsOf(d.engine.last, market) : undefined;
    return parseSpec(input, params);
  };

  return {
    parseSpec(input) {
      const r = parse(input);
      return r.ok ? { ok: true, spec: r.spec as PerpStrategySpec & Record<string, unknown> } : r;
    },
    describe(spec) {
      const s = spec as PerpStrategySpec;
      return describeSpec(s, paramsOf(d.engine.last, s.market) ?? paramsFor(s.market));
    },
    warnings(spec) {
      const s = spec as PerpStrategySpec;
      return warningsFor(s, paramsOf(d.engine.last, s.market) ?? paramsFor(s.market));
    },
    presets: () => presets,
    async backtest(spec, days) {
      const s = spec as PerpStrategySpec;
      await ensurePricePool(s.market); // any Solana token: its deepest USDC/SOL pool on any DEX or launchpad
      const tfMs = TIMEFRAME_MS[s.timeframe];
      const maxDays = s.timeframe === "1m" ? 7 : 30;
      const useDays = Math.min(days, maxDays);
      // the candle download is shared (and cached on disk); each spec runs its own backtest on it
      const warm = Math.ceil(historyNeeded(s) / 100) * 100; // warm-up candles, rounded so similar specs share a download
      const from = Date.now() - useDays * DAY_MS - warm * tfMs;
      const key = `${s.market}:${s.timeframe}:${useDays}:${warm}`;
      let p = inflight.get(key);
      if (!p) {
        const download = () => fetchCandles(s.market, s.timeframe, from);
        p = backtestQueue.then(download, download);
        backtestQueue = p.catch(() => undefined);
        inflight.set(key, p);
        void p.catch(() => undefined).finally(() => inflight.delete(key));
      }
      // AI tools give up after ~60 s: answer within 45 s; the download keeps going and is cached for the retry
      const all = await Promise.race([p, new Promise<null>((res) => setTimeout(() => res(null), 45_000))]);
      if (!all) throw new UserError(`Still downloading ${useDays} day${useDays === 1 ? "" : "s"} of ${marketLabel(s.market)} market history. Ask again in a minute; the test will be instant then.`);
      const bars = all.slice(-(useDays * Math.round(DAY_MS / tfMs) + historyNeeded(s)));
      if (bars.length < historyNeeded(s) + 10) throw new UserError("Not enough market history for this test yet. Try fewer days or a shorter signal.");
      const startAt = Math.floor((Date.now() - useDays * DAY_MS) / tfMs) * tfMs;
      const r = runBacktest(s, bars, paramsOf(d.engine.last, s.market) ?? paramsFor(s.market), { startAt });
      const step = Math.max(1, Math.ceil(r.equity.length / EQUITY_POINTS));
      return {
        days: useDays,
        ...(useDays < days ? { note: `1-minute tests are limited to ${maxDays} days.` } : {}),
        from: new Date(r.from).toISOString(),
        to: new Date(r.to).toISOString(),
        candles: r.bars,
        pnlUsd: +r.pnlUsd.toFixed(2),
        returnPct: +r.returnPct.toFixed(2),
        maxDrawdownPct: +r.maxDrawdownPct.toFixed(2),
        winRate: +r.winRate.toFixed(1),
        feesUsd: +r.feesUsd.toFixed(2),
        borrowUsd: +r.borrowUsd.toFixed(2),
        liquidations: r.liquidations,
        blocked: r.blocked,
        tradeCount: r.trades.length,
        trades: r.trades.slice(-MAX_TRADES_RETURNED).map((t) => ({
          side: t.side, entry: new Date(t.entryTime).toISOString(), entryPrice: +t.entryPrice.toPrecision(8), exit: new Date(t.exitTime).toISOString(), exitPrice: +t.exitPrice.toPrecision(8),
          pnlUsd: +t.pnlUsd.toFixed(2), returnPct: +t.returnPct.toFixed(2), exitKind: t.exit, why: `${t.entryReason} → ${t.exitReason}`,
        })),
        equity: r.equity.filter((_, i) => i % step === 0 || i === r.equity.length - 1).map((e) => ({ t: new Date(e.t).toISOString(), equity: +e.equity.toFixed(2) })),
        dataSource: poolNote(s.market),
      };
    },
    async read(marketIn, timeframe, horizon) {
      const tf = timeframe as Tf;
      const p = parseSpec({ name: "read", market: marketIn, signal: { type: "every", bars: 1 }, entry: { collateral_usd: 1, leverage: 1 }, exits: { stop_loss_pct: 1 }, risk: { capital_usd: 1, daily_loss_limit_usd: 1 } });
      if (!p.ok) throw new UserError(p.errors.find((e) => /Market/.test(e)) ?? "Unknown market.");
      const market = p.spec.market;
      const need = outlookBars(horizon, 500) + TRACK_BARS + horizon; // the read + its track record
      let bars = d.engine.barsOf(market, tf);
      if (!bars || bars.length < need) {
        await ensurePricePool(market);
        const got = await Promise.race([history(market, tf, need), new Promise<null>((res) => setTimeout(() => res(null), 40_000))]);
        if (!got) throw new UserError(`Still loading ${marketLabel(market)} candles. Ask again in a minute.`);
        bars = got;
        d.engine.follow(market, tf); // keep this market's candles live from now on
      }
      try {
        return marketRead(market, tf, bars, { horizon }) as unknown as Record<string, unknown>;
      } catch (e) {
        throw new UserError(e instanceof Error ? e.message : "Not enough candles for a read yet.");
      }
    },
    async markets() {
      const snap = d.engine.last.size ? d.engine.last : await d.markets.snapshot();
      return [...snap.values()].filter((m) => isArqenMarket(m.symbol)).map(Markets.describe); // practice-only token markets aren't listed
    },
    wallet: (owner, agent) => d.live.walletView(owner, agent),
  };
}
