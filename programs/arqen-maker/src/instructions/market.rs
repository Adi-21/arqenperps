//! Launching a market (any project, for any token that has a trusted price feed) and the controls
//! around it: pause, and keeper-tightened limits.

use crate::constants::*;
use crate::error::MakerError;
use crate::state::*;
use anchor_lang::prelude::*;
use anchor_spl::token::{Mint, Token, TokenAccount};

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug)]
pub struct MarketParams {
    pub max_leverage_bps: u32,
    pub maintenance_bps: u16,
    pub max_oi_bps: u16,
    pub max_position_bps: u16,
    pub max_profit_bps: u32,
    pub trading_fee_bps: u16,
    pub borrow_bps_per_hour: u16,
}

impl MarketParams {
    pub fn validate(&self) -> Result<()> {
        require!((MIN_LEVERAGE_BPS..=MAX_LEVERAGE_BPS).contains(&self.max_leverage_bps), MakerError::BadParams);
        require!((MIN_MAINTENANCE_BPS..=MAX_MAINTENANCE_BPS).contains(&self.maintenance_bps), MakerError::BadParams);
        require!(self.max_oi_bps > 0 && self.max_oi_bps <= MAX_OI_BPS, MakerError::BadParams);
        require!(self.max_position_bps > 0 && self.max_position_bps <= MAX_POSITION_BPS, MakerError::BadParams);
        require!((MIN_PROFIT_CAP_BPS..=MAX_PROFIT_CAP_BPS).contains(&self.max_profit_bps), MakerError::BadParams);
        require!(self.trading_fee_bps <= MAX_TRADING_FEE_BPS, MakerError::BadParams);
        require!(self.borrow_bps_per_hour <= MAX_BORROW_BPS_PER_HOUR, MakerError::BadParams);
        // At max leverage the maintenance margin must sit above zero equity: 1/leverage > maintenance.
        // (5x → 20 % initial margin, so maintenance ≤ 50 % is always reachable before bankruptcy only
        // if maintenance < initial margin.)
        let initial_margin_bps = (BPS as u64 * BPS as u64 / self.max_leverage_bps as u64) as u16;
        require!(self.maintenance_bps < initial_margin_bps, MakerError::BadParams);
        Ok(())
    }
}

#[derive(Accounts)]
pub struct CreateMarket<'info> {
    /// The project launching the market: it owns the market's settings and can pause it.
    pub authority: Signer<'info>,
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(seeds = [FEED_SEED, feed.base_mint.as_ref()], bump = feed.bump)]
    pub feed: Box<Account<'info, PriceFeed>>,
    #[account(init, payer = payer, space = 8 + Market::INIT_SPACE, seeds = [MARKET_SEED, feed.base_mint.as_ref(), authority.key().as_ref()], bump)]
    pub market: Box<Account<'info, Market>>,
    #[account(init, payer = payer, seeds = [VAULT_SEED, market.key().as_ref()], bump,
        token::mint = collateral_mint, token::authority = market)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(init, payer = payer, seeds = [LP_MINT_SEED, market.key().as_ref()], bump,
        mint::decimals = collateral_mint.decimals, mint::authority = market)]
    pub lp_mint: Box<Account<'info, Mint>>,
    #[account(address = config.collateral_mint @ MakerError::WrongCollateral)]
    pub collateral_mint: Box<Account<'info, Mint>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

pub fn handle_create_market(ctx: Context<CreateMarket>, params: MarketParams) -> Result<()> {
    params.validate()?;
    let m = &mut ctx.accounts.market;
    m.authority = ctx.accounts.authority.key();
    m.base_mint = ctx.accounts.feed.base_mint;
    m.collateral_mint = ctx.accounts.collateral_mint.key();
    m.feed = ctx.accounts.feed.key();
    m.vault = ctx.accounts.vault.key();
    m.lp_mint = ctx.accounts.lp_mint.key();
    m.max_leverage_bps = params.max_leverage_bps;
    m.maintenance_bps = params.maintenance_bps;
    m.max_oi_bps = params.max_oi_bps;
    m.max_position_bps = params.max_position_bps;
    m.max_profit_bps = params.max_profit_bps;
    m.trading_fee_bps = params.trading_fee_bps;
    m.borrow_bps_per_hour = params.borrow_bps_per_hour;
    m.created_at = Clock::get()?.unix_timestamp;
    m.bump = ctx.bumps.market;
    m.vault_bump = ctx.bumps.vault;
    m.lp_bump = ctx.bumps.lp_mint;
    emit!(MarketCreated { market: m.key(), base_mint: m.base_mint, authority: m.authority, params });
    Ok(())
}

#[derive(Accounts)]
pub struct MarketOperator<'info> {
    pub operator: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [MARKET_SEED, market.base_mint.as_ref(), market.authority.as_ref()], bump = market.bump,
        constraint = operator.key() == market.authority || operator.key() == config.keeper || operator.key() == config.admin
            @ MakerError::NotMarketOperator)]
    pub market: Box<Account<'info, Market>>,
}

/// Stop (or allow again) NEW positions. Closing, liquidations and LP withdrawals of free money
/// always keep working: nobody can be locked in.
pub fn handle_set_paused(ctx: Context<MarketOperator>, paused: bool) -> Result<()> {
    ctx.accounts.market.paused = paused;
    emit!(MarketPaused { market: ctx.accounts.market.key(), paused, by: ctx.accounts.operator.key() });
    Ok(())
}

#[derive(Accounts)]
pub struct SetRiskLimits<'info> {
    pub keeper: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, constraint = keeper.key() == config.keeper @ MakerError::NotKeeper)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [MARKET_SEED, market.base_mint.as_ref(), market.authority.as_ref()], bump = market.bump)]
    pub market: Box<Account<'info, Market>>,
}

/// The risk engine's live limits from volatility and real spot depth (keeper/src/risk.ts). They can
/// only TIGHTEN what the project chose; 0 clears the override.
pub fn handle_set_risk_limits(ctx: Context<SetRiskLimits>, max_leverage_bps: u32, max_oi_bps: u16) -> Result<()> {
    let m = &mut ctx.accounts.market;
    require!(max_leverage_bps == 0 || (MIN_LEVERAGE_BPS..=m.max_leverage_bps).contains(&max_leverage_bps), MakerError::BadParams);
    require!(max_oi_bps <= m.max_oi_bps, MakerError::BadParams);
    m.risk_max_leverage_bps = max_leverage_bps;
    m.risk_max_oi_bps = max_oi_bps;
    emit!(RiskLimitsSet { market: m.key(), max_leverage_bps, max_oi_bps });
    Ok(())
}

#[event]
pub struct MarketCreated {
    pub market: Pubkey,
    pub base_mint: Pubkey,
    pub authority: Pubkey,
    pub params: MarketParams,
}

#[event]
pub struct MarketPaused {
    pub market: Pubkey,
    pub paused: bool,
    pub by: Pubkey,
}

#[event]
pub struct RiskLimitsSet {
    pub market: Pubkey,
    pub max_leverage_bps: u32,
    pub max_oi_bps: u16,
}
