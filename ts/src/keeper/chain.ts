// Sending transactions fast and reliably: priority fee from recent fees on the accounts we write,
// tight compute limits, the same signed transaction fanned out to every configured RPC, and
// confirmation with a timeout (never an unbounded wait).
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
  VersionedTransaction,
} from "@solana/web3.js";
import { readFileSync } from "node:fs";

export function loadKeypair(src: string): Keypair {
  const raw = src.trim().startsWith("[") ? src : readFileSync(src, "utf8");
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(raw) as number[]));
}

export interface SendOpts {
  cuLimit?: number;
  /** Writable accounts to price the priority fee against. */
  feeAccounts?: PublicKey[];
  minMicroLamports?: number;
  maxMicroLamports?: number;
  confirmMs?: number;
}

const extraRpcs = (process.env.SEND_RPCS ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean)
  .map((u) => new Connection(u, "processed"));

// Recent fee levels change slowly: reuse a lookup for 10 s per account set.
const feeCache = new Map<string, { at: number; fee: number }>();
export async function priorityFee(conn: Connection, accounts: PublicKey[], lo: number, hi: number): Promise<number> {
  const key = `${accounts.map((a) => a.toBase58()).sort().join(",")}:${lo}:${hi}`;
  const hit = feeCache.get(key);
  if (hit && Date.now() - hit.at < 10_000) return hit.fee;
  try {
    const fees = await conn.getRecentPrioritizationFees({ lockedWritableAccounts: accounts });
    const xs = fees.map((f) => f.prioritizationFee).filter((x) => x > 0).sort((a, b) => a - b);
    const p75 = xs.length ? xs[Math.floor(xs.length * 0.75)]! : 0;
    const fee = Math.min(hi, Math.max(lo, p75));
    if (feeCache.size > 1_000) feeCache.clear();
    feeCache.set(key, { at: Date.now(), fee });
    return fee;
  } catch {
    return lo;
  }
}

export async function withBudget(conn: Connection, ixs: TransactionInstruction[], o: SendOpts): Promise<TransactionInstruction[]> {
  const fee = await priorityFee(conn, o.feeAccounts ?? [], o.minMicroLamports ?? 1_000, o.maxMicroLamports ?? 200_000);
  return [
    ComputeBudgetProgram.setComputeUnitLimit({ units: o.cuLimit ?? 200_000 }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: fee }),
    ...ixs,
  ];
}

export class SendError extends Error {
  constructor(
    message: string,
    public logs: string[] = [],
    public signature?: string,
  ) {
    super(message);
  }
}

/** Sign, fan out, confirm. Throws SendError (with program logs when the chain gives them). */
export async function send(conn: Connection, ixs: TransactionInstruction[], signers: Keypair[], o: SendOpts = {}): Promise<string> {
  const all = await withBudget(conn, ixs, o);
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  const tx = new Transaction({ feePayer: signers[0]!.publicKey, blockhash, lastValidBlockHeight }).add(...all);
  tx.sign(...signers);
  return submitRaw(conn, tx.serialize(), blockhash, lastValidBlockHeight, o.confirmMs ?? 30_000);
}

export async function submitRaw(
  conn: Connection,
  raw: Uint8Array,
  blockhash: string,
  lastValidBlockHeight: number,
  confirmMs = 30_000,
  /** pollMs: how often to check for confirmation; onSent: runs once the RPC accepted it (simulation passed). */
  o: { pollMs?: number; onSent?: () => void } = {},
): Promise<string> {
  let sig: string;
  try {
    sig = await conn.sendRawTransaction(raw, { skipPreflight: false, maxRetries: 3 });
  } catch (e) {
    const logs = (e as { logs?: string[] }).logs ?? [];
    throw new SendError((e as Error).message, logs);
  }
  o.onSent?.();
  const pollMs = o.pollMs ?? 700;
  const every = (ms: number) => Math.max(1, Math.round(ms / pollMs));
  const rebroadcast = () => {
    conn.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 }).catch(() => undefined);
    for (const c of extraRpcs) c.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 }).catch(() => undefined);
  };
  for (const c of extraRpcs) c.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 }).catch(() => undefined);
  // Confirm by polling signature status (no websocket: rate-limited RPCs drop subscriptions and
  // web3.js then rejects in the background). Re-broadcast while pending; stop at expiry.
  const deadline = Date.now() + confirmMs;
  for (let i = 1; Date.now() < deadline; i++) {
    await new Promise((r) => setTimeout(r, pollMs));
    const st = (await conn.getSignatureStatuses([sig]).catch(() => null))?.value[0];
    if (st?.err) {
      const t = await conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 }).catch(() => null);
      throw new SendError(JSON.stringify(st.err), t?.meta?.logMessages ?? [], sig);
    }
    if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) return sig;
    if (i % every(2_100) === 0) rebroadcast();
    if (i % every(4_200) === 0) {
      const h = await conn.getBlockHeight("confirmed").catch(() => 0);
      if (h > lastValidBlockHeight) throw new SendError("blockhash expired before confirmation", [], sig);
    }
  }
  void blockhash;
  throw new SendError("confirmation timed out", [], sig);
}

export function blockhashOf(raw: Uint8Array): string {
  const vtx = VersionedTransaction.deserialize(raw);
  return vtx.message.recentBlockhash;
}
