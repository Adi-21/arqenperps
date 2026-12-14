// Arqen Agents HTTP server: MCP for AI tools + a small REST API for the Arqen app.
//   POST /mcp                  MCP (stateless streamable HTTP); auth: "Authorization: Bearer <OAuth access token | ak_… key>"
//                              no/invalid token → 401 + WWW-Authenticate, which starts "connect with one URL" in the AI tool
//   POST /mcp/ak_…             the same, for AI tools that only take a link (the link works like a key)
//   OAuth (see oauth.ts): /.well-known/oauth-protected-resource[/mcp], /.well-known/oauth-authorization-server[/mcp],
//     /.well-known/openid-configuration, POST /oauth/register, GET /oauth/authorize (→ {appUrl}/authorize?request=…),
//     POST /oauth/token, POST /oauth/revoke; consent page API: GET /v1/oauth/request?request=, POST /v1/oauth/decision
//   POST /v1/auth/challenge    {wallet} → {message}            sign it with the wallet (no transaction, no cost)
//   POST /v1/auth/verify       {message, signature} → {token}  7-day session (Authorization: Bearer <token>)
//   GET  /v1/me                owner, agent key, strategies, live requests, on-chain wallet
//   GET|POST|DELETE /v1/connections[/:id]   personal MCP keys (shown once), revoke
//   GET  /v1/strategies/:id    strategy + trades;  PUT /v1/strategies/:id {spec} (edit);  POST /v1/strategies/:id/{pause,resume,end}
//   POST /v1/requests/:strategyId/approve-tx   → unsigned tx (token allowance + on-chain agent grant) for the owner
//   POST /v1/requests/:strategyId/confirm      {signature} → checks the grant on chain, then the strategy goes live
//   POST /v1/requests/:strategyId/reject
//   POST /v1/faucet (devnet test USDC), GET /v1/revoke-tx + POST /v1/revoke (turn the agent off on chain)
//   Real money on Solana tokens (spot, from the owner's agent wallet; owner session only, never AI tools):
//   GET  /v1/spot                       agent wallet: address (deposit SOL), balances, today's use of the limits
//   POST /v1/spot/wallet                opens the owner's agent wallet (one per owner)
//   POST /v1/spot/withdraw              {asset: "SOL"|mint, amount: "all"|raw} → always to the signed-in wallet
//   POST /v1/spot/stop                  pauses every real-money token strategy (sells/exits keep running)
//   POST /v1/requests/:strategyId/approve-spot   the owner approves a spot request: the strategy goes live
//   GET  /v1/activity, GET /health
//   public: GET /v1/presets, GET /v1/tokens/search?q=, GET /v1/scanner?list=new|trending|movers&venue=all|launchpads|dexes
//   POST /v1/backtest {spec, days?}, POST /v1/strategies {spec}, GET /v1/strategies
//     (spec.market "auto" + spec.universe {list, venue, min_liquidity_usd}: the token is picked from the live scanner)
//   POST /v1/strategies/:id/{practice,request-live}
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Auth } from "./auth";
import type { AgentKeys } from "./keys";
import { OAuth, type OAuthResult } from "./oauth";
import { ALL_SCOPES, UserError, type Scope, type Store } from "./store";
import { addTweak, approveTweak, removeTweak, runTool, spotFor, TOOLS, type Caller, type ToolCtx, type ToolOut } from "./tools";
import { TweakInput } from "./tweaks";
import { CATALOG } from "./catalog";
import { isArqenMarket } from "./spec";
import { isVenueMarket } from "./venue-ids";
import { scanTokens, searchToken, type ScanList, type ScanVenue, type TokenView } from "./tokens";

