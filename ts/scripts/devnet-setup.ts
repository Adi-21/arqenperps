// One-time DEVNET setup after the program is loaded: keeper + sponsor keys (kept outside any repo),
// a test USDC mint the sponsor can mint (faucet), program config, and price feeds for tokens with a
// live multi-venue price. Idempotent: re-running skips what exists. Refuses any cluster but devnet.
//
//   npx tsx scripts/devnet-setup.ts
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { loadKeypair, send } from "../src/keeper/chain";
import { jupiterPrices, priceOf } from "../src/keeper/sources";
import { MINT_SIZE, initializeMint2 } from "../src/keeper/spl";
import { fetchOne, ix, pda, type Config } from "../src/sdk";

const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const DIR = process.env.KEYS_DIR ?? `${homedir()}/.config/arqen-maker/devnet`;
const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const TOKENS: Array<[string, string]> = [
  ["So11111111111111111111111111111111111111112", "SOL"],
  ["DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", "BONK"],
  ["EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm", "WIF"],
  ["JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", "JUP"],
  ["2zMMhcVQEXDtdE6vsFS7S7D5oUodfJHE8vd1gnBouauv", "PENGU"],
  ["9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump", "FARTCOIN"],
];
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);

function keyAt(name: string): Keypair {
  const p = `${DIR}/${name}.json`;
  if (existsSync(p)) return loadKeypair(p);
  const k = Keypair.generate();
  writeFileSync(p, JSON.stringify(Array.from(k.secretKey)), { mode: 0o600 });
  return k;
}

async function main() {
  const conn = new Connection(process.env.RPC_URL ?? "https://api.devnet.solana.com", "confirmed");
  if ((await conn.getGenesisHash()) !== DEVNET_GENESIS) throw new Error("refusing: devnet only");
  mkdirSync(DIR, { recursive: true, mode: 0o700 });
  const admin = loadKeypair(process.env.ADMIN ?? `${homedir()}/.config/solana/id.json`);
  const keeper = keyAt("keeper");
  const sponsor = keyAt("sponsor");
  log("admin", admin.publicKey.toBase58(), "keeper", keeper.publicKey.toBase58(), "sponsor", sponsor.publicKey.toBase58());

  // Fund keeper (price posts) and sponsor (users' fees + rent) from the admin.
  for (const [k, sol] of [[keeper, 0.4], [sponsor, 0.8]] as const) {
    const bal = await conn.getBalance(k.publicKey);
    if (bal < (sol / 2) * LAMPORTS_PER_SOL) {
      await sendAndConfirmTransaction(conn, new Transaction().add(SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: k.publicKey, lamports: Math.round(sol * LAMPORTS_PER_SOL) - bal })), [admin]);
      log("funded", k.publicKey.toBase58().slice(0, 6), sol, "SOL");
    }
  }

  // Test USDC (6 decimals), mint authority = sponsor (powers the devnet faucet).
  const state = `${DIR}/devnet.json`;
  const saved = existsSync(state) ? (JSON.parse(readFileSync(state, "utf8")) as { usdc?: string }) : {};
  let usdc = saved.usdc ? new PublicKey(saved.usdc) : null;
  const config = await fetchOne<Config>(conn, "Config", pda.config());
  if (config) usdc = config.collateralMint;
  if (!usdc) {
    const mint = Keypair.generate();
    const rent = await conn.getMinimumBalanceForRentExemption(MINT_SIZE);
    await send(conn, [SystemProgram.createAccount({ fromPubkey: sponsor.publicKey, newAccountPubkey: mint.publicKey, lamports: rent, space: MINT_SIZE, programId: TOKEN_PROGRAM }), initializeMint2(mint.publicKey, 6, sponsor.publicKey)], [sponsor, mint]);
    usdc = mint.publicKey;
    log("test USDC mint", usdc.toBase58());
  }
  writeFileSync(state, JSON.stringify({ usdc: usdc.toBase58(), keeper: keeper.publicKey.toBase58(), sponsor: sponsor.publicKey.toBase58() }, null, 2));

  if (!config) {
    await send(conn, [ix.initializeConfig(admin.publicKey, usdc, keeper.publicKey, 2_000)], [admin]);
    log("config initialized (protocol share 20%)");
  } else log("config exists; collateral", config.collateralMint.toBase58());

  // Feeds only for tokens whose live price has ≥2 agreeing venues within the program's 2 % rule.
  const jup = await jupiterPrices(TOKENS.map(([m]) => m)).catch(() => new Map());
  for (const [mint, label] of TOKENS) {
    if (await conn.getAccountInfo(pda.feed(new PublicKey(mint)))) {
      log("feed exists", label);
      continue;
    }
    const c = await priceOf(mint, jup).catch(() => null);
    if (!c || c.sources < 2 || c.conf * 10_000n > c.price * 200n) {
      log("skip", label, "(no clean multi-venue price right now)");
      continue;
    }
    await send(conn, [ix.initFeed(keeper.publicKey, keeper.publicKey, new PublicKey(mint), label, false)], [keeper]);
    log("feed", label, `${c.sources} venues`);
  }
  log("done. keys + state in", DIR);
}

main().catch((e) => {
  console.error("FAILED:", (e as Error).message);
  process.exit(1);
});
