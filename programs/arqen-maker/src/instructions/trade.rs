//! Trading against a Maker Pool: open, close, liquidate, and the emergency exit.
//!
//! Solvency by construction: opening a position RESERVES its maximum payout from the pool's free
//! liquidity, and LPs can only withdraw unreserved money, so the pool can always pay every open
//! position in full, whatever the price does.
//!
//! Manipulation resistance (on top of the keeper's multi-venue price):
//!   - entries use the LESS favourable of the live price and its 2-minute average, and the gap times
//!     leverage may cost at most 10 % of collateral (fast market → lower leverage, not a bad fill);
//!   - a close pays profit at the less favourable of the two, losses at the live price;
//!   - liquidation needs BOTH to put the position under maintenance margin.
//! So a single pumped or crashed print can't open a cheap position, cash out a fake profit, or wipe
//! anyone out.
//!
//! Nobody can be locked in: closing works while a market is paused, and if the price feed stops for
//! an hour anyone can run the emergency exit, which returns each trader's collateral minus any loss
//! at the last price.

use crate::constants::*;
use crate::error::MakerError;
use crate::math::*;
use crate::state::*;
use anchor_lang::prelude::*;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{self, Mint, Token, TokenAccount, TransferChecked};

#[derive(Accounts)]
pub struct OpenPosition<'info> {
    pub trader: Signer<'info>,
    /// Pays the position account's rent and the network fee: the trader, or Arqen's gas sponsor.
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [MARKET_SEED, market.base_mint.as_ref(), market.authority.as_ref()], bump = market.bump)]
    pub market: Box<Account<'info, Market>>,
    #[account(address = market.feed)]
    pub feed: Box<Account<'info, PriceFeed>>,
    #[account(init, payer = payer, space = 8 + Position::INIT_SPACE,
        seeds = [POSITION_SEED, market.key().as_ref(), trader.key().as_ref()], bump)]
    pub position: Box<Account<'info, Position>>,
    #[account(mut, token::mint = market.collateral_mint, token::authority = trader)]
    pub trader_token: Box<Account<'info, TokenAccount>>,
    #[account(mut, address = market.vault)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(address = market.collateral_mint @ MakerError::WrongCollateral)]
    pub collateral_mint: Box<Account<'info, Mint>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

/// `acceptable_price`: the worst entry the trader accepts (a long's highest, a short's lowest);
/// 0 = no limit.
pub fn handle_open_position(ctx: Context<OpenPosition>, side: u8, collateral: u64, leverage_bps: u32, acceptable_price: u64) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let plan = plan_open(&ctx.accounts.market, &ctx.accounts.feed, now, side, collateral, leverage_bps, acceptable_price)?;
    token::transfer_checked(
        CpiContext::new(
            ctx.accounts.token_program.key(),
            TransferChecked {
                from: ctx.accounts.trader_token.to_account_info(),
                mint: ctx.accounts.collateral_mint.to_account_info(),
                to: ctx.accounts.vault.to_account_info(),
                authority: ctx.accounts.trader.to_account_info(),
            },
        ),
        plan.total_in,
        ctx.accounts.collateral_mint.decimals,
    )?;
    let owner = ctx.accounts.trader.key();
    let rent_payer = ctx.accounts.payer.key();
    let share = ctx.accounts.config.protocol_fee_share_bps;
    let live_price = ctx.accounts.feed.price;
    let bump = ctx.bumps.position;
    book_open(&mut ctx.accounts.market, &mut ctx.accounts.position, &plan, share, live_price, owner, rent_payer, bump, now)
}

/// A checked open, before any money moves: what the trader pays in and what the pool reserves.
pub(crate) struct OpenPlan {
    pub side: u8,
    pub collateral: u64,
    pub entry: u64,
    pub notional: u64,
    pub fee: u64,
    pub max_profit: u64,
    pub size: u128,
    pub borrow_rate: u16,
    /// Collateral + opening fee: what moves from the trader into the vault.
    pub total_in: u64,
}

