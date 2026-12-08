//! End-to-end tests: the real compiled program in a local Solana VM (LiteSVM), real SPL token
//! transfers, real signer checks. One test per acceptance-table row (docs/RISK.md).
//!
//! Run: `anchor build && cargo test -p arqen-maker`

use anchor_lang::{
    prelude::{AccountMeta, Clock, Pubkey},
    solana_program::{instruction::Instruction, system_program},
    AccountDeserialize, InstructionData, ToAccountMetas,
};
use anchor_spl::{associated_token::get_associated_token_address, associated_token::ID as ATA_PROGRAM, token::ID as TOKEN_PROGRAM};
use arqen_maker::{error::MakerError, state::*, AgentParams, MarketParams};
use litesvm::LiteSVM;
use solana_account::Account;
use solana_keypair::Keypair;
use solana_message::{Message, VersionedMessage};
use solana_signer::Signer;
use solana_transaction::versioned::VersionedTransaction;
use std::str::FromStr;

const T0: i64 = 1_765_000_000;
const USD: u64 = 1_000_000;
const P0: u64 = 2_000_000_000_000; // $2.00 × 10^12
const X1: u32 = 10_000;

fn pid() -> Pubkey {
    arqen_maker::id()
}

fn pda(seeds: &[&[u8]]) -> Pubkey {
    Pubkey::find_program_address(seeds, &pid()).0
}

fn code(e: MakerError) -> String {
    format!("Custom({})", e as u32 + 6000)
}

#[track_caller]
fn expect_err(r: Result<(), String>, e: MakerError) {
    let s = r.expect_err("transaction should have failed");
    assert!(s.contains(&code(e)), "expected {}, got: {}", code(e), s);
}

fn default_params() -> MarketParams {
    MarketParams {
        max_leverage_bps: 50_000,
        maintenance_bps: 1_000,
        max_oi_bps: 4_000,
        max_position_bps: 1_000,
        max_profit_bps: 20_000,
        trading_fee_bps: 10,
        borrow_bps_per_hour: 1,
    }
}

struct Mk {
    base: Pubkey,
    auth: Keypair,
    market: Pubkey,
    feed: Pubkey,
    vault: Pubkey,
    lp: Pubkey,
}

struct H {
    svm: LiteSVM,
    admin: Keypair,
    keeper: Keypair,
    usdc: Pubkey,
    config: Pubkey,
}

impl H {
    fn boot() -> Self {
        let mut svm = LiteSVM::new();
        let bytes = include_bytes!(concat!(env!("CARGO_TARGET_TMPDIR"), "/../deploy/arqen_maker.so"));
        svm.add_program(pid(), bytes).unwrap();
        let admin = Keypair::new();
        let keeper = Keypair::new();
        svm.airdrop(&admin.pubkey(), 100_000_000_000).unwrap();
        svm.airdrop(&keeper.pubkey(), 100_000_000_000).unwrap();
        let mut h = H { svm, admin, keeper, usdc: Pubkey::new_unique(), config: pda(&[b"config"]) };
        // The deployer (upgrade authority) is the admin, as on devnet/mainnet.
        let loader = Pubkey::from_str("BPFLoaderUpgradeab1e11111111111111111111111").unwrap();
        let (pd, _) = Pubkey::find_program_address(&[pid().as_ref()], &loader);
        let mut acc = h.svm.get_account(&pd).unwrap();
        acc.data[12] = 1;
        acc.data[13..45].copy_from_slice(h.admin.pubkey().as_ref());
        h.svm.set_account(pd, acc).unwrap();
        h.set_time(T0);
        let usdc = h.usdc;
        h.mint_acc(usdc, h.admin.pubkey(), 6);
        h
    }

    fn new() -> Self {
        let mut h = Self::boot();
        let admin = h.admin.insecure_clone();
        h.init_config(&admin).unwrap();
        h
    }

    fn init_config(&mut self, signer: &Keypair) -> Result<(), String> {
        let loader = Pubkey::from_str("BPFLoaderUpgradeab1e11111111111111111111111").unwrap();
        let (pd, _) = Pubkey::find_program_address(&[pid().as_ref()], &loader);
        let ix = Instruction::new_with_bytes(
            pid(),
            &arqen_maker::instruction::InitializeConfig { keeper: self.keeper.pubkey(), protocol_fee_share_bps: 2_000 }.data(),
            arqen_maker::accounts::InitializeConfig {
                admin: signer.pubkey(),
                config: self.config,
                collateral_mint: self.usdc,
                program: pid(),
                program_data: pd,
                system_program: system_program::ID,
            }
            .to_account_metas(None),
        );
        self.send(&[ix], &[signer])
    }

    // ---------- chain plumbing ----------

    fn send(&mut self, ixs: &[Instruction], signers: &[&Keypair]) -> Result<(), String> {
        let mut uniq: Vec<&Keypair> = vec![];
        for s in signers {
            if !uniq.iter().any(|u| u.pubkey() == s.pubkey()) {
                uniq.push(s);
            }
        }
        let payer = uniq[0].pubkey();
        let bh = self.svm.latest_blockhash();
        let msg = Message::new_with_blockhash(ixs, Some(&payer), &bh);
        let tx = VersionedTransaction::try_new(VersionedMessage::Legacy(msg), &uniq).unwrap();
        let r = self.svm.send_transaction(tx);
        self.svm.expire_blockhash();
        r.map(|_| ()).map_err(|e| format!("{:?} | {}", e.err, e.meta.logs.join("\n")))
    }

    fn now(&self) -> i64 {
        self.svm.get_sysvar::<Clock>().unix_timestamp
    }

    fn set_time(&mut self, ts: i64) {
        let mut c: Clock = self.svm.get_sysvar();
        c.unix_timestamp = ts;
        c.slot += 1;
        self.svm.set_sysvar(&c);
    }

    fn advance(&mut self, secs: i64) {
        let t = self.now() + secs;
        self.set_time(t);
    }

    fn put(&mut self, key: Pubkey, data: Vec<u8>, owner: Pubkey) {
        let lamports = self.svm.minimum_balance_for_rent_exemption(data.len());
        self.svm.set_account(key, Account { lamports, data, owner, executable: false, rent_epoch: 0 }).unwrap();
    }

    fn mint_acc(&mut self, key: Pubkey, auth: Pubkey, decimals: u8) {
        let mut d = vec![0u8; 82];
        d[0..4].copy_from_slice(&1u32.to_le_bytes());
        d[4..36].copy_from_slice(auth.as_ref());
        d[44] = decimals;
        d[45] = 1;
        self.put(key, d, TOKEN_PROGRAM);
    }

    fn token_acc(&mut self, key: Pubkey, mint: Pubkey, owner: Pubkey, amount: u64) {
        let mut d = vec![0u8; 165];
        d[0..32].copy_from_slice(mint.as_ref());
        d[32..64].copy_from_slice(owner.as_ref());
        d[64..72].copy_from_slice(&amount.to_le_bytes());
        d[108] = 1;
        self.put(key, d, TOKEN_PROGRAM);
    }

    fn bal(&self, key: Pubkey) -> u64 {
        let a = self.svm.get_account(&key).expect("token account exists");
        u64::from_le_bytes(a.data[64..72].try_into().unwrap())
    }

    fn sol(&self, key: Pubkey) -> u64 {
        self.svm.get_balance(&key).unwrap_or(0)
    }

    fn usdc_of(&self, who: &Pubkey) -> Pubkey {
        get_associated_token_address(who, &self.usdc)
    }

    /// A wallet with SOL (if `sol`) and `usdc` test dollars in its USDC account.
    fn user_with(&mut self, usdc: u64, sol: bool) -> Keypair {
        let k = Keypair::new();
        if sol {
            self.svm.airdrop(&k.pubkey(), 10_000_000_000).unwrap();
        }
        let ata = self.usdc_of(&k.pubkey());
        let mint = self.usdc;
        self.token_acc(ata, mint, k.pubkey(), usdc);
        k
    }

    fn user(&mut self, usdc: u64) -> Keypair {
        self.user_with(usdc, true)
    }

    fn market_state(&self, mk: &Mk) -> Market {
        let a = self.svm.get_account(&mk.market).unwrap();
        Market::try_deserialize(&mut a.data.as_slice()).unwrap()
    }

    fn position_state(&self, mk: &Mk, owner: &Pubkey) -> Option<Position> {
        let a = self.svm.get_account(&pda(&[b"position", mk.market.as_ref(), owner.as_ref()]))?;
        if a.data.is_empty() {
            return None;
        }
        Position::try_deserialize(&mut a.data.as_slice()).ok()
    }

    /// The solvency invariant: every dollar in the vault is either LP money, trader collateral or
    /// Arqen's fee share, and nothing else.
    #[track_caller]
    fn assert_books_balance(&self, mk: &Mk) {
        let m = self.market_state(mk);
        assert_eq!(self.bal(mk.vault), m.lp_liquidity + m.collateral_held + m.protocol_fees, "vault != books");
        assert!(m.reserved <= m.lp_liquidity, "reserved more than the pool holds");
    }

