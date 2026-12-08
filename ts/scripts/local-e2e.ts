// Full rehearsal against a real validator (local test validator or devnet):
//   project launches a market + seeds the pool WITHOUT SOL (sponsored), a trader with ZERO SOL gets
//   test USDC from the faucet, opens and closes; another trader is liquidated by the keeper only
//   after the drop holds (the wick alone doesn't do it); the LP withdraws; activity decodes.
// Run: KEYS=<dir with admin/keeper/sponsor.json> RPC_URL=http://127.0.0.1:8899 tsx scripts/local-e2e.ts
import { keypairSigner } from "../src/agents/signer";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import assert from "node:assert/strict";
import { ata, fetchOne, ix, pda, type Market, type MarketParams, type PriceFeed } from "../src/sdk";
import { LONG, PRICE_SCALE, scaledToUsd } from "../src/math";
import { loadKeypair, send } from "../src/keeper/chain";
import { startApi } from "../src/keeper/http";
import { Keeper, type PriceSource } from "../src/keeper/keeper";
import { MINT_SIZE, initializeMint2, tokenBalance } from "../src/keeper/spl";

const RPC = process.env.RPC_URL ?? "http://127.0.0.1:8899";
const KEYS = process.env.KEYS!;
const conn = new Connection(RPC, "confirmed");
const admin = loadKeypair(`${KEYS}/admin.json`);
const keeperKey = loadKeypair(`${KEYS}/keeper.json`);
const sponsor = loadKeypair(`${KEYS}/sponsor.json`);
const API = "http://127.0.0.1:8788";
const BONK = new PublicKey("DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263");
const USD = 1_000_000n;
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);

// A controllable price (2 venues agreeing) so the run can move the market on purpose.
let px = 2n * PRICE_SCALE; // $2.00
const fake: PriceSource = async (mints) =>
  new Map(mints.map((m) => [m, { price: px, conf: px / 1000n, sources: 2, agreeing: [], rejected: [], topLiquidityUsd: 5_000_000 }]));

async function airdrop(pk: PublicKey, sol: number) {
  const sig = await conn.requestAirdrop(pk, sol * LAMPORTS_PER_SOL);
  await conn.confirmTransaction(sig, "confirmed");
}

async function call<T>(path: string, body?: unknown): Promise<T> {
  const r = await fetch(`${API}${path}`, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {});
  const j = (await r.json()) as T & { error?: string };
  if (!r.ok) throw new Error(`${path}: ${j.error}`);
  return j;
}

/** The app's flow: ask the sponsor for a transaction, sign with the user's wallet, submit. */
async function sponsoredFlow(path: string, body: Record<string, unknown>, signer: Keypair) {
  const { tx, lastValidBlockHeight } = await call<{ tx: string; lastValidBlockHeight: number }>(path, body);
  const t = Transaction.from(Buffer.from(tx, "base64"));
  t.partialSign(signer);
  return call<{ signature: string; events: Array<{ name: string; data: Record<string, unknown> }> }>("/submit", {
    tx: t.serialize().toString("base64"),
    lastValidBlockHeight,
  });
}

const usdc = async (owner: PublicKey, mint: PublicKey) => {
  const a = await conn.getAccountInfo(ata(owner, mint));
  return a ? tokenBalance(a.data) : 0n;
};

