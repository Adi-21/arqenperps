// Gas sponsor: one funded Arqen wallet pays the network fees (and refundable rent) for every user's agent, so
// owners and agents never need SOL. It only pays for transactions that are already authorized by someone else:
//   - grant:  the owner's approval, signed by the owner's own wallet;
//   - open:   an agent trade, which the program checks against the owner's on-chain limits;
//   - close:  an agent exit (stop-loss, take-profit, end); returns rent to the sponsor;
//   - revoke: the owner turning the agent off.
// The sponsor key can't move user funds: it is never an owner or an agent.
//
// Every transaction is simulated first: a bad signature, a broken limit or a failing trade costs nothing and the
// user gets a plain reason. Drain guards on what the sponsor spends (fees + rent, rolling): per hour, per day, a
// balance reserve, per-owner daily counts, and a kill switch (GAS_PAUSED=1).
//   - revoke is exempt from everything: an owner must always be able to turn an agent off;
//   - close is exempt from the spend limits and the reserve, never from the kill switch: a rush of new trades must
//     not leave a position unclosable. Its cost still counts, so it is the opens that stop first.
import { PublicKey, Transaction, VersionedTransaction, type Connection } from "@solana/web3.js";
import { SendError, submitRaw } from "../keeper/chain";
import { plainError } from "../sdk";
import type { TxSigner } from "./signer";
import { UserError, type Store } from "./store";

export type GasKind = "grant" | "open" | "close" | "revoke" | "faucet";

export interface GasLimits {
  maxSolPerHour: number;
  maxSolPerDay: number;
  reserveSol: number;
  grantsPerOwnerPerDay: number;
  opensPerOwnerPerDay: number;
  faucetsPerOwnerPerDay: number;
  paused: boolean;
}

export const gasLimitsFromEnv = (env: NodeJS.ProcessEnv = process.env): GasLimits => ({
  maxSolPerHour: Number(env.GAS_MAX_SOL_PER_HOUR ?? 0.5),
  maxSolPerDay: Number(env.GAS_MAX_SOL_PER_DAY ?? 3),
  reserveSol: Number(env.GAS_RESERVE_SOL ?? 0.05),
  grantsPerOwnerPerDay: Number(env.GAS_GRANTS_PER_OWNER_PER_DAY ?? 5),
  opensPerOwnerPerDay: Number(env.GAS_OPENS_PER_OWNER_PER_DAY ?? 300),
  faucetsPerOwnerPerDay: Number(env.GAS_FAUCETS_PER_OWNER_PER_DAY ?? 1),
  paused: env.GAS_PAUSED === "1",
});

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const LAMPORTS = 1e9;
const BUSY = "Live trading is paused for a moment on our side. Practice keeps working; try again shortly.";

/** Where the transaction goes after the checks (the real chain, or a fake in tests). */
export interface GasChain {
  balance(address: PublicKey): Promise<number>;
  /** Simulated outcome: error + logs, and the sponsor's balance after. */
  simulate(tx: Transaction, sponsor: PublicKey): Promise<{ err: unknown; logs: string[]; sponsorAfter: number | null }>;
  submit(tx: Transaction, lastValidBlockHeight: number): Promise<string>;
}

export function rpcGasChain(conn: Connection): GasChain {
  return {
    balance: (a) => conn.getBalance(a, "confirmed"),
    async simulate(tx, sponsor) {
      const v = new VersionedTransaction(tx.compileMessage());
      v.signatures = tx.signatures.map((s) => s.signature ?? new Uint8Array(64));
      const r = await conn.simulateTransaction(v, {
        sigVerify: true, // every signature must already be real (the owner's included)
        commitment: "confirmed",
        accounts: { encoding: "base64", addresses: [sponsor.toBase58()] },
      });
      return { err: r.value.err, logs: r.value.logs ?? [], sponsorAfter: r.value.accounts?.[0]?.lamports ?? null };
    },
    submit: (tx, lvbh) => submitRaw(conn, tx.serialize(), tx.recentBlockhash!, lvbh),
  };
}

/** A plain sentence for a refused or failed transaction, worded for what the user was doing. */
export function failure(kind: GasKind, err: unknown, logs: string[]): string {
  const notInit = logs.some((l) => /AccountNotInitialized/.test(l));
  if (kind === "open" || kind === "close") {
    if (notInit) return "This agent no longer has permission: the owner turned it off. Approve live trading again to continue.";
    return plainError(err, logs);
  }
  const what = { grant: "The approval", revoke: "Turning off the agent", faucet: "Getting test USDC" }[kind];
  if (kind === "revoke" && notInit) return "Your agent is already off.";
  if (kind === "grant" && notInit) return "Your wallet has no USDC account yet. Add USDC, then approve again.";
  const p = plainError(err, logs);
  if (/blockhash|expired/i.test(`${err instanceof Error ? err.message : ""}\n${logs.join("\n")}`)) return `${what} took too long and didn't land. Nothing was charged; try again.`;
  if (p.startsWith("The trade didn't go through")) return `${what} didn't go through. Nothing was charged; try again.`;
  return p;
}