    // ---------- program calls ----------

    fn new_market(&mut self, params: MarketParams, seed_liquidity: u64) -> Mk {
        let base = Pubkey::new_unique();
        let auth = self.user(seed_liquidity + 1_000 * USD);
        self.new_market_for(base, auth, params, seed_liquidity, true)
    }

    fn new_market_for(&mut self, base: Pubkey, auth: Keypair, params: MarketParams, seed_liquidity: u64, init_feed: bool) -> Mk {
        let feed = pda(&[b"feed", base.as_ref()]);
        let market = pda(&[b"market", base.as_ref(), auth.pubkey().as_ref()]);
        let mk = Mk { base, market, feed, vault: pda(&[b"vault", market.as_ref()]), lp: pda(&[b"lp", market.as_ref()]), auth };
        if init_feed {
            let keeper = self.keeper.insecure_clone();
            let mut label = [0u8; 16];
            label[..4].copy_from_slice(b"TEST");
            let ix = Instruction::new_with_bytes(
                pid(),
                &arqen_maker::instruction::InitFeed { base_mint: base, label, test_feed: false }.data(),
                arqen_maker::accounts::InitFeed { operator: keeper.pubkey(), payer: keeper.pubkey(), config: self.config, feed, system_program: system_program::ID }
                    .to_account_metas(None),
            );
            self.send(&[ix], &[&keeper]).unwrap();
            self.push(&mk, P0).unwrap();
        }
        let auth = mk.auth.insecure_clone();
        self.create_market(&mk, &auth, params).unwrap();
        if seed_liquidity > 0 {
            self.deposit(&mk, &auth, seed_liquidity).unwrap();
        }
        mk
    }

    fn create_market(&mut self, mk: &Mk, auth: &Keypair, params: MarketParams) -> Result<(), String> {
        let ix = Instruction::new_with_bytes(
            pid(),
            &arqen_maker::instruction::CreateMarket { params }.data(),
            arqen_maker::accounts::CreateMarket {
                authority: auth.pubkey(),
                payer: auth.pubkey(),
                config: self.config,
                feed: mk.feed,
                market: mk.market,
                vault: mk.vault,
                lp_mint: mk.lp,
                collateral_mint: self.usdc,
                token_program: TOKEN_PROGRAM,
                system_program: system_program::ID,
            }
            .to_account_metas(None),
        );
        self.send(&[ix], &[auth])
    }

    fn push_as(&mut self, mk: &Mk, signer: &Keypair, price: u64, sources: u8) -> Result<(), String> {
        let ix = Instruction::new_with_bytes(
            pid(),
            &arqen_maker::instruction::UpdatePrice { price, conf: price / 1_000, sources }.data(),
            arqen_maker::accounts::UpdatePrice { keeper: signer.pubkey(), config: self.config, feed: mk.feed }.to_account_metas(None),
        );
        self.send(&[ix], &[signer])
    }

    fn push(&mut self, mk: &Mk, price: u64) -> Result<(), String> {
        let keeper = self.keeper.insecure_clone();
        self.push_as(mk, &keeper, price, 2)
    }

    /// Push `price` and hold it long enough for the 2-minute average to catch up.
    fn hold(&mut self, mk: &Mk, price: u64) {
        self.advance(2);
        self.push(mk, price).unwrap();
        self.advance(EMA_HOLD);
        self.push(mk, price).unwrap();
    }

    fn deposit(&mut self, mk: &Mk, who: &Keypair, amount: u64) -> Result<(), String> {
        let ix = Instruction::new_with_bytes(
            pid(),
            &arqen_maker::instruction::DepositLiquidity { amount }.data(),
            arqen_maker::accounts::DepositLiquidity {
                depositor: who.pubkey(),
                payer: who.pubkey(),
                market: mk.market,
                feed: mk.feed,
                vault: mk.vault,
                lp_mint: mk.lp,
                collateral_mint: self.usdc,
                depositor_token: self.usdc_of(&who.pubkey()),
                depositor_lp: get_associated_token_address(&who.pubkey(), &mk.lp),
                token_program: TOKEN_PROGRAM,
                associated_token_program: ATA_PROGRAM,
                system_program: system_program::ID,
            }
            .to_account_metas(None),
        );
        self.send(&[ix], &[who])
    }

    fn withdraw_with(&mut self, mk: &Mk, who: &Keypair, owner_lp: Pubkey, vault: Pubkey, shares: u64) -> Result<(), String> {
        let ix = Instruction::new_with_bytes(
            pid(),
            &arqen_maker::instruction::WithdrawLiquidity { shares }.data(),
            arqen_maker::accounts::WithdrawLiquidity {
                owner: who.pubkey(),
                market: mk.market,
                feed: mk.feed,
                vault,
                lp_mint: mk.lp,
                collateral_mint: self.usdc,
                owner_lp,
                owner_token: self.usdc_of(&who.pubkey()),
                token_program: TOKEN_PROGRAM,
            }
            .to_account_metas(None),
        );
        self.send(&[ix], &[who])
    }

    fn withdraw(&mut self, mk: &Mk, who: &Keypair, shares: u64) -> Result<(), String> {
        let lp = get_associated_token_address(&who.pubkey(), &mk.lp);
        let vault = mk.vault;
        self.withdraw_with(mk, who, lp, vault, shares)
    }

    fn lp_bal(&self, mk: &Mk, who: &Pubkey) -> u64 {
        self.bal(get_associated_token_address(who, &mk.lp))
    }

    fn open_full(&mut self, mk: &Mk, trader: &Keypair, payer: &Keypair, side: u8, collateral: u64, lev: u32, acceptable: u64, feed: Pubkey) -> Result<(), String> {
        let ix = Instruction::new_with_bytes(
            pid(),
            &arqen_maker::instruction::OpenPosition { side, collateral, leverage_bps: lev, acceptable_price: acceptable }.data(),
            arqen_maker::accounts::OpenPosition {
                trader: trader.pubkey(),
                payer: payer.pubkey(),
                config: self.config,
                market: mk.market,
                feed,
                position: pda(&[b"position", mk.market.as_ref(), trader.pubkey().as_ref()]),
                trader_token: self.usdc_of(&trader.pubkey()),
                vault: mk.vault,
                collateral_mint: self.usdc,
                token_program: TOKEN_PROGRAM,
                system_program: system_program::ID,
            }
            .to_account_metas(None),
        );
        self.send(&[ix], &[payer, trader])
    }

    fn open(&mut self, mk: &Mk, trader: &Keypair, side: u8, collateral: u64, lev: u32) -> Result<(), String> {
        let feed = mk.feed;
        self.open_full(mk, trader, trader, side, collateral, lev, 0, feed)
    }

    fn close_full(&mut self, mk: &Mk, trader: &Keypair, fee_payer: &Keypair, vault: Pubkey) -> Result<(), String> {
        let position = pda(&[b"position", mk.market.as_ref(), trader.pubkey().as_ref()]);
        let rent_receiver = self.position_state(mk, &trader.pubkey()).map(|p| p.rent_payer).unwrap_or(trader.pubkey());
        let ix = Instruction::new_with_bytes(
            pid(),
            &arqen_maker::instruction::ClosePosition {}.data(),
            arqen_maker::accounts::ClosePosition {
                trader: trader.pubkey(),
                config: self.config,
                market: mk.market,
                feed: mk.feed,
                position,
                rent_receiver,
                trader_token: self.usdc_of(&trader.pubkey()),
                vault,
                collateral_mint: self.usdc,
                token_program: TOKEN_PROGRAM,
            }
            .to_account_metas(None),
        );
        self.send(&[ix], &[fee_payer, trader])
    }

    fn close(&mut self, mk: &Mk, trader: &Keypair) -> Result<(), String> {
        let vault = mk.vault;
        self.close_full(mk, trader, trader, vault)
    }

    fn liquidate(&mut self, mk: &Mk, liquidator: &Keypair, owner: &Pubkey) -> Result<(), String> {
        let rent_receiver = self.position_state(mk, owner).map(|p| p.rent_payer).unwrap_or(*owner);
        let ix = Instruction::new_with_bytes(
            pid(),
            &arqen_maker::instruction::LiquidatePosition {}.data(),
            arqen_maker::accounts::LiquidatePosition {
                liquidator: liquidator.pubkey(),
                config: self.config,
                market: mk.market,
                feed: mk.feed,
                position: pda(&[b"position", mk.market.as_ref(), owner.as_ref()]),
                owner: *owner,
                rent_receiver,
                owner_token: self.usdc_of(owner),
                liquidator_token: self.usdc_of(&liquidator.pubkey()),
                vault: mk.vault,
                collateral_mint: self.usdc,
                token_program: TOKEN_PROGRAM,
                associated_token_program: ATA_PROGRAM,
                system_program: system_program::ID,
            }
            .to_account_metas(None),
        );
        self.send(&[ix], &[liquidator])
    }

