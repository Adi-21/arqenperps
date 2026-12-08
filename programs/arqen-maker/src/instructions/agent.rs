//! Trading agents: a wallet lets an agent's key trade for it, inside limits the program enforces.
//!
//! The owner signs once (`grant_agent`) and approves a USDC budget to the permission account (a
//! standard token approval, which the owner can see and revoke in any wallet). From then on the
//! agent's key alone can open and close positions for the owner:
//!   - every open is checked against the permission: not paused, not expired, an allowed market,
//!     collateral within the per-trade and 24-hour limits, leverage within the agent's limit, and
//!     then every rule an ordinary open has;
//!   - collateral can only go from the owner's USDC account into that market's pool, and a close
//!     can only pay the owner's own USDC account. The agent never holds or receives money, so a
//!     leaked agent key or a buggy agent server can't take funds out, only trade inside the limits;
//!   - the agent can pause itself; only the owner can turn it back on, change the limits or revoke.
//!     Closing always works, even when paused or expired, so positions are never stuck.
//!
//! An agent's position is the owner's position (same account as a trade the owner makes
//! themselves), so the owner can always close it directly too.

use crate::constants::*;
use crate::error::MakerError;
use crate::instructions::trade::{book_open, emit_close, pay_from_vault, plan_open, settle_close};
use crate::state::*;
use anchor_lang::prelude::*;
use anchor_spl::token::{self, Mint, Token, TokenAccount, TransferChecked};

/// What the owner allows an agent to do. `markets`: up to four markets; all empty = any market.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub struct AgentParams {
    pub max_collateral_per_trade: u64,
    pub max_collateral_per_day: u64,
    pub max_leverage_bps: u32,
    /// Unix time the permission ends; 0 = no end.
    pub expires_at: i64,
    pub markets: [Pubkey; 4],
}

impl AgentParams {
    pub fn validate(&self, now: i64) -> Result<()> {
        require!(self.max_collateral_per_trade >= MIN_COLLATERAL, MakerError::BadParams);
        require!(self.max_collateral_per_day >= self.max_collateral_per_trade, MakerError::BadParams);
        require!((MIN_LEVERAGE_BPS..=MAX_LEVERAGE_BPS).contains(&self.max_leverage_bps), MakerError::BadParams);
        require!(self.expires_at == 0 || self.expires_at > now, MakerError::BadParams);
        Ok(())
    }
}

#[derive(Accounts)]
pub struct GrantAgent<'info> {
    /// The wallet giving the permission. Only it can grant, change or revoke it.
    pub owner: Signer<'info>,
    /// Pays the permission account's rent: the owner, or Arqen's gas sponsor.
    #[account(mut)]
    pub payer: Signer<'info>,
    /// CHECK: the agent's public key; only recorded.
    pub agent: UncheckedAccount<'info>,
    #[account(init_if_needed, payer = payer, space = 8 + AgentGrant::INIT_SPACE,
        seeds = [AGENT_SEED, owner.key().as_ref(), agent.key().as_ref()], bump)]
    pub grant: Box<Account<'info, AgentGrant>>,
    pub system_program: Program<'info, System>,
}

/// Creates the permission, or changes its limits (the day's spending, pause state and rent payer
/// stay as they are; resume with `set_agent_paused`).
pub fn handle_grant_agent(ctx: Context<GrantAgent>, params: AgentParams) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    params.validate(now)?;
    let owner = ctx.accounts.owner.key();
    let agent = ctx.accounts.agent.key();
    require!(agent != owner && agent != Pubkey::default(), MakerError::BadParams);

    let g = &mut ctx.accounts.grant;
    if g.owner == Pubkey::default() {
        g.owner = owner;
        g.agent = agent;
        g.spent_in_window = 0;
        g.window_start = now;
        g.paused = false;
        g.rent_payer = ctx.accounts.payer.key();
        g.bump = ctx.bumps.grant;
    }
    g.max_collateral_per_trade = params.max_collateral_per_trade;
    g.max_collateral_per_day = params.max_collateral_per_day;
    g.max_leverage_bps = params.max_leverage_bps;
    g.expires_at = params.expires_at;
    g.markets = params.markets;
    Ok(())
}