/// Every check an open must pass (market, price, leverage, size, pool capacity, one-sidedness), in
/// one place, so a trader's own open and an agent's open are held to exactly the same rules.
pub(crate) fn plan_open(m: &Market, f: &PriceFeed, now: i64, side: u8, collateral: u64, leverage_bps: u32, acceptable_price: u64) -> Result<OpenPlan> {
    require!(!m.paused, MakerError::MarketPaused);
    require!(side == LONG || side == SHORT, MakerError::BadParams);
    require!(collateral >= MIN_COLLATERAL, MakerError::CollateralTooSmall);
    check_price(f, now, true)?;

    let max_lev = if m.risk_max_leverage_bps > 0 { m.risk_max_leverage_bps.min(m.max_leverage_bps) } else { m.max_leverage_bps };
    require!(leverage_bps >= MIN_LEVERAGE_BPS, MakerError::BadParams);
    require!(leverage_bps <= max_lev, MakerError::LeverageTooHigh);
    check_entry_gap(side, f.price, f.ema, leverage_bps)?;
    let entry = entry_price(side, f.price, f.ema);
    if acceptable_price > 0 {
        let ok = if side == LONG { entry <= acceptable_price } else { entry >= acceptable_price };
        require!(ok, MakerError::SlippageExceeded);
    }

    let notional = bps_of(collateral, leverage_bps as u128)?;
    let fee = bps_of(notional, m.trading_fee_bps as u128)?;

    // Capacity against the pool's value (the lower of live and average).
    let nav = pool_nav(m, Some(f.price))?.min(pool_nav(m, Some(f.ema))?);
    require!(nav > 0, MakerError::InsufficientLiquidity);
    require!((notional as u128) * BPS <= (nav as u128) * (m.max_position_bps as u128), MakerError::PositionTooLarge);
    let max_oi = if m.risk_max_oi_bps > 0 { m.risk_max_oi_bps.min(m.max_oi_bps) } else { m.max_oi_bps };
    let gross = (m.long_notional as u128) + (m.short_notional as u128) + (notional as u128);
    require!(gross * BPS <= (nav as u128) * (max_oi as u128), MakerError::OpenInterestLimit);

    // One-sidedness: a trade that makes the pool more one-sided must stay inside the skew limit.
    let skew_limit = (nav as u128) * (max_oi as u128) * MAX_SKEW_SHARE_BPS / (BPS * BPS);
    let (net_before, net_after, heavy) = skew_after(m.long_notional, m.short_notional, side, notional);
    if net_after > net_before {
        require!(net_after <= skew_limit, MakerError::SkewLimit);
    }
    let borrow_rate = locked_borrow_rate(m.borrow_bps_per_hour, net_after, skew_limit, heavy);

    let max_profit = bps_of(collateral, m.max_profit_bps as u128)?;
    require!(free_liquidity(m) >= max_profit, MakerError::InsufficientLiquidity);
    let size = size_for(notional, entry)?;

    let total_in = collateral.checked_add(fee).ok_or(MakerError::Overflow)?;
    Ok(OpenPlan { side, collateral, entry, notional, fee, max_profit, size, borrow_rate, total_in })
}