    fn emergency(&mut self, mk: &Mk, caller: &Keypair, owner: &Pubkey) -> Result<(), String> {
        let rent_receiver = self.position_state(mk, owner).map(|p| p.rent_payer).unwrap_or(*owner);
        let ix = Instruction::new_with_bytes(
            pid(),
            &arqen_maker::instruction::EmergencyClose {}.data(),
            arqen_maker::accounts::EmergencyClose {
                caller: caller.pubkey(),
                config: self.config,
                market: mk.market,
                feed: mk.feed,
                position: pda(&[b"position", mk.market.as_ref(), owner.as_ref()]),
                owner: *owner,
                rent_receiver,
                owner_token: self.usdc_of(owner),
                vault: mk.vault,
                collateral_mint: self.usdc,
                token_program: TOKEN_PROGRAM,
                associated_token_program: ATA_PROGRAM,
                system_program: system_program::ID,
            }
            .to_account_metas(None),
        );
        self.send(&[ix], &[caller])
    }

    fn set_paused(&mut self, mk: &Mk, who: &Keypair, paused: bool) -> Result<(), String> {
        let ix = Instruction::new_with_bytes(
            pid(),
            &arqen_maker::instruction::SetPaused { paused }.data(),
            arqen_maker::accounts::MarketOperator { operator: who.pubkey(), config: self.config, market: mk.market }.to_account_metas(None),
        );
        self.send(&[ix], &[who])
    }

    fn set_risk(&mut self, mk: &Mk, who: &Keypair, lev: u32, oi: u16) -> Result<(), String> {
        let ix = Instruction::new_with_bytes(
            pid(),
            &arqen_maker::instruction::SetRiskLimits { max_leverage_bps: lev, max_oi_bps: oi }.data(),
            arqen_maker::accounts::SetRiskLimits { keeper: who.pubkey(), config: self.config, market: mk.market }.to_account_metas(None),
        );
        self.send(&[ix], &[who])
    }

    fn withdraw_fees(&mut self, mk: &Mk, who: &Keypair, destination: Pubkey) -> Result<(), String> {
        let ix = Instruction::new_with_bytes(
            pid(),
            &arqen_maker::instruction::WithdrawProtocolFees {}.data(),
            arqen_maker::accounts::WithdrawProtocolFees {
                admin: who.pubkey(),
                config: self.config,
                market: mk.market,
                vault: mk.vault,
                collateral_mint: self.usdc,
                destination,
                token_program: TOKEN_PROGRAM,
            }
            .to_account_metas(None),
        );
        self.send(&[ix], &[who])
    }

    fn set_keeper(&mut self, who: &Keypair, keeper: Pubkey) -> Result<(), String> {
        let ix = Instruction::new_with_bytes(
            pid(),
            &arqen_maker::instruction::SetKeeper { keeper }.data(),
            arqen_maker::accounts::AdminOnly { admin: who.pubkey(), config: self.config }.to_account_metas(None),
        );
        self.send(&[ix], &[who])
    }
}

const EMA_HOLD: i64 = 121;
const LONG_: u8 = LONG;
const SHORT_: u8 = SHORT;

/// Borrow fee the program charges: notional × rate × seconds / (3600 × 10 000).
fn borrow(notional: u64, rate: u64, secs: i64) -> u64 {
    notional * rate * secs as u64 / 36_000_000
}

// =====================================================================================

#[test]
fn launch_market_and_seed_pool() {
    let mut h = H::new();
    let mk = h.new_market(default_params(), 10_000 * USD);
    let m = h.market_state(&mk);
    assert_eq!(m.authority, mk.auth.pubkey());
    assert_eq!(m.lp_liquidity, 10_000 * USD);
    assert_eq!(h.bal(mk.vault), 10_000 * USD);
    assert_eq!(h.lp_bal(&mk, &mk.auth.pubkey()), 10_000 * USD, "first LP gets 1 share per dollar");
    h.assert_books_balance(&mk);

    // A pool can't be started with dust.
    let empty = h.new_market(default_params(), 0);
    let auth = empty.auth.insecure_clone();
    expect_err(h.deposit(&empty, &auth, 5 * USD), MakerError::DepositTooSmall);

    // Unsafe settings are refused: maintenance at/above the initial margin, leverage above 5x,
    // profit cap above 5x collateral, fee above 1 %.
    let other = h.user(0);
    let mut alt = Mk { base: mk.base, auth: other.insecure_clone(), market: pda(&[b"market", mk.base.as_ref(), other.pubkey().as_ref()]), feed: mk.feed, vault: Pubkey::default(), lp: Pubkey::default() };
    alt.vault = pda(&[b"vault", alt.market.as_ref()]);
    alt.lp = pda(&[b"lp", alt.market.as_ref()]);
    for f in [
        |p: &mut MarketParams| p.maintenance_bps = 2_000,
        |p: &mut MarketParams| p.max_leverage_bps = 60_000,
        |p: &mut MarketParams| p.max_profit_bps = 60_000,
        |p: &mut MarketParams| p.trading_fee_bps = 101,
        |p: &mut MarketParams| p.max_oi_bps = 9_000,
    ] {
        let mut bad = default_params();
        f(&mut bad);
        expect_err(h.create_market(&alt, &other, bad), MakerError::BadParams);
    }
}

#[test]
fn long_wins_short_loses_and_books_balance() {
    let mut h = H::new();
    let mk = h.new_market(default_params(), 10_000 * USD);
    let alice = h.user(1_000 * USD);
    let bob = h.user(1_000 * USD);

    h.open(&mk, &alice, LONG_, 100 * USD, 3 * X1).unwrap();
    h.open(&mk, &bob, SHORT_, 100 * USD, 3 * X1).unwrap();
    assert_eq!(h.bal(h.usdc_of(&alice.pubkey())), 1_000 * USD - 100 * USD - 300_000, "collateral + 0.1 % fee");
    let m = h.market_state(&mk);
    assert_eq!(m.open_positions, 2);
    assert_eq!(m.reserved, 2 * 200 * USD, "each position reserves its max payout (2x collateral)");
    h.assert_books_balance(&mk);

    // +10 %, held for two minutes.
    h.hold(&mk, P0 * 11 / 10);
    let elapsed = 2 + EMA_HOLD;
    h.close(&mk, &alice).unwrap();
    let a_pnl = 30 * USD - borrow(300 * USD, 1, elapsed);
    assert_eq!(h.bal(h.usdc_of(&alice.pubkey())), 1_000 * USD - 100 * USD - 300_000 + 100 * USD + a_pnl - 300_000);
    h.assert_books_balance(&mk);

    h.close(&mk, &bob).unwrap();
    let b_pnl = 30 * USD + borrow(300 * USD, 1, elapsed);
    assert_eq!(h.bal(h.usdc_of(&bob.pubkey())), 1_000 * USD - 100 * USD - 300_000 + 100 * USD - b_pnl - 300_000);
    h.assert_books_balance(&mk);

    let m = h.market_state(&mk);
    assert_eq!((m.open_positions, m.reserved, m.collateral_held), (0, 0, 0));
    let fees = 4 * 300_000u64;
    assert_eq!(m.protocol_fees, fees / 5, "Arqen keeps 20 % of fees");
    assert_eq!(m.lp_liquidity, 10_000 * USD + fees * 4 / 5 + 2 * borrow(300 * USD, 1, elapsed), "LPs keep 80 % of fees + borrow");
    assert_eq!(m.total_volume, 4 * 300 * USD);

    // Arqen takes only its fee share; the LP takes everything else.
    let admin = h.admin.insecure_clone();
    let dest = h.user(0);
    let dest_ata = h.usdc_of(&dest.pubkey());
    h.withdraw_fees(&mk, &admin, dest_ata).unwrap();
    assert_eq!(h.bal(dest_ata), fees / 5);
    let auth = mk.auth.insecure_clone();
    let before = h.bal(h.usdc_of(&auth.pubkey()));
    let shares = h.lp_bal(&mk, &auth.pubkey());
    h.withdraw(&mk, &auth, shares).unwrap();
    assert_eq!(h.bal(h.usdc_of(&auth.pubkey())) - before, m.lp_liquidity);
    assert_eq!(h.bal(mk.vault), 0, "pool fully paid out, nothing stuck");
}