export class GasSponsor {
  constructor(
    readonly signer: TxSigner,
    private readonly chain: GasChain,
    private readonly store: Store,
    private readonly limits: GasLimits,
    private readonly now: () => number = Date.now,
  ) {}

  get address() {
    return this.signer.publicKey;
  }

  private entries(sinceMs: number) {
    const t = this.now() - sinceMs;
    return this.store.d.gas.filter((e) => e.at >= t);
  }

  spentSol(windowMs: number) {
    return this.entries(windowMs).reduce((a, e) => a + e.lamports, 0) / LAMPORTS;
  }

  async status() {
    const bal = await this.chain.balance(this.address).catch(() => null);
    return {
      address: this.address.toBase58(),
      balanceSol: bal === null ? null : bal / LAMPORTS,
      spentHourSol: this.spentSol(HOUR),
      spentDaySol: this.spentSol(DAY),
      paused: this.limits.paused,
    };
  }

  /** Checks that don't need the chain; throws a plain UserError when refused. */
  private admit(kind: GasKind, wallet: string) {
    if (kind === "revoke") return;
    if (this.limits.paused) throw new UserError(BUSY);
    if (kind === "close") return;
    // faucet: devnet test money, same spend limits as everything else
    if (this.spentSol(HOUR) >= this.limits.maxSolPerHour || this.spentSol(DAY) >= this.limits.maxSolPerDay) {
      this.alert(`spend limit reached: ${this.spentSol(HOUR).toFixed(4)} SOL/h, ${this.spentSol(DAY).toFixed(4)} SOL/day`);
      throw new UserError(BUSY);
    }
    const mine = this.entries(DAY).filter((e) => e.wallet === wallet && e.kind === kind).length;
    if (kind === "grant" && mine >= this.limits.grantsPerOwnerPerDay) throw new UserError("Too many approvals today. Try again tomorrow.");
    if (kind === "open" && mine >= this.limits.opensPerOwnerPerDay) throw new UserError("Your agents reached today's trade count. They continue tomorrow.");
    if (kind === "faucet" && mine >= this.limits.faucetsPerOwnerPerDay) throw new UserError("You already got test USDC today. Try again tomorrow.");
  }

  /** Simulate, check the limits with the simulated cost, send, record. `tx` must already carry every signature. */
  async send(kind: GasKind, wallet: string, tx: Transaction, lastValidBlockHeight: number): Promise<string> {
    if (!tx.feePayer?.equals(this.address)) throw new Error("the sponsor must be the fee payer");
    this.admit(kind, wallet);
    const fee = tx.signatures.length * 5_000;
    const [before, sim] = await Promise.all([this.chain.balance(this.address), this.chain.simulate(tx, this.address)]);
    if (sim.err) throw new UserError(failure(kind, new Error(JSON.stringify(sim.err)), sim.logs));
    // fees + rent the sponsor pays (upper bound: the simulated balance may or may not already include the fee)
    const cost = Math.max(0, sim.sponsorAfter === null ? 0 : before - sim.sponsorAfter) + fee;
    if (kind !== "close" && kind !== "revoke") {
      if ((before - cost) / LAMPORTS < this.limits.reserveSol) {
        this.alert(`sponsor balance low: ${(before / LAMPORTS).toFixed(4)} SOL`);
        throw new UserError(BUSY);
      }
      const t = cost / LAMPORTS;
      if (this.spentSol(HOUR) + t > this.limits.maxSolPerHour || this.spentSol(DAY) + t > this.limits.maxSolPerDay) throw new UserError(BUSY);
    }
    let sig: string;
    try {
      sig = await this.chain.submit(tx, lastValidBlockHeight);
    } catch (e) {
      throw new UserError(failure(kind, e, e instanceof SendError ? e.logs : []));
    }
    this.record(kind, wallet, cost, sig);
    return sig;
  }

  private record(kind: GasKind, wallet: string, lamports: number, sig: string) {
    const g = this.store.d.gas;
    g.push({ at: this.now(), kind, wallet, lamports, sig });
    const cut = this.now() - 2 * DAY;
    if (g.length && g[0]!.at < cut) this.store.d.gas = g.filter((e) => e.at >= cut);
    this.store.save();
  }

  private lastAlert = 0;
  private alert(msg: string) {
    if (this.now() - this.lastAlert < 60_000) return;
    this.lastAlert = this.now();
    console.error(JSON.stringify({ t: new Date().toISOString(), e: "gas_alert", msg }));
  }
}