#[derive(Accounts)]
pub struct RevokeAgent<'info> {
    pub owner: Signer<'info>,
    #[account(mut, close = rent_receiver,
        seeds = [AGENT_SEED, owner.key().as_ref(), grant.agent.as_ref()], bump = grant.bump,
        has_one = owner)]
    pub grant: Box<Account<'info, AgentGrant>>,
    /// CHECK: receives the permission account's rent back; must be whoever paid it.
    #[account(mut, address = grant.rent_payer)]
    pub rent_receiver: UncheckedAccount<'info>,
}

/// Ends the permission for good. (The SDK also revokes the token approval in the same transaction.)
pub fn handle_revoke_agent(_ctx: Context<RevokeAgent>) -> Result<()> {
    Ok(())
}

#[derive(Accounts)]
pub struct SetAgentPaused<'info> {
    /// The owner (pause or resume) or the agent (pause only).
    pub authority: Signer<'info>,
    #[account(mut, seeds = [AGENT_SEED, grant.owner.as_ref(), grant.agent.as_ref()], bump = grant.bump)]
    pub grant: Box<Account<'info, AgentGrant>>,
}

pub fn handle_set_agent_paused(ctx: Context<SetAgentPaused>, paused: bool) -> Result<()> {
    let who = ctx.accounts.authority.key();
    let g = &mut ctx.accounts.grant;
    let is_owner = who == g.owner;
    require!(is_owner || who == g.agent, MakerError::NotOwnerOrAgent);
    if !paused {
        require!(is_owner, MakerError::OnlyOwnerResumesAgent);
    }
    g.paused = paused;
    Ok(())
}

/// The permission checks for one agent open, and the 24-hour spend they add up to. Pure, so the
/// rules are tested on their own as well as end to end.
pub fn authorize_agent_open(g: &mut AgentGrant, market: &Pubkey, now: i64, collateral: u64, leverage_bps: u32) -> Result<()> {
    require!(!g.paused, MakerError::AgentPaused);
    require!(g.expires_at == 0 || now < g.expires_at, MakerError::AgentExpired);
    let any_market = g.markets.iter().all(|k| *k == Pubkey::default());
    require!(any_market || g.markets.contains(market), MakerError::AgentMarketNotAllowed);
    require!(collateral <= g.max_collateral_per_trade, MakerError::AgentTradeLimit);
    require!(leverage_bps <= g.max_leverage_bps, MakerError::AgentLeverageLimit);
    if now >= g.window_start.saturating_add(AGENT_WINDOW_SECS) {
        g.window_start = now;
        g.spent_in_window = 0;
    }
    let spent = g.spent_in_window.checked_add(collateral).ok_or(MakerError::Overflow)?;
    require!(spent <= g.max_collateral_per_day, MakerError::AgentDailyLimit);
    g.spent_in_window = spent;
    Ok(())
}

#[derive(Accounts)]
pub struct OpenPositionAsAgent<'info> {
    /// The agent's key. It signs; it never pays in or receives money.
    pub agent: Signer<'info>,
    /// Pays the position account's rent and the network fee: Arqen's gas sponsor (or anyone).
    #[account(mut)]
    pub payer: Signer<'info>,
    /// CHECK: the wallet the agent trades for; bound to the permission by its seeds. Doesn't sign.
    pub owner: UncheckedAccount<'info>,
    #[account(mut, seeds = [AGENT_SEED, owner.key().as_ref(), agent.key().as_ref()], bump = grant.bump,
        has_one = owner, has_one = agent)]
    pub grant: Box<Account<'info, AgentGrant>>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [MARKET_SEED, market.base_mint.as_ref(), market.authority.as_ref()], bump = market.bump)]
    pub market: Box<Account<'info, Market>>,
    #[account(address = market.feed)]
    pub feed: Box<Account<'info, PriceFeed>>,
    /// The owner's position in this market (the same account a trade by the owner would use).
    #[account(init, payer = payer, space = 8 + Position::INIT_SPACE,
        seeds = [POSITION_SEED, market.key().as_ref(), owner.key().as_ref()], bump)]
    pub position: Box<Account<'info, Position>>,
    /// The owner's USDC account; the permission account is its approved spender, up to the budget
    /// the owner approved.
    #[account(mut, token::mint = market.collateral_mint, token::authority = owner)]
    pub owner_token: Box<Account<'info, TokenAccount>>,
    #[account(mut, address = market.vault)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(address = market.collateral_mint @ MakerError::WrongCollateral)]
    pub collateral_mint: Box<Account<'info, Mint>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