#[test]
fn leverage_size_and_capacity_limits() {
    let mut h = H::new();
    let mk = h.new_market(default_params(), 10_000 * USD);
    let t = h.user(10_000 * USD);
    expect_err(h.open(&mk, &t, LONG_, 100 * USD, 6 * X1), MakerError::LeverageTooHigh);
    expect_err(h.open(&mk, &t, LONG_, USD / 2, 2 * X1), MakerError::CollateralTooSmall);
    // $300 × 5 = $1,500 > 10 % of a $10k pool.
    expect_err(h.open(&mk, &t, LONG_, 300 * USD, 5 * X1), MakerError::PositionTooLarge);

    // Open interest: 40 % of the pool, alternating sides so skew doesn't bite first.
    let traders: Vec<Keypair> = (0..5).map(|_| h.user(1_000 * USD)).collect();
    h.open(&mk, &traders[0], LONG_, 200 * USD, 5 * X1).unwrap();
    h.open(&mk, &traders[1], SHORT_, 200 * USD, 5 * X1).unwrap();
    h.open(&mk, &traders[2], LONG_, 200 * USD, 5 * X1).unwrap();
    h.open(&mk, &traders[3], SHORT_, 200 * USD, 5 * X1).unwrap();
    expect_err(h.open(&mk, &traders[4], LONG_, 200 * USD, 5 * X1), MakerError::OpenInterestLimit);
    h.assert_books_balance(&mk);

    // The keeper can only TIGHTEN: 2x max now; trying to loosen past the project's 5x fails.
    let keeper = h.keeper.insecure_clone();
    h.set_risk(&mk, &keeper, 2 * X1, 0).unwrap();
    let u = h.user(1_000 * USD);
    h.close(&mk, &traders[0]).unwrap();
    expect_err(h.open(&mk, &u, LONG_, 100 * USD, 3 * X1), MakerError::LeverageTooHigh);
    h.open(&mk, &u, LONG_, 100 * USD, 2 * X1).unwrap();
    expect_err(h.set_risk(&mk, &keeper, 6 * X1, 0), MakerError::BadParams);
    expect_err(h.set_risk(&mk, &keeper, 0, 5_000), MakerError::BadParams);
    let rando = h.user(0);
    expect_err(h.set_risk(&mk, &rando, 2 * X1, 0), MakerError::NotKeeper);
}

#[test]
fn pool_never_gets_too_one_sided_and_crowd_pays_more() {
    let mut p = default_params();
    p.borrow_bps_per_hour = 10;
    let mut h = H::new();
    let mk = h.new_market(p, 10_000 * USD);
    let t: Vec<Keypair> = (0..4).map(|_| h.user(1_000 * USD)).collect();
    h.open(&mk, &t[0], LONG_, 200 * USD, 5 * X1).unwrap(); // net $1,000 long
    h.open(&mk, &t[1], LONG_, 200 * USD, 5 * X1).unwrap(); // net $2,000 = the limit
    expect_err(h.open(&mk, &t[2], LONG_, 20 * USD, 5 * X1), MakerError::SkewLimit);
    // The other side is always open (it reduces the pool's risk).
    h.open(&mk, &t[3], SHORT_, 200 * USD, 5 * X1).unwrap();
    let first = h.position_state(&mk, &t[0].pubkey()).unwrap();
    let second = h.position_state(&mk, &t[1].pubkey()).unwrap();
    let short = h.position_state(&mk, &t[3].pubkey()).unwrap();
    assert!(first.borrow_bps_per_hour > 10 && second.borrow_bps_per_hour >= first.borrow_bps_per_hour, "crowded side pays more");
    assert!(second.borrow_bps_per_hour <= 20, "at most 2x");
    assert_eq!(short.borrow_bps_per_hour, 10, "the side the pool needs pays the base rate");
}

#[test]
fn oracle_must_be_fresh_confident_and_multi_venue() {
    let mut h = H::new();
    let mk = h.new_market(default_params(), 10_000 * USD);
    let t = h.user(1_000 * USD);
    h.open(&mk, &t, LONG_, 100 * USD, 2 * X1).unwrap();

    // Only the keeper can post; a live feed needs two venues.
    let rando = h.user(0);
    expect_err(h.push_as(&mk, &rando, P0, 2), MakerError::NotKeeper);
    let keeper = h.keeper.insecure_clone();
    expect_err(h.push_as(&mk, &keeper, P0, 1), MakerError::TooFewSources);

    // 31 s without a price: nothing opens, closes or liquidates.
    h.advance(31);
    let t2 = h.user(1_000 * USD);
    expect_err(h.open(&mk, &t2, LONG_, 100 * USD, 2 * X1), MakerError::StalePrice);
    expect_err(h.close(&mk, &t), MakerError::StalePrice);
    let liq = h.user(0);
    expect_err(h.liquidate(&mk, &liq, &t.pubkey()), MakerError::StalePrice);
    // Fresh again → works.
    h.push(&mk, P0).unwrap();
    h.close(&mk, &t).unwrap();
    h.assert_books_balance(&mk);
}

#[test]
fn spikes_cannot_open_cheap_or_cash_out_fake_profit() {
    let mut h = H::new();
    let mk = h.new_market(default_params(), 10_000 * USD);
    let a = h.user(1_000 * USD);
    h.open(&mk, &a, LONG_, 100 * USD, 3 * X1).unwrap();

    // A +30 % print that hasn't held: new positions refused…
    h.advance(2);
    h.push(&mk, P0 * 13 / 10).unwrap();
    let b = h.user(1_000 * USD);
    expect_err(h.open(&mk, &b, SHORT_, 100 * USD, 2 * X1), MakerError::PriceUnstable);
    // …and closing now pays profit at the 2-minute average, not the spike.
    h.close(&mk, &a).unwrap();
    let got = h.bal(h.usdc_of(&a.pubkey())) as i64 - (1_000 * USD) as i64;
    assert!(got < 2 * USD as i64, "paid ~$1.5 on the average, not +$90 on the spike (got {got})");
    h.assert_books_balance(&mk);

    // A −3 % gap: a long enters at the higher average, so 5x (15 % of collateral at entry) is
    // refused while 3x (9 %) is fine; a short enters at live with any leverage.
    let mut h = H::new();
    let mk = h.new_market(default_params(), 10_000 * USD);
    h.advance(2);
    h.push(&mk, P0 * 97 / 100).unwrap();
    let l = h.user(1_000 * USD);
    let s = h.user(1_000 * USD);
    expect_err(h.open(&mk, &l, LONG_, 100 * USD, 5 * X1), MakerError::PriceUnstable);
    let feed = mk.feed;
    // Trader's own limit: refuse if the entry is worse than they accept.
    expect_err(h.open_full(&mk, &l, &l, LONG_, 100 * USD, 3 * X1, P0 * 97 / 100, feed), MakerError::SlippageExceeded);
    h.open_full(&mk, &l, &l, LONG_, 100 * USD, 3 * X1, P0, feed).unwrap();
    h.open(&mk, &s, SHORT_, 100 * USD, 5 * X1).unwrap();
    let lp = h.position_state(&mk, &l.pubkey()).unwrap();
    let sp = h.position_state(&mk, &s.pubkey()).unwrap();
    assert!(lp.entry_price > P0 * 97 / 100, "long entered at the average");
    assert_eq!(sp.entry_price, P0 * 97 / 100, "short entered at live");
}

#[test]
fn a_wick_cannot_liquidate_but_a_real_move_does() {
    let mut h = H::new();
    let mk = h.new_market(default_params(), 10_000 * USD);
    let t = h.user(1_000 * USD);
    h.open(&mk, &t, LONG_, 200 * USD, 5 * X1).unwrap(); // $1,000 notional, maintenance $100
    let liq = h.user(0);

    // One −15 % print: the live price says liquidate, the average doesn't → nobody is liquidated.
    h.advance(2);
    h.push(&mk, P0 * 85 / 100).unwrap();
    expect_err(h.liquidate(&mk, &liq, &t.pubkey()), MakerError::NotLiquidatable);

    // The trader closed their USDC account to try to block liquidation: doesn't work, the
    // liquidator recreates it.
    let ata = h.usdc_of(&t.pubkey());
    let rest = h.bal(ata);
    assert_eq!(rest, 1_000 * USD - 200 * USD - 1_000_000);
    h.svm.set_account(ata, Account { lamports: 0, data: vec![], owner: system_program::ID, executable: false, rent_epoch: 0 }).unwrap();

    // The drop holds for two minutes → both prices agree → liquidated at the live price.
    h.advance(EMA_HOLD);
    h.push(&mk, P0 * 85 / 100).unwrap();
    let rent_before = h.sol(t.pubkey());
    h.liquidate(&mk, &liq, &t.pubkey()).unwrap();
    let elapsed = 2 + EMA_HOLD;
    let equity = 200 * USD - 150 * USD - borrow(1_000 * USD, 1, elapsed);
    let reward = 10 * USD; // 1 % of $1,000
    assert_eq!(h.bal(h.usdc_of(&liq.pubkey())), reward);
    assert_eq!(h.bal(ata), equity - reward, "trader keeps what's left");
    assert!(h.sol(t.pubkey()) > rent_before, "position rent returned to whoever paid it");
    assert!(h.position_state(&mk, &t.pubkey()).is_none());
    h.assert_books_balance(&mk);
    // Can't liquidate twice.
    assert!(h.liquidate(&mk, &liq, &t.pubkey()).is_err());
}

