// Arqen Agents end to end on a LOCAL validator (with the program loaded):
//   an owner with ZERO SOL signs in with the wallet → an AI tool connects over MCP with a personal key → saves a
//   strategy and requests real money → the owner signs the limits on chain (sponsor pays) → the engine opens and
//   closes a real position through the agent key → the payout lands in the owner's wallet → a trade over the
//   per-trade limit is refused by the program → after revoke the agent can't trade at all.
// Run: RPC_URL=http://127.0.0.1:8969 npx tsx scripts/local-agents-e2e.ts
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import assert from "node:assert/strict";
import { createPrivateKey, randomBytes, sign } from "node:crypto";
import { homedir } from "node:os";
import type { AddressInfo } from "node:net";
import { arqenMarketIxs, parseMarketList } from "../src/arqen-markets";
import { loadKeypair, send } from "../src/keeper/chain";
import { Keeper, type PriceSource } from "../src/keeper/keeper";
import { MINT_SIZE, createAtaIdempotent, initializeMint2, mintTo, tokenBalance } from "../src/keeper/spl";
import { PRICE_SCALE } from "../src/math";
import { ata, fetchAgentGrant, fetchOne, ix, pda, plainError, type Position } from "../src/sdk";
import { Auth } from "../src/agents/auth";
import { LocalAgentKeys } from "../src/agents/keys";
import { keypairSigner, sendSigned } from "../src/agents/signer";
import { gasLimitsFromEnv, GasSponsor, rpcGasChain } from "../src/agents/gas";
import { Engine, type Brain } from "../src/agents/engine";
import { LiveAgent } from "../src/agents/live";
import { Markets } from "../src/agents/markets";
import { startServer } from "../src/agents/server";
import { Store } from "../src/agents/store";
import type { AgentCore } from "../src/agents/tools";
import { CORE, BRAIN } from "./local-agents-brain";

const RPC = process.env.RPC_URL ?? "http://127.0.0.1:8969";
const conn = new Connection(RPC, "confirmed");
const SOL_MINT = new PublicKey("So11111111111111111111111111111111111111112");
const USD = 1_000_000n;
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (what: string, ok: () => Promise<boolean>, ms = 150_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await ok()) return;
    await sleep(1000);
  }
  throw new Error(`timed out waiting for: ${what}`);
};

let px = 200n * PRICE_SCALE; // SOL $200, moved on purpose below
const fake: PriceSource = async (mints) => new Map(mints.map((m) => [m, { price: px, conf: px / 2000n, sources: 3, agreeing: [], rejected: [], topLiquidityUsd: 50_000_000 }]));

const signMsg = (kp: Keypair, msg: string) => {
  const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(kp.secretKey.subarray(0, 32))]);
  return sign(null, Buffer.from(msg, "utf8"), createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" })).toString("base64");
};

