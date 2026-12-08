import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import { createHash, createPrivateKey, randomBytes, sign } from "node:crypto";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Auth } from "./auth";
import { LocalAgentKeys } from "./keys";
import { parseScopes, pkceMatches, redirectAllowed, validRedirectUri } from "./oauth";
import { startServer, type LiveChain } from "./server";
import { Store } from "./store";
import type { AgentCore, ToolCtx } from "./tools";

const SPEC = { name: "SOL breakout", market: "SOL", timeframe: "15m", entry: { collateral_usd: 10, leverage: 3 }, risk: { capital_usd: 100 } };
const core: AgentCore = {
  parseSpec: (s) => ((s as { market?: string }).market ? { ok: true, spec: s as typeof SPEC } : { ok: false, errors: ["market is required"] }),
  describe: (s) => [`Trades ${(s as typeof SPEC).market}.`],
  warnings: () => [],
  presets: () => [],
  backtest: async () => ({ pnlUsd: 0, returnPct: 0, maxDrawdownPct: 0, winRate: 0, trades: [] }),
  markets: async () => [{ market: "SOL", priceUsd: 200 }],
  wallet: async () => ({ grant: null }),
};
const store = new Store(null);
const auth = new Auth(store, randomBytes(32), "localhost");
const keys = new LocalAgentKeys(store, randomBytes(32));
const ctx: ToolCtx = { store, core, engine: { start: (s) => { s.status = "running"; }, pause: (s) => { s.status = "paused"; }, end: async () => "ended" }, agentOf: (w) => keys.address(w) };
const live: LiveChain = { buildGrantTx: async () => "", readGrant: async () => null };
const APP = "https://app.example";
const server = startServer(ctx, auth, store, { port: 0, allowedOrigins: [APP], publicUrl: "http://localhost", appUrl: APP, live, keys });
await new Promise((r) => server.once("listening", r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => server.close());

const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const owner = Keypair.generate();
const signWith = (kp: Keypair, msg: string) => {
  const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(kp.secretKey.subarray(0, 32))]);
  return sign(null, Buffer.from(msg, "utf8"), createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" })).toString("base64");
};
const json = async (path: string, init: RequestInit = {}) => {
  const r = await fetch(base + path, { redirect: "manual", ...init });
  const text = await r.text();
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    body = { text };
  }
  return { status: r.status, body, headers: r.headers };
};
const post = (path: string, body: unknown, token?: string) =>
  json(path, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
const form = (path: string, fields: Record<string, string>) =>
  json(path, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() });
const pkce = () => {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
};

let session = "";
let clientId = "";

async function authorizeAndApprove(opts: { challenge: string; state?: string; approve?: boolean }) {
  const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: opts.challenge, code_challenge_method: "S256", state: opts.state ?? "st1", scope: "read build paper request_live", resource: "http://localhost/mcp" });
  const a = await json(`/oauth/authorize?${q}`);
  assert.equal(a.status, 302);
  const loc = new URL(a.headers.get("location")!);
  assert.equal(`${loc.origin}${loc.pathname}`, `${APP}/authorize`);
  const request = loc.searchParams.get("request")!;
  const d = await post("/v1/oauth/decision", { request, approve: opts.approve ?? true }, session);
  assert.equal(d.status, 200);
  return { request, redirectTo: new URL(d.body.redirectTo as string) };
}

