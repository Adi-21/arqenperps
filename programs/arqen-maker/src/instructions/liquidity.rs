//! Maker Pool liquidity: projects (and anyone else) deposit USDC for LP shares and withdraw their
//! share of the pool's value, but only out of money that isn't reserved for open positions.
//!
//! Shares are priced conservatively both ways so nobody can jump in or out at a better price than is
//! fair to the LPs who stay: a deposit buys at the HIGHER of the pool's value at the live price and at
//! the 2-minute average; a withdrawal sells at the LOWER.

use crate::constants::*;
use crate::error::MakerError;
use crate::math::*;
use crate::state::*;
use anchor_lang::prelude::*;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{self, Burn, Mint, MintTo, Token, TokenAccount, TransferChecked};

/// The pool's value at the live price and at the average (both checked fresh when positions are open).
fn nav_pair(m: &Market, f: &PriceFeed, now: i64) -> Result<(u64, u64)> {
    if m.open_positions == 0 {
        return Ok((m.lp_liquidity, m.lp_liquidity));
    }
    check_price(f, now, false)?;
    Ok((pool_nav(m, Some(f.price))?, pool_nav(m, Some(f.ema))?))
}

#[derive(Accounts)]
pub struct DepositLiquidity<'info> {
    pub depositor: Signer<'info>,
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, seeds = [MARKET_SEED, market.base_mint.as_ref(), market.authority.as_ref()], bump = market.bump)]
    pub market: Box<Account<'info, Market>>,
    #[account(address = market.feed)]
    pub feed: Box<Account<'info, PriceFeed>>,
    #[account(mut, address = market.vault)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, address = market.lp_mint)]
    pub lp_mint: Box<Account<'info, Mint>>,
    #[account(address = market.collateral_mint @ MakerError::WrongCollateral)]
    pub collateral_mint: Box<Account<'info, Mint>>,
    #[account(mut, token::mint = market.collateral_mint, token::authority = depositor)]
    pub depositor_token: Box<Account<'info, TokenAccount>>,
    #[account(init_if_needed, payer = payer, associated_token::mint = lp_mint, associated_token::authority = depositor)]
    pub depositor_lp: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

pub fn handle_deposit_liquidity(ctx: Context<DepositLiquidity>, amount: u64) -> Result<()> {
    require!(amount > 0, MakerError::ZeroAmount);
    let now = Clock::get()?.unix_timestamp;
    let supply = ctx.accounts.lp_mint.supply;
    if supply == 0 {
        require!(amount >= MIN_FIRST_DEPOSIT, MakerError::DepositTooSmall);
    }
    let (live, avg) = nav_pair(&ctx.accounts.market, &ctx.accounts.feed, now)?;
    let shares = shares_for_deposit(amount, supply, live.max(avg))?;
    require!(shares > 0, MakerError::ZeroAmount);

    token::transfer_checked(
        CpiContext::new(
            ctx.accounts.token_program.key(),
            TransferChecked {
                from: ctx.accounts.depositor_token.to_account_info(),
                mint: ctx.accounts.collateral_mint.to_account_info(),
                to: ctx.accounts.vault.to_account_info(),
                authority: ctx.accounts.depositor.to_account_info(),
            },
        ),
        amount,
        ctx.accounts.collateral_mint.decimals,
    )?;
    let base = ctx.accounts.market.base_mint;
    let auth = ctx.accounts.market.authority;
    let bump = [ctx.accounts.market.bump];
    let seeds: &[&[u8]] = &[MARKET_SEED, base.as_ref(), auth.as_ref(), &bump];
    token::mint_to(
        CpiContext::new_with_signer(
            ctx.accounts.token_program.key(),
            MintTo {
                mint: ctx.accounts.lp_mint.to_account_info(),
                to: ctx.accounts.depositor_lp.to_account_info(),
                authority: ctx.accounts.market.to_account_info(),
            },
            &[seeds],
        ),
        shares,
    )?;
    let m = &mut ctx.accounts.market;
    m.lp_liquidity = m.lp_liquidity.checked_add(amount).ok_or(MakerError::Overflow)?;
    emit!(LiquidityChanged { market: m.key(), owner: ctx.accounts.depositor.key(), deposit: true, amount, shares, lp_liquidity: m.lp_liquidity });
    Ok(())
}

#[derive(Accounts)]
pub struct WithdrawLiquidity<'info> {
    pub owner: Signer<'info>,
    #[account(mut, seeds = [MARKET_SEED, market.base_mint.as_ref(), market.authority.as_ref()], bump = market.bump)]
    pub market: Box<Account<'info, Market>>,
    #[account(address = market.feed)]
    pub feed: Box<Account<'info, PriceFeed>>,
    #[account(mut, address = market.vault)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, address = market.lp_mint)]
    pub lp_mint: Box<Account<'info, Mint>>,
    #[account(address = market.collateral_mint @ MakerError::WrongCollateral)]
    pub collateral_mint: Box<Account<'info, Mint>>,
    #[account(mut, token::mint = market.lp_mint, token::authority = owner)]
    pub owner_lp: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = market.collateral_mint)]
    pub owner_token: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

pub fn handle_withdraw_liquidity(ctx: Context<WithdrawLiquidity>, shares: u64) -> Result<()> {
    require!(shares > 0, MakerError::ZeroAmount);
    let now = Clock::get()?.unix_timestamp;
    let (live, avg) = nav_pair(&ctx.accounts.market, &ctx.accounts.feed, now)?;
    let amount = amount_for_shares(shares, ctx.accounts.lp_mint.supply, live.min(avg))?;
    require!(amount > 0, MakerError::ZeroAmount);
    require!(amount <= free_liquidity(&ctx.accounts.market), MakerError::LiquidityReserved);

    token::burn(
        CpiContext::new(
            ctx.accounts.token_program.key(),
            Burn {
                mint: ctx.accounts.lp_mint.to_account_info(),
                from: ctx.accounts.owner_lp.to_account_info(),
                authority: ctx.accounts.owner.to_account_info(),
            },
        ),
        shares,
    )?;
    let base = ctx.accounts.market.base_mint;
    let auth = ctx.accounts.market.authority;
    let bump = [ctx.accounts.market.bump];
    let seeds: &[&[u8]] = &[MARKET_SEED, base.as_ref(), auth.as_ref(), &bump];
    token::transfer_checked(
        CpiContext::new_with_signer(
            ctx.accounts.token_program.key(),
            TransferChecked {
                from: ctx.accounts.vault.to_account_info(),
                mint: ctx.accounts.collateral_mint.to_account_info(),
                to: ctx.accounts.owner_token.to_account_info(),
                authority: ctx.accounts.market.to_account_info(),
            },
            &[seeds],
        ),
        amount,
        ctx.accounts.collateral_mint.decimals,
    )?;
    let m = &mut ctx.accounts.market;
    m.lp_liquidity = m.lp_liquidity.checked_sub(amount).ok_or(MakerError::Overflow)?;
    emit!(LiquidityChanged { market: m.key(), owner: ctx.accounts.owner.key(), deposit: false, amount, shares, lp_liquidity: m.lp_liquidity });
    Ok(())
}

#[event]
pub struct LiquidityChanged {
    pub market: Pubkey,
    pub owner: Pubkey,
    pub deposit: bool,
    pub amount: u64,
    pub shares: u64,
    pub lp_liquidity: u64,
}
