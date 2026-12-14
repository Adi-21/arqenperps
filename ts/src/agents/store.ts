// Agents storage: one JSON file, written atomically (temp file + rename) through a single queue. Good for the
// hackathon build and a single engine process; a multi-process build moves this to Postgres.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { OAuthClient, OAuthCode } from "./oauth";
import type { Tweak } from "./tweaks";

export type Scope = "read" | "build" | "paper" | "request_live";
export const ALL_SCOPES: readonly Scope[] = ["read", "build", "paper", "request_live"];

export interface Owner {
  wallet: string;
  createdAt: number;
  /** The agent key that trades for this owner (it holds no funds); assigned on the first live approval. */
  agentPubkey?: string;
  /** Local development only: that key, encrypted at rest. */
  agentSecretEnc?: string;
  /** Production: the key's id in the key-management service. */
  agentKeyId?: string;
  email?: string;
}

export interface Connection {
  id: string;
  wallet: string;
  name: string;
  /** sha256 of the personal key; the key itself is shown once. */
  keyHash: string;
  scopes: Scope[];
  createdAt: number;
  lastUsedAt?: number;
  revokedAt?: number;
  /** "link" = personal key/link (default); "oauth" = the tool signed in with one URL and the owner approved it. */
  kind?: "link" | "oauth";
  /** Which tool it is (claude, chatgpt, cursor, …), for icons. */
  client?: string;
  oauthClientId?: string;
  /** sha256 of the current refresh token (rotated on every refresh). */
  refreshTokenHash?: string;
}

export type StrategyMode = "paper" | "live";
export type StrategyStatus = "stopped" | "running" | "paused" | "ended";

export interface LiveRequest {
  id: string;
  /** perps (default) = on-chain grant on an Arqen market; spot = a token traded from the owner's agent wallet. */
  kind?: "perps" | "spot";
  version: number;
  specHash: string;
  requestedAt: number;
  requestedBy: string;
  /** Caps the owner will sign into the on-chain agent grant (USD = USDC). */
  caps: { perTradeUsd: number; perDayUsd: number; maxLeverage: number; budgetUsd: number; days: number };
  status: "pending" | "approved" | "rejected" | "stale";
  decidedAt?: number;
}

/** One decision the engine made when a candle closed (shown in the app and to AI tools). */
export interface Check {
  /** When the engine checked (ms). */
  at: number;
  /** Open time (ms) of the candle it judged. */
  candleAt: number;
  outcome: "opened" | "no_signal" | "blocked" | "skipped" | "failed" | "holding" | "waiting";
  /** The signal's side (also set when blocked or skipped). */
  side: "long" | "short" | null;
  reason: string;
  /** live = candle built from Arqen's own price; market = re-checked on the market's own candle. */
  source: "live" | "market";
}

export interface StrategyRow {
  id: string;
  wallet: string;
  name: string;
  spec: unknown;
  version: number;
  specHash: string;
  mode: StrategyMode;
  status: StrategyStatus;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  pausedReason?: string;
  failures: number;
  liveRequest?: LiveRequest;
  /** Practice account: starts at the spec's capital. */
  paper?: { cashUsd: number; startUsd: number };
  /** Engine state for the open position (paper or live), owned by the engine. */
  position?: Record<string, unknown> | null;
  lastLossAt?: number;
  dayKey?: string;
  dayPnlUsd?: number;
  /** The engine's newest decision and the last few (newest first). */
  lastCheck?: Check;
  checks?: Check[];
  /** Changes laid on top of the saved rules while it runs (active and waiting for the owner), newest first. */
  tweaks?: Tweak[];
  /** Bumped on every tweak change (trades remember the rules they ran under). */
  tweakVersion?: number;
  /** Cash-out goal and loss floor, in this strategy's money (capital + its profit and loss after fees). */
  goal?: { takeHomeUsd: number | null; floorUsd: number | null; setAt: number; setBy: string };
  /** Set when the goal or the floor ended the strategy. */
  payout?: { kind: "goal" | "floor"; at: number; amountUsd: number; targetUsd: number; text: string; tx: string | null };
  /** Closed profit/loss after every fee, per mode (kept here so it survives trade-history trimming). */
  realizedUsd?: Partial<Record<StrategyMode, number>>;
  /** Losing trades in a row (for "rest after N losses"). */
  lossStreak?: number;
  /** What changed and who changed it, newest first (≤ 50). */
  changes?: { at: number; by: string; text: string }[];
}

export interface TradeRow {
  id: string;
  strategyId: string;
  wallet: string;
  mode: StrategyMode;
  market: string;
  side: "long" | "short";
  action: "open" | "close" | "partial";
  price: number;
  collateralUsd: number;
  notionalUsd: number;
  feeUsd: number;
  pnlUsd: number;
  reason: string;
  at: number;
  tx?: string;
  /** Changes that were on when this trade opened (their chip labels). */
  tweaks?: string[];
}

export interface Activity {
  at: number;
  wallet: string;
  source: string;
  text: string;
}

export interface GasEntry {
  at: number;
  kind: string;
  wallet: string;
  lamports: number;
  sig: string;
}

interface Data {
  owners: Record<string, Owner>;
  connections: Connection[];
  strategies: StrategyRow[];
  trades: TradeRow[];
  activity: Activity[];
  nonces: Record<string, { wallet: string; exp: number }>;
  /** Network fees + rent the sponsor paid (last 48 h), for the spend limits. */
  gas: GasEntry[];
  /** AI tools that registered themselves (OAuth dynamic client registration). */
  oauthClients?: OAuthClient[];
  /** One-time sign-in codes (sha256 only), valid 5 minutes. */
  oauthCodes?: OAuthCode[];
}

const empty = (): Data => ({ owners: {}, connections: [], strategies: [], trades: [], activity: [], nonces: {}, gas: [], oauthClients: [], oauthCodes: [] });
export const newId = (prefix: string) => `${prefix}_${randomBytes(8).toString("hex")}`;

export class Store {
  private data: Data;
  private dirty = false;
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly path: string | null) {
    this.data = path && existsSync(path) ? { ...empty(), ...(JSON.parse(readFileSync(path, "utf8")) as Partial<Data>) } : empty();
  }

  get d(): Data {
    return this.data;
  }

  /** Mark changed; flushed within 200 ms (and on flush()). */
  save() {
    this.dirty = true;
    if (!this.path || this.timer) return;
    this.timer = setTimeout(() => this.flush(), 200);
  }

  flush() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.path || !this.dirty) return;
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data), { mode: 0o600 });
    renameSync(tmp, this.path);
    this.dirty = false;
  }

  log(wallet: string, source: string, text: string) {
    this.data.activity.push({ at: Date.now(), wallet, source, text });
    if (this.data.activity.length > 5000) this.data.activity.splice(0, this.data.activity.length - 5000);
    this.save();
  }

  strategiesOf(wallet: string) {
    return this.data.strategies.filter((s) => s.wallet === wallet);
  }

  strategy(wallet: string, id: string) {
    const s = this.data.strategies.find((x) => x.id === id && x.wallet === wallet);
    if (!s) throw new UserError("No strategy with that id on your account.");
    return s;
  }
}

/** An error whose message is safe and plain enough to show the user. */
export class UserError extends Error {}