/// Books an open (after its money is in the vault) into the pool and the new position account.
#[allow(clippy::too_many_arguments)]
pub(crate) fn book_open(
    m: &mut Account<Market>,
    p: &mut Account<Position>,
    plan: &OpenPlan,
    protocol_share_bps: u16,
    live_price: u64,
    owner: Pubkey,
    rent_payer: Pubkey,
    bump: u8,
    now: i64,
) -> Result<()> {
    let OpenPlan { side, collateral, entry, notional, fee, max_profit, size, borrow_rate, .. } = *plan;
    let protocol_cut = bps_of(fee, protocol_share_bps as u128)?;
    m.lp_liquidity = m.lp_liquidity.checked_add(fee - protocol_cut).ok_or(MakerError::Overflow)?;
    m.protocol_fees = m.protocol_fees.checked_add(protocol_cut).ok_or(MakerError::Overflow)?;
    m.collateral_held = m.collateral_held.checked_add(collateral).ok_or(MakerError::Overflow)?;
    m.reserved = m.reserved.checked_add(max_profit).ok_or(MakerError::Overflow)?;
    if side == LONG {
        m.long_notional = m.long_notional.checked_add(notional).ok_or(MakerError::Overflow)?;
        m.long_size = m.long_size.checked_add(size).ok_or(MakerError::Overflow)?;
    } else {
        m.short_notional = m.short_notional.checked_add(notional).ok_or(MakerError::Overflow)?;
        m.short_size = m.short_size.checked_add(size).ok_or(MakerError::Overflow)?;
    }
    m.open_positions = m.open_positions.checked_add(1).ok_or(MakerError::Overflow)?;
    m.total_volume = m.total_volume.saturating_add(notional);
    m.total_fees = m.total_fees.saturating_add(fee);
    let market_key = m.key();

    p.owner = owner;
    p.market = market_key;
    p.side = side;
    p.collateral = collateral;
    p.notional = notional;
    p.size = size;
    p.entry_price = entry;
    p.max_profit = max_profit;
    p.opened_at = now;
    p.borrow_bps_per_hour = borrow_rate;
    p.rent_payer = rent_payer;
    p.bump = bump;

    emit!(PositionOpened {
        market: market_key,
        owner: p.owner,
        side,
        collateral,
        notional,
        entry_price: entry,
        live_price,
        max_profit,
        fee,
        borrow_bps_per_hour: borrow_rate,
    });
    Ok(())
}

/// Books a settled position into the pool. Returns (what the trader is owed before any liquidation
/// reward, the fee actually taken). Keeps vault == lp_liquidity + collateral_held + protocol_fees.
fn settle(m: &mut Market, p: &Position, pnl: i128, fee: u64, protocol_share_bps: u16) -> Result<(u64, u64)> {
    let equity = (p.collateral as i128) + pnl; // ≥ 0: pnl is never below −collateral
    require!(equity >= 0, MakerError::Overflow);
    let fee_taken = (fee as i128).min(equity) as u64;
    let owed = (equity as u64) - fee_taken;

    if pnl >= 0 {
        m.lp_liquidity = m.lp_liquidity.checked_sub(pnl as u64).ok_or(MakerError::Overflow)?;
    } else {
        m.lp_liquidity = m.lp_liquidity.checked_add((-pnl) as u64).ok_or(MakerError::Overflow)?;
    }
    let protocol_cut = bps_of(fee_taken, protocol_share_bps as u128)?;
    m.lp_liquidity = m.lp_liquidity.checked_add(fee_taken - protocol_cut).ok_or(MakerError::Overflow)?;
    m.protocol_fees = m.protocol_fees.checked_add(protocol_cut).ok_or(MakerError::Overflow)?;
    m.collateral_held = m.collateral_held.checked_sub(p.collateral).ok_or(MakerError::Overflow)?;
    m.reserved = m.reserved.checked_sub(p.max_profit).ok_or(MakerError::Overflow)?;
    if p.side == LONG {
        m.long_notional = m.long_notional.checked_sub(p.notional).ok_or(MakerError::Overflow)?;
        m.long_size = m.long_size.checked_sub(p.size).ok_or(MakerError::Overflow)?;
    } else {
        m.short_notional = m.short_notional.checked_sub(p.notional).ok_or(MakerError::Overflow)?;
        m.short_size = m.short_size.checked_sub(p.size).ok_or(MakerError::Overflow)?;
    }
    m.open_positions = m.open_positions.checked_sub(1).ok_or(MakerError::Overflow)?;
    m.total_volume = m.total_volume.saturating_add(p.notional);
    m.total_fees = m.total_fees.saturating_add(fee_taken);
    m.realized_trader_pnl = m.realized_trader_pnl.saturating_add(pnl.clamp(i64::MIN as i128, i64::MAX as i128) as i64);
    Ok((owed, fee_taken))
}

