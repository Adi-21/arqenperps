// "Connect with one URL" for AI tools (MCP authorization): OAuth 2.1 metadata (RFC 8414 + RFC 9728), dynamic client
// registration (RFC 7591), authorization code + PKCE (S256 only), refresh-token rotation, revocation (RFC 7009).
// Public clients only (no client secrets): Claude, ChatGPT, Codex, Cursor…
//
// The user pastes {mcpBaseUrl}/mcp (e.g. https://perps.arqen.trade/mcp) into their AI tool. The tool registers itself, then sends the user to /oauth/authorize,
// which redirects to the Arqen app's consent page ({appUrl}/authorize?request=…). There the user is signed in with their
// wallet and approves; the app posts the decision and follows `redirectTo` back to the tool with a one-time code.
// An approved tool is a Connection (kind "oauth") named after the tool: listed and revocable with the personal keys,
// and every action it takes is labelled with that name in the activity.
//
// At rest: refresh tokens and codes are stored only as sha256; access tokens are HMAC-signed (never stored) and checked
// against the connection on every call, so revoking a connection kills access at once.
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { ALL_SCOPES, newId, UserError, type Connection, type Scope, type Store } from "./store";

export const ACCESS_TTL_SECONDS = 3600;
export const REFRESH_PREFIX = "akr_";
export const ACCESS_PREFIX = "aat_";
const CODE_TTL_MS = 5 * 60_000;
const REQUEST_TTL_MS = 15 * 60_000;
const MAX_TOOLS_PER_WALLET = 20;
const MAX_CLIENTS = 5_000;
const DANGEROUS_SCHEMES = new Set(["javascript:", "data:", "file:", "vbscript:", "blob:", "about:", "ftp:"]);
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

export type ClientKind = "claude" | "chatgpt" | "codex" | "grok" | "antigravity" | "cursor" | "other";
export const CLIENT_LABELS: Record<ClientKind, string> = {
  claude: "Claude",
  chatgpt: "ChatGPT",
  codex: "Codex",
  grok: "Grok",
  antigravity: "Antigravity",
  cursor: "Cursor",
  other: "AI tool",
};
export const SCOPE_LABELS: Record<Scope, string> = {
  read: "See your strategies, positions, trades, activity and wallet balance",
  build: "Create, edit and test strategies",
  paper: "Start practice trading (test money) and pause any strategy",
  request_live: "Ask you to approve real-money trading (you approve in the Arqen app by signing limits in your wallet)",
};

/** Best-effort mapping from an OAuth client_name to a known tool. */
export function clientKindFromName(name: string | null | undefined): ClientKind {
  const n = (name ?? "").toLowerCase();
  if (!n) return "other";
  if (n.includes("claude") || n.includes("anthropic")) return "claude";
  if (n.includes("chatgpt") || n.includes("openai")) return n.includes("codex") ? "codex" : "chatgpt";
  if (n.includes("codex")) return "codex";
  if (n.includes("grok") || n.includes("xai") || n.includes("x.ai")) return "grok";
  if (n.includes("antigravity") || n.includes("gemini") || n.includes("google")) return "antigravity";
  if (n.includes("cursor")) return "cursor";
  return "other";
}

export interface OAuthClient {
  id: string;
  name: string;
  redirectUris: string[];
  createdAt: number;
}
export interface OAuthCode {
  codeHash: string;
  clientId: string;
  wallet: string;
  redirectUri: string;
  codeChallenge: string;
  scopes: Scope[];
  resource: string | null;
  expiresAt: number;
  usedAt?: number;
}
interface AuthorizeRequest {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state: string | null;
  scopes: Scope[];
  resource: string | null;
  exp: number;
}

export const sha256Hex = (s: string) => createHash("sha256").update(s).digest("hex");
export const randomToken = (prefix = "") => `${prefix}${randomBytes(32).toString("base64url")}`;

