// Signers for the wallets the agents service controls (the fee sponsor and each owner's agent key).
// Pluggable: production keys live in a key-management service and never leave it (the service only asks it to sign);
// local keypairs are for tests and local development only.
import { Transaction, type Connection, type Keypair, type PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { createPrivateKey, sign } from "node:crypto";
import { submitRaw, withBudget, type SendOpts } from "../keeper/chain";

export interface TxSigner {
  readonly publicKey: PublicKey;
  /** Ed25519 signature over the serialized transaction message. */
  sign(message: Uint8Array): Promise<Uint8Array>;
}

export const keypairSigner = (kp: Keypair): TxSigner => ({
  publicKey: kp.publicKey,
  sign: async (message) => {
    const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(kp.secretKey.subarray(0, 32))]);
    return new Uint8Array(sign(null, Buffer.from(message), createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" })));
  },
});

/** Adds signatures from (possibly remote) signers to a transaction whose fee payer and blockhash are set. */
export async function signWith(tx: Transaction, signers: TxSigner[]): Promise<Transaction> {
  const msg = tx.serializeMessage();
  const sigs = await Promise.all(signers.map((s) => s.sign(msg)));
  signers.forEach((s, i) => tx.addSignature(s.publicKey, Buffer.from(sigs[i]!)));
  return tx;
}

/** Build (with compute budget), sign with every signer (the first pays the fee), send, confirm. */
export async function sendSigned(conn: Connection, ixs: TransactionInstruction[], signers: TxSigner[], o: SendOpts = {}): Promise<string> {
  const all = await withBudget(conn, ixs, o);
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  const tx = new Transaction({ feePayer: signers[0]!.publicKey, blockhash, lastValidBlockHeight }).add(...all);
  await signWith(tx, signers);
  if (!tx.verifySignatures(true)) throw new Error("a signer returned an invalid signature");
  return submitRaw(conn, tx.serialize(), blockhash, lastValidBlockHeight, o.confirmMs ?? 30_000);
}
