// Replays a strategy over past candles with Arqen Maker's own money rules (src/math.ts, the program's
// math): opening and closing fee on the position size, hourly borrow fee, profit cap, liquidation at
// the maintenance margin with the liquidator's 1% reward. No look-ahead: a signal is read when a
// candle closes and fills at the next candle's open; exits use only the candle the position is in.
import { paramsFor, TIMEFRAME_MS, type PerpStrategySpec } from "./spec";
import { barTicks, canEnter, entrySignal, exitCheck, advance, historyNeeded, utcDay, type Bar, type ExitKind, type PositionState, type Side } from "./signals";
import type { MarketParams } from "../sdk";

/** The program's liquidation reward (math.ts LIQUIDATION_FEE_BPS = 100): 1% of the position size. */
const LIQUIDATION_REWARD = 0.01;
const LIQUIDATED = "Liquidated: equity fell to the maintenance margin.";

export interface Trade {
  side: Side;
  entryTime: number;
  entryPrice: number;
  exitTime: number;
  exitPrice: number;
  collateralUsd: number;
  notionalUsd: number;
  /** After every fee and the borrow cost. */
  pnlUsd: number;
  /** pnlUsd as % of collateral. */
  returnPct: number;
  feesUsd: number;
  borrowUsd: number;
  exit: ExitKind | "liquidation" | "end_of_test";
  entryReason: string;
  exitReason: string;
}

export interface BacktestResult {
  trades: Trade[];
  /** Account value at each candle close (cash + open position marked at the close). */
  equity: { t: number; equity: number }[];
  pnlUsd: number;
  returnPct: number;
  maxDrawdownPct: number;
  /** % of trades with pnlUsd > 0. */
  winRate: number;
  feesUsd: number;
  borrowUsd: number;
  liquidations: number;
  /** Entries the risk rules stopped (rules = trading hours or a rest after losses). */
  blocked: { dailyLoss: number; cooldown: number; capital: number; rules: number };
  bars: number;
  /** First candle's open time and last candle's close time (ms). */
  from: number;
  to: number;
}

export interface BacktestOptions {
  /** Candles before this time (ms) only warm up the indicators: no entries, not in the equity curve or `from`. */
  startAt?: number;
  /** Assumed slippage per fill in bps; defaults to the spec's max_slippage_bps (worst case it allows). */
  slippageBps?: number;
}

interface Open {
  side: Side;
  collateral: number;
  notional: number;
  size: number;
  entry: number;
  openedAt: number;
  maxProfit: number;
  openFee: number;
  state: PositionState;
  entryReason: string;
}

const borrowOf = (p: Open, params: MarketParams, t: number) => (p.notional * params.borrowBpsPerHour * Math.max(t - p.openedAt, 0)) / (3_600_000 * 10_000);
const rawPnl = (p: Open, price: number) => (p.side === "long" ? p.size * price - p.notional : p.notional - p.size * price);
const pnlAt = (p: Open, params: MarketParams, price: number, t: number) =>
  Math.min(Math.max(rawPnl(p, price) - borrowOf(p, params, t), -p.collateral), p.maxProfit);

/** Price at which equity (collateral + P/L after borrow) falls to the maintenance margin. */
function liquidationPrice(p: Open, params: MarketParams, t: number): number {
  const maint = (p.notional * params.maintenanceBps) / 10_000;
  const b = borrowOf(p, params, t);
  return p.side === "long" ? Math.max((p.notional + maint + b - p.collateral) / p.size, 0) : (p.collateral + p.notional - maint - b) / p.size;
}