pub(crate) fn pay_from_vault<'info>(
    token_program: &Program<'info, Token>,
    vault: &Account<'info, TokenAccount>,
    mint: &Account<'info, Mint>,
    to: &Account<'info, TokenAccount>,
    market: &Account<'info, Market>,
    amount: u64,
) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    let base = market.base_mint;
    let auth = market.authority;
    let bump = [market.bump];
    let seeds: &[&[u8]] = &[MARKET_SEED, base.as_ref(), auth.as_ref(), &bump];
    token::transfer_checked(
        CpiContext::new_with_signer(
            token_program.key(),
            TransferChecked {
                from: vault.to_account_info(),
                mint: mint.to_account_info(),
                to: to.to_account_info(),
                authority: market.to_account_info(),
            },
            &[seeds],
        ),
        amount,
        mint.decimals,
    )
}

fn view(p: &Position) -> PositionView {
    PositionView {
        side: p.side,
        size: p.size,
        notional: p.notional,
        collateral: p.collateral,
        max_profit: p.max_profit,
        opened_at: p.opened_at,
        borrow_bps_per_hour: p.borrow_bps_per_hour,
    }
}

#[derive(Accounts)]
pub struct ClosePosition<'info> {
    pub trader: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [MARKET_SEED, market.base_mint.as_ref(), market.authority.as_ref()], bump = market.bump)]
    pub market: Box<Account<'info, Market>>,
    #[account(address = market.feed)]
    pub feed: Box<Account<'info, PriceFeed>>,
    #[account(mut, close = rent_receiver,
        seeds = [POSITION_SEED, market.key().as_ref(), trader.key().as_ref()], bump = position.bump,
        has_one = market)]
    pub position: Box<Account<'info, Position>>,
    /// CHECK: receives the position account's rent back; must be whoever paid it.
    #[account(mut, address = position.rent_payer)]
    pub rent_receiver: UncheckedAccount<'info>,
    #[account(mut, token::mint = market.collateral_mint, token::authority = trader)]
    pub trader_token: Box<Account<'info, TokenAccount>>,
    #[account(mut, address = market.vault)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(address = market.collateral_mint @ MakerError::WrongCollateral)]
    pub collateral_mint: Box<Account<'info, Mint>>,
    pub token_program: Program<'info, Token>,
}

pub fn handle_close_position(ctx: Context<ClosePosition>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let pos: Position = (**ctx.accounts.position).clone();
    let share = ctx.accounts.config.protocol_fee_share_bps;
    let exit_price = ctx.accounts.feed.price;
    let closed = settle_close(&mut ctx.accounts.market, &ctx.accounts.feed, &pos, share, now)?;
    pay_from_vault(&ctx.accounts.token_program, &ctx.accounts.vault, &ctx.accounts.collateral_mint, &ctx.accounts.trader_token, &ctx.accounts.market, closed.owed)?;
    emit_close(ctx.accounts.market.key(), &pos, exit_price, &closed);
    Ok(())
}

/// The result of an ordinary close: the P/L booked, the fee taken and what the owner is paid.
pub(crate) struct Closed {
    pub pnl: i128,
    pub owed: u64,
    pub fee_taken: u64,
}

/// An ordinary close (by the trader or their agent): needs a fresh price; profit at the less
/// favourable of live and average, losses at the live price; books it into the pool.
pub(crate) fn settle_close(m: &mut Market, f: &PriceFeed, pos: &Position, protocol_share_bps: u16, now: i64) -> Result<Closed> {
    check_price(f, now, false)?;
    let live = position_pnl(&view(pos), f.price, now)?;
    let avg = position_pnl(&view(pos), f.ema, now)?;
    let pnl = close_pnl(live, avg);
    let fee = bps_of(pos.notional, m.trading_fee_bps as u128)?;
    let (owed, fee_taken) = settle(m, pos, pnl, fee, protocol_share_bps)?;
    Ok(Closed { pnl, owed, fee_taken })
}

