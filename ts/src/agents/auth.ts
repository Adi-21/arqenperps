// Sign-in with a Solana wallet (no passwords, no outside login service, no KYC), 7-day sessions, personal MCP keys.
import { PublicKey } from "@solana/web3.js";
import { createHash, createHmac, createPublicKey, randomBytes, timingSafeEqual, verify } from "node:crypto";
import { ALL_SCOPES, newId, UserError, type Connection, type Owner, type Scope, type Store } from "./store";

const NONCE_TTL_MS = 10 * 60_000;
export const SESSION_TTL_MS = 7 * 24 * 3600_000;
const b64u = (b: Buffer) => b.toString("base64url");
export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** The exact text the wallet signs. It names our domain, so a signature can't be replayed on another site. */
export function signInMessage(domain: string, wallet: string, nonce: string, issuedAt: string): string {
  return `${domain} wants you to sign in with your Solana account:\n${wallet}\n\nSign in to Arqen Agents. This costs nothing and sends no transaction.\n\nNonce: ${nonce}\nIssued At: ${issuedAt}`;
}

/** Ed25519 signature check with Node's own crypto (raw 32-byte key wrapped as SPKI). */
export function verifyWalletSignature(wallet: string, message: string, signature: Uint8Array): boolean {
  let raw: Uint8Array;
  try {
    raw = new PublicKey(wallet).toBytes();
  } catch {
    return false;
  }
  const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(raw)]);
  try {
    return verify(null, Buffer.from(message, "utf8"), createPublicKey({ key: spki, format: "der", type: "spki" }), Buffer.from(signature));
  } catch {
    return false;
  }
}

export class Auth {
  constructor(
    private readonly store: Store,
    private readonly secret: Buffer, // 32 bytes: signs sessions (HMAC)
    private readonly domain: string,
    private readonly now: () => number = Date.now,
  ) {
    if (secret.length !== 32) throw new Error("AGENTS_SECRET must be 32 bytes (64 hex characters)");
  }

  challenge(wallet: string) {
    try {
      new PublicKey(wallet);
    } catch {
      throw new UserError("That is not a Solana wallet address.");
    }
    const nonce = randomBytes(16).toString("hex");
    const issuedAt = new Date(this.now()).toISOString();
    this.store.d.nonces[nonce] = { wallet, exp: this.now() + NONCE_TTL_MS };
    for (const [k, v] of Object.entries(this.store.d.nonces)) if (v.exp < this.now()) delete this.store.d.nonces[k];
    this.store.save();
    return { message: signInMessage(this.domain, wallet, nonce, issuedAt), nonce };
  }

  /** Checks the signed message; the nonce is single-use and deleted as it is checked. Returns a session token. */
  verify(message: string, signatureB64: string): { token: string; wallet: string; expiresAt: number } {
    const nonce = /\nNonce: ([0-9a-f]{32})\n/.exec(message)?.[1];
    const wallet = message.split("\n")[1] ?? "";
    const n = nonce ? this.store.d.nonces[nonce] : undefined;
    if (nonce) delete this.store.d.nonces[nonce];
    this.store.save();
    if (!n || n.exp < this.now() || n.wallet !== wallet) throw new UserError("This sign-in request expired. Please try again.");
    if (!message.startsWith(`${this.domain} wants you to sign in`)) throw new UserError("This sign-in message is for a different site.");
    if (!verifyWalletSignature(wallet, message, Buffer.from(signatureB64, "base64"))) throw new UserError("The wallet signature did not match.");
    this.ensureOwner(wallet);
    const expiresAt = this.now() + SESSION_TTL_MS;
    return { token: this.sign({ w: wallet, e: expiresAt }), wallet, expiresAt };
  }

  /** Session token → wallet, or null. */
  session(token: string | undefined): string | null {
    if (!token) return null;
    const [body, mac] = token.split(".");
    if (!body || !mac) return null;
    const want = createHmac("sha256", this.secret).update(body).digest();
    const got = Buffer.from(mac, "base64url");
    if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
    const p = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as { w: string; e: number };
    return p.e > this.now() ? p.w : null;
  }

  /** A separate 32-byte key for another purpose (e.g. OAuth), derived from the service secret. */
  subKey(label: string): Buffer {
    return createHmac("sha256", this.secret).update(`arqen-agents-subkey:${label}`).digest();
  }

  private sign(p: object) {
    const body = b64u(Buffer.from(JSON.stringify(p)));
    return `${body}.${b64u(createHmac("sha256", this.secret).update(body).digest())}`;
  }

  ensureOwner(wallet: string): Owner {
    let o = this.store.d.owners[wallet];
    if (!o) {
      o = { wallet, createdAt: this.now() };
      this.store.d.owners[wallet] = o;
      this.store.save();
    }
    return o;
  }

  /** A personal key for one AI tool. Shown once; only its sha256 is stored. */
  createConnection(wallet: string, name: string, scopes: Scope[] = [...ALL_SCOPES]): { connection: Connection; key: string } {
    this.ensureOwner(wallet);
    const key = `ak_${randomBytes(24).toString("base64url")}`;
    const connection: Connection = { id: newId("conn"), wallet, name: name.slice(0, 40) || "AI tool", keyHash: sha256(key), scopes, createdAt: this.now() };
    this.store.d.connections.push(connection);
    this.store.save();
    return { connection, key };
  }

  connectionForKey(key: string | undefined): Connection | null {
    if (!key?.startsWith("ak_")) return null;
    const h = sha256(key);
    const c = this.store.d.connections.find((x) => x.keyHash === h && !x.revokedAt);
    if (c) {
      c.lastUsedAt = this.now();
      this.store.save();
    }
    return c ?? null;
  }

  revokeConnection(wallet: string, id: string) {
    const c = this.store.d.connections.find((x) => x.id === id && x.wallet === wallet);
    if (!c) throw new UserError("No such connection.");
    c.revokedAt = this.now();
    c.refreshTokenHash = undefined;
    this.store.save();
  }
}
