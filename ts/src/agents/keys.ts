// Agent keys: one signing key per owner, assigned when the owner first approves live trading (practice needs none).
// An agent key holds no money; the on-chain permission limits what it can do.
// Production uses keys held in a key-management service (assigned from a pre-created pool; the service can only ask
// them to sign). LocalAgentKeys keeps encrypted local keypairs and is for tests and local development only.
import { Keypair } from "@solana/web3.js";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { keypairSigner, type TxSigner } from "./signer";
import { UserError, type Store } from "./store";

export interface AgentKeys {
  /** The owner's agent address, or null if none is assigned yet. */
  address(wallet: string): string | null;
  /** Assigns a key if the owner has none yet; returns its address. */
  ensure(wallet: string): Promise<string>;
  signer(wallet: string): Promise<TxSigner>;
}

export class LocalAgentKeys implements AgentKeys {
  constructor(
    private readonly store: Store,
    private readonly secret: Buffer, // 32 bytes (AES-256-GCM)
  ) {
    if (secret.length !== 32) throw new Error("the key-encryption secret must be 32 bytes");
  }

  address(wallet: string) {
    return this.store.d.owners[wallet]?.agentPubkey ?? null;
  }

  async ensure(wallet: string) {
    const o = this.store.d.owners[wallet];
    if (!o) throw new UserError("Sign in first.");
    if (!o.agentPubkey) {
      const kp = Keypair.generate();
      o.agentPubkey = kp.publicKey.toBase58();
      o.agentSecretEnc = this.encrypt(Buffer.from(kp.secretKey));
      this.store.save();
    }
    return o.agentPubkey;
  }

  async signer(wallet: string) {
    const o = this.store.d.owners[wallet];
    if (!o?.agentSecretEnc) throw new UserError("This wallet has no agent yet. Approve live trading first.");
    return keypairSigner(Keypair.fromSecretKey(this.decrypt(o.agentSecretEnc)));
  }

  private encrypt(plain: Buffer): string {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.secret, iv);
    const enc = Buffer.concat([c.update(plain), c.final()]);
    return [iv, c.getAuthTag(), enc].map((b) => b.toString("base64")).join(".");
  }

  private decrypt(s: string): Uint8Array {
    const [iv, tag, enc] = s.split(".").map((x) => Buffer.from(x, "base64"));
    const d = createDecipheriv("aes-256-gcm", this.secret, iv!);
    d.setAuthTag(tag!);
    return Uint8Array.from(Buffer.concat([d.update(enc!), d.final()]));
  }
}