#[test]
fn profit_is_capped_and_pool_stays_solvent() {
    let mut h = H::new();
    let mk = h.new_market(default_params(), 10_000 * USD);
    let t = h.user(1_000 * USD);
    h.open(&mk, &t, LONG_, 200 * USD, 5 * X1).unwrap(); // reserves $400 (2x collateral)

    // LP can't pull money that's promised to the open position.
    let auth = mk.auth.insecure_clone();
    let all = h.lp_bal(&mk, &auth.pubkey());
    expect_err(h.withdraw(&mk, &auth, all), MakerError::LiquidityReserved);
    h.withdraw(&mk, &auth, 1_000 * USD).unwrap(); // free money is always withdrawable
    h.assert_books_balance(&mk);

    // Price doubles and holds: +$1,000 on paper, paid the $400 cap.
    h.hold(&mk, P0 * 2);
    h.close(&mk, &t).unwrap();
    assert_eq!(h.bal(h.usdc_of(&t.pubkey())), 1_000 * USD - 200 * USD - 1_000_000 + 200 * USD + 400 * USD - 1_000_000);
    let m = h.market_state(&mk);
    assert_eq!(m.reserved, 0);
    h.assert_books_balance(&mk);
}

#[test]
fn paused_market_still_lets_everyone_out() {
    let mut h = H::new();
    let mk = h.new_market(default_params(), 10_000 * USD);
    let a = h.user(1_000 * USD);
    let b = h.user(1_000 * USD);
    h.open(&mk, &a, LONG_, 100 * USD, 2 * X1).unwrap();
    let rando = h.user(0);
    expect_err(h.set_paused(&mk, &rando, true), MakerError::NotMarketOperator);
    let auth = mk.auth.insecure_clone();
    h.set_paused(&mk, &auth, true).unwrap();
    expect_err(h.open(&mk, &b, LONG_, 100 * USD, 2 * X1), MakerError::MarketPaused);
    h.close(&mk, &a).unwrap(); // exits always work
    h.withdraw(&mk, &auth, 100 * USD).unwrap();
    // Keeper and admin can pause/unpause too (incident response).
    let keeper = h.keeper.insecure_clone();
    h.set_paused(&mk, &keeper, false).unwrap();
    h.open(&mk, &b, LONG_, 100 * USD, 2 * X1).unwrap();
    h.assert_books_balance(&mk);
}

#[test]
fn nobody_can_take_money_that_isnt_theirs() {
    let mut h = H::new();
    let mk = h.new_market(default_params(), 10_000 * USD);
    let t = h.user(1_000 * USD);
    h.open(&mk, &t, LONG_, 100 * USD, 2 * X1).unwrap();
    let thief = h.user(1_000 * USD);

    // Admin powers don't reach pool money: fee withdraw needs the admin, and only moves fees.
    let thief_ata = h.usdc_of(&thief.pubkey());
    expect_err(h.withdraw_fees(&mk, &thief, thief_ata), MakerError::NotAdmin);
    expect_err(h.set_keeper(&thief, thief.pubkey()), MakerError::NotAdmin);

    // Can't close someone else's position (it's keyed to the signer).
    let vault = mk.vault;
    let pos = pda(&[b"position", mk.market.as_ref(), t.pubkey().as_ref()]);
    let ix = Instruction::new_with_bytes(
        pid(),
        &arqen_maker::instruction::ClosePosition {}.data(),
        arqen_maker::accounts::ClosePosition {
            trader: thief.pubkey(),
            config: h.config,
            market: mk.market,
            feed: mk.feed,
            position: pos,
            rent_receiver: t.pubkey(),
            trader_token: thief_ata,
            vault,
            collateral_mint: h.usdc,
            token_program: TOKEN_PROGRAM,
        }
        .to_account_metas(None),
    );
    assert!(h.send(&[ix], &[&thief]).is_err());
    // Can't burn another LP's shares.
    let auth_lp = get_associated_token_address(&mk.auth.pubkey(), &mk.lp);
    assert!(h.withdraw_with(&mk, &thief, auth_lp, vault, 1 * USD).is_err());
    // Can't liquidate a healthy position.
    expect_err(h.liquidate(&mk, &thief, &t.pubkey()), MakerError::NotLiquidatable);
    // Can't re-run setup after deploy.
    assert!(h.init_config(&thief).is_err());
    let mut fresh = H::boot();
    let stranger = fresh.user(0);
    expect_err(fresh.init_config(&stranger), MakerError::NotAdmin);
    h.assert_books_balance(&mk);
}

#[test]
fn markets_are_isolated_and_cannot_be_squatted() {
    let mut h = H::new();
    let a = h.new_market(default_params(), 10_000 * USD);
    let b = h.new_market(default_params(), 5_000 * USD);
    let t = h.user(1_000 * USD);
    let b_before = h.market_state(&b);
    h.open(&a, &t, LONG_, 100 * USD, 3 * X1).unwrap();
    h.hold(&a, P0 * 2);
    h.close(&a, &t).unwrap();
    let b_after = h.market_state(&b);
    assert_eq!(b_before.lp_liquidity, b_after.lp_liquidity);
    assert_eq!(h.bal(b.vault), 5_000 * USD, "another market's pool is untouched");

    // Can't point market A at market B's vault or feed.
    let u = h.user(1_000 * USD);
    let b_feed = b.feed;
    assert!(h.open_full(&a, &u, &u, LONG_, 100 * USD, 2 * X1, 0, b_feed).is_err());
    h.open(&a, &u, LONG_, 100 * USD, 2 * X1).unwrap();
    let b_vault = b.vault;
    let u2 = u.insecure_clone();
    assert!(h.close_full(&a, &u, &u2, b_vault).is_err());

    // Someone else launching a market for the same token gets their OWN market and pool; they can't
    // take the project's.
    let squatter = h.user(1_000 * USD);
    let sq = h.new_market_for(a.base, squatter, default_params(), 100 * USD, false);
    assert_ne!(sq.market, a.market);
    assert_eq!(h.market_state(&a).authority, a.auth.pubkey());
    h.assert_books_balance(&a);
    h.assert_books_balance(&b);
}

#[test]
fn no_double_settlement() {
    let mut h = H::new();
    let mk = h.new_market(default_params(), 10_000 * USD);
    let t = h.user(1_000 * USD);
    h.open(&mk, &t, LONG_, 100 * USD, 2 * X1).unwrap();
    assert!(h.open(&mk, &t, LONG_, 100 * USD, 2 * X1).is_err(), "one position per wallet per market");
    h.close(&mk, &t).unwrap();
    let after = h.bal(h.usdc_of(&t.pubkey()));
    assert!(h.close(&mk, &t).is_err());
    let liq = h.user(0);
    assert!(h.liquidate(&mk, &liq, &t.pubkey()).is_err());
    assert_eq!(h.bal(h.usdc_of(&t.pubkey())), after);
    h.assert_books_balance(&mk);
}

#[test]
fn emergency_exit_when_the_price_feed_stops() {
    let mut h = H::new();
    let mk = h.new_market(default_params(), 10_000 * USD);
    let winner = h.user(1_000 * USD);
    let loser = h.user(1_000 * USD);
    h.open(&mk, &winner, LONG_, 100 * USD, 3 * X1).unwrap();
    h.open(&mk, &loser, SHORT_, 100 * USD, 3 * X1).unwrap();
    h.hold(&mk, P0 * 11 / 10); // last prices: +10 %
    let stopped_at = h.now();
    let anyone = h.user(0);

    // While the feed is live, the emergency exit is closed.
    h.advance(100);
    expect_err(h.emergency(&mk, &anyone, &winner.pubkey()), MakerError::PriceNotStale);
    // The feed stops for over an hour: anyone can get every trader out.
    h.advance(3_600);
    let elapsed = h.now() - stopped_at + 2 + EMA_HOLD;
    let w0 = h.bal(h.usdc_of(&winner.pubkey()));
    let l0 = h.bal(h.usdc_of(&loser.pubkey()));
    h.emergency(&mk, &anyone, &winner.pubkey()).unwrap();
    h.emergency(&mk, &anyone, &loser.pubkey()).unwrap();
    let b = borrow(300 * USD, 1, elapsed);
    // The winner's open profit covered their borrow fee: exactly their collateral back, no profit.
    assert_eq!(h.bal(h.usdc_of(&winner.pubkey())) - w0, 100 * USD, "collateral back; profit not paid without a live price");
    assert_eq!(h.bal(h.usdc_of(&loser.pubkey())) - l0, 100 * USD - 30 * USD - b, "loss at the last price");
    // …and then LPs can leave without any price at all.
    let auth = mk.auth.insecure_clone();
    let shares = h.lp_bal(&mk, &auth.pubkey());
    h.withdraw(&mk, &auth, shares).unwrap();
    let m = h.market_state(&mk);
    assert_eq!(h.bal(mk.vault), m.protocol_fees);
    h.assert_books_balance(&mk);
}

