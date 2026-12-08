// Local demo backend for app development: keeper + API on a local validator, with simulated
// multi-venue prices (random walk) and a few seeded markets and trades, so every Maker screen has
// live data. LOCALNET ONLY: refuses to run against any other cluster.
//
//   KEYS=<dir with admin.json keeper.json sponsor.json> RPC_URL=http://127.0.0.1:8899 npx tsx scripts/local-demo.ts
//
// Expects config to exist (run scripts/local-e2e.ts once after a fresh validator).
import { keypairSigner } from "../src/agents/signer";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, Transaction } from "@solana/web3.js";
import { existsSync, writeFileSync } from "node:fs";
import { loadKeypair, send } from "../src/keeper/chain";
import { startApi } from "../src/keeper/http";
import { Keeper, type PriceSource } from "../src/keeper/keeper";
import type { Consensus } from "../src/keeper/sources";
import { mintTo } from "../src/keeper/spl";
import { ata, fetchOne, ix, pda, type Config, type MarketParams, type PriceFeed } from "../src/sdk";


const RPC = process.env.RPC_URL ?? "http://127.0.0.1:8899";
const KEYS = process.env.KEYS!;
const PORT = Number(process.env.PORT ?? 8787);
const conn = new Connection(RPC, "confirmed");
const keeperKey = loadKeypair(`${KEYS}/keeper.json`);
const sponsor = loadKeypair(`${KEYS}/sponsor.json`);
const USD = 1_000_000n;
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);

