//! The money math, pure: no accounts, no clock. Every settlement in the program goes through these
//! functions, and they are tested on their own (bottom of this file).
//!
//! Units: collateral base units (USDC: 6 decimals) for money; prices are USD × 10^12 per token
//! (`PRICE_SCALE`); a position's `size` is notional × 10^12 / entry price.

use crate::constants::*;
use crate::error::MakerError;
use crate::state::{Market, PriceFeed, LONG};
use anchor_lang::prelude::*;

/// What a position of `size` is worth at `price` (collateral base units).
pub fn value_at(size: u128, price: u64) -> Result<u128> {
    size.checked_mul(price as u128).map(|v| v / PRICE_SCALE).ok_or(error!(MakerError::Overflow))
}

/// The size of a `notional` position opened at `price`.
pub fn size_for(notional: u64, price: u64) -> Result<u128> {
    require!(price > 0, MakerError::BadPrice);
    (notional as u128).checked_mul(PRICE_SCALE).map(|v| v / price as u128).ok_or(error!(MakerError::Overflow))
}

/// Profit (+) or loss (−) before fees and caps.
pub fn raw_pnl(side: u8, size: u128, notional: u64, price: u64) -> Result<i128> {
    let v = value_at(size, price)? as i128;
    let n = notional as i128;
    Ok(if side == LONG { v - n } else { n - v })
}

/// Borrow fee owed to the pool for holding `notional` for `elapsed` seconds.
pub fn borrow_fee(notional: u64, bps_per_hour: u16, elapsed: i64) -> Result<u128> {
    let secs = elapsed.max(0) as u128;
    (notional as u128)
        .checked_mul(bps_per_hour as u128)
        .and_then(|v| v.checked_mul(secs))
        .map(|v| v / (3_600 * BPS))
        .ok_or(error!(MakerError::Overflow))
}

pub struct PositionView {
    pub side: u8,
    pub size: u128,
    pub notional: u64,
    pub collateral: u64,
    pub max_profit: u64,
    pub opened_at: i64,
    pub borrow_bps_per_hour: u16,
}

/// A position's PnL at `price`, after its borrow fee, capped to [−collateral, +max_profit]:
/// a trader can't lose more than they put in, and can't win more than the pool reserved for them.
pub fn position_pnl(p: &PositionView, price: u64, now: i64) -> Result<i128> {
    let raw = raw_pnl(p.side, p.size, p.notional, price)?;
    let fee = borrow_fee(p.notional, p.borrow_bps_per_hour, now.saturating_sub(p.opened_at))? as i128;
    Ok((raw - fee).clamp(-(p.collateral as i128), p.max_profit as i128))
}

/// What a voluntary close pays out: a loss at the live price; a profit at the LOWER of the live price
/// and the 2-minute average. A pumped print that hasn't held can't be cashed out of the pool.
pub fn close_pnl(live: i128, ema: i128) -> i128 {
    if live <= 0 {
        live
    } else {
        live.min(ema.max(0))
    }
}

/// Emergency exit (price feed stopped): losses at the worse of the last live price and the last
/// average, profits not paid. LP money can't leave the pool on a price nobody can check.
pub fn emergency_pnl(live: i128, ema: i128) -> i128 {
    live.min(ema).min(0)
}

/// Where a new position enters: the less favourable of the live price and its average for the
/// trader (a long buys at the higher, a short sells at the lower).
pub fn entry_price(side: u8, live: u64, ema: u64) -> u64 {
    if side == LONG {
        live.max(ema)
    } else {
        live.min(ema)
    }
}

/// The entry gap (how far the entry is from live, as a share of live) times leverage may cost at
/// most MAX_ENTRY_GAP_COST_BPS of the collateral, so a fast-moving price automatically lowers the
/// leverage a new position can take instead of starting it deep under water.
pub fn check_entry_gap(side: u8, live: u64, ema: u64, leverage_bps: u32) -> Result<()> {
    let entry = entry_price(side, live, ema);
    let gap = (entry as i128 - live as i128).unsigned_abs();
    let cost = gap
        .checked_mul(leverage_bps as u128)
        .and_then(|v| v.checked_mul(BPS))
        .ok_or(error!(MakerError::Overflow))?;
    require!(cost <= (live as u128) * MAX_ENTRY_GAP_COST_BPS * BPS, MakerError::PriceUnstable);
    Ok(())
}

/// Net one-sidedness after adding `notional` on `side`: (before, after, is this trade on the bigger side after).
pub fn skew_after(long_n: u64, short_n: u64, side: u8, notional: u64) -> (u128, u128, bool) {
    let (l, s) = (long_n as u128, short_n as u128);
    let (l2, s2) = if side == LONG { (l + notional as u128, s) } else { (l, s + notional as u128) };
    let before = l.abs_diff(s);
    let after = l2.abs_diff(s2);
    let heavy = if side == LONG { l2 > s2 } else { s2 > l2 };
    (before, after, heavy)
}

