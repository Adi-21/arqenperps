//! Price feeds. The keeper posts a price only when at least two independent on-chain venues agree
//! (keeper/src/price.ts); the program keeps its own 2-minute average from every push, so it can
//! refuse to act on a sudden print even if the keeper were wrong.

use crate::constants::*;
use crate::error::MakerError;
use crate::math::next_ema;
use crate::state::*;
use anchor_lang::prelude::*;

#[derive(Accounts)]
#[instruction(base_mint: Pubkey)]
pub struct InitFeed<'info> {
    /// The admin or the keeper: only they decide which tokens have a trusted price.
    pub operator: Signer<'info>,
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump,
        constraint = operator.key() == config.admin || operator.key() == config.keeper @ MakerError::NotKeeper)]
    pub config: Account<'info, Config>,
    #[account(init, payer = payer, space = 8 + PriceFeed::INIT_SPACE, seeds = [FEED_SEED, base_mint.as_ref()], bump)]
    pub feed: Account<'info, PriceFeed>,
    pub system_program: Program<'info, System>,
}

pub fn handle_init_feed(ctx: Context<InitFeed>, base_mint: Pubkey, label: [u8; 16], test_feed: bool) -> Result<()> {
    let f = &mut ctx.accounts.feed;
    f.base_mint = base_mint;
    f.label = label;
    f.test_feed = test_feed;
    f.bump = ctx.bumps.feed;
    Ok(())
}

#[derive(Accounts)]
pub struct UpdatePrice<'info> {
    pub keeper: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, constraint = keeper.key() == config.keeper @ MakerError::NotKeeper)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [FEED_SEED, feed.base_mint.as_ref()], bump = feed.bump)]
    pub feed: Account<'info, PriceFeed>,
}

pub fn handle_update_price(ctx: Context<UpdatePrice>, price: u64, conf: u64, sources: u8) -> Result<()> {
    require!(price > 0, MakerError::BadPrice);
    let f = &mut ctx.accounts.feed;
    if !f.test_feed {
        require!(sources >= MIN_FEED_SOURCES, MakerError::TooFewSources);
    }
    let now = Clock::get()?.unix_timestamp;
    let dt = if f.publish_ts == 0 { 0 } else { now.saturating_sub(f.publish_ts) };
    f.ema = next_ema(f.ema, price, dt);
    f.price = price;
    f.conf = conf;
    f.sources = sources;
    f.publish_ts = now;
    Ok(())
}