pub fn handle_open_position_as_agent(ctx: Context<OpenPositionAsAgent>, side: u8, collateral: u64, leverage_bps: u32, acceptable_price: u64) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let market_key = ctx.accounts.market.key();
    authorize_agent_open(&mut ctx.accounts.grant, &market_key, now, collateral, leverage_bps)?;
    let plan = plan_open(&ctx.accounts.market, &ctx.accounts.feed, now, side, collateral, leverage_bps, acceptable_price)?;

    // The permission account signs as the approved spender; the destination is fixed to the pool.
    let owner = ctx.accounts.owner.key();
    let agent = ctx.accounts.agent.key();
    let bump = [ctx.accounts.grant.bump];
    let seeds: &[&[u8]] = &[AGENT_SEED, owner.as_ref(), agent.as_ref(), &bump];
    token::transfer_checked(
        CpiContext::new_with_signer(
            ctx.accounts.token_program.key(),
            TransferChecked {
                from: ctx.accounts.owner_token.to_account_info(),
                mint: ctx.accounts.collateral_mint.to_account_info(),
                to: ctx.accounts.vault.to_account_info(),
                authority: ctx.accounts.grant.to_account_info(),
            },
            &[seeds],
        ),
        plan.total_in,
        ctx.accounts.collateral_mint.decimals,
    )?;

    let rent_payer = ctx.accounts.payer.key();
    let share = ctx.accounts.config.protocol_fee_share_bps;
    let live_price = ctx.accounts.feed.price;
    let position_bump = ctx.bumps.position;
    book_open(&mut ctx.accounts.market, &mut ctx.accounts.position, &plan, share, live_price, owner, rent_payer, position_bump, now)
}

#[derive(Accounts)]
pub struct ClosePositionAsAgent<'info> {
    /// The agent's key. Closing works even when the agent is paused or its permission has expired.
    pub agent: Signer<'info>,
    /// CHECK: the wallet the agent trades for; bound to the permission by its seeds. Doesn't sign.
    pub owner: UncheckedAccount<'info>,
    #[account(seeds = [AGENT_SEED, owner.key().as_ref(), agent.key().as_ref()], bump = grant.bump,
        has_one = owner, has_one = agent)]
    pub grant: Box<Account<'info, AgentGrant>>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [MARKET_SEED, market.base_mint.as_ref(), market.authority.as_ref()], bump = market.bump)]
    pub market: Box<Account<'info, Market>>,
    #[account(address = market.feed)]
    pub feed: Box<Account<'info, PriceFeed>>,
    #[account(mut, close = rent_receiver,
        seeds = [POSITION_SEED, market.key().as_ref(), owner.key().as_ref()], bump = position.bump,
        has_one = market, has_one = owner)]
    pub position: Box<Account<'info, Position>>,
    /// CHECK: receives the position account's rent back; must be whoever paid it.
    #[account(mut, address = position.rent_payer)]
    pub rent_receiver: UncheckedAccount<'info>,
    /// The payout goes here and only here: a USDC account the owner owns.
    #[account(mut, token::mint = market.collateral_mint, token::authority = owner)]
    pub owner_token: Box<Account<'info, TokenAccount>>,
    #[account(mut, address = market.vault)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(address = market.collateral_mint @ MakerError::WrongCollateral)]
    pub collateral_mint: Box<Account<'info, Mint>>,
    pub token_program: Program<'info, Token>,
}

