// The owner approves THIS text, never an AI's paraphrase: a fixed rendering of the spec with every number in it.
import { isArqenMarket, liquidationDistancePct, paramsFor, type PerpStrategySpec } from "./spec";
import { isVenueMarket, venueLabel } from "./venue-ids";
import { knownToken, shortMint } from "./token-registry";
import type { MarketParams } from "../sdk";

const n = (v: number) => v.toLocaleString("en-US", { maximumFractionDigits: 2 });
const usd = (v: number) => `$${n(v)}`;
const pct = (v: number) => `${n(v)}%`;
const candles = (k: number) => `${k} candle${k === 1 ? "" : "s"}`;
const TF: Record<PerpStrategySpec["timeframe"], string> = { "1m": "1-minute", "5m": "5-minute", "15m": "15-minute", "1h": "1-hour" };

function duration(min: number): string {
  if (min < 60) return `${min} minute${min === 1 ? "" : "s"}`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `${min} minutes (${h} hour${h === 1 ? "" : "s"}${m ? ` ${m} min` : ""})`;
}

function entryLines(s: PerpStrategySpec): string[] {
  const sig = s.signal;
  const long = s.direction !== "short";
  const short = s.direction !== "long";
  const both = (l: string, sh: string) => [long ? `Opens a long ${l}.` : null, short ? `Opens a short ${sh}.` : null].filter((x): x is string => x !== null);
  switch (sig.type) {
    case "breakout":
      return both(
        `when a candle closes above the highest price of the previous ${candles(sig.lookback)}`,
        `when a candle closes below the lowest price of the previous ${candles(sig.lookback)}`,
      );
    case "ma_cross": {
      const kind = sig.kind === "ema" ? "exponential" : "simple";
      return both(
        `when the ${sig.fast}-candle ${kind} average crosses above the ${sig.slow}-candle ${kind} average`,
        `when the ${sig.fast}-candle ${kind} average crosses below the ${sig.slow}-candle ${kind} average`,
      );
    }
    case "rsi":
      return both(`when the ${sig.period}-candle RSI is at or below ${n(sig.below)} (oversold)`, `when the ${sig.period}-candle RSI is at or above ${n(sig.above)} (overbought)`);
    case "momentum":
      return both(`when the price has risen ${pct(sig.min_move_pct)} or more over the last ${candles(sig.bars)}`, `when the price has fallen ${pct(sig.min_move_pct)} or more over the last ${candles(sig.bars)}`);
    case "every":
      return [`Opens a ${s.direction} every ${candles(sig.bars)} on a fixed clock (when no trade is open).`];
    case "outlook": {
      const seen = `seen at least ${sig.min_samples} times in the last ${candles(sig.sample_bars)}`;
      return both(
        `when at least ${pct(sig.min_edge_pct)} of similar past setups (same trend, RSI zone and momentum) rose over the next ${candles(sig.horizon)}, ${seen}`,
        `when at least ${pct(sig.min_edge_pct)} of similar past setups (same trend, RSI zone and momentum) fell over the next ${candles(sig.horizon)}, ${seen}`,
      );
    }
  }
}

/** Plain-English bullet lines describing exactly what the agent will do. */
/** "BONK" for an Arqen market; "WOOF (token 7xKX…AsU)" for any other Solana token. */
export function marketLabel(m: string): string {
  if (isArqenMarket(m)) return m;
  if (isVenueMarket(m)) return venueLabel(m);
  const t = knownToken(m);
  return t ? `${t.symbol} (token ${shortMint(m)})` : `token ${shortMint(m)}`;
}

