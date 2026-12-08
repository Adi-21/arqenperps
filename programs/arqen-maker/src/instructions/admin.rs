//! Program setup and the admin's (deliberately small) powers. The admin can: name the keeper, hand
//! admin to a multisig, pause markets, and collect Arqen's share of fees. The admin CANNOT move LP
//! money or trader collateral: no instruction lets any key take funds out of a pool except LPs
//! withdrawing their own shares and traders closing their own positions.

use crate::constants::*;
use crate::error::MakerError;
use crate::program::ArqenMaker;
use crate::state::*;
use anchor_lang::prelude::*;
use anchor_spl::token::{self, Mint, Token, TokenAccount, TransferChecked};

#[derive(Accounts)]
pub struct InitializeConfig<'info> {
    /// Must be the program's upgrade authority, so nobody can front-run setup after a deploy.
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(init, payer = admin, space = 8 + Config::INIT_SPACE, seeds = [CONFIG_SEED], bump)]
    pub config: Box<Account<'info, Config>>,
    pub collateral_mint: Box<Account<'info, Mint>>,
    #[account(constraint = program.programdata_address()? == Some(program_data.key()))]
    pub program: Program<'info, ArqenMaker>,
    #[account(constraint = program_data.upgrade_authority_address == Some(admin.key()) @ MakerError::NotAdmin)]
    pub program_data: Account<'info, ProgramData>,
    pub system_program: Program<'info, System>,
}

pub fn handle_initialize_config(ctx: Context<InitializeConfig>, keeper: Pubkey, protocol_fee_share_bps: u16) -> Result<()> {
    require!(protocol_fee_share_bps <= MAX_PROTOCOL_SHARE_BPS, MakerError::BadParams);
    let c = &mut ctx.accounts.config;
    c.admin = ctx.accounts.admin.key();
    c.keeper = keeper;
    c.collateral_mint = ctx.accounts.collateral_mint.key();
    c.protocol_fee_share_bps = protocol_fee_share_bps;
    c.bump = ctx.bumps.config;
    Ok(())
}

#[derive(Accounts)]
pub struct AdminOnly<'info> {
    pub admin: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump, has_one = admin @ MakerError::NotAdmin)]
    pub config: Box<Account<'info, Config>>,
}

pub fn handle_set_keeper(ctx: Context<AdminOnly>, keeper: Pubkey) -> Result<()> {
    ctx.accounts.config.keeper = keeper;
    emit!(KeeperChanged { keeper });
    Ok(())
}

/// Hand the admin role to another key (e.g. a Squads multisig vault).
pub fn handle_set_admin(ctx: Context<AdminOnly>, admin: Pubkey) -> Result<()> {
    ctx.accounts.config.admin = admin;
    emit!(AdminChanged { admin });
    Ok(())
}

#[derive(Accounts)]
pub struct WithdrawProtocolFees<'info> {
    pub admin: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = admin @ MakerError::NotAdmin)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [MARKET_SEED, market.base_mint.as_ref(), market.authority.as_ref()], bump = market.bump)]
    pub market: Box<Account<'info, Market>>,
    #[account(mut, address = market.vault)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(address = market.collateral_mint)]
    pub collateral_mint: Box<Account<'info, Mint>>,
    #[account(mut, token::mint = market.collateral_mint)]
    pub destination: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

/// Arqen's share of trading fees, and nothing else.
pub fn handle_withdraw_protocol_fees(ctx: Context<WithdrawProtocolFees>) -> Result<()> {
    let amount = ctx.accounts.market.protocol_fees;
    require!(amount > 0, MakerError::ZeroAmount);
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
                to: ctx.accounts.destination.to_account_info(),
                authority: ctx.accounts.market.to_account_info(),
            },
            &[seeds],
        ),
        amount,
        ctx.accounts.collateral_mint.decimals,
    )?;
    ctx.accounts.market.protocol_fees = 0;
    Ok(())
}

#[event]
pub struct KeeperChanged {
    pub keeper: Pubkey,
}

#[event]
pub struct AdminChanged {
    pub admin: Pubkey,
}