/** RFC 7636 S256: BASE64URL(SHA256(verifier)) compared in constant time. */
export function pkceMatches(verifier: string, challenge: string): boolean {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  const a = Buffer.from(createHash("sha256").update(verifier).digest("base64url"));
  const b = Buffer.from(challenge);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** https anywhere; http only on loopback; private-use schemes for native apps (RFC 8252). */
export function validRedirectUri(raw: string): boolean {
  if (raw.length > 2_000) return false;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.hash) return false;
  if (u.protocol === "https:") return true;
  if (u.protocol === "http:") return LOOPBACK.has(u.hostname);
  return !DANGEROUS_SCHEMES.has(u.protocol) && /^[a-z][a-z0-9+.-]*:$/.test(u.protocol);
}

/** Exact match, except loopback redirects may use any port (RFC 8252 §7.3). */
export function redirectAllowed(registered: string[], requested: string): boolean {
  if (registered.includes(requested)) return true;
  let r: URL;
  try {
    r = new URL(requested);
  } catch {
    return false;
  }
  if (r.protocol !== "http:" || !LOOPBACK.has(r.hostname)) return false;
  return registered.some((x) => {
    try {
      const u = new URL(x);
      return u.protocol === "http:" && u.hostname === r.hostname && u.pathname === r.pathname && u.search === r.search;
    } catch {
      return false;
    }
  });
}

/** Requested scopes we know; none asked (or none known) = all of them. Real money is always ask-only. */
export const parseScopes = (raw: string | undefined): Scope[] => {
  const asked = (raw ?? "").split(/\s+/).filter(Boolean);
  const known = ALL_SCOPES.filter((s) => asked.includes(s));
  return known.length ? known : [...ALL_SCOPES];
};

export type OAuthResult =
  | { status: number; json: unknown }
  | { status: 302; location: string }
  | { status: 400; text: string };

const oauthError = (status: number, error: string, description: string): OAuthResult => ({ status, json: { error, error_description: description } });
const b64u = (b: Buffer) => b.toString("base64url");

export class OAuth {
  readonly mcpUrl: string;
  constructor(
    private readonly store: Store,
    /** 32 bytes, used only for OAuth (derive it from the service secret). */
    private readonly secret: Buffer,
    /** The agents API's public base URL = the issuer. */
    readonly issuer: string,
    /** The Arqen app (consent page + docs). */
    readonly appUrl: string,
    private readonly now: () => number = Date.now,
  ) {
    this.mcpUrl = `${issuer}/mcp`;
    store.d.oauthClients ??= [];
    store.d.oauthCodes ??= [];
  }

  // ── signed blobs (HMAC-SHA256, one key per purpose) ──
  private key(label: string) {
    return createHmac("sha256", this.secret).update(`arqen-agents:${label}`).digest();
  }
  private sign(label: string, payload: object, prefix = "") {
    const body = b64u(Buffer.from(JSON.stringify(payload)));
    return `${prefix}${body}.${b64u(createHmac("sha256", this.key(label)).update(body).digest())}`;
  }
  private open<T>(label: string, token: string, prefix = ""): T | null {
    if (!token.startsWith(prefix) || token.length > 8_000) return null;
    const [body, mac] = token.slice(prefix.length).split(".");
    if (!body || !mac) return null;
    const want = createHmac("sha256", this.key(label)).update(body).digest();
    const got = Buffer.from(mac, "base64url");
    if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
    try {
      const p = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as T & { exp?: number };
      return typeof p.exp === "number" && p.exp > this.now() ? p : null;
    } catch {
      return null;
    }
  }