test("helpers: redirect rules, PKCE, scopes", () => {
  assert.ok(validRedirectUri("https://claude.ai/api/mcp/auth_callback"));
  assert.ok(validRedirectUri("http://localhost:3333/callback"));
  assert.ok(validRedirectUri("cursor://anysphere.cursor-retrieval/oauth/callback"));
  assert.ok(!validRedirectUri("http://evil.example/cb"));
  assert.ok(!validRedirectUri("javascript:alert(1)"));
  assert.ok(!validRedirectUri("https://x.example/cb#frag"));
  assert.ok(redirectAllowed(["http://127.0.0.1:1111/cb"], "http://127.0.0.1:2222/cb"), "loopback: any port");
  assert.ok(!redirectAllowed(["https://a.example/cb"], "https://a.example/cb2"));
  const { verifier, challenge } = pkce();
  assert.ok(pkceMatches(verifier, challenge));
  assert.ok(!pkceMatches(pkce().verifier, challenge));
  assert.deepEqual(parseScopes("read nonsense"), ["read"]);
  assert.deepEqual(parseScopes(""), ["read", "build", "paper", "request_live"]);
});

test("discovery: metadata documents and the 401 that starts sign-in", async () => {
  const pr = await json("/.well-known/oauth-protected-resource/mcp");
  assert.equal(pr.body.resource, "http://localhost/mcp");
  assert.deepEqual(pr.body.authorization_servers, ["http://localhost"]);
  assert.equal(pr.headers.get("access-control-allow-origin"), "*");
  const as = await json("/.well-known/oauth-authorization-server");
  assert.equal(as.body.token_endpoint, "http://localhost/oauth/token");
  assert.equal(as.body.registration_endpoint, "http://localhost/oauth/register");
  assert.deepEqual(as.body.code_challenge_methods_supported, ["S256"]);
  assert.equal((await json("/.well-known/openid-configuration")).body.issuer, "http://localhost");
  const r = await post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(r.status, 401);
  assert.match(r.headers.get("www-authenticate")!, /^Bearer resource_metadata="http:\/\/localhost\/\.well-known\/oauth-protected-resource\/mcp", scope="read build paper request_live"$/);
  const g = await json("/mcp");
  assert.equal(g.status, 401);
  assert.match(g.headers.get("www-authenticate")!, /resource_metadata=/);
});

test("registration: public clients with safe redirect URIs only", async () => {
  assert.equal((await post("/oauth/register", { client_name: "Claude", redirect_uris: ["http://evil.example/cb"] })).body.error, "invalid_redirect_uri");
  assert.equal((await post("/oauth/register", { client_name: "Claude", redirect_uris: ["javascript:alert(1)"] })).body.error, "invalid_redirect_uri");
  assert.equal((await post("/oauth/register", { client_name: "Claude" })).body.error, "invalid_client_metadata");
  assert.equal((await post("/oauth/register", { redirect_uris: [REDIRECT], token_endpoint_auth_method: "client_secret_post" })).body.error, "invalid_client_metadata");
  const r = await post("/oauth/register", { client_name: "Claude", redirect_uris: [REDIRECT] });
  assert.equal(r.status, 201);
  clientId = r.body.client_id as string;
  assert.match(clientId, /^akc_[0-9a-f]{32}$/);
  assert.equal(r.body.token_endpoint_auth_method, "none");
});

test("authorize: unknown client / wrong redirect are shown, never redirected; bad PKCE goes back to the tool", async () => {
  const { challenge } = pkce();
  const unknown = await json(`/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: "akc_nope", redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256" })}`);
  assert.equal(unknown.status, 400);
  assert.match(unknown.body.text as string, /Unknown client/);
  const wrong = await json(`/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: "https://evil.example/cb", code_challenge: challenge, code_challenge_method: "S256" })}`);
  assert.equal(wrong.status, 400);
  const plain = await json(`/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "plain", state: "s" })}`);
  assert.equal(plain.status, 302);
  const back = new URL(plain.headers.get("location")!);
  assert.equal(`${back.origin}${back.pathname}`, REDIRECT);
  assert.equal(back.searchParams.get("error"), "invalid_request");
  assert.equal(back.searchParams.get("state"), "s");
  const res = await json(`/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", resource: "https://other.example/mcp" })}`);
  assert.equal(new URL(res.headers.get("location")!).searchParams.get("error"), "invalid_target");
});