async function main() {
  for (const k of [admin, keeperKey, sponsor]) await airdrop(k.publicKey, 50);

  // Test USDC (6 decimals), minted by the sponsor (faucet).
  const mintKp = Keypair.generate();
  const rent = await conn.getMinimumBalanceForRentExemption(MINT_SIZE);
  await send(conn, [SystemProgram.createAccount({ fromPubkey: sponsor.publicKey, newAccountPubkey: mintKp.publicKey, lamports: rent, space: MINT_SIZE, programId: new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA") }), initializeMint2(mintKp.publicKey, 6, sponsor.publicKey)], [sponsor, mintKp]);
  const USDC = mintKp.publicKey;
  log("test USDC", USDC.toBase58());

  // Setup by the deployer (upgrade authority) and the keeper.
  await send(conn, [ix.initializeConfig(admin.publicKey, USDC, keeperKey.publicKey, 2_000)], [admin]);
  await send(conn, [ix.initFeed(keeperKey.publicKey, keeperKey.publicKey, BONK, "BONK", false)], [keeperKey]);
  const keeper = new Keeper(conn, keypairSigner(keeperKey), fake, { heartbeatSecs: 4 });
  await keeper.tick();
  const feed = await fetchOne<PriceFeed>(conn, "PriceFeed", pda.feed(BONK));
  assert.equal(feed!.price, px);
  log("feed live", scaledToUsd(feed!.price));

  const server = startApi(conn, keeper, { port: 8788, sponsor, faucetMint: USDC, allowedOrigins: ["*"] });
  let stop = false;
  const loop = keeper.run(2_000, () => stop);

  // A project with NO SOL launches a market and seeds $10k (it only holds USDC).
  const project = Keypair.generate();
  await call("/faucet", { wallet: project.publicKey.toBase58() });
  for (let i = 0; i < 9; i++) {
    // extra USDC for the seed (faucet is rate-limited per wallet; mint directly as the sponsor)
    await send(conn, [(await import("../src/keeper/spl")).mintTo(USDC, ata(project.publicKey, USDC), sponsor.publicKey, 1_000n * USD)], [sponsor]);
  }
  const params: MarketParams = { maxLeverageBps: 50_000, maintenanceBps: 1_000, maxOiBps: 4_000, maxPositionBps: 1_000, maxProfitBps: 20_000, tradingFeeBps: 10, borrowBpsPerHour: 1 };
  const created = await call<{ tx: string; lastValidBlockHeight: number; market: string }>("/sponsor/create-market", {
    authority: project.publicKey.toBase58(),
    baseMint: BONK.toBase58(),
    params,
    seedLiquidity: (10_000n * USD).toString(),
  });
  {
    const t = Transaction.from(Buffer.from(created.tx, "base64"));
    t.partialSign(project);
    await call("/submit", { tx: t.serialize().toString("base64"), lastValidBlockHeight: created.lastValidBlockHeight });
  }
  const market = new PublicKey(created.market);
  assert.equal(await conn.getBalance(project.publicKey), 0, "project never needed SOL");
  log("market", market.toBase58(), "pool $", Number((await fetchOne<Market>(conn, "Market", market))!.lpLiquidity) / 1e6);
  await keeper.refresh(true);

  // Two traders with ZERO SOL.
  const alice = Keypair.generate();
  const bob = Keypair.generate();
  await call("/faucet", { wallet: alice.publicKey.toBase58() });
  await call("/faucet", { wallet: bob.publicKey.toBase58() });
  const r1 = await sponsoredFlow("/sponsor/open", { trader: alice.publicKey.toBase58(), market: market.toBase58(), side: LONG, collateral: (100n * USD).toString(), leverageBps: 20_000, acceptablePrice: (px * 101n / 100n).toString() }, alice);
  log("alice long 2x $100", r1.signature.slice(0, 12), r1.events.map((e) => e.name));
  const r2 = await sponsoredFlow("/sponsor/open", { trader: bob.publicKey.toBase58(), market: market.toBase58(), side: LONG, collateral: (200n * USD).toString(), leverageBps: 50_000, acceptablePrice: "0" }, bob);
  log("bob long 5x $200", r2.signature.slice(0, 12));
  assert.equal(await conn.getBalance(alice.publicKey), 0);
  assert.equal(await conn.getBalance(bob.publicKey), 0);

  // Price drops 25 %. The keeper waits for it to repeat (jump guard), then posts it. Bob is
  // liquidated only once the 2-minute average has also crossed his maintenance level.
  px = (px * 75n) / 100n;
  const dropAt = Date.now();
  let liquidatedAfter = 0;
  while (Date.now() - dropAt < 240_000) {
    await new Promise((r) => setTimeout(r, 3_000));
    const pos = await conn.getAccountInfo(pda.position(market, bob.publicKey));
    if (!pos) {
      liquidatedAfter = (Date.now() - dropAt) / 1000;
      break;
    }
  }
  assert.ok(liquidatedAfter > 20, `liquidated only after the drop held (${liquidatedAfter}s)`);
  log(`bob liquidated ${liquidatedAfter.toFixed(0)} s after the drop (wick-proof)`, "bob USDC left", Number(await usdc(bob.publicKey, USDC)) / 1e6, "keeper reward", Number(await usdc(keeperKey.publicKey, USDC)) / 1e6);
  assert.ok(await conn.getAccountInfo(pda.position(market, alice.publicKey)), "2x position is not liquidated");

  // Alice closes (gasless).
  const before = await usdc(alice.publicKey, USDC);
  const r3 = await sponsoredFlow("/sponsor/close", { trader: alice.publicKey.toBase58(), market: market.toBase58() }, alice);
  log("alice closed", r3.events.map((e) => `${e.name} pnl=${e.data.pnl} payout=${e.data.payout}`));
  assert.ok((await usdc(alice.publicKey, USDC)) > before);

  // Pool books still balance; LP withdraws everything.
  const m = (await fetchOne<Market>(conn, "Market", market))!;
  const vault = tokenBalance((await conn.getAccountInfo(m.vault))!.data);
  assert.equal(vault, m.lpLiquidity + m.collateralHeld + m.protocolFees, "vault == books");
  const shares = tokenBalance((await conn.getAccountInfo(ata(project.publicKey, m.lpMint)))!.data);
  await sponsoredFlow("/sponsor/withdraw", { owner: project.publicKey.toBase58(), market: market.toBase58(), shares: shares.toString() }, project);
  log("project withdrew pool: USDC", Number(await usdc(project.publicKey, USDC)) / 1e6, "(seeded 10,000; earned fees + trader losses)");

  const act = await call<{ events: Array<{ event: string; kind?: number }> }>(`/activity?market=${market.toBase58()}`);
  log("activity", act.events.map((e) => (e.event === "PositionClosed" ? ["close", "liquidation", "emergency"][e.kind ?? 0] : e.event)).join(", "));
  const mk = await call<{ markets: unknown[] }>("/markets");
  assert.equal(mk.markets.length, 1);
  log("ALL GOOD", keeper.stats);
  stop = true;
  await loop;
  server.close();
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error("FAILED", e);
    process.exit(1);
  },
);
