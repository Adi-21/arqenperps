//! Hard limits every market lives inside. A project picks its own settings, but only between these
//! bounds; the keeper can only tighten them further (`set_risk_limits`).

use anchor_lang::prelude::*;

#[constant]
pub const CONFIG_SEED: &[u8] = b"config";
#[constant]
pub const FEED_SEED: &[u8] = b"feed";
#[constant]
pub const MARKET_SEED: &[u8] = b"market";
#[constant]
pub const VAULT_SEED: &[u8] = b"vault";
#[constant]
pub const LP_MINT_SEED: &[u8] = b"lp";
#[constant]
pub const POSITION_SEED: &[u8] = b"position";
#[constant]
pub const AGENT_SEED: &[u8] = b"agent";

/// Prices are USD per whole token × 10^12 (a $0.000001 memecoin is 1_000_000).
pub const PRICE_SCALE: u128 = 1_000_000_000_000;
pub const BPS: u128 = 10_000;

/// Leverage: 1x..5x.
pub const MIN_LEVERAGE_BPS: u32 = 10_000;
pub const MAX_LEVERAGE_BPS: u32 = 50_000;
/// Gross open interest ≤ 40 % of pool equity.
pub const MAX_OI_BPS: u16 = 4_000;
/// One position ≤ 10 % of pool equity.
pub const MAX_POSITION_BPS: u16 = 1_000;
/// Maintenance margin: at least 10 % of the position's size, at most 50 %.
pub const MIN_MAINTENANCE_BPS: u16 = 1_000;
pub const MAX_MAINTENANCE_BPS: u16 = 5_000;
/// The most a position can win, as a share of its collateral: 10 %..500 %. Reserved at open.
pub const MIN_PROFIT_CAP_BPS: u32 = 1_000;
pub const MAX_PROFIT_CAP_BPS: u32 = 50_000;
/// Trading fee per open and per close: at most 1 %.
pub const MAX_TRADING_FEE_BPS: u16 = 100;
/// Borrow fee paid to the pool while a position is open: at most 0.1 % of its size per hour.
pub const MAX_BORROW_BPS_PER_HOUR: u16 = 10;
/// Liquidation reward: 1 % of the position's size, paid from what the trader has left.
pub const LIQUIDATION_FEE_BPS: u128 = 100;
/// Protocol (Arqen) share of trading fees: at most 50 %.
pub const MAX_PROTOCOL_SHARE_BPS: u16 = 5_000;

/// A price older than this can't open, close or liquidate anything.
pub const MAX_ORACLE_AGE_SECS: i64 = 30;
/// Price uncertainty (confidence) must be within 2 % of the price.
pub const MAX_CONF_BPS: u128 = 200;
/// New positions only open while the live price is within 15 % of its 2-minute average
/// (a price far from its average is the signature of a squeeze or a manipulated print).
pub const MAX_EMA_DEVIATION_BPS: u128 = 1_500;
/// The smoothed price follows the live one over about two minutes.
pub const EMA_WINDOW_SECS: i64 = 120;
/// A live feed needs at least two independent venues agreeing (test feeds: one).
pub const MIN_FEED_SOURCES: u8 = 2;

/// Smallest first deposit that creates a pool (10 USDC) and smallest position (1 USDC collateral).
pub const MIN_FIRST_DEPOSIT: u64 = 10_000_000;
pub const MIN_COLLATERAL: u64 = 1_000_000;

/// Entry is at the less favourable of the live price and its average, and the gap between them,
/// times leverage, may cost at most 10 % of the collateral. When the price is moving fast, the
/// leverage you can open with shrinks automatically (2 % gap → 5x, 5 % → 2x, 10 % → 1x).
pub const MAX_ENTRY_GAP_COST_BPS: u128 = 1_000;
/// One side's lead over the other (|longs − shorts|) may use at most half of the OI limit.
pub const MAX_SKEW_SHARE_BPS: u128 = 5_000;
/// If the price feed stops for an hour, anyone can close any position: the trader gets their
/// collateral back minus any loss at the last price; no profit is paid without a live price.
pub const STALE_EXIT_SECS: i64 = 3_600;

/// An agent's daily limit counts the collateral it opened over a 24-hour window, which restarts with
/// the first trade after the window ends.
pub const AGENT_WINDOW_SECS: i64 = 86_400;