export function describeSpec(s: PerpStrategySpec, params: MarketParams = paramsFor(s.market)): string[] {
  const lev = s.entry.leverage;
  const size = s.entry.collateral_usd * lev;
  const liq = liquidationDistancePct(lev, params);
  const x = s.exits;
  const lines: string[] = [
    isArqenMarket(s.market)
      ? `Strategy "${s.name}": trades the ${s.market} perpetual market on Arqen (Solana), settled in USDC.`
      : isVenueMarket(s.market)
      ? `Strategy "${s.name}": trades the ${venueLabel(s.market)} with practice USDC, on that venue's live prices (0.05% fee each way, funding not simulated). Practice and backtest only.`
      : `Strategy "${s.name}": trades ${marketLabel(s.market)} on Solana${knownToken(s.market)?.pricePool ? ` using prices from its ${knownToken(s.market)!.pricePool!.dex} pool` : ""}, in USDC. Backtest and practice only for now (real money runs on Arqen markets).`,
    `Checks the chart when each ${TF[s.timeframe]} candle closes (${s.timeframe}).`,
    ...entryLines(s),
  ];
  if (s.trend_filter) {
    const kind = s.trend_filter.kind === "ema" ? "exponential" : "simple";
    lines.push(
      `Only goes long while the price is above its ${s.trend_filter.ma}-candle ${kind} average, and only short while it is below.`,
    );
  }
  if (s.entry_hours) {
    const hh = (h: number) => `${String(h % 24).padStart(2, "0")}:00`;
    lines.push(`Only opens new trades between ${hh(s.entry_hours.from_utc)} and ${hh(s.entry_hours.to_utc)} UTC.`);
  }
  if (s.skip_wild) lines.push("Skips new trades while the market is wild (candles moving more than in 80% of the last 200 candles).");
  if (s.outlook_filter) {
    const f = s.outlook_filter;
    lines.push(
      `Only enters when the market read agrees: at least ${pct(f.min_edge_pct)} of similar past setups moved the same way over the next ${candles(f.horizon)} (seen at least ${f.min_samples} times in the last ${candles(f.sample_bars)}).`,
    );
  }
  lines.push(
    `Each trade puts up ${usd(s.entry.collateral_usd)} at ${n(lev)}x leverage, so it controls ${usd(size)} of ${marketLabel(s.market)}.`,
    `Will not accept a fill more than ${pct(s.entry.max_slippage_bps / 100)} worse than the expected price.`,
    `Stop-loss: closes the trade if the price moves ${pct(x.stop_loss_pct)} against it (a loss of about ${pct(x.stop_loss_pct * lev)} of the ${usd(s.entry.collateral_usd)}, ${usd((s.entry.collateral_usd * x.stop_loss_pct * lev) / 100)}, before fees).`,
    `Liquidation would only come after a ${pct(liq)} move against the trade, so the stop-loss acts first.`,
  );
  if (x.take_profit_pct !== undefined)
    lines.push(`Take-profit: closes the whole trade when the price moves ${pct(x.take_profit_pct)} in its favour (about ${pct(x.take_profit_pct * lev)} on the collateral, before fees).`);
  if (x.trailing_stop_pct !== undefined)
    lines.push(`Trailing stop: closes the trade if the price gives back ${pct(x.trailing_stop_pct)} from its best level since the trade opened.`);
  if (x.breakeven_after_pct !== undefined)
    lines.push(
      (x.breakeven_lock_pct ?? 0) > 0
        ? `Profit lock: once the price moves ${pct(x.breakeven_after_pct)} in the trade's favour, the stop moves to the entry price plus ${pct(x.breakeven_lock_pct!)}.`
        : `Break-even stop: once the price moves ${pct(x.breakeven_after_pct)} in the trade's favour, the stop moves to the entry price (a trade closed there loses only the fees).`,
    );
  if (x.max_hold_minutes !== undefined) lines.push(`Closes any trade still open after ${duration(x.max_hold_minutes)}.`);
  lines.push(
    `Capital: ${usd(s.risk.capital_usd)}. At most ${s.risk.max_open_positions} open trade in ${marketLabel(s.market)} at a time.`,
    `Stops opening new trades for the rest of the day (UTC) once that day's losses reach ${usd(s.risk.daily_loss_limit_usd)}.`,
  );
  if (s.risk.cooldown_minutes > 0) lines.push(`Waits ${duration(s.risk.cooldown_minutes)} after a losing trade before opening another.`);
  if (s.risk.rest_after_losses !== undefined)
    lines.push(`After ${s.risk.rest_after_losses} losing trade${s.risk.rest_after_losses === 1 ? "" : "s"} in a row, rests ${duration(s.risk.rest_minutes ?? 60)} before the next trade.`);
  lines.push(
    `Costs: ${pct(params.tradingFeeBps / 100)} of the position size when a trade opens and again when it closes (${usd((size * params.tradingFeeBps) / 10_000)} each way here), plus ${pct(params.borrowBpsPerHour / 100)} of the position size per hour held (${usd((size * params.borrowBpsPerHour) / 10_000)} per hour).`,
    `Profit on one trade is capped at ${pct(params.maxProfitBps / 100)} of its collateral (${usd((s.entry.collateral_usd * params.maxProfitBps) / 10_000)}).`,
  );
  return lines;
}
