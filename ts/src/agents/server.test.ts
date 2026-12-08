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
import { Store, type StrategyRow } from "./store";
import type { AgentCore, ToolCtx } from "./tools";

const signWith = (kp: Keypair, msg: string) => {
  const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(kp.secretKey.subarray(0, 32))]);
  return sign(null, Buffer.from(msg, "utf8"), createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" })).toString("base64");
};

const SPEC = { name: "SOL breakout", market: "SOL", timeframe: "15m", entry: { collateral_usd: 10, leverage: 3 }, risk: { capital_usd: 100 } };
const core: AgentCore = {
  parseSpec: (s) => ((s as { market?: string }).market ? { ok: true, spec: s as typeof SPEC } : { ok: false, errors: ["market is required"] }),
  describe: (s) => [`Trades ${(s as typeof SPEC).market} at ${(s as typeof SPEC).entry.leverage}x.`],
  warnings: () => [],
  presets: () => [{ id: "p1", title: "SOL breakout", spec: SPEC }],
  backtest: async () => ({ pnlUsd: 1.5, returnPct: 1.5, maxDrawdownPct: 2, winRate: 0.5, trades: [] }),
  markets: async () => [{ market: "SOL", priceUsd: 200 }],
  wallet: async () => ({ grant: null }),
};

const store = new Store(null);
const auth = new Auth(store, randomBytes(32), "localhost");
const keys = new LocalAgentKeys(store, randomBytes(32));
let grant: Awaited<ReturnType<LiveChain["readGrant"]>> = null;
const started: string[] = [];
const ctx: ToolCtx = {
  store, core,
  engine: { start: (s) => { s.status = "running"; started.push(`${s.id}:${s.mode}`); }, pause: (s) => { s.status = "paused"; }, end: async (s) => { s.status = "ended"; return "ended"; } },
  agentOf: (w) => keys.address(w),
};
const live: LiveChain = { buildGrantTx: async () => "dW5zaWduZWQ=", readGrant: async () => grant };
const server = startServer(ctx, auth, store, { port: 0, allowedOrigins: [], publicUrl: "http://localhost", live, keys });
await new Promise((r) => server.once("listening", r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => server.close());

const owner = Keypair.generate();
const api = async (path: string, token: string | null, body?: unknown, method = body === undefined ? "GET" : "POST") => {
  const r = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
};

let token = "";
let key = "";

test("wallet sign-in over HTTP, then a personal key for an AI tool", async () => {
  const c = await api("/v1/auth/challenge", null, { wallet: owner.publicKey.toBase58() });
  const msg = c.body.message as string;
  const v = await api("/v1/auth/verify", null, { message: msg, signature: signWith(owner, msg) });
  assert.equal(v.status, 200);
  token = v.body.token as string;
  assert.equal((await api("/v1/me", null)).status, 401);
  const me = await api("/v1/me", token);
  assert.equal(me.body.wallet, owner.publicKey.toBase58());
  const conn = await api("/v1/connections", token, { name: "Claude" });
  key = conn.body.key as string;
  assert.match(conn.body.link as string, /^http:\/\/localhost\/mcp\/ak_/);
});

test("an AI tool over MCP: lists tools, previews, saves, practices, requests live (labelled with its name)", async () => {
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${key}` } } }));
  const tools = (await client.listTools()).tools.map((t) => t.name);
  for (const n of ["preview_strategy", "test_strategy", "create_strategy", "start_paper_trading", "request_live_trading"]) assert.ok(tools.includes(n), n);
  const text = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]!.text);
  assert.match(text(await client.callTool({ name: "preview_strategy", arguments: { spec: SPEC } })), /Trades SOL at 3x/);
  const bad = await client.callTool({ name: "preview_strategy", arguments: { spec: { name: "x" } } });
  assert.equal(bad.isError, true);
  const created = await client.callTool({ name: "create_strategy", arguments: { spec: SPEC } });
  const id = (created.structuredContent as { id: string }).id;
  await client.callTool({ name: "start_paper_trading", arguments: { strategy_id: id } });
  assert.deepEqual(started, [`${id}:paper`]);
  const req = await client.callTool({ name: "request_live_trading", arguments: { strategy_id: id, per_trade_usd: 10, per_day_usd: 30, budget_usd: 100, days: 7 } });
  assert.match(text(req), /signing these limits on chain/);
  assert.ok(store.d.activity.some((a) => a.source === "Claude" && /requested live trading/.test(a.text)));
  await client.close();
});

test("the personal link works as a key; wrong or revoked keys are refused", async () => {
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp/${key}`)));
  assert.ok((await client.listTools()).tools.length > 5);
  await client.close();
  const r = await fetch(`${base}/mcp`, { method: "POST", headers: { authorization: "Bearer ak_nope", "content-type": "application/json" }, body: "{}" });
  assert.equal(r.status, 401);
  const conns = (await api("/v1/connections", token)).body.connections as Array<{ id: string }>;
  await api(`/v1/connections/${conns[0]!.id}`, token, undefined, "DELETE");
  const r2 = await fetch(`${base}/mcp/${key}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(r2.status, 401);
});

test("approval: unsigned tx for the owner, confirm only once the grant is on chain, stale rules refused", async () => {
  const s = store.d.strategies[0] as StrategyRow;
  const tx = await api(`/v1/requests/${s.id}/approve-tx`, token, {});
  assert.equal(tx.body.transaction, "dW5zaWduZWQ=");
  assert.deepEqual((tx.body.caps as Record<string, number>).maxLeverage, 3);
  const early = await api(`/v1/requests/${s.id}/confirm`, token, {});
  assert.equal(early.status, 400);
  assert.match(early.body.error as string, /doesn't match|missing/);
  grant = { perTradeUsd: 50, perDayUsd: 30, maxLeverage: 3, expiresAt: 0, paused: false }; // per-trade above the request
  assert.equal((await api(`/v1/requests/${s.id}/confirm`, token, {})).status, 400);
  grant = { perTradeUsd: 10, perDayUsd: 30, maxLeverage: 3, expiresAt: 0, paused: false };
  const ok = await api(`/v1/requests/${s.id}/confirm`, token, {});
  assert.equal(ok.body.mode, "live");
  assert.equal(s.mode, "live");
  // a new request, then the rules change → approval refused
  s.liveRequest = { ...s.liveRequest!, status: "pending" };
  s.specHash = "changed";
  const stale = await api(`/v1/requests/${s.id}/approve-tx`, token, {});
  assert.equal(stale.status, 400);
  assert.match(stale.body.error as string, /rules changed/);
});

test("another wallet can't see or touch my strategy", async () => {
  const other = Keypair.generate();
  const c = await api("/v1/auth/challenge", null, { wallet: other.publicKey.toBase58() });
  const t2 = (await api("/v1/auth/verify", null, { message: c.body.message, signature: signWith(other, c.body.message as string) })).body.token as string;
  const s = store.d.strategies[0] as StrategyRow;
  assert.equal((await api(`/v1/strategies/${s.id}`, t2)).status, 400);
  assert.equal((await api(`/v1/strategies/${s.id}/pause`, t2, {})).status, 400);
});