export function backtest(spec: PerpStrategySpec, bars: readonly Bar[], params: MarketParams = paramsFor(spec.market), opts: BacktestOptions = {}): BacktestResult {
  const tf = TIMEFRAME_MS[spec.timeframe];
  const slip = (opts.slippageBps ?? spec.entry.max_slippage_bps) / 10_000;
  const feeRate = params.tradingFeeBps / 10_000;
  const window = historyNeeded(spec);
  const C = spec.entry.collateral_usd;
  const L = spec.entry.leverage;

  let cash = spec.risk.capital_usd;
  let pos: Open | null = null;
  let pending: { side: Side; reason: string } | null = null;
  const dayPnl = new Map<number, number>();
  let lastLossAt: number | null = null;
  let lossStreak = 0;
  const trades: Trade[] = [];
  const equity: { t: number; equity: number }[] = [];
  const blocked = { dailyLoss: 0, cooldown: 0, capital: 0, rules: 0 };
  let feesUsd = 0;
  let borrowUsd = 0;
  let liquidations = 0;

  const risk = (t: number) => ({ dayPnlUsd: dayPnl.get(utcDay(t)) ?? 0, lastLossAt, lossStreak });

  /** Close the whole position (the program has no partial close). `candleT` = open time of the candle it
   *  happened in, which decides the UTC day the profit or loss counts toward. */
  function settle(p: Open, price: number, t: number, exit: Trade["exit"], reason: string, candleT: number) {
    const liq = exit === "liquidation";
    const borrow = borrowOf(p, params, t);
    const pnl = pnlAt(p, params, price, t);
    const eq = p.collateral + pnl;
    const fee = Math.min(p.notional * feeRate, eq);
    const owed = eq - fee;
    const reward = liq ? Math.min(p.notional * LIQUIDATION_REWARD, owed) : 0;
    const received = owed - reward;
    cash += received;
    const net = received - p.collateral - p.openFee;
    const fees = p.openFee + fee + reward;
    feesUsd += fee + reward;
    borrowUsd += borrow;
    if (liq) liquidations++;
    const day = utcDay(candleT);
    dayPnl.set(day, (dayPnl.get(day) ?? 0) + net);
    if (net < 0) lastLossAt = t;
    lossStreak = net < 0 ? lossStreak + 1 : 0;
    trades.push({
      side: p.side,
      entryTime: p.openedAt,
      entryPrice: p.entry,
      exitTime: t,
      exitPrice: price,
      collateralUsd: p.collateral,
      notionalUsd: p.notional,
      pnlUsd: net,
      returnPct: (net / p.collateral) * 100,
      feesUsd: fees,
      borrowUsd: borrow,
      exit,
      entryReason: p.entryReason,
      exitReason: reason,
    });
    pos = null;
  }

  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i]!;
    const end = bar.t + tf;

    // 1. Fill the entry signalled at the previous close, at this open.
    if (pending && !pos) {
      const openFee = C * L * feeRate;
      if (cash + 1e-9 < C + openFee) blocked.capital++;
      else {
        const entry = bar.o * (pending.side === "long" ? 1 + slip : 1 - slip);
        const notional = C * L;
        cash -= C + openFee;
        feesUsd += openFee;
        pos = {
          side: pending.side,
          collateral: C,
          notional,
          size: notional / entry,
          entry,
          openedAt: bar.t,
          maxProfit: (C * params.maxProfitBps) / 10_000,
          openFee,
          state: { side: pending.side, entryPrice: entry, openedAt: bar.t, peakPrice: entry, troughPrice: entry },
          entryReason: pending.reason,
        };
      }
      pending = null;
    }

    // 2. Walk the candle worst case first: liquidation and the exit rules, whichever is reached first.
    if (pos) {
      const p: Open = pos;
      const long = p.side === "long";
      const ticks = barTicks(p.side, bar, tf);
      for (let k = 0; k < ticks.length && pos; k++) {
        const tick = ticks[k]!;
        // A gap at the open happens at the open; anything later inside the candle is booked at its close.
        const at = k === 0 ? bar.t : end;
        const liqP = liquidationPrice(p, params, at);
        const liqHit = long ? tick.price <= liqP : tick.price >= liqP;
        const ex = exitCheck(spec, p.state, tick.price, tick.t);
        const liqFill = k === 0 ? tick.price : liqP;
        if (ex.close) {
          const level = k === 0 || ex.level === undefined ? tick.price : ex.level;
          if (liqHit && (long ? liqP >= level : liqP <= level)) settle(p, liqFill, at, "liquidation", LIQUIDATED, bar.t);
          else settle(p, level * (long ? 1 - slip : 1 + slip), at, ex.kind!, ex.reason, bar.t);
        } else if (liqHit) settle(p, liqFill, at, "liquidation", LIQUIDATED, bar.t);
        else p.state = advance(p.state, tick.price);
      }
    }

    // 3. Flat at this close: read the entry signal (fills at the next open).
    if (!pos && !pending && i < bars.length - 1 && bar.t >= (opts.startAt ?? 0)) {
      const gate = canEnter(spec, risk(end), end);
      const sig = entrySignal(spec, bars.slice(Math.max(0, i + 1 - window), i + 1));
      if (sig.side) {
        if (gate.ok) pending = { side: sig.side, reason: sig.reason };
        else if (gate.reason.startsWith("Daily")) blocked.dailyLoss++;
        else if (gate.reason.startsWith("Cooling")) blocked.cooldown++;
        else blocked.rules++; // trading hours, rest after losses
      }
    }

    // 4. Mark the account at the close.
    const open = pos as Open | null;
    if (bar.t >= (opts.startAt ?? 0)) equity.push({ t: end, equity: cash + (open ? open.collateral + pnlAt(open, params, bar.c, end) : 0) });
  }

  const lastBar = bars[bars.length - 1];
  const stillOpen = pos as Open | null;
  if (stillOpen && lastBar) {
    const end = lastBar.t + tf;
    settle(stillOpen, lastBar.c * (stillOpen.side === "long" ? 1 - slip : 1 + slip), end, "end_of_test", "Closed at the end of the test.", lastBar.t);
    equity[equity.length - 1] = { t: end, equity: cash };
  }

  let peak = spec.risk.capital_usd;
  let maxDd = 0;
  for (const e of equity) {
    peak = Math.max(peak, e.equity);
    maxDd = Math.max(maxDd, peak > 0 ? ((peak - e.equity) / peak) * 100 : 0);
  }
  const pnlUsd = cash - spec.risk.capital_usd;
  return {
    trades,
    equity,
    pnlUsd,
    returnPct: (pnlUsd / spec.risk.capital_usd) * 100,
    maxDrawdownPct: maxDd,
    winRate: trades.length ? (trades.filter((t) => t.pnlUsd > 0).length / trades.length) * 100 : 0,
    feesUsd,
    borrowUsd,
    liquidations,
    blocked,
    bars: bars.length,
    from: bars.find((b) => b.t >= (opts.startAt ?? 0))?.t ?? bars[0]?.t ?? 0,
    to: lastBar ? lastBar.t + tf : 0,
  };
}