#[test]
fn gasless_trader_needs_no_sol() {
    let mut h = H::new();
    let mk = h.new_market(default_params(), 10_000 * USD);
    let sponsor = h.user(0);
    let trader = h.user_with(500 * USD, false);
    assert_eq!(h.sol(trader.pubkey()), 0);
    let feed = mk.feed;
    h.open_full(&mk, &trader, &sponsor, LONG_, 100 * USD, 2 * X1, 0, feed).unwrap();
    assert_eq!(h.position_state(&mk, &trader.pubkey()).unwrap().rent_payer, sponsor.pubkey());
    let sponsor_mid = h.sol(sponsor.pubkey());
    let vault = mk.vault;
    h.close_full(&mk, &trader, &sponsor, vault).unwrap();
    assert_eq!(h.sol(trader.pubkey()), 0, "trader never needed SOL");
    assert!(h.sol(sponsor.pubkey()) > sponsor_mid, "sponsor got the position rent back");
    h.assert_books_balance(&mk);
}

#[test]
fn second_lp_is_priced_fairly() {
    let mut h = H::new();
    let mk = h.new_market(default_params(), 10_000 * USD);
    let t = h.user(1_000 * USD);
    h.open(&mk, &t, LONG_, 200 * USD, 5 * X1).unwrap();
    h.hold(&mk, P0 * 11 / 10); // trader up ~$100 → pool worth ~$100 less
    let lp2 = h.user(2_000 * USD);
    h.deposit(&mk, &lp2, 1_000 * USD).unwrap();
    let shares = h.lp_bal(&mk, &lp2.pubkey());
    assert!(shares > 1_000 * USD, "pool is down, so a dollar buys more than one share");
    h.close(&mk, &t).unwrap();
    // After the trader is paid, LP2's shares are still worth what they put in (± rounding, + fees).
    let m = h.market_state(&mk);
    let supply = h.lp_bal(&mk, &mk.auth.pubkey()) + shares;
    let value = (shares as u128 * m.lp_liquidity as u128 / supply as u128) as u64;
    assert!(value >= 1_000 * USD - 1 && value < 1_000 * USD + USD, "LP2 value {value}");
    h.assert_books_balance(&mk);
}

#[test]
fn liquidation_settles_at_the_live_price_once_both_agree() {
    let mut h = H::new();
    let mk = h.new_market(default_params(), 10_000 * USD);
    let t = h.user(1_000 * USD);
    h.open(&mk, &t, LONG_, 200 * USD, 5 * X1).unwrap(); // $1,000 notional, maintenance $100 (−10 %)
    h.hold(&mk, P0 * 89 / 100); // −11 % held: both prices are past maintenance
    h.advance(2);
    h.push(&mk, P0 * 87 / 100).unwrap(); // live −13 %, average ≈ −11 %
    let liq = h.user(0);
    h.liquidate(&mk, &liq, &t.pubkey()).unwrap();
    let elapsed = 2 + EMA_HOLD + 2;
    let equity = 200 * USD - 130 * USD - borrow(1_000 * USD, 1, elapsed); // live, not the softer average
    assert_eq!(h.bal(h.usdc_of(&liq.pubkey())), 10 * USD);
    assert_eq!(h.bal(h.usdc_of(&t.pubkey())), 1_000 * USD - 200 * USD - 1_000_000 + equity - 10 * USD);
    h.assert_books_balance(&mk);
}

// =====================================================================================
// Trading agents: an agent's key trades for a wallet inside limits the program enforces.
// =====================================================================================

fn agent_pda(owner: &Pubkey, agent: &Pubkey) -> Pubkey {
    pda(&[b"agent", owner.as_ref(), agent.as_ref()])
}

fn agent_params(per_trade: u64, per_day: u64, lev: u32) -> AgentParams {
    AgentParams { max_collateral_per_trade: per_trade, max_collateral_per_day: per_day, max_leverage_bps: lev, expires_at: 0, markets: [Pubkey::default(); 4] }
}

impl H {
    /// SPL Token `Approve`: the owner lets `delegate` spend up to `amount` from their USDC account.
    fn spl_approve_ix(&self, owner: &Pubkey, delegate: Pubkey, amount: u64) -> Instruction {
        let mut data = vec![4u8];
        data.extend_from_slice(&amount.to_le_bytes());
        Instruction {
            program_id: TOKEN_PROGRAM,
            accounts: vec![AccountMeta::new(self.usdc_of(owner), false), AccountMeta::new_readonly(delegate, false), AccountMeta::new_readonly(*owner, true)],
            data,
        }
    }

    /// SPL Token `Revoke`: clears the USDC account's approved spender.
    fn spl_revoke_ix(&self, owner: &Pubkey) -> Instruction {
        Instruction { program_id: TOKEN_PROGRAM, accounts: vec![AccountMeta::new(self.usdc_of(owner), false), AccountMeta::new_readonly(*owner, true)], data: vec![5u8] }
    }

    fn grant_ix(&self, owner: &Pubkey, payer: &Pubkey, agent: &Pubkey, params: AgentParams) -> Instruction {
        Instruction::new_with_bytes(
            pid(),
            &arqen_maker::instruction::GrantAgent { params }.data(),
            arqen_maker::accounts::GrantAgent { owner: *owner, payer: *payer, agent: *agent, grant: agent_pda(owner, agent), system_program: system_program::ID }
                .to_account_metas(None),
        )
    }

    /// What the app sends: approve a USDC budget to the permission account + create/update it.
    fn grant(&mut self, owner: &Keypair, payer: &Keypair, agent: &Pubkey, params: AgentParams, budget: u64) -> Result<(), String> {
        let o = owner.pubkey();
        let ixs = [self.spl_approve_ix(&o, agent_pda(&o, agent), budget), self.grant_ix(&o, &payer.pubkey(), agent, params)];
        self.send(&ixs, &[payer, owner])
    }

    fn revoke_agent(&mut self, owner: &Keypair, agent: &Pubkey, rent_receiver: Pubkey) -> Result<(), String> {
        let o = owner.pubkey();
        let ix = Instruction::new_with_bytes(
            pid(),
            &arqen_maker::instruction::RevokeAgent {}.data(),
            arqen_maker::accounts::RevokeAgent { owner: o, grant: agent_pda(&o, agent), rent_receiver }.to_account_metas(None),
        );
        let ixs = [self.spl_revoke_ix(&o), ix];
        self.send(&ixs, &[owner])
    }

    fn set_agent_paused(&mut self, who: &Keypair, fee_payer: &Keypair, owner: &Pubkey, agent: &Pubkey, paused: bool) -> Result<(), String> {
        let ix = Instruction::new_with_bytes(
            pid(),
            &arqen_maker::instruction::SetAgentPaused { paused }.data(),
            arqen_maker::accounts::SetAgentPaused { authority: who.pubkey(), grant: agent_pda(owner, agent) }.to_account_metas(None),
        );
        self.send(&[ix], &[fee_payer, who])
    }

    #[allow(clippy::too_many_arguments)]
    fn open_as_agent_full(&mut self, mk: &Mk, agent: &Keypair, payer: &Keypair, owner: &Pubkey, grant: Pubkey, owner_token: Pubkey, vault: Pubkey, side: u8, collateral: u64, lev: u32) -> Result<(), String> {
        let ix = Instruction::new_with_bytes(
            pid(),
            &arqen_maker::instruction::OpenPositionAsAgent { side, collateral, leverage_bps: lev, acceptable_price: 0 }.data(),
            arqen_maker::accounts::OpenPositionAsAgent {
                agent: agent.pubkey(),
                payer: payer.pubkey(),
                owner: *owner,
                grant,
                config: self.config,
                market: mk.market,
                feed: mk.feed,
                position: pda(&[b"position", mk.market.as_ref(), owner.as_ref()]),
                owner_token,
                vault,
                collateral_mint: self.usdc,
                token_program: TOKEN_PROGRAM,
                system_program: system_program::ID,
            }
            .to_account_metas(None),
        );
        self.send(&[ix], &[payer, agent])
    }

    fn open_as_agent(&mut self, mk: &Mk, agent: &Keypair, payer: &Keypair, owner: &Pubkey, side: u8, collateral: u64, lev: u32) -> Result<(), String> {
        let (grant, owner_token, vault) = (agent_pda(owner, &agent.pubkey()), self.usdc_of(owner), mk.vault);
        self.open_as_agent_full(mk, agent, payer, owner, grant, owner_token, vault, side, collateral, lev)
    }

    fn close_as_agent_full(&mut self, mk: &Mk, agent: &Keypair, fee_payer: &Keypair, owner: &Pubkey, grant: Pubkey, owner_token: Pubkey) -> Result<(), String> {
        let rent_receiver = self.position_state(mk, owner).map(|p| p.rent_payer).unwrap_or(*owner);
        let ix = Instruction::new_with_bytes(
            pid(),
            &arqen_maker::instruction::ClosePositionAsAgent {}.data(),
            arqen_maker::accounts::ClosePositionAsAgent {
                agent: agent.pubkey(),
                owner: *owner,
                grant,
                config: self.config,
                market: mk.market,
                feed: mk.feed,
                position: pda(&[b"position", mk.market.as_ref(), owner.as_ref()]),
                rent_receiver,
                owner_token,
                vault: mk.vault,
                collateral_mint: self.usdc,
                token_program: TOKEN_PROGRAM,
            }
            .to_account_metas(None),
        );
        self.send(&[ix], &[fee_payer, agent])
    }

