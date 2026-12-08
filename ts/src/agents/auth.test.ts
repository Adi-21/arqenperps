import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import { createPrivateKey, randomBytes, sign } from "node:crypto";
import { Auth, SESSION_TTL_MS, sha256, verifyWalletSignature } from "./auth";
import { Store } from "./store";

const signWith = (kp: Keypair, msg: string) => {
  const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(kp.secretKey.subarray(0, 32))]);
  return sign(null, Buffer.from(msg, "utf8"), createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" })).toString("base64");
};
const setup = (t0 = 1_800_000_000_000) => {
  let now = t0;
  const store = new Store(null);
  const auth = new Auth(store, randomBytes(32), "agents.arqen.trade", () => now);
  return { store, auth, tick: (ms: number) => (now += ms) };
};

test("wallet sign-in round trip gives a 7-day session and creates the owner (no agent key until a live approval)", () => {
  const { auth, store, tick } = setup();
  const kp = Keypair.generate();
  const w = kp.publicKey.toBase58();
  const { message } = auth.challenge(w);
  assert.ok(message.startsWith("agents.arqen.trade wants you to sign in"));
  const s = auth.verify(message, signWith(kp, message));
  assert.equal(s.wallet, w);
  assert.equal(auth.session(s.token), w);
  assert.ok(store.d.owners[w]);
  assert.equal(store.d.owners[w]!.agentPubkey, undefined);
  tick(SESSION_TTL_MS + 1);
  assert.equal(auth.session(s.token), null);
});

test("nonce is single use, expires, and is bound to the wallet; signatures and tokens can't be forged", () => {
  const { auth, tick } = setup();
  const kp = Keypair.generate();
  const other = Keypair.generate();
  const { message } = auth.challenge(kp.publicKey.toBase58());
  assert.throws(() => auth.verify(message, signWith(other, message)), /signature did not match/);
  assert.throws(() => auth.verify(message, signWith(kp, message)), /expired/); // nonce burned by the failed try
  const m2 = auth.challenge(kp.publicKey.toBase58()).message;
  tick(11 * 60_000);
  assert.throws(() => auth.verify(m2, signWith(kp, m2)), /expired/);
  const m3 = auth.challenge(kp.publicKey.toBase58()).message.replace("agents.arqen.trade", "evil.example");
  assert.throws(() => auth.verify(m3, signWith(kp, m3)), /different site|expired/);
  const m4 = auth.challenge(kp.publicKey.toBase58()).message;
  const tok = auth.verify(m4, signWith(kp, m4)).token;
  assert.equal(auth.session(tok.slice(0, -2) + "AA"), null);
  assert.equal(auth.session("x.y"), null);
  assert.throws(() => auth.challenge("not-a-wallet"), /not a Solana wallet/);
});

test("verifyWalletSignature rejects tampered messages", () => {
  const kp = Keypair.generate();
  const sig = Buffer.from(signWith(kp, "hello"), "base64");
  assert.ok(verifyWalletSignature(kp.publicKey.toBase58(), "hello", sig));
  assert.ok(!verifyWalletSignature(kp.publicKey.toBase58(), "hello!", sig));
});

test("personal keys: shown once, stored hashed, revocable", () => {
  const { auth, store } = setup();
  const w = Keypair.generate().publicKey.toBase58();
  const { key, connection } = auth.createConnection(w, "Claude");
  assert.ok(key.startsWith("ak_"));
  assert.equal(connection.keyHash, sha256(key));
  assert.ok(!JSON.stringify(store.d).includes(key));
  assert.equal(auth.connectionForKey(key)?.wallet, w);
  assert.equal(auth.connectionForKey("ak_wrong"), null);
  auth.revokeConnection(w, connection.id);
  assert.equal(auth.connectionForKey(key), null);
});
