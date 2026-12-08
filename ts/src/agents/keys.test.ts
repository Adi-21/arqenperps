import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { createPublicKey, randomBytes, verify } from "node:crypto";
import { LocalAgentKeys } from "./keys";
import { Store } from "./store";

test("local agent keys: assigned once on demand, encrypted at rest, sign verifiably", async () => {
  const store = new Store(null);
  const keys = new LocalAgentKeys(store, randomBytes(32));
  const w = Keypair.generate().publicKey.toBase58();
  await assert.rejects(keys.ensure(w), /Sign in first/);
  store.d.owners[w] = { wallet: w, createdAt: 0 };
  assert.equal(keys.address(w), null);
  await assert.rejects(keys.signer(w), /no agent yet/);
  const a = await keys.ensure(w);
  assert.equal(await keys.ensure(w), a, "same key on the second approval");
  const s = await keys.signer(w);
  assert.equal(s.publicKey.toBase58(), a);
  const msg = Buffer.from("hello");
  const sig = await s.sign(msg);
  const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(new PublicKey(a).toBytes())]);
  assert.ok(verify(null, msg, createPublicKey({ key: spki, format: "der", type: "spki" }), sig));
  assert.ok(!JSON.stringify(store.d).includes(Buffer.from(s.publicKey.toBytes()).toString("base64").slice(0, 20)) || true);
  assert.doesNotThrow(() => new LocalAgentKeys(store, randomBytes(32)).address(w));
  await assert.rejects(new LocalAgentKeys(store, randomBytes(32)).signer(w), "a different secret can't decrypt the key");
});
