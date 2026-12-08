# Arqen Maker: risk model

What can go wrong, what stops it, and the test that proves it. Every rule below is enforced by the
on-chain program; the app and keeper repeat the same checks only to explain a refusal in plain
words before anyone signs.

## Who can do what

| Role | Can | Cannot |
|---|---|---|
| **Admin** (must be the program's upgrade authority to initialize) | set keeper, hand over admin, withdraw **protocol fees only**, pause any market | touch LP money, trader collateral, or another market's vault |
| **Keeper** | post prices (median of ≥2 agreeing venues), create feeds, **tighten** a market's leverage / OI limits, pause | loosen limits beyond the project's settings, move funds |
| **Project** (market authority) | launch its market, seed and withdraw its LP share, pause / resume **new** positions | block closes, liquidations or LP withdrawals; touch other markets |
| **Trader** | open one position per market, close any time (even while paused) | take more than the reserved max payout |
| **Anyone** | liquidate an under-margined position (1% reward), run the emergency exit after 1 h of feed silence | liquidate on a single wick, profit from an emergency exit |
| **Sponsor** | pay fees + rent for users, get rent back on close | sign for users, move user funds |

## Acceptance table

| Rule | Enforced by | Test |
|---|---|---|
| Books always balance: vault = LP liquidity + collateral held + protocol fees | every instruction | `long_wins_short_loses_and_books_balance` (asserted after every step in all e2e tests) |
| Max payout reserved at open; pool can never owe more than it holds | `open_position` reserve from free liquidity | `profit_is_capped_and_pool_stays_solvent`, unit `caps_hold_both_ways` |
| Leverage, position size and OI caps | `open_position` | `leverage_size_and_capacity_limits` |
| Net one-sidedness ≤ 50% of the OI cap; crowded side pays more (locked at open) | skew check + `locked_borrow_rate` | `pool_never_gets_too_one_sided_and_crowd_pays_more`, unit `crowded_side_pays_more` |
| Price must be fresh (≤30 s), confident (≤2%), from ≥2 venues, within 15% of its average to open | `update_price`, `check_price` | `oracle_must_be_fresh_confident_and_multi_venue` |
| A spike can't open cheap or cash out fake profit: entry at worse of live/average, gap × leverage ≤ 10% of collateral, close profit at lower of live/average | `entry_price`, `check_entry_gap`, `close_pnl` | `spikes_cannot_open_cheap_or_cash_out_fake_profit`, unit `close_pays_profit_on_the_lower_price`, `entry_gap_scales_leverage_down` |
| A wick alone cannot liquidate; a held move does | `liquidation_pnl` needs live **and** average under maintenance | `a_wick_cannot_liquidate_but_a_real_move_does`, unit `a_wick_alone_cannot_liquidate` |
| Liquidation settles at the live price (no two-wallet hedge farming the average) | `liquidation_pnl` | `liquidation_settles_at_the_live_price_once_both_agree` |
| Owner can't block their own liquidation (closing their token account) | owner token account created if missing | `a_wick_cannot_liquidate_but_a_real_move_does` |
| Pause blocks new positions only | `set_paused` checked in `open_position` only | `paused_market_still_lets_everyone_out` |
| Feed dies → anyone returns collateral, never profit | `emergency_close` after 3,600 s silence | `emergency_exit_when_the_price_feed_stops`, unit `emergency_never_pays_profit` |
| Nobody moves money that isn't theirs (wrong signer, wrong vault, wrong mint, other market's accounts) | account constraints + PDA seeds | `nobody_can_take_money_that_isnt_theirs` |
| Markets isolated; a token's market can't be squatted | PDA `["market", token, project]`, per-market vault + LP mint | `markets_are_isolated_and_cannot_be_squatted` |
| No double settlement | position account closed on settle | `no_double_settlement` |
| Late LPs can't dilute or be diluted: deposit at max(live, average) NAV, withdraw at min, only from free liquidity | `shares_for_deposit`, `amount_for_shares` | `second_lp_is_priced_fairly`, unit `shares_round_trip` |
| Zero-SOL users can trade; sponsor gets rent back | `rent_payer` stored on position | `gasless_trader_needs_no_sol` |
| Only the deployer can initialize config | upgrade-authority check | `nobody_can_take_money_that_isnt_theirs` |

Run: `anchor build && cargo test -p arqen-maker` (10 unit + 16 end-to-end on the real program
binary). The TypeScript mirror of the math has its own tests (`npx tsx --test src/math.test.ts`).

## Trust assumptions

1. **The keeper key posts prices.** A stolen keeper key could post false prices. Bounds: the price
   must stay within 15% of its own 2-minute average to open, liquidation needs the average to agree,
   payouts are capped per position and reserved, entry gap × leverage is capped, and any of the
   admin, the keeper or the project can pause new positions. Plan: multiple independent keepers
   and an on-chain venue cross-check.
2. **The admin key** can only change the keeper, hand over admin, withdraw protocol fees and pause.
   It cannot reach LP or trader funds. The program is upgradeable; the upgrade authority should be a
   multisig before significant TVL.
3. **The sponsor** only pays fees and rent. A sponsor outage stops gasless transactions; anyone
   holding SOL can still call the program directly with the SDK.

## Known limitations

- Pool NAV clamps aggregate trader PnL to [−collateral held, reserved], not per position. Close
  enough for LP pricing; exact per-position caps are applied at settlement.
- Hourly borrow fees count toward NAV only when a position settles.
- One position per trader per market (add to a position by closing and reopening).
- The price is only as good as the venues: a token that trades on a single DEX can't get a feed.
- Devnet first. Mainnet with real USDC after the devnet run, with conservative presets and small
  pool sizes.
