// Real money on Solana tokens through the app and AI tools: the AI can only ask; the owner opens the agent wallet,
// approves, withdraws (always to themselves) and stops. Withdrawals have no AI tool at all.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import { createPrivateKey, randomBytes, sign } from "node:crypto";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Auth } from "./auth";
import { LocalAgentKeys } from "./keys";
import { startServer, type LiveChain } from "./server";
import type { SpotExec, SpotWalletView } from "./spot";
import { Store } from "./store";
import type { AgentCore, ToolCtx } from "./tools";

const signWith = (kp: Keypair, msg: string) => {
  const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(kp.secretKey.subarray(0, 32))]);
  return sign(null, Buffer.from(msg, "utf8"), createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" })).toString("base64");
};

const MINT = Keypair.generate().publicKey.toBase58();
const SPEC = { name: "token dip", market: MINT, timeframe: "5m", direction: "long", entry: { collateral_usd: 20, leverage: 1 }, risk: { capital_usd: 100 } };
const core: AgentCore = {
  parseSpec: (s) => ({ ok: true, spec: s as typeof SPEC }),
  describe: () => ["Buys the token on a dip."],
  warnings: () => [],
  presets: () => [],
  backtest: async () => ({ pnlUsd: 0, returnPct: 0, maxDrawdownPct: 0, winRate: 0, trades: [] }),
  markets: async () => [],
  wallet: async () => ({ grant: null }),
};

const store = new Store(null);
const auth = new Auth(store, randomBytes(32), "localhost");
const keys = new LocalAgentKeys(store, randomBytes(32));
const withdrawals: string[] = [];
let wallet: string | null = null;
let sol = 0;
let viewStuck = false;
const spot: SpotExec = {
  address: async () => wallet,
  ensure: async () => (wallet ??= Keypair.generate().publicKey.toBase58()),
  buy: async () => assert.fail("no trading here"),
  sell: async () => assert.fail("no trading here"),
  holding: async () => 0n,
  view: async (): Promise<SpotWalletView> => (viewStuck ? new Promise<SpotWalletView>(() => {}) : { wallet, sol, solUsd: 200, tokens: [], usage: null, limits: { perTradeUsd: 25, perDayUsd: 100, maxWalletUsd: 250, swapsPerDay: 150 }, paused: false }),
  withdraw: async (o, asset, amount) => (withdrawals.push(`${o} ${asset} ${amount}`), { signature: "wd1", to: o }),
};
const started: string[] = [];
const ctx: ToolCtx = {
  store, core, spot,
  engine: { start: (s) => { s.status = "running"; started.push(`${s.id}:${s.mode}`); }, pause: (s) => { s.status = "paused"; }, end: async (s) => { s.status = "ended"; return "ended"; } },
  agentOf: (w) => keys.address(w),
};
const live: LiveChain = { buildGrantTx: async () => assert.fail("a token never uses the perps grant"), readGrant: async () => null };
const server = startServer(ctx, auth, store, { port: 0, allowedOrigins: [], publicUrl: "http://localhost", live, keys });
await new Promise((r) => server.once("listening", r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => server.close());

const owner = Keypair.generate();
const api = async (path: string, token: string | null, body?: unknown, method = body === undefined ? "GET" : "POST") => {
  const r = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
};
const text = (r: unknown) => (r as { content: Array<{ text: string }> }).content[0]!.text;

let token = "";
let key = "";
let id = "";

test("sign in; the AI tool has no way to withdraw", async () => {
  const c = await api("/v1/auth/challenge", null, { wallet: owner.publicKey.toBase58() });
  const msg = c.body.message as string;
  token = (await api("/v1/auth/verify", null, { message: msg, signature: signWith(owner, msg) })).body.token as string;
  key = (await api("/v1/connections", token, { name: "Claude" })).body.key as string;
  assert.equal((await api("/v1/me", token)).body.spot, true);
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${key}` } } }));
  const tools = (await client.listTools()).tools.map((t) => t.name);
  assert.ok(!tools.some((t) => /withdraw|transfer|send/i.test(t)), tools.join(","));
  // the AI's key is not a session: the app's money routes refuse it
  assert.equal((await api("/v1/spot/withdraw", key, { asset: "SOL", amount: "all" })).status, 401);
  assert.equal((await api("/v1/spot/wallet", key, {})).status, 401);
  await client.close();
});

test("AI requests real money on a token: leverage or shorts are refused, limits are capped to the beta", async () => {
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${key}` } } }));
  const lev = await client.callTool({ name: "create_strategy", arguments: { spec: { ...SPEC, entry: { collateral_usd: 20, leverage: 3 } } } });
  const levId = (lev.structuredContent as { id: string }).id;
  const r1 = await client.callTool({ name: "request_live_trading", arguments: { strategy_id: levId, per_trade_usd: 20, per_day_usd: 100, budget_usd: 250 } });
  assert.equal(r1.isError, true);
  assert.match(text(r1), /no leverage/);
  const both = await client.callTool({ name: "create_strategy", arguments: { spec: { ...SPEC, direction: "both" } } });
  const r2 = await client.callTool({ name: "request_live_trading", arguments: { strategy_id: (both.structuredContent as { id: string }).id, per_trade_usd: 20, per_day_usd: 100, budget_usd: 250 } });
  assert.match(text(r2), /can only buy/);

  const created = await client.callTool({ name: "create_strategy", arguments: { spec: SPEC } });
  id = (created.structuredContent as { id: string }).id;
  const r3 = await client.callTool({ name: "request_live_trading", arguments: { strategy_id: id, per_trade_usd: 500, per_day_usd: 5_000, budget_usd: 10_000 } });
  assert.ok(!r3.isError, text(r3));
  assert.match(text(r3), /lowered to the beta limits/);
  const req = store.strategy(owner.publicKey.toBase58(), id).liveRequest!;
  assert.equal(req.kind, "spot");
  assert.deepEqual({ t: req.caps.perTradeUsd, d: req.caps.perDayUsd, b: req.caps.budgetUsd, l: req.caps.maxLeverage }, { t: 25, d: 100, b: 250, l: 1 });
  assert.equal(store.strategy(owner.publicKey.toBase58(), id).mode, "paper", "asking never starts real money");
  await client.close();
});