// ── Auto-pick: spec.market = "auto" + spec.universe → the token on the live scanner that fits the strategy ──
const LISTS: readonly ScanList[] = ["new", "trending", "movers"];
const VENUES: readonly ScanVenue[] = ["all", "launchpads", "dexes"];
export interface PickedToken { mint: string; symbol: string; dex: string | null; liquidityUsd: number }
/** Best token for a universe: liquid enough, priced, then most traded (fresh launches) or first in the list. */
export function pickFromScanner(tokens: readonly TokenView[], minLiquidityUsd: number, list: ScanList): TokenView | null {
  const ok = tokens.filter((t) => t.priceUsd && t.priceUsd > 0 && t.liquidityUsd >= minLiquidityUsd && t.pools.length);
  if (!ok.length) return null;
  return list === "new" ? [...ok].sort((a, b) => b.volume24hUsd - a.volume24hUsd)[0]! : ok[0]!;
}
async function autoCandidates(spec: Record<string, unknown>): Promise<TokenView[]> {
  const universe = spec.universe as { list?: string; venue?: string; min_liquidity_usd?: number } | undefined;
  const list = LISTS.includes(universe?.list as ScanList) ? (universe!.list as ScanList) : "trending";
  const venue = VENUES.includes(universe?.venue as ScanVenue) ? (universe!.venue as ScanVenue) : "all";
  const minLiq = Math.max(0, Number(universe?.min_liquidity_usd ?? 10_000) || 0);
  const out: TokenView[] = [];
  for (const v of venue === "all" ? (["all"] as ScanVenue[]) : [venue, "all" as ScanVenue]) {
    let rest = [...(await scanTokens(list, v)).tokens];
    for (let best = pickFromScanner(rest, minLiq, list); best && out.length < 3; best = pickFromScanner(rest, minLiq, list)) {
      if (!out.some((t) => t.mint === best!.mint)) out.push(best);
      rest = rest.filter((t) => t.mint !== best!.mint);
    }
    if (out.length) break;
  }
  if (!out.length) throw new UserError("No token on the live scanner fits this strategy right now. Try again in a minute, or choose a token yourself.");
  return out;
}
function withToken(spec: Record<string, unknown>, t: TokenView): { spec: unknown; picked: PickedToken } {
  const { universe: _u, ...rest } = spec;
  const name = typeof rest.name === "string" && rest.name ? `${rest.name} · ${t.symbol}`.slice(0, 80) : undefined;
  return { spec: { ...rest, market: t.arqenMarket ?? t.mint, ...(name ? { name } : {}) }, picked: { mint: t.mint, symbol: t.symbol, dex: t.pools[0]?.dex ?? null, liquidityUsd: t.liquidityUsd } };
}
const isAuto = (spec: unknown): spec is Record<string, unknown> => !!spec && typeof spec === "object" && (spec as { market?: unknown }).market === "auto";
const dropUniverse = (spec: unknown) => {
  if (!spec || typeof spec !== "object" || !("universe" in spec)) return spec;
  const { universe: _u, ...rest } = spec as Record<string, unknown>;
  return rest;
};
/** Auto-pick for a backtest: the first candidate with enough history (a minutes-old launch has none yet). */
async function backtestAuto(spec: unknown, run: (spec: unknown) => Promise<Record<string, unknown>>): Promise<Record<string, unknown>> {
  if (!isAuto(spec)) return run(dropUniverse(spec));
  let last: unknown;
  for (const t of await autoCandidates(spec)) {
    const w = withToken(spec, t);
    try {
      return { ...(await run(w.spec)), pickedToken: w.picked, spec: w.spec };
    } catch (e) {
      last = e;
      if (!(e instanceof Error && /Not enough market history/.test(e.message))) throw e;
    }
  }
  throw last instanceof Error ? last : new UserError("Not enough market history for this test yet.");
}
async function resolveAuto(spec: unknown): Promise<{ spec: unknown; picked: PickedToken | null }> {
  if (!isAuto(spec)) return { spec: dropUniverse(spec), picked: null };
  return withToken(spec, (await autoCandidates(spec))[0]!);
}
/** A search answers within 8 s; a slow one keeps filling the cache and the page asks again. */
async function searchWithin(q: string, ms = 8_000): Promise<{ tokens: TokenView[]; loading?: true }> {
  let timer: NodeJS.Timeout | undefined;
  const slow = new Promise<null>((r) => { timer = setTimeout(() => r(null), ms); });
  const search = searchToken(q);
  search.catch(() => undefined); // a late failure after the timeout must not go unhandled
  try {
    const out = await Promise.race([search, slow]);
    return out ? { tokens: out } : { tokens: [], loading: true };
  } finally {
    clearTimeout(timer);
  }
}

export interface LiveChain {
  /** Unsigned tx (base64) the owner signs: token allowance for `budget` + the agent grant with these caps. */
  buildGrantTx(owner: string, agent: string, caps: { perTradeUsd: number; perDayUsd: number; maxLeverage: number; budgetUsd: number; days: number }, market: string): Promise<string>;
  /** The grant on chain, or null. */
  readGrant(owner: string, agent: string): Promise<{ perTradeUsd: number; perDayUsd: number; maxLeverage: number; expiresAt: number; paused: boolean } | null>;
  /** Relays an approval or turn-off tx the owner signed (only our own sponsor-signed transactions). */
  submitSigned?(owner: string, b64: string): Promise<string>;
  /** Unsigned tx (base64) the owner signs to turn the agent off (clears the allowance, closes the permission). */
  buildRevokeTx?(owner: string, agent: string): Promise<string>;
  /** Devnet only: test USDC to the owner's wallet. */
  readonly faucetEnabled?: boolean;
  faucet?(owner: string): Promise<{ signature: string; amountUsd: number }>;
}

