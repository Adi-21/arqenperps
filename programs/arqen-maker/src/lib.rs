//! Arqen Maker: project-backed, isolated perpetual markets for long-tail Solana tokens.
//!
//! A token project launches a market for its token and funds that market's own Maker Pool (USDC).
//! Traders go long or short up to 5x against the pool. Every position reserves its maximum payout
//! when it opens, so a pool can always pay what it owes; each market's pool is isolated from every
//! other. Prices come from Arqen's keeper (the median of independent on-chain venues) and are checked
//! on chain for freshness, confidence and distance from their own 2-minute average.
//!
//! A wallet can also let a trading agent's key trade for it (`grant_agent`): the program enforces the
//! agent's limits on every trade, and the agent can never move money anywhere but into a pool and
//! back to the wallet (see instructions/agent.rs).
//!
//! See docs/ for the design, the risk model and the trust assumptions.

pub mod constants;
pub mod error;
pub mod instructions;
pub mod math;
pub mod state;

use anchor_lang::prelude::*;

pub use constants::*;
pub use instructions::*;
pub use state::*;

declare_id!("EVaVKqS98gdJpt6hA1LeeLHZLdefiPJNnYa6Fj3LaomY");

#[program]
pub mod arqen_maker {
    use super::*;

    pub fn initialize_config(ctx: Context<InitializeConfig>, keeper: Pubkey, protocol_fee_share_bps: u16) -> Result<()> {
        instructions::admin::handle_initialize_config(ctx, keeper, protocol_fee_share_bps)
    }

    pub fn set_keeper(ctx: Context<AdminOnly>, keeper: Pubkey) -> Result<()> {
        instructions::admin::handle_set_keeper(ctx, keeper)
    }

    pub fn set_admin(ctx: Context<AdminOnly>, admin: Pubkey) -> Result<()> {
        instructions::admin::handle_set_admin(ctx, admin)
    }

    pub fn withdraw_protocol_fees(ctx: Context<WithdrawProtocolFees>) -> Result<()> {
        instructions::admin::handle_withdraw_protocol_fees(ctx)
    }

    pub fn init_feed(ctx: Context<InitFeed>, base_mint: Pubkey, label: [u8; 16], test_feed: bool) -> Result<()> {
        instructions::feed::handle_init_feed(ctx, base_mint, label, test_feed)
    }

    pub fn update_price(ctx: Context<UpdatePrice>, price: u64, conf: u64, sources: u8) -> Result<()> {
        instructions::feed::handle_update_price(ctx, price, conf, sources)
    }

    pub fn create_market(ctx: Context<CreateMarket>, params: MarketParams) -> Result<()> {
        instructions::market::handle_create_market(ctx, params)
    }

    pub fn set_paused(ctx: Context<MarketOperator>, paused: bool) -> Result<()> {
        instructions::market::handle_set_paused(ctx, paused)
    }

    pub fn set_risk_limits(ctx: Context<SetRiskLimits>, max_leverage_bps: u32, max_oi_bps: u16) -> Result<()> {
        instructions::market::handle_set_risk_limits(ctx, max_leverage_bps, max_oi_bps)
    }

    pub fn deposit_liquidity(ctx: Context<DepositLiquidity>, amount: u64) -> Result<()> {
        instructions::liquidity::handle_deposit_liquidity(ctx, amount)
    }

    pub fn withdraw_liquidity(ctx: Context<WithdrawLiquidity>, shares: u64) -> Result<()> {
        instructions::liquidity::handle_withdraw_liquidity(ctx, shares)
    }

    pub fn open_position(ctx: Context<OpenPosition>, side: u8, collateral: u64, leverage_bps: u32, acceptable_price: u64) -> Result<()> {
        instructions::trade::handle_open_position(ctx, side, collateral, leverage_bps, acceptable_price)
    }

    pub fn close_position(ctx: Context<ClosePosition>) -> Result<()> {
        instructions::trade::handle_close_position(ctx)
    }

    pub fn liquidate_position(ctx: Context<LiquidatePosition>) -> Result<()> {
        instructions::trade::handle_liquidate_position(ctx)
    }

    pub fn emergency_close(ctx: Context<EmergencyClose>) -> Result<()> {
        instructions::trade::handle_emergency_close(ctx)
    }

    pub fn grant_agent(ctx: Context<GrantAgent>, params: AgentParams) -> Result<()> {
        instructions::agent::handle_grant_agent(ctx, params)
    }

    pub fn revoke_agent(ctx: Context<RevokeAgent>) -> Result<()> {
        instructions::agent::handle_revoke_agent(ctx)
    }

    pub fn set_agent_paused(ctx: Context<SetAgentPaused>, paused: bool) -> Result<()> {
        instructions::agent::handle_set_agent_paused(ctx, paused)
    }

    pub fn open_position_as_agent(ctx: Context<OpenPositionAsAgent>, side: u8, collateral: u64, leverage_bps: u32, acceptable_price: u64) -> Result<()> {
        instructions::agent::handle_open_position_as_agent(ctx, side, collateral, leverage_bps, acceptable_price)
    }

    pub fn close_position_as_agent(ctx: Context<ClosePositionAsAgent>) -> Result<()> {
        instructions::agent::handle_close_position_as_agent(ctx)
    }
}
