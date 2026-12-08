// DEVNET ONLY: the live agent flow on the real devnet program, for explorer links. A fresh owner with ZERO SOL:
// test USDC → approves limits (sponsor pays) → the agent opens a 2x long on SOL → closes → the owner turns it off.
// Uses the local devnet keys (sponsor = test-USDC mint authority until the handover). Never touches mainnet.
//   npx tsx scripts/devnet-agents-smoke.ts
import { Connection, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { homedir } from "node:os";
import { randomBytes } from "node:crypto";
import { loadKeypair } from "../src/keeper/chain";
import { gasLimitsFromEnv, GasSponsor, rpcGasChain } from "../src/agents/gas";
import { LocalAgentKeys } from "../src/agents/keys";
import { LiveAgent } from "../src/agents/live";
import { Markets } from "../src/agents/markets";
import { keypairSigner } from "../src/agents/signer";
import { Store } from "../src/agents/store";

const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const USDC = new PublicKey(process.env.COLLATERAL_MINT ?? "7xkUpbGZNXiEnugvSGTsuUGBba183o3uUwgVaaKGHyPd");
const conn = new Connection(process.env.RPC_URL ?? "https://api.devnet.solana.com", "confirmed");
if ((await conn.getGenesisHash()) !== DEVNET_GENESIS) throw new Error("not devnet: refusing");
const sponsor = loadKeypair(process.env.SPONSOR_KEYPAIR ?? `${homedir()}/.config/arqen-maker/devnet/sponsor.json`);
const link = (sig: string) => `https://explorer.solana.com/tx/${sig}?cluster=devnet`;
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const store = new Store(null);
const keys = new LocalAgentKeys(store, randomBytes(32));
const gas = new GasSponsor(keypairSigner(sponsor), rpcGasChain(conn), store, gasLimitsFromEnv({}));
const markets = new Markets(conn, USDC, ["SOL"]);
const live = new LiveAgent(conn, gas, USDC, markets, USDC);
const owner = Keypair.generate();
const w = owner.publicKey.toBase58();
store.d.owners[w] = { wallet: w, createdAt: Date.now() };
const signAndSubmit = async (b64: string) => {
  const tx = Transaction.from(Buffer.from(b64, "base64"));
  tx.partialSign(owner);
  return live.submitSigned(w, tx.serialize().toString("base64"));
};

const m = (await markets.snapshot()).get("SOL");
if (!m) throw new Error("no SOL market on devnet");
const f = m.feed as unknown as { price: bigint; publishTime?: bigint; lastUpdate?: bigint };
log("owner", w, "SOL market", m.address.toBase58(), "feed price", Number(f.price) / 1e6);

const fa = await live.faucet(w);
log("1. test USDC (sponsor pays):", link(fa.signature));
const agent = await keys.ensure(w);
log("   agent ID", agent, "(holds nothing)");
const grantSig = await signAndSubmit(await live.buildGrantTx(w, agent, { perTradeUsd: 20, perDayUsd: 60, maxLeverage: 3, budgetUsd: 200, days: 7 }, "SOL"));
log("2. owner approved limits $20/trade, $60/day, 3x, $200 budget, 7 days:", link(grantSig));
const before = await conn.getTokenAccountBalance((await import("../src/sdk")).ata(owner.publicKey, USDC));
const accept = f.price + f.price / 50n; // within 2 %
const openSig = await live.open(owner.publicKey, await keys.signer(w), m, "long", 10_000_000n, 20_000, accept);
log("3. agent opened LONG SOL $10 at 2x (collateral from the owner's wallet):", link(openSig));
await sleep(3_000);
const c = await live.close(owner.publicKey, await keys.signer(w), m);
log("4. agent closed; owner received", c.receivedUsd.toFixed(4), "USDC:", link(c.tx));
const over = await live.open(owner.publicKey, await keys.signer(w), m, "long", 30_000_000n, 20_000, accept).then(() => "OPENED (unexpected)", (e: Error) => e.message);
log("5. over the per-trade limit →", over);
const revSig = await signAndSubmit(await live.buildRevokeTx(w, agent));
log("6. owner turned the agent off:", link(revSig));
const after = await live.open(owner.publicKey, await keys.signer(w), m, "long", 5_000_000n, 20_000, accept).then(() => "OPENED (unexpected)", (e: Error) => e.message);
log("7. after turn-off →", after);
log("owner SOL:", await conn.getBalance(owner.publicKey), "| USDC before trade", before.value.uiAmount, "| sponsor spent (SOL):", gas.spentSol(86_400_000).toFixed(6));
