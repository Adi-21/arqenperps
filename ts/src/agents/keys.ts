// Agent keys: one signing key per owner, created when the owner first approves live trading (practice needs none).
// An agent key holds no money; the on-chain permission limits what it can do, and the owner can turn it off.
// Each key is generated here and stored only sealed: encrypted and bound to (owner, agent address), so a sealed key
// copied onto another owner fails to open. The Sealer is pluggable: production seals with a key-management service;
// localSealer (AES-256-GCM with a local secret) is for tests and local development.
import { Keypair } from "@solana/web3.js";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { keypairSigner, type TxSigner } from "./signer";
import { UserError, type Store } from "./store";

export interface AgentKeys {
  /** The owner's agent address, or null if none exists yet. */
  address(wallet: string): string | null;
  /** Creates the agent key if the owner has none yet; returns its address. */
  ensure(wallet: string): Promise<string>;
  signer(wallet: string): Promise<TxSigner>;
}

/** What a sealed key is bound to. Opening with a different binding fails. */
export interface SealBinding {
  owner: string;
  agent: string;
}

export interface Sealer {
  seal(secret: Uint8Array, b: SealBinding): Promise<string>;
  open(sealed: string, b: SealBinding): Promise<Uint8Array>;
}

export const bindingText = (b: SealBinding) => `arqen-agent-key:v1:${b.owner}:${b.agent}`;

/** AES-256-GCM with a 32-byte local secret; the binding is the additional authenticated data. Dev/tests only. */
export function localSealer(secret: Buffer): Sealer {
  if (secret.length !== 32) throw new Error("the key-encryption secret must be 32 bytes");
  return {
    async seal(plain, b) {
      const iv = randomBytes(12);
      const c = createCipheriv("aes-256-gcm", secret, iv);
      c.setAAD(Buffer.from(bindingText(b)));
      const enc = Buffer.concat([c.update(plain), c.final()]);
      return ["v1", iv, c.getAuthTag(), enc].map((x) => (typeof x === "string" ? x : x.toString("base64"))).join(".");
    },
    async open(s, b) {
      const [v, iv, tag, enc] = s.split(".");
      if (v !== "v1" || !iv || !tag || !enc) throw new Error("bad sealed key");
      const d = createDecipheriv("aes-256-gcm", secret, Buffer.from(iv, "base64"));
      d.setAAD(Buffer.from(bindingText(b)));
      d.setAuthTag(Buffer.from(tag, "base64"));
      return Uint8Array.from(Buffer.concat([d.update(Buffer.from(enc, "base64")), d.final()]));
    },
  };
}

export class SealedAgentKeys implements AgentKeys {
  private signers = new Map<string, Promise<TxSigner>>();
  private creating = new Map<string, Promise<string>>();

  constructor(
    private readonly store: Store,
    private readonly sealer: Sealer,
  ) {}

  address(wallet: string) {
    const o = this.store.d.owners[wallet];
    return o?.agentPubkey && o.agentSecretEnc ? o.agentPubkey : null;
  }

  ensure(wallet: string): Promise<string> {
    const have = this.address(wallet);
    if (have) return Promise.resolve(have);
    let p = this.creating.get(wallet); // two approvals at once must not make two keys
    if (!p) {
      p = (async () => {
        const o = this.store.d.owners[wallet];
        if (!o) throw new UserError("Sign in first.");
        const kp = Keypair.generate();
        const agent = kp.publicKey.toBase58();
        const sealed = await this.sealer.seal(kp.secretKey, { owner: wallet, agent });
        // check the round trip before relying on it
        const back = await this.sealer.open(sealed, { owner: wallet, agent });
        if (Keypair.fromSecretKey(back).publicKey.toBase58() !== agent) throw new Error("agent key failed its seal check");
        o.agentPubkey = agent;
        o.agentSecretEnc = sealed;
        this.store.save();
        this.store.flush();
        this.signers.set(wallet, Promise.resolve(keypairSigner(kp)));
        return agent;
      })().finally(() => this.creating.delete(wallet));
      this.creating.set(wallet, p);
    }
    return p;
  }

  signer(wallet: string): Promise<TxSigner> {
    const o = this.store.d.owners[wallet];
    if (!o?.agentSecretEnc || !o.agentPubkey) return Promise.reject(new UserError("This wallet has no agent yet. Approve live trading first."));
    let p = this.signers.get(wallet);
    if (!p) {
      const agent = o.agentPubkey;
      p = this.sealer.open(o.agentSecretEnc, { owner: wallet, agent }).then((secret) => {
        const kp = Keypair.fromSecretKey(secret);
        if (kp.publicKey.toBase58() !== agent) throw new Error(`agent key for ${wallet} does not match its stored address`);
        return keypairSigner(kp);
      });
      p.catch(() => this.signers.delete(wallet));
      this.signers.set(wallet, p);
    }
    return p;
  }
}

/** Dev/tests: agent keys sealed with a local 32-byte secret. */
export class LocalAgentKeys extends SealedAgentKeys {
  constructor(store: Store, secret: Buffer) {
    super(store, localSealer(secret));
  }
}