pub(crate) fn emit_close(market: Pubkey, pos: &Position, exit_price: u64, c: &Closed) {
    emit!(PositionClosed {
        market,
        owner: pos.owner,
        side: pos.side,
        notional: pos.notional,
        exit_price,
        pnl: c.pnl as i64,
        fee: c.fee_taken,
        payout: c.owed,
        kind: CLOSE_KIND_TRADER,
        liquidator_reward: 0,
    });
}

#[derive(Accounts)]
pub struct LiquidatePosition<'info> {
    /// Anyone (Arqen's keeper runs one); earns the liquidation reward and pays for the owner's USDC
    /// account if they closed it (so nobody can block their own liquidation).
    #[account(mut)]
    pub liquidator: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [MARKET_SEED, market.base_mint.as_ref(), market.authority.as_ref()], bump = market.bump)]
    pub market: Box<Account<'info, Market>>,
    #[account(address = market.feed)]
    pub feed: Box<Account<'info, PriceFeed>>,
    #[account(mut, close = rent_receiver,
        seeds = [POSITION_SEED, market.key().as_ref(), position.owner.as_ref()], bump = position.bump,
        has_one = market, has_one = owner)]
    pub position: Box<Account<'info, Position>>,
    /// CHECK: the position's owner (checked by has_one); only receives money.
    pub owner: UncheckedAccount<'info>,
    /// CHECK: receives the position account's rent back; must be whoever paid it.
    #[account(mut, address = position.rent_payer)]
    pub rent_receiver: UncheckedAccount<'info>,
    #[account(init_if_needed, payer = liquidator, associated_token::mint = collateral_mint, associated_token::authority = owner)]
    pub owner_token: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = market.collateral_mint)]
    pub liquidator_token: Box<Account<'info, TokenAccount>>,
    #[account(mut, address = market.vault)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(address = market.collateral_mint @ MakerError::WrongCollateral)]
    pub collateral_mint: Box<Account<'info, Mint>>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

pub fn handle_liquidate_position(ctx: Context<LiquidatePosition>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let f = &ctx.accounts.feed;
    check_price(f, now, false)?;
    let pos: Position = (**ctx.accounts.position).clone();
    let live = position_pnl(&view(&pos), f.price, now)?;
    let avg = position_pnl(&view(&pos), f.ema, now)?;
    let pnl = liquidation_pnl(live, avg, pos.collateral, pos.notional, ctx.accounts.market.maintenance_bps)?
        .ok_or(MakerError::NotLiquidatable)?;
    let share = ctx.accounts.config.protocol_fee_share_bps;
    let exit_price = f.price;
    let (owed, _) = settle(&mut ctx.accounts.market, &pos, pnl, 0, share)?;
    let reward = bps_of(pos.notional, LIQUIDATION_FEE_BPS)?.min(owed);
    pay_from_vault(&ctx.accounts.token_program, &ctx.accounts.vault, &ctx.accounts.collateral_mint, &ctx.accounts.liquidator_token, &ctx.accounts.market, reward)?;
    pay_from_vault(&ctx.accounts.token_program, &ctx.accounts.vault, &ctx.accounts.collateral_mint, &ctx.accounts.owner_token, &ctx.accounts.market, owed - reward)?;
    emit!(PositionClosed {
        market: ctx.accounts.market.key(),
        owner: pos.owner,
        side: pos.side,
        notional: pos.notional,
        exit_price,
        pnl: pnl as i64,
        fee: 0,
        payout: owed - reward,
        kind: CLOSE_KIND_LIQUIDATED,
        liquidator_reward: reward,
    });
    Ok(())
}