    fn close_as_agent(&mut self, mk: &Mk, agent: &Keypair, fee_payer: &Keypair, owner: &Pubkey) -> Result<(), String> {
        let (grant, owner_token) = (agent_pda(owner, &agent.pubkey()), self.usdc_of(owner));
        self.close_as_agent_full(mk, agent, fee_payer, owner, grant, owner_token)
    }

    fn grant_state(&self, owner: &Pubkey, agent: &Pubkey) -> Option<AgentGrant> {
        let a = self.svm.get_account(&agent_pda(owner, agent))?;
        if a.data.is_empty() {
            return None;
        }
        AgentGrant::try_deserialize(&mut a.data.as_slice()).ok()
    }

    /// The token account's approved spender and how much it may still spend.
    fn delegate_of(&self, token: Pubkey) -> Option<(Pubkey, u64)> {
        let d = self.svm.get_account(&token)?.data;
        if d[72..76] != [1, 0, 0, 0] {
            return None;
        }
        Some((Pubkey::new_from_array(d[76..108].try_into().unwrap()), u64::from_le_bytes(d[121..129].try_into().unwrap())))
    }
}

#[test]
fn agent_trades_for_its_owner_and_only_the_owner_is_paid() {
    let mut h = H::new();
    let mk = h.new_market(default_params(), 10_000 * USD);
    let owner = h.user_with(1_000 * USD, false); // no SOL: Arqen's sponsor pays every fee
    let agent = Keypair::new(); // no SOL, no USDC: the agent only signs
    let sponsor = h.user(0);
    let (o, a) = (owner.pubkey(), agent.pubkey());
    let grant = agent_pda(&o, &a);

    h.grant(&owner, &sponsor, &a, agent_params(200 * USD, 500 * USD, 3 * X1), 300 * USD).unwrap();
    let g = h.grant_state(&o, &a).unwrap();
    assert_eq!((g.owner, g.agent, g.rent_payer, g.paused, g.spent_in_window), (o, a, sponsor.pubkey(), false, 0));
    assert_eq!(h.delegate_of(h.usdc_of(&o)), Some((grant, 300 * USD)), "the budget is approved to the permission account, not the agent");

    let fee = 300_000; // 0.1 % of $300
    h.open_as_agent(&mk, &agent, &sponsor, &o, LONG_, 100 * USD, 3 * X1).unwrap();
    assert_eq!(h.bal(h.usdc_of(&o)), 1_000 * USD - 100 * USD - fee);
    let p = h.position_state(&mk, &o).expect("the owner's own position");
    assert_eq!((p.owner, p.collateral, p.notional, p.rent_payer), (o, 100 * USD, 300 * USD, sponsor.pubkey()));
    assert_eq!(h.grant_state(&o, &a).unwrap().spent_in_window, 100 * USD);
    assert_eq!(h.delegate_of(h.usdc_of(&o)), Some((grant, 300 * USD - 100 * USD - fee)), "the approved budget shrinks by what was spent");
    h.assert_books_balance(&mk);

    // +10 %, held for two minutes; the agent closes and the owner is paid.
    h.hold(&mk, P0 * 11 / 10);
    let elapsed = 2 + EMA_HOLD;
    let sponsor_sol = h.sol(sponsor.pubkey());
    h.close_as_agent(&mk, &agent, &sponsor, &o).unwrap();
    let pnl = 30 * USD - borrow(300 * USD, 1, elapsed);
    assert_eq!(h.bal(h.usdc_of(&o)), 1_000 * USD - 100 * USD - fee + 100 * USD + pnl - fee, "payout lands in the owner's account");
    assert!(h.svm.get_account(&h.usdc_of(&a)).is_none(), "the agent never holds USDC");
    assert!(h.position_state(&mk, &o).is_none());
    assert!(h.sol(sponsor.pubkey()) > sponsor_sol, "the position's rent went back to the sponsor");
    h.assert_books_balance(&mk);

    // An agent's position is the owner's position: the owner can always close it directly.
    h.open_as_agent(&mk, &agent, &sponsor, &o, SHORT_, 50 * USD, 2 * X1).unwrap();
    let before = h.bal(h.usdc_of(&o));
    let vault = mk.vault;
    h.close_full(&mk, &owner, &sponsor, vault).unwrap();
    assert!(h.bal(h.usdc_of(&o)) > before);
    assert!(h.position_state(&mk, &o).is_none());
    h.assert_books_balance(&mk);
}

#[test]
fn agent_limits_are_enforced_by_the_program() {
    let mut h = H::new();
    let mk = h.new_market(default_params(), 10_000 * USD);
    let other = h.new_market(default_params(), 10_000 * USD);
    let owner = h.user(1_000 * USD);
    let agent = Keypair::new();
    let sponsor = h.user(0);
    let (o, a) = (owner.pubkey(), agent.pubkey());

    // Unsafe or meaningless permissions are refused.
    for f in [
        |p: &mut AgentParams| p.max_leverage_bps = 60_000,
        |p: &mut AgentParams| p.max_leverage_bps = 9_999,
        |p: &mut AgentParams| p.max_collateral_per_trade = 999_999,
        |p: &mut AgentParams| p.max_collateral_per_day = 99 * USD,
        |p: &mut AgentParams| p.expires_at = T0 - 1,
    ] {
        let mut bad = agent_params(100 * USD, 150 * USD, 2 * X1);
        f(&mut bad);
        expect_err(h.grant(&owner, &sponsor, &a, bad, USD), MakerError::BadParams);
    }
    expect_err(h.grant(&owner, &sponsor, &o, agent_params(100 * USD, 150 * USD, 2 * X1), USD), MakerError::BadParams);

    let mut params = agent_params(100 * USD, 150 * USD, 2 * X1);
    params.markets[1] = mk.market;
    h.grant(&owner, &sponsor, &a, params, 1_000 * USD).unwrap();

    expect_err(h.open_as_agent(&mk, &agent, &sponsor, &o, LONG_, 100 * USD + 1, X1), MakerError::AgentTradeLimit);
    expect_err(h.open_as_agent(&mk, &agent, &sponsor, &o, LONG_, 50 * USD, 2 * X1 + 1), MakerError::AgentLeverageLimit);
    expect_err(h.open_as_agent(&other, &agent, &sponsor, &o, LONG_, 50 * USD, X1), MakerError::AgentMarketNotAllowed);

    // Every ordinary market rule still applies on top of the agent's.
    let auth = mk.auth.insecure_clone();
    h.set_paused(&mk, &auth, true).unwrap();
    expect_err(h.open_as_agent(&mk, &agent, &sponsor, &o, LONG_, 50 * USD, X1), MakerError::MarketPaused);
    h.set_paused(&mk, &auth, false).unwrap();
    let keeper = h.keeper.insecure_clone();
    h.set_risk(&mk, &keeper, 15_000, 0).unwrap();
    expect_err(h.open_as_agent(&mk, &agent, &sponsor, &o, LONG_, 50 * USD, 2 * X1), MakerError::LeverageTooHigh);
    h.set_risk(&mk, &keeper, 0, 0).unwrap();
    assert_eq!(h.grant_state(&o, &a).unwrap().spent_in_window, 0, "refused trades spend nothing");

    // Daily limit: $100 + $50 fits; the next dollar waits for the 24-hour window to restart.
    h.open_as_agent(&mk, &agent, &sponsor, &o, LONG_, 100 * USD, 2 * X1).unwrap();
    h.close_as_agent(&mk, &agent, &sponsor, &o).unwrap();
    h.open_as_agent(&mk, &agent, &sponsor, &o, SHORT_, 50 * USD, X1).unwrap();
    h.close_as_agent(&mk, &agent, &sponsor, &o).unwrap();
    expect_err(h.open_as_agent(&mk, &agent, &sponsor, &o, LONG_, USD, X1), MakerError::AgentDailyLimit);
    h.advance(86_400 - 200);
    h.hold(&mk, P0); // 23 h 58 min after the window began: still the same day
    expect_err(h.open_as_agent(&mk, &agent, &sponsor, &o, LONG_, USD, X1), MakerError::AgentDailyLimit);
    h.advance(100);
    h.push(&mk, P0).unwrap();
    h.open_as_agent(&mk, &agent, &sponsor, &o, LONG_, 100 * USD, 2 * X1).unwrap();
    let g = h.grant_state(&o, &a).unwrap();
    assert_eq!((g.spent_in_window, g.window_start), (100 * USD, h.now()), "a new window started with this trade");
    h.close_as_agent(&mk, &agent, &sponsor, &o).unwrap();

    // Changing the limits keeps the day's spending (no reset by re-granting).
    let mut tighter = params;
    tighter.max_collateral_per_day = 120 * USD;
    tighter.expires_at = h.now() + 3_600;
    h.grant(&owner, &sponsor, &a, tighter, 1_000 * USD).unwrap();
    expect_err(h.open_as_agent(&mk, &agent, &sponsor, &o, LONG_, 21 * USD, X1), MakerError::AgentDailyLimit);

    // Expiry.
    h.advance(3_600);
    h.push(&mk, P0).unwrap();
    expect_err(h.open_as_agent(&mk, &agent, &sponsor, &o, LONG_, 10 * USD, X1), MakerError::AgentExpired);

    // The approved budget is a hard cap too: the token program refuses past it.
    let mut fresh = params;
    fresh.expires_at = 0;
    fresh.max_collateral_per_day = 10_000 * USD;
    h.grant(&owner, &sponsor, &a, fresh, 20 * USD).unwrap();
    let r = h.open_as_agent(&mk, &agent, &sponsor, &o, LONG_, 50 * USD, X1);
    assert!(r.expect_err("over the approved budget").contains("insufficient funds"));
    h.assert_books_balance(&mk);
}