pub fn handle_close_position_as_agent(ctx: Context<ClosePositionAsAgent>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let pos: Position = (**ctx.accounts.position).clone();
    let share = ctx.accounts.config.protocol_fee_share_bps;
    let exit_price = ctx.accounts.feed.price;
    let closed = settle_close(&mut ctx.accounts.market, &ctx.accounts.feed, &pos, share, now)?;
    pay_from_vault(&ctx.accounts.token_program, &ctx.accounts.vault, &ctx.accounts.collateral_mint, &ctx.accounts.owner_token, &ctx.accounts.market, closed.owed)?;
    emit_close(ctx.accounts.market.key(), &pos, exit_price, &closed);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const DAY: i64 = AGENT_WINDOW_SECS;
    const T: i64 = 1_765_000_000;

    fn grant() -> AgentGrant {
        AgentGrant {
            owner: Pubkey::new_unique(),
            agent: Pubkey::new_unique(),
            max_collateral_per_trade: 100,
            max_collateral_per_day: 250,
            spent_in_window: 0,
            window_start: T,
            max_leverage_bps: 30_000,
            expires_at: 0,
            markets: [Pubkey::default(); 4],
            paused: false,
            rent_payer: Pubkey::default(),
            bump: 255,
        }
    }

    /// The program error a refused check returns (as its enum index).
    fn err(r: Result<()>) -> u32 {
        match r.expect_err("should be refused") {
            anchor_lang::error::Error::AnchorError(e) => e.error_code_number - anchor_lang::error::ERROR_CODE_OFFSET,
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn per_trade_leverage_and_daily_limits() {
        let m = Pubkey::new_unique();
        let mut g = grant();
        assert_eq!(err(authorize_agent_open(&mut g, &m, T, 101, 10_000)), MakerError::AgentTradeLimit as u32);
        assert_eq!(err(authorize_agent_open(&mut g, &m, T, 100, 30_001)), MakerError::AgentLeverageLimit as u32);
        authorize_agent_open(&mut g, &m, T, 100, 30_000).unwrap();
        authorize_agent_open(&mut g, &m, T + 10, 100, 30_000).unwrap();
        assert_eq!(err(authorize_agent_open(&mut g, &m, T + 20, 51, 10_000)), MakerError::AgentDailyLimit as u32);
        assert_eq!(g.spent_in_window, 200, "a refused trade spends nothing");
        authorize_agent_open(&mut g, &m, T + 30, 50, 10_000).unwrap();
        // The window restarts a day after it began, not a day after the last trade.
        assert_eq!(err(authorize_agent_open(&mut g, &m, T + DAY - 1, 1, 10_000)), MakerError::AgentDailyLimit as u32);
        authorize_agent_open(&mut g, &m, T + DAY, 100, 10_000).unwrap();
        assert_eq!((g.window_start, g.spent_in_window), (T + DAY, 100));
    }

    #[test]
    fn paused_expired_and_market_list() {
        let (a, b) = (Pubkey::new_unique(), Pubkey::new_unique());
        let mut g = grant();
        g.paused = true;
        assert_eq!(err(authorize_agent_open(&mut g, &a, T, 1, 10_000)), MakerError::AgentPaused as u32);
        g.paused = false;
        g.expires_at = T + 60;
        authorize_agent_open(&mut g, &a, T + 59, 1, 10_000).unwrap();
        assert_eq!(err(authorize_agent_open(&mut g, &a, T + 60, 1, 10_000)), MakerError::AgentExpired as u32);
        g.expires_at = 0;
        g.markets[2] = a;
        authorize_agent_open(&mut g, &a, T, 1, 10_000).unwrap();
        assert_eq!(err(authorize_agent_open(&mut g, &b, T, 1, 10_000)), MakerError::AgentMarketNotAllowed as u32);
    }
}