/// The hourly borrow fee a new position locks in: the base rate, rising linearly to 2x for the
/// crowded side as the pool's one-sidedness approaches its limit. Pays LPs for the risk the
/// crowd adds and nudges traders toward the side the pool needs.
pub fn locked_borrow_rate(base: u16, net_after: u128, skew_limit: u128, heavy: bool) -> u16 {
    if !heavy || skew_limit == 0 || base == 0 {
        return base;
    }
    let extra = (base as u128) * net_after.min(skew_limit) / skew_limit;
    (base as u128 + extra) as u16
}

/// Liquidation needs BOTH the live price and the 2-minute average to put the position at or below
/// its maintenance margin (a single wick can't liquidate anyone). Once both agree it settles at the
/// LIVE price: settling at the softer average would let a long+short pair on two wallets farm every
/// sudden move at the LPs' expense.
pub fn liquidation_pnl(live: i128, ema: i128, collateral: u64, notional: u64, maintenance_bps: u16) -> Result<Option<i128>> {
    let maintenance = (notional as u128)
        .checked_mul(maintenance_bps as u128)
        .map(|v| (v / BPS) as i128)
        .ok_or(error!(MakerError::Overflow))?;
    let under = |pnl: i128| (collateral as i128) + pnl <= maintenance;
    Ok(if under(live) && under(ema) { Some(live) } else { None })
}

/// The traders' open PnL against the pool at `price`, from the market's totals (no per-position loop).
/// Clamped to what it can really be: traders can't win more than `reserved` or lose more than their
/// collateral.
pub fn pool_open_pnl(m: &Market, price: u64) -> Result<i128> {
    let long = value_at(m.long_size, price)? as i128 - m.long_notional as i128;
    let short = m.short_notional as i128 - value_at(m.short_size, price)? as i128;
    Ok((long + short).clamp(-(m.collateral_held as i128), m.reserved as i128))
}

/// The pool's value to LPs: its liquidity minus what traders are currently up (or plus what they're down).
pub fn pool_nav(m: &Market, price: Option<u64>) -> Result<u64> {
    if m.open_positions == 0 {
        return Ok(m.lp_liquidity);
    }
    let p = price.ok_or(error!(MakerError::StalePrice))?;
    let nav = (m.lp_liquidity as i128) - pool_open_pnl(m, p)?;
    Ok(nav.max(0) as u64)
}

/// Money in the pool that isn't promised to open positions.
pub fn free_liquidity(m: &Market) -> u64 {
    m.lp_liquidity.saturating_sub(m.reserved)
}

pub fn shares_for_deposit(amount: u64, supply: u64, nav: u64) -> Result<u64> {
    if supply == 0 {
        return Ok(amount);
    }
    require!(nav > 0, MakerError::EmptyPool);
    let s = (amount as u128).checked_mul(supply as u128).map(|v| v / nav as u128).ok_or(error!(MakerError::Overflow))?;
    u64::try_from(s).map_err(|_| error!(MakerError::Overflow))
}

pub fn amount_for_shares(shares: u64, supply: u64, nav: u64) -> Result<u64> {
    require!(supply > 0, MakerError::EmptyPool);
    let a = (shares as u128).checked_mul(nav as u128).map(|v| v / supply as u128).ok_or(error!(MakerError::Overflow))?;
    u64::try_from(a).map_err(|_| error!(MakerError::Overflow))
}

/// The smoothed price after a push `dt` seconds after the last one.
pub fn next_ema(ema: u64, price: u64, dt: i64) -> u64 {
    if ema == 0 {
        return price;
    }
    let w = (dt.max(0) as u128 * BPS / EMA_WINDOW_SECS as u128).min(BPS);
    let e = ema as i128 + (price as i128 - ema as i128) * w as i128 / BPS as i128;
    e.max(1) as u64
}

pub fn bps_of(amount: u64, bps: u128) -> Result<u64> {
    let v = (amount as u128).checked_mul(bps).map(|v| v / BPS).ok_or(error!(MakerError::Overflow))?;
    u64::try_from(v).map_err(|_| error!(MakerError::Overflow))
}

