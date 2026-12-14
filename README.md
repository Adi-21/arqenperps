# Arqen Agents

**AI trading agents you talk to. They trade Arqen perps on Solana from a wallet only you control.**

Tell Claude, ChatGPT, Cursor or any AI tool what you want ("long SOL on a 15-minute breakout, 3x, stop at 4 %,
take profit at 8 %, never lose more than $20 a day"). The AI turns it into exact rules, you read them in plain
English, test them on real Solana market history, practice with fake money on live prices, and only then let the
agent trade real money, inside limits **the Solana program enforces**, not our servers.

> **App:** https://perps.arqen.trade · Status: **Solana devnet** (BTC, ETH, SOL perps with test USDC for live trading;
> any Solana token on any DEX or launchpad for backtest and practice). Practice (paper money) and Live (on-chain) side by side.

## Any Solana token, any DEX or launchpad

- **Search any token** by name, symbol or address and see every pool it trades in: Raydium, Orca, Meteora,
  Pump.fun, PumpSwap, Raydium LaunchLab, Moonshot and more, grouped as launchpads and DEXes.
- **Market scanner:** "New on launchpads", "Trending" and "Movers", live.
- **Backtest without research:** pick a token and the agent reads the candles of its deepest pool. No pool
  hunting, no data setup.
- **Practice any token** on live prices from its own pools.
- **Strategy catalog for Solana:** Launch Momentum, Careful Launch, Established Movers, Quick Scalper, Trend
  Follower, Dip Buyer, SOL Breakout and BTC Trend (perps). Start one from the page in a few clicks (pick a strategy,
  pick a token, tune, backtest, practice, go live) or ask your AI.
- **Real money** runs on Arqen perps markets (SOL, BTC, ETH) inside the on-chain limits below.
- **Real-money token trading (beta):** each owner gets one agent wallet for Solana tokens. The agent only swaps
  between SOL and the token (best route across Solana DEXes and launchpads), buys only, no leverage, with small
  per-trade and per-day caps, and withdrawals go only to the owner's own wallet. The owner approves each strategy
  in the app and can stop it or withdraw at any time.

Market data: GeckoTerminal.

## Perps practice on Hyperliquid and Aster

- Any perp listed on **Hyperliquid** or **Aster** works as a market: write it as `HL:BTC` or `ASTER:ETH`. The app
  features the majors (BTC, ETH, SOL, HYPE, XRP, BNB, DOGE, SUI, AVAX, LINK) on both venues.
- Practice with test USDC on the venue's live prices (refreshed every 2 s), up to 5x, 0.05% fee each way,
  liquidation at 2% maintenance margin. Funding is not simulated yet.
- Backtests and the market read use the venue's own candles.
- Practice only: real money is refused on these markets.

## Analytics

An Analytics tab measures every closed trade, with practice and real money kept apart:
- Key numbers: P&L, win rate, profit factor, drawdown.
- Payoff (wins vs losses) and the spread of results.
- An exit simulator that replays the agent's own results 500 times over its next 50 trades.
- P&L by market and by hour, a strategy ladder, the trade tape and the agent log.
- A share card: download an image and post the numbers to X.
---

## Why it's safe to let an AI trade for you

The AI never holds your money and never gets a blank cheque.

| You sign once, on chain | What it means |
|---|---|
| **Agent key** | A separate key that can *only* open and close perps positions for you. It can't withdraw, transfer or change your limits. It holds no money. |
| **Per-trade limit** | Most collateral one trade can use. |
| **Daily limit** | Most collateral the agent can use in 24 hours. |
| **Max leverage** | The agent can't go above it, whatever the AI says. |
| **Markets** | Optionally restrict the agent to specific markets. |
| **Expiry** | The permission ends on its own. |
| **Budget** | Your USDC stays in *your* wallet until a trade; the agent can move at most this much, ever (a token allowance). |

- Every payout goes **only to your wallet**; the program checks it.
- The agent can **pause itself** but only you can resume. You can **revoke** at any time in one transaction,
  without us.
- Closing a position **always works**, even when the agent is paused or expired, so you're never stuck.
- If our servers were compromised, the worst case is still bounded by the limits you signed.

## No SOL needed: Arqen pays the gas

Owners and agents never need SOL. One Arqen wallet (the gas sponsor) pays network fees and the refundable account
rent for every approval, trade and exit, and only for transactions someone else already authorized: the owner's own
signature, or an agent trade the program checks against the owner's limits. The sponsor is never an owner or an agent,
so it can't move anyone's money.

- **Simulated first.** A bad signature, a broken limit or a failing trade is refused before sending: it costs nothing
  and you get a plain reason.
- **Spend guards.** Rolling SOL limits per hour and per day, a balance reserve, per-owner daily counts, and a kill switch.
- **Exits first.** Closing a position ignores the spend limits and the reserve, so a rush of new trades can never leave a
  position stuck. Turning an agent off is always allowed.

**Agent keys** are created per owner on the first live approval (practice needs none), stored only encrypted and bound
to that owner and that agent address: a key copied onto another account doesn't open. The encryption is pluggable
(`ts/src/agents/keys.ts`); production uses a managed key service so no master secret sits on a server.

## How it works

```
 you ──talk──▶ AI tool (Claude, ChatGPT, Cursor…)
                    │  MCP (your personal link)
                    ▼
            Arqen Agents service ─── rules in plain English ──▶ you approve
                    │
   backtest ◀───────┼──────▶ practice (fake money, live prices, real program maths)
 (real Solana       │
  market history)   ▼
            engine: same rule code ──▶ agent key ──▶ Arqen perps program (Solana)
                                                     enforces your limits on chain
```

