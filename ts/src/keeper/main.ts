// Keeper + API entrypoint. Env:
//   RPC_URL              Solana RPC (devnet or mainnet)
//   KEEPER_KEYPAIR       path to (or JSON of) the keeper key: posts prices, tightens limits, liquidates
//   SPONSOR_KEYPAIR      optional: pays users' network fees + account rent (gasless trading)
//   FAUCET_MINT          optional, devnet only: test USDC mint whose authority is the sponsor
//   SEND_RPCS            optional: extra RPC URLs to fan every transaction out to
//   RPC_MAX_RPS          optional: pace calls to this many per second, 4 in flight, trades first
//                        (set ~6 on public endpoints, which cut off bursty clients)
//   HEARTBEAT_SECS (8), MIN_MOVE_BPS (10): when to post a price (each post is a paid transaction)
//   SPONSOR_TX_PER_HOUR, SPONSOR_NEW_ACCOUNTS_PER_HOUR, SPONSOR_NEW_ACCOUNTS_PER_WALLET_DAY,
//   SPONSOR_MARKETS_PER_HOUR, SPONSOR_MARKETS_PER_WALLET_DAY: what the sponsor may spend (budget.ts)
//   PORT (8787), TICK_MS (2000), ALLOWED_ORIGINS (comma list, default localhost)
import { Connection, PublicKey } from "@solana/web3.js";
import { loadKeypair } from "./chain";
import { keypairSigner } from "../agents/signer";
import { startApi } from "./http";
import { pacedConnection } from "./paced";
import { Keeper } from "./keeper";

const env = (k: string, d?: string) => {
  const v = process.env[k] ?? d;
  if (v === undefined) throw new Error(`missing env ${k}`);
  return v;
};

const maxRps = Number(process.env.RPC_MAX_RPS ?? 0);
const conn = maxRps > 0 ? pacedConnection(env("RPC_URL"), maxRps) : new Connection(env("RPC_URL"), { commitment: "confirmed" });
const keeperKey = loadKeypair(env("KEEPER_KEYPAIR"));
const sponsor = process.env.SPONSOR_KEYPAIR ? loadKeypair(process.env.SPONSOR_KEYPAIR) : undefined;
// Every price post is a transaction the keeper pays for: post when the price moved MIN_MOVE_BPS, or
// at least every HEARTBEAT_SECS (the program refuses prices older than 30 s).
const keeper = new Keeper(conn, keypairSigner(keeperKey), undefined, {
  heartbeatSecs: Number(env("HEARTBEAT_SECS", "8")),
  minMoveBps: Number(env("MIN_MOVE_BPS", "10")),
});
// A keeper must outlive transient RPC failures (rate limits, dropped connections): log, keep going.
process.on("unhandledRejection", (e) => console.error(JSON.stringify({ e: "unhandled_rejection", err: String((e as Error)?.message ?? e).slice(0, 300) })));
let stopping = false;
process.on("SIGTERM", () => (stopping = true));
process.on("SIGINT", () => (stopping = true));

startApi(conn, keeper, {
  port: Number(env("PORT", "8787")),
  sponsor,
  faucetMint: process.env.FAUCET_MINT ? new PublicKey(process.env.FAUCET_MINT) : undefined,
  allowedOrigins: env("ALLOWED_ORIGINS", "http://localhost:4311").split(","),
});
console.log(JSON.stringify({ e: "keeper_start", keeper: keeperKey.publicKey.toBase58(), sponsor: sponsor?.publicKey.toBase58() ?? null }));
await keeper.run(Number(env("TICK_MS", "2000")), () => stopping);
process.exit(0);
