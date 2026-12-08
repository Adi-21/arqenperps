// Arqen Agents service, LOCAL DEVELOPMENT entry: local keypairs for the sponsor and the agent keys.
// (Production runs with keys held in a key-management service.)
// Env:
//   RPC_URL (devnet by default), RPC_MAX_RPS (4), COLLATERAL_MINT (the markets' USDC mint)
//   SPONSOR_KEYPAIR    path or JSON array: pays network fees + rent for agents; holds no user money
//   AGENTS_SECRET_FILE file with 64 hex chars (or AGENTS_SECRET): signs sessions, encrypts local agent keys
//   STORE_PATH (./.data/agents.json), PORT (8790), PUBLIC_URL (http://localhost:8790), DOMAIN, ALLOWED_ORIGINS
//   APP_URL (https://perps.arqen.trade): the Arqen app with the AI-tool sign-in page (/authorize)
//   KEEPER_KEYPAIR     optional: run the price keeper in this process; FAUCET_MINT optional (devnet test USDC)
import { PublicKey } from "@solana/web3.js";
import { readFileSync } from "node:fs";
import { loadKeypair } from "../keeper/chain";
import { pacedConnection } from "../keeper/paced";
import { LocalAgentKeys } from "./keys";
import { boot } from "./service";
import { keypairSigner } from "./signer";
import { Store } from "./store";

const env = (k: string, d?: string) => {
  const v = process.env[k] ?? d;
  if (v === undefined || v === "") throw new Error(`missing env ${k}`);
  return v;
};
const secretHex = process.env.AGENTS_SECRET_FILE ? readFileSync(process.env.AGENTS_SECRET_FILE, "utf8").trim() : env("AGENTS_SECRET");
const secret = Buffer.from(secretHex, "hex");
const port = Number(env("PORT", "8790"));
const publicUrl = env("PUBLIC_URL", `http://localhost:${port}`).replace(/\/$/, "");
const store = new Store(env("STORE_PATH", "./.data/agents.json"));

boot({
  conn: pacedConnection(env("RPC_URL", "https://api.devnet.solana.com"), Number(env("RPC_MAX_RPS", "4"))),
  collateralMint: new PublicKey(env("COLLATERAL_MINT")),
  sponsor: keypairSigner(loadKeypair(env("SPONSOR_KEYPAIR"))),
  store,
  keys: new LocalAgentKeys(store, secret),
  sessionSecret: secret,
  port,
  publicUrl,
  mcpBaseUrl: process.env.MCP_BASE_URL || undefined,
  appUrl: process.env.APP_URL || undefined,
  domain: env("DOMAIN", new URL(publicUrl).host),
  allowedOrigins: env("ALLOWED_ORIGINS", publicUrl).split(",").map((s) => s.trim()),
  faucetMint: process.env.FAUCET_MINT ? new PublicKey(process.env.FAUCET_MINT) : undefined,
  keeper: process.env.KEEPER_KEYPAIR ? { signer: keypairSigner(loadKeypair(process.env.KEEPER_KEYPAIR)), tickMs: Number(env("TICK_MS", "3000")) } : undefined,
});