1. **Rules, not vibes.** The AI writes a typed strategy (market, timeframe, entry signal, leverage, stop-loss,
   take-profit, trailing stop, max hold, daily loss limit, cooldown). A deterministic engine follows it exactly.
   There is no AI in the trading loop.
2. **Plain English first.** Every strategy is shown as short sentences with exact numbers before it's saved.
3. **Backtest on real history.** The same rule code replays real Solana market candles with the program's real
   fees, hourly borrow, profit cap and liquidation rules. Signals on bar close, fills on the next bar, no peeking.
4. **Practice.** Live on-chain prices, fake money, the program's own fill maths.
5. **Go live.** The AI can only *request* real money. You review the rules + limits in the Arqen app and sign them
   on chain. If the rules changed after the request, approval is refused.

## On devnet now

Program `EVaVKqS98gdJpt6hA1LeeLHZLdefiPJNnYa6Fj3LaomY`. A fresh owner with **0 SOL**, end to end
(`ts/scripts/devnet-agents-smoke.ts`):

| Step | Transaction |
|---|---|
| Test USDC (Arqen pays the gas) | [view](https://explorer.solana.com/tx/1YRMuayeTkk7tWjSWWKUjncJbHLHoYGX1s1C2qoLBvAHS8XcKksYgvhxKBYgds7tfBTHpsgvWeQC7y2y5D3cV5K?cluster=devnet) |
| Owner signs limits: $20/trade, $60/day, 3x, $200 budget, 7 days | [view](https://explorer.solana.com/tx/4Krtq2RBinjs7W5UB9cprZdVuw31gofbeQ2zGCHXVR32fK7oMwNqHd9xNabAtQwaSmtRDiSGVtMXndkb9ofVdeQ2?cluster=devnet) |
| Agent opens long SOL, $10 at 2x, collateral from the owner's wallet | [view](https://explorer.solana.com/tx/EbgGC5iXxiDPf2RrHVg2bYXfSygN2ZaMF1BwDpQ8y99SHvpXmhS3QoFQv6YeYevpGsCmqDHRdzTtroieyBWSpTP?cluster=devnet) |
| Agent closes; payout only to the owner | [view](https://explorer.solana.com/tx/4RhGh3wmHoRdGUfynPrFtWvbn7K1Axtgtu8qaoVXwFG8hQBgb7Wz5Sr2o2DJehGJb7tyNQxpigGLSR7TzJoYWKeZ?cluster=devnet) |
| A $30 trade → refused by the program ("Over the agent's per-trade limit") | — |
| Owner turns the agent off | [view](https://explorer.solana.com/tx/3e1AuYVZ5HRe1AZGG6NjvRiaHb8xwwuZwFy4r6dsZXYphno9BA8UKjLHi73YXqhZkfU3dfFQNWEjcpwBdYPQP5Jx?cluster=devnet) |
| The agent tries again → refused (no permission) | — |

## Connect your AI

Sign in with your Solana wallet (a signed message, no transaction, no email, **no KYC**), open **Connect AI**, and
create a personal link.

- **Claude**: Settings → Connectors → Add custom connector → paste the link.
- **Claude Code**: `claude mcp add --transport http arqen <your link>`
- **ChatGPT** (developer mode): add a connector with the link.
- **Cursor / others**: MCP server URL `https://<host>/mcp`, header `Authorization: Bearer <your key>`.

Tools: `get_overview`, `list_markets`, `list_presets`, `list_strategies`, `get_strategy`, `list_trades`,
`get_wallet`, `preview_strategy`, `test_strategy`, `create_strategy`, `update_strategy`, `start_paper_trading`,
`pause_strategy`, `end_strategy`, `request_live_trading`.

## The program

An Anchor program for oracle-priced perps with LP pools (`programs/arqen-maker`). On top of the usual market,
liquidity and trading instructions, agents add:

| Instruction | Signer | Does |
|---|---|---|
| `grant_agent` | owner | Creates/updates the agent's permission + limits (the app also sets the USDC allowance). |
| `open_position_as_agent` | agent | Opens for the owner inside every limit; collateral moves from the owner's own token account. |
| `close_position_as_agent` | agent | Closes; payout only to the owner. Works while paused or expired. |
| `set_agent_paused` | agent or owner | The agent can only pause; only the owner can resume. |
| `revoke_agent` | owner | Deletes the permission (and the app revokes the allowance). |

See [RISK.md](RISK.md) for the program's safety model and the tests behind each rule.

## Run it

```bash
cd ts && pnpm install
pnpm exec tsx --test src/*.test.ts src/agents/*.test.ts     # unit tests
npx tsx scripts/backtest.ts examples/sol-breakout-15m.json --days 7   # backtest on real history
```

Program tests: `cargo test -p arqen-maker`.

## Layout

```
programs/arqen-maker   Solana program (Anchor): markets, LP pools, trading, agent permissions
ts/src/sdk.ts          TypeScript SDK (instructions, accounts, PDAs)
ts/src/agents          agents service: sign-in, MCP tools, strategy rules, backtest, engine, gas sponsor, web page
ts/src/agents/venues.ts  Hyperliquid and Aster perps for practice: market lists, live prices, candles
ts/src/keeper          price keeper (multi-venue Solana prices → on-chain feeds)
ts/examples            example strategies
```

---

Built by Arqen.