test("full flow: sign in → consent → code → token → MCP as \"Claude\" → refresh (rotation) → revoke", async () => {
  const c = await post("/v1/auth/challenge", { wallet: owner.publicKey.toBase58() });
  const msg = c.body.message as string;
  session = (await post("/v1/auth/verify", { message: msg, signature: signWith(owner, msg) })).body.token as string;

  const { verifier, challenge } = pkce();
  const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", state: "xyz" });
  const request = new URL((await json(`/oauth/authorize?${q}`)).headers.get("location")!).searchParams.get("request")!;

  // consent page API
  assert.equal((await json(`/v1/oauth/request?${new URLSearchParams({ request })}`)).status, 401, "needs a signed-in wallet");
  const info = await json(`/v1/oauth/request?${new URLSearchParams({ request })}`, { headers: { authorization: `Bearer ${session}`, origin: APP } });
  assert.equal(info.status, 200);
  assert.equal(info.body.clientName, "Claude");
  assert.equal(info.body.client, "claude");
  assert.equal(info.body.redirectHost, "claude.ai");
  assert.deepEqual(info.body.scopes, ["read", "build", "paper", "request_live"]);
  assert.match((info.body.scopeLabels as Record<string, string>).request_live ?? "", /approve/);
  assert.equal(info.headers.get("access-control-allow-origin"), APP);
  const tampered = await json(`/v1/oauth/request?${new URLSearchParams({ request: request.slice(0, -3) + "AAA" })}`, { headers: { authorization: `Bearer ${session}` } });
  assert.equal(tampered.status, 400);

  const d = await post("/v1/oauth/decision", { request, approve: true }, session);
  const back = new URL(d.body.redirectTo as string);
  assert.equal(`${back.origin}${back.pathname}`, REDIRECT);
  assert.equal(back.searchParams.get("state"), "xyz");
  assert.equal(back.searchParams.get("iss"), "http://localhost");
  const code = back.searchParams.get("code")!;
  assert.ok(code.length >= 40);
  assert.ok(!JSON.stringify(store.d).includes(code), "codes are stored hashed");

  // token
  const t = await form("/oauth/token", { grant_type: "authorization_code", code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: verifier });
  assert.equal(t.status, 200);
  assert.equal(t.body.token_type, "Bearer");
  assert.equal(t.body.expires_in, 3600);
  const access = t.body.access_token as string;
  const refresh = t.body.refresh_token as string;
  assert.match(refresh, /^akr_/);
  assert.ok(!JSON.stringify(store.d).includes(refresh), "refresh tokens are stored hashed");
  // the code is single-use
  const again = await form("/oauth/token", { grant_type: "authorization_code", code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: verifier });
  assert.equal(again.body.error, "invalid_grant");

  // MCP with the access token: tools work and actions are labelled with the tool's name
  const client = new Client({ name: "claude-ai", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${access}` } } }));
  assert.ok((await client.listTools()).tools.some((x) => x.name === "create_strategy"));
  await client.callTool({ name: "create_strategy", arguments: { spec: SPEC } });
  await client.close();
  assert.ok(store.d.activity.some((a) => a.source === "Claude" && a.wallet === owner.publicKey.toBase58()));
  assert.ok(store.d.activity.some((a) => a.source === "Arqen app" && /connected Claude/.test(a.text)));

  // listed with the personal keys, no secrets
  const list = (await json("/v1/connections", { headers: { authorization: `Bearer ${session}` } })).body.connections as Array<Record<string, unknown>>;
  const oauthRow = list.find((x) => x.kind === "oauth")!;
  assert.equal(oauthRow.name, "Claude");
  assert.equal(oauthRow.client, "claude");
  assert.equal(oauthRow.refreshTokenHash, undefined);
  assert.equal(oauthRow.keyHash, undefined);

  // re-approving the same tool reuses its connection
  const p2 = pkce();
  const code2 = (await authorizeAndApprove({ challenge: p2.challenge })).redirectTo.searchParams.get("code")!;
  const t2 = await form("/oauth/token", { grant_type: "authorization_code", code: code2, client_id: clientId, redirect_uri: REDIRECT, code_verifier: p2.verifier });
  assert.equal(t2.status, 200);
  assert.equal(store.d.connections.filter((x) => x.kind === "oauth" && !x.revokedAt).length, 1);
  // …and the newer refresh token replaces the older one
  assert.equal((await form("/oauth/token", { grant_type: "refresh_token", refresh_token: refresh, client_id: clientId })).body.error, "invalid_grant");

  // refresh rotation
  const r1 = await form("/oauth/token", { grant_type: "refresh_token", refresh_token: t2.body.refresh_token as string, client_id: clientId });
  assert.equal(r1.status, 200);
  assert.equal((await form("/oauth/token", { grant_type: "refresh_token", refresh_token: t2.body.refresh_token as string })).body.error, "invalid_grant", "old refresh token is dead");
  const access2 = r1.body.access_token as string;
  const ok = await post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }, access2);
  assert.notEqual(ok.status, 401);

  // forged access token
  const forged = access2.slice(0, -4) + (access2.endsWith("AAAA") ? "BBBB" : "AAAA");
  assert.equal((await post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }, forged)).status, 401);

  // the tool disconnects itself: access dies at once
  assert.equal((await form("/oauth/revoke", { token: r1.body.refresh_token as string })).status, 200);
  assert.equal((await post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }, access2)).status, 401);
  assert.equal((await form("/oauth/token", { grant_type: "refresh_token", refresh_token: r1.body.refresh_token as string })).body.error, "invalid_grant");
});

test("negatives: wrong PKCE verifier burns the code; wrong redirect; decline; owner revokes in the app", async () => {
  const p = pkce();
  const code = (await authorizeAndApprove({ challenge: p.challenge })).redirectTo.searchParams.get("code")!;
  const bad = await form("/oauth/token", { grant_type: "authorization_code", code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: pkce().verifier });
  assert.equal(bad.body.error, "invalid_grant");
  assert.match(bad.body.error_description as string, /PKCE/);
  const after = await form("/oauth/token", { grant_type: "authorization_code", code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: p.verifier });
  assert.equal(after.body.error, "invalid_grant", "a failed attempt burns the code");

  const p2 = pkce();
  const code2 = (await authorizeAndApprove({ challenge: p2.challenge })).redirectTo.searchParams.get("code")!;
  assert.equal((await form("/oauth/token", { grant_type: "authorization_code", code: code2, client_id: clientId, redirect_uri: "https://claude.ai/other", code_verifier: p2.verifier })).body.error, "invalid_grant");

  const declined = (await authorizeAndApprove({ challenge: pkce().challenge, approve: false })).redirectTo;
  assert.equal(declined.searchParams.get("error"), "access_denied");
  assert.equal(declined.searchParams.get("code"), null);

  assert.equal((await form("/oauth/token", { grant_type: "password", username: "x" })).body.error, "unsupported_grant_type");

  // the owner revokes the tool in the Arqen app → its access token stops working
  const p3 = pkce();
  const code3 = (await authorizeAndApprove({ challenge: p3.challenge })).redirectTo.searchParams.get("code")!;
  const t = await form("/oauth/token", { grant_type: "authorization_code", code: code3, client_id: clientId, redirect_uri: REDIRECT, code_verifier: p3.verifier });
  const access = t.body.access_token as string;
  assert.notEqual((await post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }, access)).status, 401);
  const conn = store.d.connections.find((x) => x.kind === "oauth" && !x.revokedAt)!;
  assert.equal((await json(`/v1/connections/${conn.id}`, { method: "DELETE", headers: { authorization: `Bearer ${session}` } })).status, 200);
  assert.equal((await post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }, access)).status, 401);
  assert.equal((await form("/oauth/token", { grant_type: "refresh_token", refresh_token: t.body.refresh_token as string })).body.error, "invalid_grant");
});
