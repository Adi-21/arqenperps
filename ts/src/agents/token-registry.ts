// Solana tokens the agents have looked up on any DEX or launchpad, by mint: their name and the pool their prices
// come from. Filled by tokens.ts (search, scanner, pool choice); read by candles (which pool), the plain-English
// rules (which token, which venue) and the tools. In memory only: a restart looks tokens up again.

export type DexKind = "launchpad" | "dex";

export interface TokenPool {
  address: string;
  /** Venue name, e.g. "Raydium", "Pump.fun". */
  dex: string;
  dexId: string;
  dexKind: DexKind;
  /** The other token in the pool (symbol), e.g. "SOL", "USDC". */
  quote: string;
  quoteMint: string;
  liquidityUsd: number;
  volume24hUsd: number;
  createdAt: string | null;
}

export interface KnownToken {
  mint: string;
  symbol: string;
  name: string;
  /** The pool backtests and practice read prices from (quoted in USDC or SOL). */
  pricePool?: TokenPool & { quoteKind: "USDC" | "SOL" };
}

const known = new Map<string, KnownToken>();

export function rememberToken(t: KnownToken) {
  const cur = known.get(t.mint);
  known.set(t.mint, { ...cur, ...t, pricePool: t.pricePool ?? cur?.pricePool });
}

export const knownToken = (mint: string): KnownToken | undefined => known.get(mint);

export const shortMint = (mint: string) => `${mint.slice(0, 4)}…${mint.slice(-4)}`;
