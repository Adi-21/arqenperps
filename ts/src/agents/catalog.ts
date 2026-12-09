// Ready-made Solana strategies people start from (the app's catalog and the AI's list_presets). Each is a complete,
// valid spec. Token strategies (needsToken) run on the token the user picks (any DEX or launchpad token, found with
// the scanner or search); their sample token is BONK. Perps strategies run on Arqen markets with real money.
import type { PerpStrategySpecInput } from "./spec";

export type Risk = "careful" | "balanced" | "bold";
export type Category = "launchpad" | "dex" | "perps";

export interface CatalogItem {
  id: string;
  name: string;
  tagline: string;
  description: string;
  category: Category;
  risk: Risk;
  /** The user picks the token (spec.market is a sample until then). */
  needsToken: boolean;
  spec: PerpStrategySpecInput;
}

const SAMPLE_TOKEN = "BONK";

export const CATALOG: readonly CatalogItem[] = [
  {
    id: "launch-momentum",
    name: "Launch Momentum",
    tagline: "Rides a fresh launchpad token's first strong move, with a tight stop.",
    description: "For tokens a few hours old from Pump.fun, LaunchLab or Meteora DBC. Buys when the price jumps 8% within 3 five-minute candles, takes profit at +30% or trails 10% behind the best price, cuts losses at −12%, and never holds longer than 4 hours. No leverage.",
    category: "launchpad",
    risk: "bold",
    needsToken: true,
    spec: {
      name: "Launch Momentum", market: SAMPLE_TOKEN, timeframe: "5m", direction: "long",
      signal: { type: "momentum", bars: 3, min_move_pct: 8 },
      entry: { collateral_usd: 10, leverage: 1, max_slippage_bps: 300 },
      exits: { stop_loss_pct: 12, take_profit_pct: 30, trailing_stop_pct: 10, max_hold_minutes: 240 },
      risk: { capital_usd: 100, daily_loss_limit_usd: 30, cooldown_minutes: 15 },
    },
  },
  {
    id: "careful-launch",
    name: "Careful Launch",
    tagline: "Waits for a launch to settle, then buys a clean breakout in an uptrend.",
    description: "For launchpad tokens that have survived their first hours and hold $50k+ liquidity (filter them in the scanner). Buys when a 15-minute candle closes above the last 12 candles' high while the price is above its 20-candle average. Stop −8%, take profit +20%, trailing 8%. No leverage, small size.",
    category: "launchpad",
    risk: "careful",
    needsToken: true,
    spec: {
      name: "Careful Launch", market: SAMPLE_TOKEN, timeframe: "15m", direction: "long",
      signal: { type: "breakout", lookback: 12 }, trend_filter: { ma: 20, kind: "ema" },
      entry: { collateral_usd: 10, leverage: 1, max_slippage_bps: 200 },
      exits: { stop_loss_pct: 8, take_profit_pct: 20, trailing_stop_pct: 8 },
      risk: { capital_usd: 100, daily_loss_limit_usd: 20, cooldown_minutes: 60 },
    },
  },
  {
    id: "established-movers",
    name: "Established Movers",
    tagline: "Liquid DEX tokens breaking out of their range, with the trend.",
    description: "For tokens with deep pools on Raydium, Orca or Meteora. Buys a 15-minute close above the last 20 candles' high while above the 50-candle average. No leverage, stop −4%, take profit +10%, trailing 4%.",
    category: "dex",
    risk: "balanced",
    needsToken: true,
    spec: {
      name: "Established Movers", market: SAMPLE_TOKEN, timeframe: "15m", direction: "long",
      signal: { type: "breakout", lookback: 20 }, trend_filter: { ma: 50, kind: "sma" },
      entry: { collateral_usd: 20, leverage: 1, max_slippage_bps: 100 },
      exits: { stop_loss_pct: 4, take_profit_pct: 10, trailing_stop_pct: 4 },
      risk: { capital_usd: 200, daily_loss_limit_usd: 40, cooldown_minutes: 30 },
    },
  },
  {
    id: "quick-scalper",
    name: "Quick Scalper",
    tagline: "Small, fast trades on oversold dips. Out within an hour.",
    description: "Buys when the 7-candle RSI on 5-minute candles drops to 25, takes +2%, stops at −1.5%, and closes anything still open after 60 minutes. Trades often, so fees matter: use liquid tokens.",
    category: "dex",
    risk: "bold",
    needsToken: true,
    spec: {
      name: "Quick Scalper", market: SAMPLE_TOKEN, timeframe: "5m", direction: "long",
      signal: { type: "rsi", period: 7, below: 25, above: 75 },
      entry: { collateral_usd: 10, leverage: 1, max_slippage_bps: 50 },
      exits: { stop_loss_pct: 1.5, take_profit_pct: 2, max_hold_minutes: 60 },
      risk: { capital_usd: 100, daily_loss_limit_usd: 20, cooldown_minutes: 10 },
    },
  },
  {
    id: "trend-follower",
    name: "Trend Follower",
    tagline: "Gets in when the fast average crosses above the slow one; lets winners run.",
    description: "Hourly candles: buys when the 9-candle average crosses above the 21-candle average, exits on a 5% trailing stop or a −6% stop. No take-profit, so a strong trend can run.",
    category: "dex",
    risk: "balanced",
    needsToken: true,
    spec: {
      name: "Trend Follower", market: SAMPLE_TOKEN, timeframe: "1h", direction: "long",
      signal: { type: "ma_cross", fast: 9, slow: 21, kind: "ema" },
      entry: { collateral_usd: 25, leverage: 1, max_slippage_bps: 100 },
      exits: { stop_loss_pct: 6, trailing_stop_pct: 5 },
      risk: { capital_usd: 250, daily_loss_limit_usd: 50 },
    },
  },
  {
    id: "dip-buyer",
    name: "Dip Buyer",
    tagline: "Buys oversold dips and sells the bounce.",
    description: "15-minute candles: buys when the 14-candle RSI falls to 30, sells at +6% or −6%, and gives up after a day. No leverage.",
    category: "dex",
    risk: "careful",
    needsToken: true,
    spec: {
      name: "Dip Buyer", market: SAMPLE_TOKEN, timeframe: "15m", direction: "long",
      signal: { type: "rsi", period: 14, below: 30, above: 70 },
      entry: { collateral_usd: 20, leverage: 1, max_slippage_bps: 100 },
      exits: { stop_loss_pct: 6, take_profit_pct: 6, max_hold_minutes: 1440 },
      risk: { capital_usd: 200, daily_loss_limit_usd: 30, cooldown_minutes: 60 },
    },
  },
  {
    id: "sol-breakout-perps",
    name: "SOL Breakout (perps)",
    tagline: "Long or short SOL on 15-minute breakouts, 3x, real money on Arqen.",
    description: "Opens a long when a 15-minute candle closes above the last 20 candles' high, a short below their low. 3x, stop −2%, take profit +4%, trailing 2%. Real-money ready: approve limits on chain.",
    category: "perps",
    risk: "balanced",
    needsToken: false,
    spec: {
      name: "SOL Breakout", market: "SOL", timeframe: "15m", direction: "both",
      signal: { type: "breakout", lookback: 20 },
      entry: { collateral_usd: 20, leverage: 3, max_slippage_bps: 20 },
      exits: { stop_loss_pct: 2, take_profit_pct: 4, trailing_stop_pct: 2 },
      risk: { capital_usd: 200, daily_loss_limit_usd: 40, cooldown_minutes: 30 },
    },
  },
  {
    id: "sol-read-perps",
    name: "SOL Trend + Read (perps)",
    tagline: "SOL's 15-minute average crosses, taken only when the market read agrees, 3x.",
    description: "Long when the 9-candle average crosses above the 21-candle one, short when it crosses below, but only when at least 55% of similar past setups moved the same way over the next hour. Fewer trades than the plain cross. 3x, stop −2%, take profit +4%. Real-money ready: approve limits on chain.",
    category: "perps",
    risk: "balanced",
    needsToken: false,
    spec: {
      name: "SOL Trend + Read", market: "SOL", timeframe: "15m", direction: "both",
      signal: { type: "ma_cross", fast: 9, slow: 21, kind: "ema" },
      outlook_filter: { horizon: 4, min_edge_pct: 55 },
      entry: { collateral_usd: 20, leverage: 3, max_slippage_bps: 20 },
      exits: { stop_loss_pct: 2, take_profit_pct: 4 },
      risk: { capital_usd: 200, daily_loss_limit_usd: 40, cooldown_minutes: 30 },
    },
  },
  {
    id: "btc-trend-perps",
    name: "BTC Trend (perps)",
    tagline: "Follows BTC's hourly trend both ways at 2x, real money on Arqen.",
    description: "Hourly candles: long when the 20-candle average crosses above the 50-candle one, short when it crosses below. 2x, stop −3%, trailing 3%.",
    category: "perps",
    risk: "careful",
    needsToken: false,
    spec: {
      name: "BTC Trend", market: "BTC", timeframe: "1h", direction: "both",
      signal: { type: "ma_cross", fast: 20, slow: 50, kind: "ema" },
      entry: { collateral_usd: 25, leverage: 2, max_slippage_bps: 20 },
      exits: { stop_loss_pct: 3, trailing_stop_pct: 3 },
      risk: { capital_usd: 250, daily_loss_limit_usd: 50 },
    },
  },
];