/// Is this price safe to act on? Fresh, confident, from enough venues; for a NEW position also
/// within the band around its recent average.
pub fn check_price(f: &PriceFeed, now: i64, opening: bool) -> Result<()> {
    require!(f.price > 0 && f.ema > 0, MakerError::BadPrice);
    require!(now.saturating_sub(f.publish_ts) <= MAX_ORACLE_AGE_SECS, MakerError::StalePrice);
    require!((f.conf as u128) * BPS <= (f.price as u128) * MAX_CONF_BPS, MakerError::PriceUncertain);
    if !f.test_feed {
        require!(f.sources >= MIN_FEED_SOURCES, MakerError::TooFewSources);
    }
    if opening {
        let diff = (f.price as i128 - f.ema as i128).unsigned_abs();
        require!(diff * BPS <= (f.ema as u128) * MAX_EMA_DEVIATION_BPS, MakerError::PriceUnstable);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::SHORT;

    const P: u64 = 2_000_000; // $0.000002 per token × 10^12

    fn pos(side: u8, collateral: u64, lev_x: u64, price: u64, cap_bps: u64) -> PositionView {
        let notional = collateral * lev_x;
        PositionView { side, size: size_for(notional, price).unwrap(), notional, collateral, max_profit: collateral * cap_bps / 10_000, opened_at: 0, borrow_bps_per_hour: 0 }
    }

    #[test]
    fn long_and_short_pnl() {
        let l = pos(LONG, 100_000_000, 3, P, 30_000); // $100 × 3
        let s = pos(SHORT, 100_000_000, 3, P, 30_000);
        let up = P * 110 / 100; // +10 %
        assert_eq!(position_pnl(&l, up, 0).unwrap(), 30_000_000); // +$30
        assert_eq!(position_pnl(&s, up, 0).unwrap(), -30_000_000);
    }

    #[test]
    fn caps_hold_both_ways() {
        let l = pos(LONG, 100_000_000, 5, P, 5_000); // profit capped at 50 % of collateral
        assert_eq!(position_pnl(&l, P * 3, 0).unwrap(), 50_000_000);
        assert_eq!(position_pnl(&l, P / 10, 0).unwrap(), -100_000_000); // never more than collateral
    }

    #[test]
    fn borrow_fee_accrues() {
        // 0.01 %/h on $500 for 10 h = $0.50
        assert_eq!(borrow_fee(500_000_000, 1, 36_000).unwrap(), 500_000);
        let mut l = pos(LONG, 100_000_000, 5, P, 30_000);
        l.borrow_bps_per_hour = 1;
        assert_eq!(position_pnl(&l, P, 36_000).unwrap(), -500_000);
    }

    #[test]
    fn close_pays_profit_on_the_lower_price() {
        assert_eq!(close_pnl(50, 20), 20); // pumped print: paid on the average
        assert_eq!(close_pnl(20, 50), 20);
        assert_eq!(close_pnl(50, -10), 0); // average says loss: no profit paid
        assert_eq!(close_pnl(-30, 10), -30); // loss: live price
    }

    #[test]
    fn a_wick_alone_cannot_liquidate() {
        // $100 at 5x, maintenance 10 % of $500 = $50 → liquidatable when equity ≤ $50 (loss ≥ $50).
        let live = -80_000_000; // wick says −$80
        let ema = -20_000_000; // average says −$20
        assert_eq!(liquidation_pnl(live, ema, 100_000_000, 500_000_000, 1_000).unwrap(), None);
        let both = liquidation_pnl(-80_000_000, -60_000_000, 100_000_000, 500_000_000, 1_000).unwrap();
        assert_eq!(both, Some(-80_000_000)); // both crossed → settles at the live price
    }

    #[test]
    fn emergency_never_pays_profit() {
        assert_eq!(emergency_pnl(50, 20), 0);
        assert_eq!(emergency_pnl(-50, 20), -50);
        assert_eq!(emergency_pnl(10, -30), -30);
    }

    #[test]
    fn entry_gap_scales_leverage_down() {
        // live 100, average 102: a long enters at 102 (2 % gap) → 5x costs 10 %: allowed; 6x isn't.
        assert!(check_entry_gap(LONG, 100, 102, 50_000).is_ok());
        assert!(check_entry_gap(LONG, 100, 102, 60_000).is_err());
        // same prices, short enters at live: no gap, any leverage.
        assert!(check_entry_gap(SHORT, 100, 102, 50_000).is_ok());
        // 10 % gap: only 1x.
        assert!(check_entry_gap(LONG, 100, 110, 10_000).is_ok());
        assert!(check_entry_gap(LONG, 100, 110, 20_000).is_err());
        assert_eq!(entry_price(LONG, 100, 102), 102);
        assert_eq!(entry_price(SHORT, 100, 102), 100);
    }

    #[test]
    fn crowded_side_pays_more() {
        let (_, after, heavy) = skew_after(1_000, 0, LONG, 500);
        assert!(heavy);
        assert_eq!(locked_borrow_rate(2, after, 3_000, heavy), 3); // 1500/3000 → 1.5x
        let (_, after, heavy) = skew_after(1_000, 0, SHORT, 500);
        assert!(!heavy);
        assert_eq!(locked_borrow_rate(2, after, 3_000, heavy), 2);
        assert_eq!(locked_borrow_rate(4, 9_999, 3_000, true), 8); // capped at 2x
    }

    #[test]
    fn ema_moves_toward_price() {
        assert_eq!(next_ema(0, 100, 5), 100);
        assert_eq!(next_ema(100, 200, 60), 150); // half a window
        assert_eq!(next_ema(100, 200, 500), 200); // more than a window
        assert_eq!(next_ema(100, 200, 0), 100);
    }

    #[test]
    fn shares_round_trip() {
        assert_eq!(shares_for_deposit(1_000, 0, 0).unwrap(), 1_000);
        assert_eq!(shares_for_deposit(500, 1_000, 2_000).unwrap(), 250);
        assert_eq!(amount_for_shares(250, 1_250, 2_500).unwrap(), 500);
    }
}