  // ── metadata ──
  resourceMetadata() {
    return {
      resource: this.mcpUrl,
      authorization_servers: [this.issuer],
      scopes_supported: [...ALL_SCOPES],
      bearer_methods_supported: ["header"],
      resource_name: "Arqen Agents",
      resource_documentation: `${this.appUrl}/docs`,
    };
  }
  asMetadata() {
    return {
      issuer: this.issuer,
      authorization_endpoint: `${this.issuer}/oauth/authorize`,
      token_endpoint: `${this.issuer}/oauth/token`,
      registration_endpoint: `${this.issuer}/oauth/register`,
      revocation_endpoint: `${this.issuer}/oauth/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      revocation_endpoint_auth_methods_supported: ["none"],
      scopes_supported: [...ALL_SCOPES],
      service_documentation: `${this.appUrl}/docs`,
    };
  }
  /** WWW-Authenticate for /mcp without a valid token: starts the sign-in flow in the AI tool. */
  challengeHeader(withScope = true) {
    const meta = `${this.issuer}/.well-known/oauth-protected-resource/mcp`;
    return withScope ? `Bearer resource_metadata="${meta}", scope="${ALL_SCOPES.join(" ")}"` : `Bearer resource_metadata="${meta}"`;
  }

  // ── RFC 7591 dynamic client registration ──
  register(body: unknown): OAuthResult {
    const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
    const uris = b.redirect_uris;
    if (!Array.isArray(uris) || !uris.length || uris.length > 10 || !uris.every((u) => typeof u === "string"))
      return oauthError(400, "invalid_client_metadata", "redirect_uris is required.");
    if (b.client_name !== undefined && (typeof b.client_name !== "string" || b.client_name.length > 100))
      return oauthError(400, "invalid_client_metadata", "client_name must be text (100 characters at most).");
    const bad = (uris as string[]).find((u) => !validRedirectUri(u));
    if (bad) return oauthError(400, "invalid_redirect_uri", `Redirect URI not allowed: ${bad.slice(0, 200)}`);
    if (b.token_endpoint_auth_method !== undefined && b.token_endpoint_auth_method !== "none")
      return oauthError(400, "invalid_client_metadata", "Only public clients (token_endpoint_auth_method=none) are supported.");
    const name = (typeof b.client_name === "string" ? b.client_name.trim() : "").slice(0, 100) || "AI tool";
    const client: OAuthClient = { id: `akc_${randomUUID().replaceAll("-", "")}`, name, redirectUris: uris as string[], createdAt: this.now() };
    const list = this.store.d.oauthClients!;
    list.push(client);
    if (list.length > MAX_CLIENTS) {
      // Drop the oldest registrations nobody connected with (open registration must not grow the file forever).
      const used = new Set(this.store.d.connections.map((c) => c.oauthClientId).filter(Boolean));
      const drop = list.filter((c) => !used.has(c.id)).slice(0, list.length - MAX_CLIENTS);
      const gone = new Set(drop.map((c) => c.id));
      this.store.d.oauthClients = list.filter((c) => !gone.has(c.id));
    }
    this.store.save();
    return {
      status: 201,
      json: {
        client_id: client.id,
        client_id_issued_at: Math.floor(client.createdAt / 1000),
        client_name: name,
        redirect_uris: client.redirectUris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        scope: ALL_SCOPES.join(" "),
      },
    };
  }

  private client(id: string | undefined) {
    return id ? (this.store.d.oauthClients ?? []).find((c) => c.id === id) ?? null : null;
  }

  // ── authorization endpoint: validate, then send the user to the consent page ──
  authorize(q: Record<string, string | undefined>): OAuthResult {
    const client = this.client(q.client_id);
    // Until the redirect URI is trusted, errors are shown here and never redirected.
    if (!client) return { status: 400, text: "Unknown client. Remove Arqen Agents from your AI tool and add it again." };
    if (!q.redirect_uri || !redirectAllowed(client.redirectUris, q.redirect_uri)) return { status: 400, text: "Redirect URI does not match this client." };
    const back = (error: string, description: string): OAuthResult => {
      const u = new URL(q.redirect_uri!);
      u.searchParams.set("error", error);
      u.searchParams.set("error_description", description);
      if (q.state) u.searchParams.set("state", q.state);
      u.searchParams.set("iss", this.issuer);
      return { status: 302, location: u.toString() };
    };
    if (q.response_type !== "code") return back("unsupported_response_type", "Only response_type=code is supported.");
    if (!q.code_challenge || q.code_challenge_method !== "S256") return back("invalid_request", "PKCE with S256 is required.");
    if (!/^[A-Za-z0-9_-]{43}$/.test(q.code_challenge)) return back("invalid_request", "Malformed code_challenge.");
    if (q.resource && q.resource.replace(/\/$/, "") !== this.mcpUrl) return back("invalid_target", "Unknown resource.");
    const r: AuthorizeRequest = {
      clientId: client.id,
      redirectUri: q.redirect_uri,
      codeChallenge: q.code_challenge,
      state: q.state ?? null,
      scopes: parseScopes(q.scope),
      resource: q.resource ?? null,
      exp: this.now() + REQUEST_TTL_MS,
    };
    return { status: 302, location: `${this.appUrl}/authorize?request=${encodeURIComponent(this.sign("oauth-request", r))}` };
  }

  private loadRequest(raw: unknown) {
    if (typeof raw !== "string" || raw.length < 10 || raw.length > 8_000) throw new UserError("This sign-in request expired. Start again from your AI tool.");
    const r = this.open<AuthorizeRequest>("oauth-request", raw);
    if (!r || typeof r.clientId !== "string" || typeof r.redirectUri !== "string" || !Array.isArray(r.scopes))
      throw new UserError("This sign-in request expired. Start again from your AI tool.");
    const client = this.client(r.clientId);
    if (!client) throw new UserError("Unknown client. Start again from your AI tool.");
    return { r, client };
  }

  // ── consent page API (signed-in wallet) ──
  requestInfo(raw: unknown) {
    const { r, client } = this.loadRequest(raw);
    let host = r.redirectUri;
    try {
      host = new URL(r.redirectUri).host || new URL(r.redirectUri).protocol;
    } catch {
      /* keep raw */
    }
    const scopes = r.scopes.filter((s) => ALL_SCOPES.includes(s));
    return {
      clientName: client.name,
      client: clientKindFromName(client.name),
      redirectHost: host,
      scopes,
      scopeLabels: Object.fromEntries(scopes.map((s) => [s, SCOPE_LABELS[s]])),
      expiresAt: new Date(r.exp).toISOString(),
    };
  }

  decision(wallet: string, raw: unknown, approve: unknown): { redirectTo: string } {
    if (typeof approve !== "boolean") throw new UserError("approve must be true or false.");
    const { r, client } = this.loadRequest(raw);
    const u = new URL(r.redirectUri);
    if (r.state) u.searchParams.set("state", r.state);
    u.searchParams.set("iss", this.issuer);
    if (!approve) {
      u.searchParams.set("error", "access_denied");
      u.searchParams.set("error_description", "The user declined.");
      return { redirectTo: u.toString() };
    }
    const code = randomToken();
    const codes = this.store.d.oauthCodes!;
    const t = this.now();
    // forget codes that are used or expired
    this.store.d.oauthCodes = codes.filter((c) => !c.usedAt && c.expiresAt > t);
    this.store.d.oauthCodes.push({
      codeHash: sha256Hex(code),
      clientId: client.id,
      wallet,
      redirectUri: r.redirectUri,
      codeChallenge: r.codeChallenge,
      scopes: r.scopes.filter((s) => ALL_SCOPES.includes(s)),
      resource: r.resource,
      expiresAt: t + CODE_TTL_MS,
    });
    this.store.save();
    u.searchParams.set("code", code);
    return { redirectTo: u.toString() };
  }

  // ── token endpoint ──
  private accessToken(conn: Connection) {
    return this.sign("mcp-access", { w: conn.wallet, c: conn.id, aud: this.mcpUrl, exp: this.now() + ACCESS_TTL_SECONDS * 1000 }, ACCESS_PREFIX);
  }
  private tokenResponse(conn: Connection, refresh: string): OAuthResult {
    return { status: 200, json: { access_token: this.accessToken(conn), token_type: "Bearer", expires_in: ACCESS_TTL_SECONDS, refresh_token: refresh, scope: conn.scopes.join(" ") } };
  }

  token(b: Record<string, string | undefined>): OAuthResult {
    if (b.grant_type === "authorization_code") {
      if (!b.code || !b.client_id || !b.code_verifier || !b.redirect_uri) return oauthError(400, "invalid_request", "code, client_id, redirect_uri and code_verifier are required.");
      const row = (this.store.d.oauthCodes ?? []).find((c) => c.codeHash === sha256Hex(b.code!));
      if (!row || row.usedAt || row.expiresAt <= this.now()) return oauthError(400, "invalid_grant", "Invalid or expired code.");
      // Burn the code first: one code, one token (even if the checks below fail).
      row.usedAt = this.now();
      this.store.save();
      if (row.clientId !== b.client_id || row.redirectUri !== b.redirect_uri) return oauthError(400, "invalid_grant", "Invalid or expired code.");
      if (!pkceMatches(b.code_verifier, row.codeChallenge)) return oauthError(400, "invalid_grant", "PKCE verification failed.");
      const client = this.client(row.clientId);
      if (!client) return oauthError(400, "invalid_client", "Unknown client.");

      const refresh = randomToken(REFRESH_PREFIX);
      // Re-approving the same tool reuses its connection (one per tool, not one per sign-in).
      let conn = this.store.d.connections.find((c) => c.wallet === row.wallet && c.kind === "oauth" && c.oauthClientId === client.id && !c.revokedAt);
      if (conn) {
        conn.scopes = row.scopes;
        conn.refreshTokenHash = sha256Hex(refresh);
        conn.lastUsedAt = this.now();
      } else {
        const active = this.store.d.connections.filter((c) => c.wallet === row.wallet && !c.revokedAt).length;
        if (active >= MAX_TOOLS_PER_WALLET) return oauthError(400, "invalid_grant", "Too many connected tools. Remove one in the Arqen app → Agents → Connect AI.");
        if (!this.store.d.owners[row.wallet]) this.store.d.owners[row.wallet] = { wallet: row.wallet, createdAt: this.now() };
        conn = {
          id: newId("conn"),
          wallet: row.wallet,
          name: client.name.slice(0, 60),
          keyHash: "",
          scopes: row.scopes,
          createdAt: this.now(),
          lastUsedAt: this.now(),
          kind: "oauth",
          client: clientKindFromName(client.name),
          oauthClientId: client.id,
          refreshTokenHash: sha256Hex(refresh),
        };
        this.store.d.connections.push(conn);
        const label = CLIENT_LABELS[clientKindFromName(client.name)];
        this.store.log(row.wallet, "Arqen app", `connected ${client.name === label ? label : `${client.name} (${label})`} to your account`);
      }
      this.store.save();
      return this.tokenResponse(conn, refresh);
    }

    if (b.grant_type === "refresh_token") {
      if (!b.refresh_token) return oauthError(400, "invalid_request", "refresh_token is required.");
      const h = sha256Hex(b.refresh_token);
      const conn = this.store.d.connections.find((c) => c.kind === "oauth" && c.refreshTokenHash === h);
      if (!conn || conn.revokedAt || (b.client_id && conn.oauthClientId !== b.client_id)) return oauthError(400, "invalid_grant", "Invalid refresh token.");
      // Rotation: the old refresh token stops working the moment a new one is issued.
      const refresh = randomToken(REFRESH_PREFIX);
      conn.refreshTokenHash = sha256Hex(refresh);
      conn.lastUsedAt = this.now();
      this.store.save();
      return this.tokenResponse(conn, refresh);
    }

    return oauthError(400, "unsupported_grant_type", "Use authorization_code or refresh_token.");
  }

  /** RFC 7009: a tool disconnects itself by revoking its refresh token. Always 200. */
  revoke(b: Record<string, string | undefined>): OAuthResult {
    const t = b.token;
    if (t?.startsWith(REFRESH_PREFIX)) {
      const h = sha256Hex(t);
      const conn = this.store.d.connections.find((c) => c.kind === "oauth" && c.refreshTokenHash === h && !c.revokedAt);
      if (conn) {
        conn.revokedAt = this.now();
        conn.refreshTokenHash = undefined;
        this.store.log(conn.wallet, conn.name, "disconnected itself");
        this.store.save();
      }
    }
    return { status: 200, json: {} };
  }

  /** Bearer access token → its live connection, or null (expired, forged, or the connection was revoked). */
  connectionForAccessToken(token: string | undefined): Connection | null {
    if (!token?.startsWith(ACCESS_PREFIX)) return null;
    const p = this.open<{ w: string; c: string; aud: string }>("mcp-access", token, ACCESS_PREFIX);
    if (!p || p.aud !== this.mcpUrl) return null;
    const conn = this.store.d.connections.find((c) => c.id === p.c && c.wallet === p.w && c.kind === "oauth");
    if (!conn || conn.revokedAt) return null;
    if (!conn.lastUsedAt || this.now() - conn.lastUsedAt > 60_000) {
      conn.lastUsedAt = this.now();
      this.store.save();
    }
    return conn;
  }
}
