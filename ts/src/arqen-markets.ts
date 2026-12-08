// Arqen markets: the token list, the market presets and the pure builders the scripts share. No network, no keys.
import { PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { ix, marketKeys, type MarketKeys, type MarketParams } from "./sdk";

export const MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
export const USDC = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
/** Same settings as the Arqen app's launch presets. */
export const PRESETS = {
  careful: { maxLeverageBps: 20_000, maintenanceBps: 2_500, maxOiBps: 2_000, maxPositionBps: 500, maxProfitBps: 10_000, tradingFeeBps: 10, borrowBpsPerHour: 2 },
  standard: { maxLeverageBps: 30_000, maintenanceBps: 1_500, maxOiBps: 3_000, maxPositionBps: 800, maxProfitBps: 20_000, tradingFeeBps: 10, borrowBpsPerHour: 1 },
  bold: { maxLeverageBps: 50_000, maintenanceBps: 1_000, maxOiBps: 4_000, maxPositionBps: 1_000, maxProfitBps: 30_000, tradingFeeBps: 10, borrowBpsPerHour: 1 },
} as const satisfies Record<string, MarketParams>;
export type PresetName = keyof typeof PRESETS;

export interface ArqenToken { symbol: string; mint: string; preset: PresetName }

/** Tokens Arqen lists. Majors get up to 5x; the rest up to 3x. BTC and ETH trade as their Solana tokens
 *  (Coinbase cbBTC, Wormhole ETH), each on 5 agreeing venues with $1M+ depth (checked 2026-12-08). */
export const TOKENS: readonly ArqenToken[] = [
  { symbol: "BTC", mint: "cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij", preset: "bold" },
  { symbol: "ETH", mint: "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs", preset: "bold" },
  { symbol: "SOL", mint: "So11111111111111111111111111111111111111112", preset: "bold" },
  { symbol: "BONK", mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", preset: "standard" },
  { symbol: "WIF", mint: "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm", preset: "standard" },
  { symbol: "JUP", mint: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", preset: "standard" },
  { symbol: "PENGU", mint: "2zMMhcVQEXDtdE6vsFS7S7D5oUodfJHE8vd1gnBouauv", preset: "standard" },
  { symbol: "FARTCOIN", mint: "9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump", preset: "standard" },
];

/** The program's smallest first deposit (constants.rs MIN_FIRST_DEPOSIT), in USDC. */
export const MIN_SEED_USDC = 10;
/** Rent the vault pays per market (market + pool + LP mint + its LP account ≈ 0.007 SOL), with room. */
export const RENT_PER_MARKET_SOL = 0.01;

export interface PlannedMarket { token: ArqenToken; seedUsdc: number; params: MarketParams }

/** "BTC:1000,ETH:500,SOL" → one entry per symbol; a symbol without ":amount" gets `defaultSeed`. */
export function parseMarketList(list: string, defaultSeed: number | null, tokens: readonly ArqenToken[] = TOKENS): PlannedMarket[] {
  const out: PlannedMarket[] = [];
  for (const raw of list.split(",").map((s) => s.trim()).filter(Boolean)) {
    const [sym = "", amount] = raw.split(":").map((s) => s.trim());
    const token = tokens.find((t) => t.symbol === sym.toUpperCase());
    if (!token) throw new Error(`unknown market ${sym}: pick from ${tokens.map((t) => t.symbol).join(", ")}`);
    if (out.some((m) => m.token.symbol === token.symbol)) throw new Error(`${token.symbol} is listed twice`);
    const seed = amount === undefined ? defaultSeed : Number(amount);
    if (seed === null) throw new Error(`no seed for ${token.symbol}: write ${token.symbol}:<USDC> or set SEED_USDC`);
    if (!Number.isFinite(seed) || seed < MIN_SEED_USDC) throw new Error(`${token.symbol}: seed must be at least ${MIN_SEED_USDC} USDC (got ${amount ?? seed})`);
    if (Math.round(seed * 1e6) !== seed * 1e6) throw new Error(`${token.symbol}: seed has more than 6 decimals`);
    out.push({ token, seedUsdc: seed, params: { ...PRESETS[token.preset] } });
  }
  if (!out.length) throw new Error("no markets listed");
  return out;
}

/** The two instructions of one Arqen market: create it with the vault as authority and payer, then seed its pool
 *  from the vault's USDC (the LP shares go to the vault). Every account is a PDA, so the vault is the only signer. */
export function arqenMarketIxs(vault: PublicKey, collateralMint: PublicKey, m: PlannedMarket): { keys: MarketKeys; ixs: TransactionInstruction[] } {
  const keys = marketKeys(new PublicKey(m.token.mint), vault, collateralMint);
  const amount = BigInt(Math.round(m.seedUsdc * 1e6));
  return { keys, ixs: [ix.createMarket(vault, vault, keys, m.params), ix.depositLiquidity(vault, vault, keys, amount)] };
}

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
/** Base58 (Bitcoin alphabet), for pasting a transaction into the Squads app. */
export function base58(bytes: Uint8Array): string {
  const digits: number[] = [];
  for (const byte of bytes) {
    let carry = byte;
    for (let i = 0; i < digits.length; i++) {
      carry += digits[i]! << 8;
      digits[i] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry) { digits.push(carry % 58); carry = (carry / 58) | 0; }
  }
  let out = "";
  for (const byte of bytes) { if (byte !== 0) break; out += "1"; }
  for (let i = digits.length - 1; i >= 0; i--) out += B58[digits[i]!];
  return out;
}
