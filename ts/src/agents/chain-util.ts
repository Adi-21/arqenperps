// Re-exports from the program SDK used by the agents code (one place to swap if the SDK moves).
export { decode, fetchMarkets, type Market } from "../sdk";
import { scaledToUsd } from "../math";
export const scaledToUsdSafe = (p: bigint) => +scaledToUsd(p).toFixed(6);