test("the owner approves: needs the agent wallet and SOL; the perps signing path is refused for it", async () => {
  assert.match((await api(`/v1/requests/${id}/approve-tx`, token, {})).body.error as string, /agent wallet/);
  assert.match((await api(`/v1/requests/${id}/approve-spot`, token, {})).body.error as string, /Open your agent wallet/);
  const opened = await api("/v1/spot/wallet", token, {});
  assert.equal(opened.status, 200);
  assert.equal(opened.body.wallet, wallet);
  assert.match((await api(`/v1/requests/${id}/approve-spot`, token, {})).body.error as string, /Add SOL/);
  sol = 0.2; // $40
  const ok = await api(`/v1/requests/${id}/approve-spot`, token, {});
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.mode, "live");
  assert.ok(started.includes(`${id}:live`));
});

test("withdraw goes to the signed-in wallet only; bad input is refused", async () => {
  const me = owner.publicKey.toBase58();
  const r = await api("/v1/spot/withdraw", token, { asset: "SOL", amount: "all", to: Keypair.generate().publicKey.toBase58() });
  assert.equal(r.status, 200);
  assert.equal(r.body.to, me);
  assert.deepEqual(withdrawals, [`${me} SOL all`]);
  assert.equal((await api("/v1/spot/withdraw", token, { asset: "not-a-mint" })).status, 400);
  assert.equal((await api("/v1/spot/withdraw", token, { asset: "SOL", amount: "-5" })).status, 400);
  assert.equal((await api("/v1/spot/withdraw", token, { asset: "SOL", amount: "1e9" })).status, 400);
  await api("/v1/spot/withdraw", token, { asset: MINT, amount: "123456" });
  assert.equal(withdrawals.at(-1), `${me} ${MINT} 123456`);
});

test("stop pauses every real-money token strategy", async () => {
  const r = await api("/v1/spot/stop", token, {});
  assert.equal(r.body.paused, 1);
  assert.equal(store.strategy(owner.publicKey.toBase58(), id).status, "paused");
});

test("beta allowlist: an owner not on it sees no spot, can't open a wallet, and the AI can't file a spot request", async () => {
  ctx.spotAllowed = (w) => w === "someone-else";
  try {
    assert.equal((await api("/v1/me", token)).body.spot, false);
    assert.equal((await api("/v1/spot", token)).status, 404);
    assert.equal((await api("/v1/spot/wallet", token, {})).status, 404);
    assert.equal((await api("/v1/spot/withdraw", token, { asset: "SOL" })).status, 404);
    const client = new Client({ name: "test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${key}` } } }));
    const created = await client.callTool({ name: "create_strategy", arguments: { spec: SPEC } });
    const r = await client.callTool({ name: "request_live_trading", arguments: { strategy_id: (created.structuredContent as { id: string }).id, per_trade_usd: 20, per_day_usd: 100, budget_usd: 250 } });
    assert.equal(r.isError, true);
    assert.match(text(r), /isn't open yet/);
    await client.close();
  } finally {
    ctx.spotAllowed = undefined;
  }
  assert.equal((await api("/v1/me", token)).body.spot, true);
});

test("the app's main data call never waits more than 3 s on the agent wallet", async () => {
  viewStuck = true;
  try {
    const t0 = Date.now();
    const me = await api("/v1/me", token);
    const ms = Date.now() - t0;
    assert.equal(me.status, 200);
    assert.ok(ms < 4_000, `took ${ms} ms`);
    assert.equal((me.body.overview as { spotWallet?: unknown }).spotWallet, null);
  } finally {
    viewStuck = false;
  }
});