#[test]
fn agent_can_pause_itself_only_the_owner_resumes_and_closing_always_works() {
    let mut h = H::new();
    let mk = h.new_market(default_params(), 10_000 * USD);
    let owner = h.user(1_000 * USD);
    let agent = Keypair::new();
    let sponsor = h.user(0);
    let stranger = h.user(0);
    let (o, a) = (owner.pubkey(), agent.pubkey());
    h.grant(&owner, &sponsor, &a, agent_params(100 * USD, 1_000 * USD, 3 * X1), 1_000 * USD).unwrap();
    h.open_as_agent(&mk, &agent, &sponsor, &o, LONG_, 100 * USD, 2 * X1).unwrap();

    h.set_agent_paused(&agent, &sponsor, &o, &a, true).unwrap();
    assert!(h.grant_state(&o, &a).unwrap().paused);
    h.close_as_agent(&mk, &agent, &sponsor, &o).unwrap(); // closing works while paused
    expect_err(h.open_as_agent(&mk, &agent, &sponsor, &o, LONG_, 10 * USD, X1), MakerError::AgentPaused);

    expect_err(h.set_agent_paused(&agent, &sponsor, &o, &a, false), MakerError::OnlyOwnerResumesAgent);
    expect_err(h.set_agent_paused(&stranger, &stranger, &o, &a, true), MakerError::NotOwnerOrAgent);
    h.set_agent_paused(&owner, &owner, &o, &a, false).unwrap();
    h.open_as_agent(&mk, &agent, &sponsor, &o, LONG_, 10 * USD, X1).unwrap();

    // The owner can pause too; and once the permission expires, the agent can still close.
    h.set_agent_paused(&owner, &owner, &o, &a, true).unwrap();
    let mut short_lived = agent_params(100 * USD, 1_000 * USD, 3 * X1);
    short_lived.expires_at = h.now() + 60;
    h.grant(&owner, &sponsor, &a, short_lived, 1_000 * USD).unwrap();
    assert!(h.grant_state(&o, &a).unwrap().paused, "changing limits doesn't resume a paused agent");
    h.advance(61);
    h.push(&mk, P0).unwrap();
    let before = h.bal(h.usdc_of(&o));
    h.close_as_agent(&mk, &agent, &sponsor, &o).unwrap();
    assert!(h.bal(h.usdc_of(&o)) > before);
    h.assert_books_balance(&mk);
}

#[test]
fn revoking_ends_the_permission_and_the_approval() {
    let mut h = H::new();
    let mk = h.new_market(default_params(), 10_000 * USD);
    let owner = h.user(1_000 * USD);
    let agent = Keypair::new();
    let sponsor = h.user(0);
    let stranger = h.user(0);
    let (o, a) = (owner.pubkey(), agent.pubkey());
    h.grant(&owner, &sponsor, &a, agent_params(100 * USD, 1_000 * USD, 3 * X1), 500 * USD).unwrap();

    expect_err_any(h.revoke_agent(&stranger, &a, sponsor.pubkey()));
    expect_err_any(h.revoke_agent(&owner, &a, owner.pubkey())); // rent goes back to whoever paid it
    let sponsor_sol = h.sol(sponsor.pubkey());
    let rent = h.svm.get_account(&agent_pda(&o, &a)).unwrap().lamports;
    h.revoke_agent(&owner, &a, sponsor.pubkey()).unwrap();
    assert!(h.grant_state(&o, &a).is_none(), "the permission is gone");
    assert_eq!(h.sol(sponsor.pubkey()), sponsor_sol + rent);
    assert_eq!(h.delegate_of(h.usdc_of(&o)), None, "the token approval is revoked too");
    expect_err_any(h.open_as_agent(&mk, &agent, &sponsor, &o, LONG_, 10 * USD, X1));

    // The owner's own trading is untouched, and they can grant again later.
    h.open(&mk, &owner, LONG_, 10 * USD, X1).unwrap();
    h.close(&mk, &owner).unwrap();
    h.grant(&owner, &owner, &a, agent_params(100 * USD, 1_000 * USD, 3 * X1), 500 * USD).unwrap();
    h.open_as_agent(&mk, &agent, &sponsor, &o, LONG_, 10 * USD, X1).unwrap();
    assert_eq!(h.grant_state(&o, &a).unwrap().rent_payer, o);
    h.assert_books_balance(&mk);
}

#[test]
fn other_keys_and_accounts_are_refused() {
    let mut h = H::new();
    let mk = h.new_market(default_params(), 10_000 * USD);
    let alice = h.user(1_000 * USD);
    let bob = h.user(1_000 * USD);
    let (agent_a, agent_b, thief) = (Keypair::new(), Keypair::new(), Keypair::new());
    let sponsor = h.user(0);
    let (al, bo) = (alice.pubkey(), bob.pubkey());
    let p = agent_params(100 * USD, 1_000 * USD, 3 * X1);
    h.grant(&alice, &sponsor, &agent_a.pubkey(), p, 1_000 * USD).unwrap();
    h.grant(&bob, &sponsor, &agent_b.pubkey(), p, 1_000 * USD).unwrap();
    let (grant_a, grant_b) = (agent_pda(&al, &agent_a.pubkey()), agent_pda(&bo, &agent_b.pubkey()));
    let (alice_usdc, bob_usdc) = (h.usdc_of(&al), h.usdc_of(&bo));
    let thief_usdc = h.usdc_of(&thief.pubkey());
    let usdc = h.usdc;
    h.token_acc(thief_usdc, usdc, thief.pubkey(), 0);
    let agent_a_usdc = h.usdc_of(&agent_a.pubkey());
    h.token_acc(agent_a_usdc, usdc, agent_a.pubkey(), 0);
    let vault = mk.vault;

    // A key without a permission can't use someone else's.
    expect_err_any(h.open_as_agent_full(&mk, &thief, &sponsor, &al, grant_a, alice_usdc, vault, LONG_, 10 * USD, X1));
    // Alice's agent can't trade for Bob, with or without pointing at Bob's permission.
    expect_err_any(h.open_as_agent(&mk, &agent_a, &sponsor, &bo, LONG_, 10 * USD, X1));
    expect_err_any(h.open_as_agent_full(&mk, &agent_a, &sponsor, &bo, grant_b, bob_usdc, vault, LONG_, 10 * USD, X1));
    // ... nor pull from an account that isn't Alice's, nor send her money anywhere but the pool.
    expect_err_any(h.open_as_agent_full(&mk, &agent_a, &sponsor, &al, grant_a, bob_usdc, vault, LONG_, 10 * USD, X1));
    expect_err_any(h.open_as_agent_full(&mk, &agent_a, &sponsor, &al, grant_a, alice_usdc, agent_a_usdc, LONG_, 10 * USD, X1));
    assert_eq!((h.bal(alice_usdc), h.bal(bob_usdc), h.bal(agent_a_usdc)), (1_000 * USD, 1_000 * USD, 0));

    // A payout can only go to the owner's own account, and only the owner's agent can close.
    h.open_as_agent(&mk, &agent_a, &sponsor, &al, LONG_, 100 * USD, X1).unwrap();
    expect_err_any(h.close_as_agent_full(&mk, &agent_a, &sponsor, &al, grant_a, agent_a_usdc));
    expect_err_any(h.close_as_agent_full(&mk, &thief, &sponsor, &al, grant_a, thief_usdc));
    expect_err_any(h.close_as_agent_full(&mk, &agent_b, &sponsor, &al, grant_b, alice_usdc));
    let before = h.bal(alice_usdc);
    h.close_as_agent(&mk, &agent_a, &sponsor, &al).unwrap();
    assert!(h.bal(alice_usdc) > before);
    assert_eq!((h.bal(agent_a_usdc), h.bal(thief_usdc)), (0, 0));
    h.assert_books_balance(&mk);
}

#[track_caller]
fn expect_err_any(r: Result<(), String>) {
    r.expect_err("transaction should have been refused");
}