const TOKENS = [
  { mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", label: "BONK", usd: 0.00001938, liq: [193_840, 187_614, 19_517] },
  { mint: "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm", label: "WIF", usd: 0.3812, liq: [412_000, 96_000, 31_000] },
  { mint: "So11111111111111111111111111111111111111112", label: "SOL", usd: 131.42, liq: [21_400_000, 9_800_000, 4_100_000] },
];
const VENUES = ["orca", "raydium", "meteora"];

// Random walk per token; every venue quotes near the mid (like real pools do).
const mid = new Map(TOKENS.map((t) => [t.mint, t.usd]));
let shock = 0; // set >0 to move the market on purpose
const fake: PriceSource = async (mints) => {
  const out = new Map<string, Consensus>();
  for (const m of mints) {
    const t = TOKENS.find((x) => x.mint === m);
    if (!t) continue;
    const next = mid.get(m)! * (1 + (Math.random() - 0.5) * 0.004 + shock);
    mid.set(m, next);
    const scaled = (v: number) => BigInt(Math.round(v * 1e12));
    const agreeing = VENUES.map((venue, i) => ({ venue, price: scaled(next * (1 + (Math.random() - 0.5) * 0.002)), liquidityUsd: t.liq[i]!, reporters: ["dexscreener", "coingecko"] }));
    agreeing.push({ venue: "jupiter", price: scaled(next), liquidityUsd: 5_000_000, reporters: ["jupiter"] });
    out.set(m, { price: scaled(next), conf: scaled(next * 0.002), sources: agreeing.length, agreeing, rejected: [], topLiquidityUsd: Math.max(...t.liq) });
  }
  shock = 0;
  return out;
};

function keypairAt(name: string): Keypair {
  const p = `${KEYS}/${name}.json`;
  if (existsSync(p)) return loadKeypair(p);
  const k = Keypair.generate();
  writeFileSync(p, JSON.stringify(Array.from(k.secretKey)));
  return k;
}

async function call<T>(path: string, body?: unknown): Promise<T> {
  const r = await fetch(`http://127.0.0.1:${PORT}${path}`, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {});
  const j = (await r.json()) as T & { error?: string };
  if (!r.ok) throw new Error(`${path}: ${j.error}`);
  return j;
}
async function sponsored(path: string, body: Record<string, unknown>, signer: Keypair) {
  const { tx, lastValidBlockHeight } = await call<{ tx: string; lastValidBlockHeight: number }>(path, body);
  const t = Transaction.from(Buffer.from(tx, "base64"));
  t.partialSign(signer);
  return call<{ signature: string }>("/submit", { tx: t.serialize().toString("base64"), lastValidBlockHeight });
}

async function main() {
  const genesis = await conn.getGenesisHash();
  const version = await conn.getVersion().catch(() => null);
  if (!RPC.includes("127.0.0.1") && !RPC.includes("localhost")) throw new Error("local-demo runs on a local validator only");
  log("localnet", genesis.slice(0, 8), version?.["solana-core"]);

  const config = await fetchOne<Config>(conn, "Config", pda.config());
  if (!config) throw new Error("no config: run scripts/local-e2e.ts once first");
  const USDC = config.collateralMint;
  for (const k of [keeperKey, sponsor]) if ((await conn.getBalance(k.publicKey)) < 5 * LAMPORTS_PER_SOL) await conn.confirmTransaction(await conn.requestAirdrop(k.publicKey, 50 * LAMPORTS_PER_SOL), "confirmed");

  for (const t of TOKENS) {
    if (!(await conn.getAccountInfo(pda.feed(new PublicKey(t.mint))))) {
      await send(conn, [ix.initFeed(keeperKey.publicKey, keeperKey.publicKey, new PublicKey(t.mint), t.label, false)], [keeperKey]);
      log("feed", t.label);
    }
  }
  // Resume each random walk from the price already on chain, so restarts don't look like a crash.
  for (const t of TOKENS) {
    const f = await fetchOne<PriceFeed>(conn, "PriceFeed", pda.feed(new PublicKey(t.mint)));
    if (f && f.price > 0n) mid.set(t.mint, Number(f.price) / 1e12);
  }
  const keeper = new Keeper(conn, keypairSigner(keeperKey), fake, { heartbeatSecs: 4 });
  await keeper.tick();
  startApi(conn, keeper, { port: PORT, sponsor, faucetMint: USDC, allowedOrigins: ["http://localhost:4311", "http://127.0.0.1:4311"] });
  void keeper.run(2_000, () => false);
  log(`API on http://127.0.0.1:${PORT}`);

  // A token project launches BONK and WIF markets (it holds USDC only, no SOL).
  const project = keypairAt("project");
  const mint = async (owner: PublicKey, dollars: bigint) => {
    await send(conn, [(await import("../src/keeper/spl")).createAtaIdempotent(sponsor.publicKey, owner, USDC)], [sponsor]);
    await send(conn, [mintTo(USDC, ata(owner, USDC), sponsor.publicKey, dollars * USD)], [sponsor]);
  };
  const standard: MarketParams = { maxLeverageBps: 50_000, maintenanceBps: 1_000, maxOiBps: 4_000, maxPositionBps: 1_000, maxProfitBps: 20_000, tradingFeeBps: 10, borrowBpsPerHour: 1 };
  const launched: Record<string, string> = {};
  for (const [label, seed] of [["BONK", 10_000n], ["WIF", 5_000n]] as const) {
    const t = TOKENS.find((x) => x.label === label)!;
    const m = pda.market(new PublicKey(t.mint), project.publicKey);
    launched[label] = m.toBase58();
    if (await conn.getAccountInfo(m)) continue;
    await mint(project.publicKey, seed);
    const c = await call<{ tx: string; lastValidBlockHeight: number }>("/sponsor/create-market", { authority: project.publicKey.toBase58(), baseMint: t.mint, params: standard, seedLiquidity: (seed * USD).toString() });
    const tx = Transaction.from(Buffer.from(c.tx, "base64"));
    tx.partialSign(project);
    await call("/submit", { tx: tx.serialize().toString("base64"), lastValidBlockHeight: c.lastValidBlockHeight });
    log("market", label, m.toBase58());
  }
  await keeper.refresh();

  // A few traders so activity, open interest and Recent wins are real.
  const bots = [keypairAt("trader1"), keypairAt("trader2"), keypairAt("trader3")];
  for (const b of bots) await mint(b.publicKey, 500n);
  const open = (b: Keypair, market: string, side: number, collateral: bigint, lev: number) =>
    sponsored("/sponsor/open", { trader: b.publicKey.toBase58(), market, side, collateral: (collateral * USD).toString(), leverageBps: lev, acceptablePrice: side === 0 ? (2n ** 64n - 1n).toString() : "1" }, b).catch((e) => log("open skipped:", (e as Error).message));
  await open(bots[0]!, launched.BONK!, 0, 100n, 30_000);
  await open(bots[1]!, launched.BONK!, 1, 50n, 20_000);
  await open(bots[2]!, launched.WIF!, 0, 80n, 20_000);
  log("trades seeded; nudging BONK up for a realized win in ~2 min");
  for (let i = 0; i < 3; i++) {
    shock = 0.01;
    await new Promise((r) => setTimeout(r, 2_500));
  }
  setTimeout(async () => {
    await sponsored("/sponsor/close", { trader: bots[0]!.publicKey.toBase58(), market: launched.BONK }, bots[0]!).then((r) => log("win closed", r.signature.slice(0, 12))).catch((e) => log("close skipped:", (e as Error).message));
  }, 130_000);
  log("ready. Project wallet:", project.publicKey.toBase58(), "(keypair in KEYS/project.json)");

}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