async function main() {
  if ((await conn.getGenesisHash()) === "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d") throw new Error("refusing: local validator only");
  const admin = loadKeypair(process.env.ADMIN ?? `${homedir()}/.config/solana/id.json`); // the program's upgrade authority locally
  const keeperKey = Keypair.generate();
  const sponsor = Keypair.generate();
  for (const k of [admin, keeperKey, sponsor]) await conn.confirmTransaction(await conn.requestAirdrop(k.publicKey, 20 * LAMPORTS_PER_SOL), "confirmed");

  // test USDC + config + SOL feed + SOL market (bold preset) with $50k liquidity
  const mintKp = Keypair.generate();
  await send(conn, [SystemProgram.createAccount({ fromPubkey: sponsor.publicKey, newAccountPubkey: mintKp.publicKey, lamports: await conn.getMinimumBalanceForRentExemption(MINT_SIZE), space: MINT_SIZE, programId: new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA") }), initializeMint2(mintKp.publicKey, 6, sponsor.publicKey)], [sponsor, mintKp]);
  const USDC = mintKp.publicKey;
  await send(conn, [ix.initializeConfig(admin.publicKey, USDC, keeperKey.publicKey, 2_000)], [admin]);
  await send(conn, [ix.initFeed(keeperKey.publicKey, keeperKey.publicKey, SOL_MINT, "SOL", false)], [keeperKey]);
  const keeper = new Keeper(conn, keypairSigner(keeperKey), fake, { heartbeatSecs: 2 });
  await keeper.tick();
  let stopKeeper = false;
  void keeper.run(1_000, () => stopKeeper);
  const planned = parseMarketList("SOL:50000", null)[0]!;
  await send(conn, [createAtaIdempotent(sponsor.publicKey, sponsor.publicKey, USDC), mintTo(USDC, ata(sponsor.publicKey, USDC), sponsor.publicKey, 50_000n * USD)], [sponsor]);
  const { keys } = arqenMarketIxs(sponsor.publicKey, USDC, planned);
  await send(conn, arqenMarketIxs(sponsor.publicKey, USDC, planned).ixs, [sponsor]);
  log("SOL market", keys.market.toBase58(), "pool $50,000");

  // the owner: ZERO SOL, no USDC yet (gets 1,000 test USDC from the page's faucet below)
  const owner = Keypair.generate();
  const ownerAta = ata(owner.publicKey, USDC);
  const bal = async () => tokenBalance((await conn.getAccountInfo(ownerAta))!.data);
  assert.equal(await conn.getBalance(owner.publicKey), 0);

  // the agents service, in process
  const store = new Store(null);
  const auth = new Auth(store, randomBytes(32), "localhost");
  const agentKeys = new LocalAgentKeys(store, randomBytes(32));
  const markets = new Markets(conn, USDC, ["SOL"]);
  const gas = new GasSponsor(keypairSigner(sponsor), rpcGasChain(conn), store, { ...gasLimitsFromEnv({}), opensPerOwnerPerDay: 2 });
  const live = new LiveAgent(conn, gas, USDC, markets, USDC); // the sponsor is the test mint's authority → faucet on
  const engine = new Engine({ store, brain: BRAIN as Brain, markets: () => markets.snapshot(), live, agentSigner: (w) => agentKeys.signer(w), toPubkey: (s) => new PublicKey(s), tickMs: 1000, log: () => {} });
  const core: AgentCore = { ...CORE, markets: async () => [...(await markets.snapshot()).values()].map(Markets.describe), wallet: (o, a) => live.walletView(o, a) };
  const server = startServer({ store, core, engine, agentOf: (w) => agentKeys.address(w) }, auth, store, { port: 0, allowedOrigins: [], publicUrl: "http://localhost", live, keys: agentKeys });
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  engine.run();
  const api = async (path: string, token: string | null, body?: unknown) => {
    const r = await fetch(base + path, { method: body === undefined ? "GET" : "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const j = (await r.json()) as Record<string, unknown>;
    if (!r.ok) throw new Error(`${path}: ${j.error}`);
    return j;
  };

  // 1. sign in with the wallet; 2. a personal key for "Claude"
  const { message } = (await api("/v1/auth/challenge", null, { wallet: owner.publicKey.toBase58() })) as { message: string };
  const { token } = (await api("/v1/auth/verify", null, { message, signature: signMsg(owner, message) })) as { token: string };
  const { key } = (await api("/v1/connections", token, { name: "Claude" })) as { key: string };
  log("signed in (no SOL, no password); personal MCP key created");

  // 3. the AI tool: markets → preview → save → request live
  const claude = new Client({ name: "claude", version: "1" });
  await claude.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${key}` } } }));
  const text = (r: unknown) => (r as { content: Array<{ text: string }> }).content[0]!.text;
  log("list_markets →", text(await claude.callTool({ name: "list_markets", arguments: {} })).split("\n")[0]);
  const spec = CORE.presets()[0]!.spec;
  log("preview_strategy →\n" + text(await claude.callTool({ name: "preview_strategy", arguments: { spec } })));
  const created = await claude.callTool({ name: "create_strategy", arguments: { spec } });
  const id = (created.structuredContent as { id: string }).id;
  log("request_live_trading →", text(await claude.callTool({ name: "request_live_trading", arguments: { strategy_id: id, per_trade_usd: 20, per_day_usd: 60, budget_usd: 200, days: 7 } })));

  // 4. no USDC yet → a plain refusal before the wallet is even asked; then the devnet faucet (sponsor pays)
  const noUsdc = await api(`/v1/requests/${id}/approve-tx`, token, {}).then(() => "built", (e: Error) => e.message);
  assert.match(noUsdc, /no test USDC yet/);
  const fa = (await api("/v1/faucet", token, {})) as { amountUsd: number };
  assert.equal(fa.amountUsd, 1_000);
  assert.equal(await bal(), 1_000n * USD);
  const again = await api("/v1/faucet", token, {}).then(() => "twice", (e: Error) => e.message);
  assert.match(again, /already got test USDC today/);
  log("no USDC → refused in plain words; faucet → 1,000 test USDC (once a day), owner still has 0 SOL");

  // 5. the owner approves: signs the sponsor-paid grant tx; we relay it (like a sign-only wallet)
  const { transaction } = (await api(`/v1/requests/${id}/approve-tx`, token, {})) as { transaction: string };
  const tx = Transaction.from(Buffer.from(transaction, "base64"));
  tx.partialSign(owner);
  const { signature } = (await api(`/v1/requests/${id}/submit`, token, { transaction: tx.serialize().toString("base64") })) as { signature: string };
  const agentPk = new PublicKey(agentKeys.address(owner.publicKey.toBase58())!);
  const g = await fetchAgentGrant(conn, owner.publicKey, agentPk);
  assert.ok(g && g.maxCollateralPerTrade === 20n * USD && g.maxLeverageBps === 30_000);
  assert.equal(await conn.getBalance(owner.publicKey), 0, "owner still has no SOL: the sponsor paid");
  const ok = await api(`/v1/requests/${id}/confirm`, token, {});
  assert.equal(ok.mode, "live");
  log("owner signed the limits on chain", signature.slice(0, 16), "→ strategy is LIVE");

  // 5. the engine opens on the next closed bar, through the agent key
  const before = await bal();
  const posPda = pda.position(keys.market, owner.publicKey);
  await until("agent opens a position", async () => !!(await conn.getAccountInfo(posPda)));
  const pos = (await fetchOne<Position>(conn, "Position", posPda))!;
  assert.equal(pos.collateral, 10n * USD);
  log(`agent opened LONG SOL: $10 collateral, ${Number(pos.notional) / 1e6} notional; owner paid ${Number(before - (await bal())) / 1e6} USDC (collateral + fee)`);

  // 6. price up 3 % → the rule closes → payout to the owner
  px = (px * 103n) / 100n;
  await until("agent closes at take profit", async () => !(await conn.getAccountInfo(posPda)));
  await sleep(1500);
  const closeRow = store.d.trades.filter((t) => t.action === "close").at(-1)!;
  log(`agent closed: ${closeRow.reason}; P&L ${closeRow.pnlUsd.toFixed(4)} fee ${closeRow.feeUsd.toFixed(4)}; owner balance ${Number(await bal()) / 1e6} USDC; tx ${closeRow.tx?.slice(0, 16)}`);
  engine.stop();

  // 7. the program refuses anything over the limits, whatever our code does
  const agent = await agentKeys.signer(owner.publicKey.toBase58());
  const k = { market: keys.market, feed: pda.feed(SOL_MINT), vault: pda.vault(keys.market), lpMint: pda.lpMint(keys.market), collateralMint: USDC };
  const tryOpen = async (collateral: bigint, lev: number) => {
    try {
      await sendSigned(conn, [ix.openPositionAsAgent(agent.publicKey, sponsor.publicKey, owner.publicKey, k, 0, collateral, lev, 0n)], [keypairSigner(sponsor), agent]);
      return "opened";
    } catch (e) {
      const logs = (e as { logs?: string[] }).logs ?? [];
      return logs.some((l) => /AccountNotInitialized/.test(l)) ? "refused: no permission (revoked)" : plainError(e, logs);
    }
  };
  const overTrade = await tryOpen(25n * USD, 20_000);
  const overLev = await tryOpen(10n * USD, 40_000);
  log("over the per-trade limit →", overTrade);
  log("over the leverage limit →", overLev);
  assert.match(overTrade, /per-trade/i);
  assert.match(overLev, /leverage/i);

  // 8. turn off from the page: the owner signs the sponsor-paid revoke; the agent can't trade any more
  const { transaction: rtx } = (await api("/v1/revoke-tx", token)) as { transaction: string };
  const rt = Transaction.from(Buffer.from(rtx, "base64"));
  rt.partialSign(owner);
  await api("/v1/revoke", token, { transaction: rt.serialize().toString("base64") });
  assert.equal(await fetchAgentGrant(conn, owner.publicKey, agentPk), null, "permission closed on chain");
  assert.equal(await conn.getBalance(owner.publicKey), 0, "owner still has no SOL");
  const afterRevoke = await tryOpen(5n * USD, 20_000);
  log("after revoke →", afterRevoke);
  assert.match(afterRevoke, /revoked/);

  log("activity:\n  " + store.d.activity.map((a) => `[${a.source}] ${a.text}`).join("\n  "));
  log("E2E PASSED");
  stopKeeper = true;
  await claude.close();
  server.close();
  process.exit(0);
}

main().catch((e) => {
  console.error("E2E FAILED:", e);
  process.exit(1);
});