export interface ServerOpts {
  port: number;
  allowedOrigins: string[];
  /** Public base URL, used to build the personal MCP link; also the OAuth issuer. */
  publicUrl: string;
  /** Where AI tools reach MCP + OAuth (the address users paste), e.g. https://perps.arqen.trade (it forwards /mcp, /oauth/*,
   *  /.well-known/oauth-* here). Default: publicUrl. */
  mcpBaseUrl?: string;
  /** The Arqen app: hosts the OAuth consent page (/authorize) and the docs. Default https://perps.arqen.trade. */
  appUrl?: string;
  live: LiveChain;
  keys: AgentKeys;
  /** Static web page (sign in, connect AI, approvals, live view). Returns false if the path isn't one of its files. */
  web?: (pathname: string, res: ServerResponse) => boolean;
  /** Gas sponsor state for /health (address, balance, spend, paused). */
  gasStatus?: () => Promise<unknown>;
}

export const INSTRUCTIONS = `Arqen Agents runs AI trading agents on Arqen perps (Solana). The user's own wallet holds the money; a deterministic engine trades the rules you set; limits the user signs on chain cap what the agent can ever do. Gas is paid by Arqen.

How to help the user:
1. Understand their idea. Look at list_markets and list_presets for the exact strategy format. Any Solana token works for backtests and practice: find it with search_token or scan_tokens (DEXes and launchpads) and use its address as the market; real money runs on Arqen markets. Perps on Hyperliquid and Aster run with practice USDC: write the market as HL:BTC or ASTER:ETH (any perp the venue lists; list_markets shows the majors).
2. Build a spec and call preview_strategy. Show the user the plain-English rules it returns (those lines are exactly what the engine does) and any warnings. Ask before changing their numbers.
3. Test it with test_strategy: it replays the strategy on real Solana market history with real fees, borrow and liquidation rules.
4. create_strategy saves it; start_paper_trading runs it with practice money on live prices.
5. Follow it with get_overview, get_strategy, list_trades.
6. Real money only when the user asks: request_live_trading files a request with limits. The user approves it in the Arqen app by signing those limits on chain. You cannot start live trading yourself; never say it started unless get_strategy shows mode "live".
Amounts are US dollars (USDC). Every action you take is labelled with your name in the user's activity.`;

const send = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
  res.end(JSON.stringify(body));
};
async function readJson(req: IncomingMessage, limit = 256_000): Promise<unknown> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > limit) throw new UserError("Request too large.");
    chunks.push(c as Buffer);
  }
  if (!n) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new UserError("Body must be JSON.");
  }
}

/** OAuth token/revoke bodies are form-encoded (RFC 6749); JSON is accepted too. Only string values are kept. */
async function readForm(req: IncomingMessage): Promise<Record<string, string | undefined>> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > 16_000) throw new UserError("Request too large.");
    chunks.push(c as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  let raw: Record<string, unknown> = {};
  if ((req.headers["content-type"] ?? "").includes("application/json")) {
    try {
      raw = (JSON.parse(text || "{}") as Record<string, unknown>) ?? {};
    } catch {
      raw = {};
    }
  } else raw = Object.fromEntries(new URLSearchParams(text));
  return Object.fromEntries(Object.entries(raw).filter(([, v]) => typeof v === "string")) as Record<string, string>;
}

