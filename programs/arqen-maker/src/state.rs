use anchor_lang::prelude::*;

/// One per program: who runs the keeper, which stablecoin markets settle in, Arqen's fee share.
#[account]
#[derive(InitSpace)]
pub struct Config {
    pub admin: Pubkey,
    pub keeper: Pubkey,
    pub collateral_mint: Pubkey,
    pub protocol_fee_share_bps: u16,
    pub bump: u8,
}

/// The price of one token, posted by the keeper: the median of independent on-chain venues,
/// smoothed (see keeper/). `ema` is updated on chain from every push, so the program itself
/// knows the recent average and can refuse trades against a sudden print.
#[account]
#[derive(InitSpace)]
pub struct PriceFeed {
    /// The token this feed prices (its mainnet mint; it needn't exist on this cluster).
    pub base_mint: Pubkey,
    pub label: [u8; 16],
    /// USD per whole token × 10^12.
    pub price: u64,
    pub conf: u64,
    pub ema: u64,
    pub publish_ts: i64,
    /// How many independent venues agreed on this price.
    pub sources: u8,
    /// A test feed (demo price moves) accepts one source and is shown as TEST everywhere.
    pub test_feed: bool,
    pub bump: u8,
}

/// A token's perpetual market and its isolated Maker Pool. Everything the pool owns sits in
/// `vault`: vault balance == lp_liquidity + collateral_held + protocol_fees, always.
#[account]
#[derive(InitSpace)]
pub struct Market {
    /// The project that launched the market.
    pub authority: Pubkey,
    pub base_mint: Pubkey,
    pub collateral_mint: Pubkey,
    pub feed: Pubkey,
    pub vault: Pubkey,
    pub lp_mint: Pubkey,

    // Settings the project chose (inside constants.rs bounds).
    pub max_leverage_bps: u32,
    pub maintenance_bps: u16,
    pub max_oi_bps: u16,
    pub max_position_bps: u16,
    pub max_profit_bps: u32,
    pub trading_fee_bps: u16,
    pub borrow_bps_per_hour: u16,

    // Keeper-tightened limits (0 = none): volatility / spot depth can only make these stricter.
    pub risk_max_leverage_bps: u32,
    pub risk_max_oi_bps: u16,
    pub paused: bool,

    // Pool accounting (collateral token base units).
    /// The LPs' money: deposits + trader losses + fees − trader profits − withdrawals.
    pub lp_liquidity: u64,
    /// Traders' collateral in open positions.
    pub collateral_held: u64,
    /// Sum of open positions' maximum payouts: lp_liquidity can never drop below it.
    pub reserved: u64,
    pub protocol_fees: u64,

    // Exposure.
    pub long_notional: u64,
    pub short_notional: u64,
    /// Sum of open positions' sizes in token units × 10^6 (notional × 10^12 / entry price).
    pub long_size: u128,
    pub short_size: u128,
    pub open_positions: u32,

    // Stats for the dashboard.
    pub total_volume: u64,
    pub total_fees: u64,
    /// Traders' realised profit (+) or loss (−) against the pool, all time.
    pub realized_trader_pnl: i64,
    pub created_at: i64,

    pub bump: u8,
    pub vault_bump: u8,
    pub lp_bump: u8,
}

/// One open position per trader per market.
#[account]
#[derive(InitSpace)]
pub struct Position {
    pub owner: Pubkey,
    pub market: Pubkey,
    /// 0 long, 1 short.
    pub side: u8,
    pub collateral: u64,
    pub notional: u64,
    /// Token units × 10^6 (notional × 10^12 / entry price).
    pub size: u128,
    pub entry_price: u64,
    /// The most this position can win; reserved from the pool at open.
    pub max_profit: u64,
    pub opened_at: i64,
    /// Hourly borrow fee locked at open (the crowded side pays up to 2x the market's base rate).
    pub borrow_bps_per_hour: u16,
    /// Who paid the account's rent (gets it back on close): the trader, or Arqen's gas sponsor.
    pub rent_payer: Pubkey,
    pub bump: u8,
}

/// A wallet's permission for one trading agent's key. The agent can open and close positions for
/// the wallet, only inside these limits, which the program checks on every trade. It can never move
/// money anywhere else: collateral only goes into a market's pool and payouts only come back to the
/// wallet's own token account. Only the wallet can change or revoke the permission or turn it back
/// on; the agent can pause itself.
#[account]
#[derive(InitSpace)]
pub struct AgentGrant {
    /// The wallet the agent trades for.
    pub owner: Pubkey,
    /// The agent's public key (it signs the agent's trades).
    pub agent: Pubkey,
    /// Most collateral one trade may use.
    pub max_collateral_per_trade: u64,
    /// Most collateral all trades together may use in one 24-hour window.
    pub max_collateral_per_day: u64,
    /// Collateral used in the current window.
    pub spent_in_window: u64,
    /// When the current window started.
    pub window_start: i64,
    /// Highest leverage the agent may use (the market's own limit still applies).
    pub max_leverage_bps: u32,
    /// When the permission ends (0 = never). Closing positions still works after it ends.
    pub expires_at: i64,
    /// Markets the agent may open in; all empty (default key) = any market.
    pub markets: [Pubkey; 4],
    /// Paused agents can't open positions (they can still close them).
    pub paused: bool,
    /// Who paid the account's rent (gets it back when the permission is revoked).
    pub rent_payer: Pubkey,
    pub bump: u8,
}

pub const LONG: u8 = 0;
pub const SHORT: u8 = 1;
