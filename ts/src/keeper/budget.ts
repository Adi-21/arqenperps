// Caps what the gas sponsor can be made to spend (mainnet: it's real SOL). A sponsored transaction
// costs the sponsor:
//   - the network fee, on every transaction, even one that fails on chain (someone can take the
//     transaction we built and send it themselves, skipping our /submit simulation);
//   - rent for a NEW account the user can later close and keep the rent of: their LP token
//     account, their USDC account, a new market's accounts. (A position's rent comes back to the
//     sponsor when it closes, so opens don't count here.)
// Without caps, a loop of deposit → withdraw → close-the-LP-account would drain ~0.002 SOL a turn.
// In-memory and per process: a restart forgets the counts, which only ever makes it more generous.

export interface BudgetLimits {
  /** Sponsored transactions per hour, all wallets together (network fees). */
  txPerHour: number;
  /** New user accounts paid for per hour, all wallets together (rent). */
  newAccountsPerHour: number;
  /** New user accounts paid for per wallet per 24 h. */
  newAccountsPerWalletDay: number;
  /** New markets paid for per hour, all wallets together. */
  marketsPerHour: number;
  /** New markets paid for per wallet per 24 h. */
  marketsPerWalletDay: number;
}

export const DEFAULT_LIMITS: BudgetLimits = {
  txPerHour: 600,
  newAccountsPerHour: 20,
  newAccountsPerWalletDay: 3,
  marketsPerHour: 3,
  marketsPerWalletDay: 1,
};

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export class SponsorBudget {
  private txs: number[] = [];
  private accounts: number[] = [];
  private markets: number[] = [];
  private walletAccounts = new Map<string, number[]>();
  private walletMarkets = new Map<string, number[]>();

  constructor(
    readonly limits: BudgetLimits = DEFAULT_LIMITS,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Reserve one sponsored transaction for `wallet` that pays rent for `newAccounts` user accounts
   * (and launches a market when `market`). All or nothing: returns null when reserved, else the
   * plain sentence to show (and reserves nothing).
   */
  take(wallet: string, newAccounts: number, market = false): string | null {
    const t = this.now();
    this.txs = this.txs.filter((x) => t - x < HOUR);
    this.accounts = this.accounts.filter((x) => t - x < HOUR);
    this.markets = this.markets.filter((x) => t - x < HOUR);
    const wa = (this.walletAccounts.get(wallet) ?? []).filter((x) => t - x < DAY);
    const wm = (this.walletMarkets.get(wallet) ?? []).filter((x) => t - x < DAY);

    if (this.txs.length >= this.limits.txPerHour) return "Free gas is busy right now. Try again in a few minutes.";
    if (market) {
      if (wm.length >= this.limits.marketsPerWalletDay) return "This wallet already launched a market today. Try again tomorrow.";
      if (this.markets.length >= this.limits.marketsPerHour) return "Market launches are busy right now. Try again in an hour.";
    }
    if (newAccounts > 0) {
      if (wa.length + newAccounts > this.limits.newAccountsPerWalletDay) return "This wallet used its free account setups for today. Try again tomorrow.";
      if (this.accounts.length + newAccounts > this.limits.newAccountsPerHour) return "Free gas is busy right now. Try again in a few minutes.";
    }

    this.txs.push(t);
    for (let i = 0; i < newAccounts; i++) {
      this.accounts.push(t);
      wa.push(t);
    }
    if (market) {
      this.markets.push(t);
      wm.push(t);
    }
    this.walletAccounts.set(wallet, wa);
    this.walletMarkets.set(wallet, wm);
    if (this.walletAccounts.size > 50_000) this.walletAccounts.clear();
    if (this.walletMarkets.size > 50_000) this.walletMarkets.clear();
    return null;
  }
}

/** Limits from env (SPONSOR_TX_PER_HOUR, SPONSOR_NEW_ACCOUNTS_PER_HOUR, …), defaults otherwise. */
export function limitsFromEnv(env: Record<string, string | undefined> = process.env): BudgetLimits {
  const n = (k: string, d: number) => {
    const v = Number(env[k]);
    return Number.isFinite(v) && v >= 0 && env[k] !== undefined && env[k] !== "" ? Math.floor(v) : d;
  };
  return {
    txPerHour: n("SPONSOR_TX_PER_HOUR", DEFAULT_LIMITS.txPerHour),
    newAccountsPerHour: n("SPONSOR_NEW_ACCOUNTS_PER_HOUR", DEFAULT_LIMITS.newAccountsPerHour),
    newAccountsPerWalletDay: n("SPONSOR_NEW_ACCOUNTS_PER_WALLET_DAY", DEFAULT_LIMITS.newAccountsPerWalletDay),
    marketsPerHour: n("SPONSOR_MARKETS_PER_HOUR", DEFAULT_LIMITS.marketsPerHour),
    marketsPerWalletDay: n("SPONSOR_MARKETS_PER_WALLET_DAY", DEFAULT_LIMITS.marketsPerWalletDay),
  };
}