#[derive(Accounts)]
pub struct EmergencyClose<'info> {
    /// Anyone, once the price feed has been silent for STALE_EXIT_SECS.
    #[account(mut)]
    pub caller: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [MARKET_SEED, market.base_mint.as_ref(), market.authority.as_ref()], bump = market.bump)]
    pub market: Box<Account<'info, Market>>,
    #[account(address = market.feed)]
    pub feed: Box<Account<'info, PriceFeed>>,
    #[account(mut, close = rent_receiver,
        seeds = [POSITION_SEED, market.key().as_ref(), position.owner.as_ref()], bump = position.bump,
        has_one = market, has_one = owner)]
    pub position: Box<Account<'info, Position>>,
    /// CHECK: the position's owner (checked by has_one); only receives money.
    pub owner: UncheckedAccount<'info>,
    /// CHECK: receives the position account's rent back; must be whoever paid it.
    #[account(mut, address = position.rent_payer)]
    pub rent_receiver: UncheckedAccount<'info>,
    #[account(init_if_needed, payer = caller, associated_token::mint = collateral_mint, associated_token::authority = owner)]
    pub owner_token: Box<Account<'info, TokenAccount>>,
    #[account(mut, address = market.vault)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(address = market.collateral_mint @ MakerError::WrongCollateral)]
    pub collateral_mint: Box<Account<'info, Mint>>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

/// The exit that needs nobody's permission: if Arqen's price feed stops (keeper down, key lost,
/// anything), after an hour every position can be closed by anyone. The trader gets their
/// collateral back minus any loss at the last price; no profit is paid on a price nobody can check
/// and no fee is charged. LPs can withdraw once positions are out.
pub fn handle_emergency_close(ctx: Context<EmergencyClose>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let f = &ctx.accounts.feed;
    require!(now.saturating_sub(f.publish_ts) > STALE_EXIT_SECS, MakerError::PriceNotStale);
    let pos: Position = (**ctx.accounts.position).clone();
    let pnl = if f.price > 0 && f.ema > 0 {
        emergency_pnl(position_pnl(&view(&pos), f.price, now)?, position_pnl(&view(&pos), f.ema, now)?)
    } else {
        0
    };
    let share = ctx.accounts.config.protocol_fee_share_bps;
    let exit_price = f.price;
    let (owed, _) = settle(&mut ctx.accounts.market, &pos, pnl, 0, share)?;
    pay_from_vault(&ctx.accounts.token_program, &ctx.accounts.vault, &ctx.accounts.collateral_mint, &ctx.accounts.owner_token, &ctx.accounts.market, owed)?;
    emit!(PositionClosed {
        market: ctx.accounts.market.key(),
        owner: pos.owner,
        side: pos.side,
        notional: pos.notional,
        exit_price,
        pnl: pnl as i64,
        fee: 0,
        payout: owed,
        kind: CLOSE_KIND_EMERGENCY,
        liquidator_reward: 0,
    });
    Ok(())
}

pub const CLOSE_KIND_TRADER: u8 = 0;
pub const CLOSE_KIND_LIQUIDATED: u8 = 1;
pub const CLOSE_KIND_EMERGENCY: u8 = 2;

#[event]
pub struct PositionOpened {
    pub market: Pubkey,
    pub owner: Pubkey,
    pub side: u8,
    pub collateral: u64,
    pub notional: u64,
    pub entry_price: u64,
    pub live_price: u64,
    pub max_profit: u64,
    pub fee: u64,
    pub borrow_bps_per_hour: u16,
}

#[event]
pub struct PositionClosed {
    pub market: Pubkey,
    pub owner: Pubkey,
    pub side: u8,
    pub notional: u64,
    pub exit_price: u64,
    pub pnl: i64,
    pub fee: u64,
    pub payout: u64,
    /// 0 trader close, 1 liquidation, 2 emergency exit.
    pub kind: u8,
    pub liquidator_reward: u64,
}