const WELL_KNOWN_RESOURCE = new Set(["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]);
const WELL_KNOWN_AS = new Set(["/.well-known/oauth-authorization-server", "/.well-known/oauth-authorization-server/mcp", "/.well-known/openid-configuration"]);
const OAUTH_PUBLIC = new Set(["/oauth/register", "/oauth/token", "/oauth/revoke"]);
/** Discovery + token endpoints are called by AI tools (some from a browser): open CORS, no cookies are ever used. */
const PUBLIC_CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type, authorization, mcp-protocol-version", "access-control-allow-methods": "GET, POST, OPTIONS" };

/** Per-key sliding window: 60 calls per minute. */
class Limiter {
  private hits = new Map<string, number[]>();
  ok(key: string, max = 60, windowMs = 60_000) {
    const now = Date.now();
    const h = (this.hits.get(key) ?? []).filter((t) => now - t < windowMs);
    h.push(now);
    this.hits.set(key, h);
    return h.length <= max;
  }
}

export function mcpServerFor(ctx: ToolCtx, who: Caller): McpServer {
  const server = new McpServer({ name: "arqen-agents", title: "Arqen Agents", version: "0.1.0" }, { instructions: INSTRUCTIONS });
  for (const t of TOOLS) {
    server.registerTool(
      t.name,
      { title: t.title, description: t.description, inputSchema: t.input, annotations: { readOnlyHint: !!t.readOnly } },
      async (args: unknown) => toContent(await runTool(ctx, who, t, args)),
    );
  }
  return server;
}
const toContent = (o: ToolOut) =>
  o.isError
    ? { content: [{ type: "text" as const, text: o.summary }], isError: true }
    : { content: [{ type: "text" as const, text: o.data ? `${o.summary}\n\n${JSON.stringify(o.data)}` : o.summary }], ...(o.data ? { structuredContent: o.data } : {}) };

export function startServer(ctx: ToolCtx, auth: Auth, store: Store, o: ServerOpts) {
  const limiter = new Limiter();
  const mcpBase = (o.mcpBaseUrl || o.publicUrl).replace(/\/$/, "");
  const oauth = new OAuth(store, auth.subKey("oauth"), mcpBase, (o.appUrl ?? "https://perps.arqen.trade").replace(/\/$/, ""));
  const sendOAuth = (res: ServerResponse, r: OAuthResult, headers: Record<string, string>) => {
    if ("location" in r) return void res.writeHead(302, { location: r.location, "cache-control": "no-store" }).end();
    if ("text" in r) return void res.writeHead(r.status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...headers }).end(r.text);
    return send(res, r.status, r.json, headers);
  };
  const server = createServer(async (req, res) => {
    const origin = req.headers.origin ?? "";
    const url = new URL(req.url ?? "/", "http://x");
    const publicPath = WELL_KNOWN_RESOURCE.has(url.pathname) || WELL_KNOWN_AS.has(url.pathname) || OAUTH_PUBLIC.has(url.pathname);
    const cors: Record<string, string> = publicPath
      ? PUBLIC_CORS
      : o.allowedOrigins.includes(origin)
        ? { "access-control-allow-origin": origin, "access-control-allow-headers": "content-type, authorization, mcp-protocol-version", "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS", "access-control-expose-headers": "www-authenticate", vary: "origin" }
        : {};
    if (req.method === "OPTIONS") return void res.writeHead(204, cors).end();
    const ip = (req.headers["cf-connecting-ip"] as string | undefined) ?? req.socket.remoteAddress ?? "?";
    try {
      if (req.method === "GET" && o.web && !url.pathname.startsWith("/v1/") && !url.pathname.startsWith("/mcp") && o.web(url.pathname, res)) return;
      if (url.pathname === "/health") {
        const gas = o.gasStatus ? await o.gasStatus().catch(() => null) : undefined;
        return send(res, 200, { ok: true, strategies: store.d.strategies.length, running: store.d.strategies.filter((s) => s.status === "running").length, gas }, cors);
      }

      // ── OAuth: "connect with one URL" ──
      if (req.method === "GET" && WELL_KNOWN_RESOURCE.has(url.pathname)) return send(res, 200, oauth.resourceMetadata(), cors);
      if (req.method === "GET" && WELL_KNOWN_AS.has(url.pathname)) return send(res, 200, oauth.asMetadata(), cors);
      if (url.pathname === "/oauth/authorize" && req.method === "GET") return sendOAuth(res, oauth.authorize(Object.fromEntries(url.searchParams)), {});
      if (OAUTH_PUBLIC.has(url.pathname)) {
        if (req.method !== "POST") return send(res, 405, { error: "invalid_request", error_description: "Use POST." }, cors);
        if (url.pathname === "/oauth/register") {
          if (!limiter.ok(`oauth-reg:${ip}`, 20)) return send(res, 429, { error: "slow_down", error_description: "Too many requests; slow down." }, cors);
          return sendOAuth(res, oauth.register(await readJson(req, 16_000).catch(() => ({}))), cors);
        }
        const b = await readForm(req);
        if (url.pathname === "/oauth/token") {
          if (!limiter.ok(`oauth-tok:${ip}:${b.client_id ?? ""}`, 60)) return send(res, 429, { error: "slow_down", error_description: "Too many requests; slow down." }, cors);
          return sendOAuth(res, oauth.token(b), cors);
        }
        if (!limiter.ok(`oauth-rev:${ip}`, 30)) return send(res, 429, { error: "slow_down", error_description: "Too many requests; slow down." }, cors);
        return sendOAuth(res, oauth.revoke(b), cors);
      }

      // ── MCP ──
      if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) {
        const pathKey = url.pathname.length > 5 ? url.pathname.slice(5) : null; // "/mcp/" alone = no key in the path
        const bearer = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "").trim();
        const conn = pathKey ? auth.connectionForKey(pathKey) : bearer.startsWith("ak_") ? auth.connectionForKey(bearer) : oauth.connectionForAccessToken(bearer);
        if (!conn)
          return send(
            res,
            401,
            { error: "invalid_token", error_description: "Connect Arqen Agents from your AI tool (paste the MCP URL and sign in), or use a valid personal link." },
            { ...cors, "www-authenticate": oauth.challengeHeader(req.method === "POST") },
          );
        if (!limiter.ok(`mcp:${conn.id}`)) return send(res, 429, { error: "Too many requests; slow down." }, cors);
        if (req.method !== "POST") return send(res, 405, { error: "Use POST." }, cors);
        const body = await readJson(req, 1_000_000);
        const who: Caller = { wallet: conn.wallet, source: conn.name, scopes: conn.scopes };
        const mcp = mcpServerFor(ctx, who);
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        res.on("close", () => { void transport.close(); void mcp.close(); });
        for (const [k, v] of Object.entries(cors)) res.setHeader(k, v);
        await mcp.connect(transport);
        await transport.handleRequest(req as IncomingMessage & { auth?: never }, res, body);
        return;
      }

      // ── REST ──
      const wallet = auth.session((req.headers.authorization ?? "").replace(/^Bearer\s+/i, ""));
      // signed-in pages refresh every 2 s: limit per wallet; anonymous calls (sign-in) per IP
      if (!(wallet ? limiter.ok(`w:${wallet}`, 400) : limiter.ok(`ip:${ip}`, 60))) return send(res, 429, { error: "Too many requests; slow down." }, cors);
      // public: the strategy catalog, token search and the scanner (no account needed to look around)
      if (url.pathname === "/v1/presets" && req.method === "GET") {
        return send(res, 200, { presets: CATALOG.map(({ id, name, tagline, description, category, risk, needsToken, spec }) => ({ id, name, tagline, description, category, risk, needsToken, spec })) }, cors);
      }
      if (url.pathname === "/v1/tokens/search" && req.method === "GET") {
        return send(res, 200, await searchWithin(url.searchParams.get("q") ?? ""), cors);
      }
      if (url.pathname === "/v1/scanner" && req.method === "GET") {
        const list = (url.searchParams.get("list") ?? "trending") as ScanList;
        const venue = (url.searchParams.get("venue") ?? "all") as ScanVenue;
        const r = await scanTokens(list, venue); // from cache at once; a cold list waits ≤ 6 s, then loading: true
        return send(res, 200, r.loading ? { tokens: r.tokens, loading: true } : { tokens: r.tokens }, cors);
      }
      if (url.pathname === "/v1/auth/challenge" && req.method === "POST") {
        const b = (await readJson(req)) as { wallet?: string };
        return send(res, 200, auth.challenge(String(b.wallet ?? "")), cors);
      }
      if (url.pathname === "/v1/auth/verify" && req.method === "POST") {
        const b = (await readJson(req)) as { message?: string; signature?: string };
        return send(res, 200, auth.verify(String(b.message ?? ""), String(b.signature ?? "")), cors);
      }
      if (!wallet) return send(res, 401, { error: "Sign in with your wallet first." }, cors);
      if (url.pathname === "/v1/oauth/request" && req.method === "GET") return send(res, 200, oauth.requestInfo(url.searchParams.get("request")), cors);
      if (url.pathname === "/v1/oauth/decision" && req.method === "POST") {
        if (!limiter.ok(`oauth-dec:${wallet}`, 20)) return send(res, 429, { error: "Too many requests; slow down." }, cors);
        const b = (await readJson(req, 16_000)) as { request?: unknown; approve?: unknown };
        return send(res, 200, oauth.decision(wallet, b.request, b.approve), cors);
      }
      const who: Caller = { wallet, source: "Arqen app", scopes: ALL_SCOPES, owner: true };
      const parts = url.pathname.split("/").filter(Boolean); // v1, x, id, action

      if (url.pathname === "/v1/me" && req.method === "GET") {
        auth.ensureOwner(wallet);
        const out = await runTool(ctx, who, TOOLS.find((t) => t.name === "get_overview")!, {});
        return send(res, 200, {
          wallet, agent: o.keys.address(wallet), faucet: !!o.live.faucetEnabled, spot: !!spotFor(ctx, wallet), overview: out.data ?? null,
          requests: store.strategiesOf(wallet).filter((s) => s.liveRequest).map((s) => ({ strategyId: s.id, name: s.name, rules: ctx.core.describe(s.spec), current: s.liveRequest!.specHash === s.specHash, ...s.liveRequest })),
        }, cors);
      }
      const spot = spotFor(ctx, wallet);
      if (parts[1] === "spot" && spot) {
        auth.ensureOwner(wallet);
        if (!parts[2] && req.method === "GET") return send(res, 200, await spot.view(wallet), cors);
        if (parts[2] === "wallet" && req.method === "POST") {
          if (!limiter.ok(`spot-open:${wallet}`, 10)) return send(res, 429, { error: "Too many requests; slow down." }, cors);
          const address = await spot.ensure(wallet);
          store.log(wallet, "Arqen app", "opened the agent wallet for token trading");
          return send(res, 200, { wallet: address }, cors);
        }
        if (parts[2] === "withdraw" && req.method === "POST") {
          if (!limiter.ok(`spot-wd:${wallet}`, 10)) return send(res, 429, { error: "Too many requests; slow down." }, cors);
          const b = (await readJson(req, 4_000)) as { asset?: unknown; amount?: unknown };
          const asset = b.asset === "SOL" ? "SOL" : typeof b.asset === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(b.asset) ? b.asset : null;
          if (!asset) throw new UserError("Choose SOL or a token to withdraw.");
          const amount = b.amount === "all" || b.amount === undefined ? "all" : typeof b.amount === "string" && /^[1-9]\d{0,25}$/.test(b.amount) ? BigInt(b.amount) : null;
          if (amount === null) throw new UserError("The amount must be \"all\" or a whole number of the token's smallest units.");
          // an open trade's tokens: withdrawing them makes the strategy close it as "left the wallet"
          const r = await spot.withdraw(wallet, asset, amount);
          store.log(wallet, "Arqen app", `withdrew ${amount === "all" ? "all" : amount.toString()} ${asset === "SOL" ? "SOL" : asset} from the agent wallet to ${r.to}`);
          return send(res, 200, r, cors);
        }
        if (parts[2] === "stop" && req.method === "POST") {
          let n = 0;
          for (const s of store.strategiesOf(wallet)) {
            const sm = String((s.spec as { market?: string }).market ?? "");
            if (s.mode === "live" && s.status === "running" && !isArqenMarket(sm) && !isVenueMarket(sm)) {
              ctx.engine.pause(s, "the owner stopped real-money token trading");
              n++;
            }
          }
          store.log(wallet, "Arqen app", `stopped real-money token trading (${n} strategies paused)`);
          return send(res, 200, { ok: true, paused: n }, cors);
        }
      }
      if (url.pathname === "/v1/faucet" && req.method === "POST") {
        if (!o.live.faucet || !o.live.faucetEnabled) return send(res, 404, { error: "Test USDC is only on devnet." }, cors);
        auth.ensureOwner(wallet);
        const r = await o.live.faucet(wallet);
        store.log(wallet, "Arqen app", `got ${r.amountUsd} test USDC`);
        return send(res, 200, r, cors);
      }
      if (url.pathname === "/v1/revoke-tx" && req.method === "GET") {
        const agent = o.keys.address(wallet);
        if (!agent || !o.live.buildRevokeTx) return send(res, 400, { error: "You have no agent to turn off." }, cors);
        return send(res, 200, { transaction: await o.live.buildRevokeTx(wallet, agent) }, cors);
      }
      if (url.pathname === "/v1/revoke" && req.method === "POST" && o.live.submitSigned) {
        const b = (await readJson(req, 64_000)) as { transaction?: string };
        const sig = await o.live.submitSigned(wallet, String(b.transaction ?? ""));
        for (const s of store.strategiesOf(wallet)) if (s.mode === "live" && s.status === "running") ctx.engine.pause(s, "the owner turned the agent off");
        store.log(wallet, "Arqen app", "turned the agent off on chain");
        return send(res, 200, { ok: true, signature: sig }, cors);
      }
      if (parts[1] === "connections") {
        if (req.method === "GET")
          return send(res, 200, {
            connections: store.d.connections
              .filter((c) => c.wallet === wallet && !c.revokedAt)
              .map(({ keyHash: _k, refreshTokenHash: _r, oauthClientId: _o, ...c }) => ({ ...c, kind: c.kind ?? "link" })),
          }, cors);
        if (req.method === "POST") {
          const b = (await readJson(req)) as { name?: string; scopes?: Scope[] };
          const scopes = (b.scopes ?? [...ALL_SCOPES]).filter((s) => ALL_SCOPES.includes(s));
          const { connection, key } = auth.createConnection(wallet, String(b.name ?? "AI tool"), scopes);
          store.log(wallet, "Arqen app", `connected ${connection.name}`);
          return send(res, 200, { connection: { ...connection, keyHash: undefined }, key, link: `${mcpBase}/mcp/${key}` }, cors);
        }
        if (req.method === "DELETE" && parts[2]) {
          auth.revokeConnection(wallet, parts[2]);
          store.log(wallet, "Arqen app", "revoked a connection");
          return send(res, 200, { ok: true }, cors);
        }
      }
      // the app's own buttons run the same tools the AI uses (same checks, same activity log, source "Arqen app")
      const toolRest = async (name: string, args: unknown) => {
        const out = await runTool(ctx, who, TOOLS.find((t) => t.name === name)!, args);
        if (out.isError) throw new UserError(out.summary);
        return out.data ?? {};
      };
      if (url.pathname === "/v1/read" && req.method === "GET") {
        const q = url.searchParams;
        const horizon = Number.isFinite(Number(q.get("horizon"))) && q.get("horizon") ? Math.min(48, Math.max(1, Math.round(Number(q.get("horizon"))))) : 4;
        return send(res, 200, { read: await toolRest("analyze_market", { market: q.get("market") ?? "SOL", timeframe: q.get("timeframe") ?? "15m", horizon }) }, cors);
      }
      if (url.pathname === "/v1/backtest" && req.method === "POST") {
        const b = (await readJson(req)) as { spec?: unknown; days?: number };
        const days = Number.isFinite(Number(b.days)) ? Math.min(30, Math.max(1, Math.round(Number(b.days)))) : 7; // default 7, clamped 1–30
        return send(res, 200, await backtestAuto(b.spec, (spec) => toolRest("test_strategy", { spec, days }) as Promise<Record<string, unknown>>), cors);
      }
      if (url.pathname === "/v1/strategies" && req.method === "POST") {
        const b = (await readJson(req)) as { spec?: unknown };
        const auto = await resolveAuto(b.spec);
        const strategy = await toolRest("create_strategy", { spec: auto.spec });
        return send(res, 200, { strategy: auto.picked ? { ...strategy, pickedToken: auto.picked } : strategy }, cors);
      }
      if (url.pathname === "/v1/strategies" && req.method === "GET") {
        return send(res, 200, await toolRest("list_strategies", {}), cors);
      }
      if (parts[1] === "strategies" && parts[2]) {
        const s = store.strategy(wallet, parts[2]);
        if (req.method === "POST" && parts[3] === "practice") return send(res, 200, { strategy: await toolRest("start_paper_trading", { strategy_id: s.id }) }, cors);
        if (req.method === "POST" && parts[3] === "request-live") {
          const b = (await readJson(req)) as Record<string, unknown>;
          return send(res, 200, await toolRest("request_live_trading", { ...b, strategy_id: s.id }), cors);
        }
        // changes while it runs, the cash-out goal, close one trade (the owner: applied at once)
        if (parts[3] === "tweaks") {
          const strategyNow = async () => (await runTool(ctx, who, TOOLS.find((t) => t.name === "get_strategy")!, { strategy_id: s.id })).data ?? {};
          if (req.method === "POST" && !parts[4]) {
            // accepts {kind, ...fields} or {kind, params: {...fields}}
            const raw = (await readJson(req)) as Record<string, unknown> | null;
            const p = raw?.params;
            const body = raw && p && typeof p === "object" && !Array.isArray(p) ? { kind: raw.kind, ...(p as Record<string, unknown>) } : raw;
            const parsed = TweakInput.safeParse(body);
            if (!parsed.success) return send(res, 400, { error: parsed.error.issues.map((i) => i.message).join(" ") }, cors);
            addTweak(ctx, who, s, parsed.data);
            return send(res, 200, { strategy: await strategyNow() }, cors);
          }
          if (req.method === "DELETE" && parts[4] && !parts[5]) {
            removeTweak(ctx, who, s, parts[4]);
            return send(res, 200, { strategy: await strategyNow() }, cors);
          }
          if (req.method === "POST" && parts[4] && parts[5] === "approve") {
            approveTweak(ctx, who, s, parts[4]);
            return send(res, 200, { strategy: await strategyNow() }, cors);
          }
        }
        if (req.method === "PUT" && parts[3] === "goal") {
          const b = (await readJson(req)) as { take_home_usd?: number | null; floor_usd?: number | null };
          return send(res, 200, { strategy: await toolRest("set_goal", { strategy_id: s.id, take_home_usd: b.take_home_usd ?? null, floor_usd: b.floor_usd ?? null }) }, cors);
        }
        if (req.method === "POST" && parts[3] === "close-trade") {
          const out = await runTool(ctx, who, TOOLS.find((t) => t.name === "close_trade")!, { strategy_id: s.id });
          if (out.isError) throw new UserError(out.summary);
          return send(res, 200, { message: out.summary, strategy: out.data ?? {} }, cors);
        }
        if (req.method === "PUT" && !parts[3]) {
          const b = (await readJson(req)) as { spec?: unknown };
          return send(res, 200, { strategy: await toolRest("update_strategy", { strategy_id: s.id, spec: dropUniverse(b.spec) }) }, cors);
        }
        if (req.method === "GET") {
          const out = await runTool(ctx, who, TOOLS.find((t) => t.name === "get_strategy")!, { strategy_id: s.id });
          return send(res, 200, out.data ?? {}, cors);
        }
        if (req.method === "POST" && parts[3] === "pause") { ctx.engine.pause(s, "paused by the owner"); return send(res, 200, { ok: true }, cors); }
        if (req.method === "POST" && parts[3] === "resume") { s.pausedReason = undefined; s.failures = 0; ctx.engine.start(s); store.log(wallet, "Arqen app", `resumed ${s.name}`); return send(res, 200, { ok: true }, cors); }
        if (req.method === "POST" && parts[3] === "end") return send(res, 200, { message: await ctx.engine.end(s) }, cors);
      }
      if (parts[1] === "requests" && parts[2] && req.method === "POST") {
        const s = store.strategy(wallet, parts[2]);
        const r = s.liveRequest;
        if (!r || r.status !== "pending") throw new UserError("There is no pending request for this strategy.");
        if (r.specHash !== s.specHash || r.version !== s.version) {
          r.status = "stale";
          store.save();
          throw new UserError("The rules changed after this request was made. Ask your AI tool to request again, then review the new rules.");
        }
        if (parts[3] === "approve-spot") {
          if (r.kind !== "spot" || !spot) throw new UserError("This request is approved by signing on chain.");
          const view = await spot.view(wallet);
          if (!view.wallet) throw new UserError("Open your agent wallet and add SOL first.");
          if (view.paused) throw new UserError("New token buys are paused right now. Try again later.");
          const need = r.caps.perTradeUsd / (view.solUsd ?? Infinity) + 0.01;
          if (view.sol < need) throw new UserError(`Add SOL to your agent wallet first: one buy needs about ${need.toFixed(3)} SOL (with 0.01 SOL kept for fees); it has ${view.sol.toFixed(4)}.`);
          r.status = "approved";
          r.decidedAt = Date.now();
          s.mode = "live";
          s.position = null;
          s.failures = 0;
          ctx.engine.start(s);
          store.log(wallet, "Arqen app", `approved real-money spot trading for ${s.name}`);
          return send(res, 200, { ok: true, strategy: s.id, mode: s.mode }, cors);
        }
        if (r.kind === "spot" && parts[3] !== "reject") throw new UserError("Approve this one in your agent wallet.");
        if (parts[3] === "approve-tx") {
          const agent = await o.keys.ensure(wallet); // the owner's agent key is assigned on the first approval
          const tx = await o.live.buildGrantTx(wallet, agent, r.caps, (s.spec as { market: string }).market);
          return send(res, 200, { transaction: tx, caps: r.caps, rules: ctx.core.describe(s.spec) }, cors);
        }
        if (parts[3] === "submit" && o.live.submitSigned) {
          const b = (await readJson(req, 64_000)) as { transaction?: string };
          const sig = await o.live.submitSigned(wallet, String(b.transaction ?? ""));
          return send(res, 200, { ok: true, signature: sig }, cors);
        }
        if (parts[3] === "confirm") {
          const agent = o.keys.address(wallet);
          const g = agent ? await o.live.readGrant(wallet, agent) : null;
          const want = r.caps;
          if (!g || g.paused || g.perTradeUsd > want.perTradeUsd + 1e-6 || g.perDayUsd > want.perDayUsd + 1e-6 || g.maxLeverage > want.maxLeverage) {
            throw new UserError("The on-chain permission is missing or doesn't match this request yet. Wait a few seconds and try again.");
          }
          r.status = "approved";
          r.decidedAt = Date.now();
          s.mode = "live";
          s.position = null;
          s.failures = 0;
          ctx.engine.start(s);
          store.log(wallet, "Arqen app", `approved live trading for ${s.name}`);
          return send(res, 200, { ok: true, strategy: s.id, mode: s.mode }, cors);
        }
        if (parts[3] === "reject") {
          r.status = "rejected";
          r.decidedAt = Date.now();
          store.log(wallet, "Arqen app", `rejected live trading for ${s.name}`);
          return send(res, 200, { ok: true }, cors);
        }
      }
      if (url.pathname === "/v1/activity" && req.method === "GET") {
        return send(res, 200, { activity: store.d.activity.filter((a) => a.wallet === wallet).slice(-100).reverse() }, cors);
      }
      return send(res, 404, { error: "Not found." }, cors);
    } catch (e) {
      if (e instanceof UserError) return send(res, 400, { error: e.message }, cors);
      console.error(JSON.stringify({ t: new Date().toISOString(), e: "http_error", path: url.pathname.replace(/ak_[A-Za-z0-9_-]+/, "ak_…"), err: String(e) }));
      return send(res, 500, { error: "Something went wrong on our side. Nothing was changed." }, cors);
    }
  });
  server.listen(o.port);
  return server;
}
