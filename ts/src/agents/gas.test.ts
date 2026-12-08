import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, SystemProgram, Transaction } from "@solana/web3.js";
import { GasSponsor, gasLimitsFromEnv, type GasChain, type GasLimits } from "./gas";
import { keypairSigner, signWith } from "./signer";
import { Store } from "./store";

const SOL = 1e9;
function setup(over: Partial<GasLimits> = {}, sim: { err?: unknown; logs?: string[]; rent?: number } = {}) {
  const sponsor = Keypair.generate();
  const store = new Store(null);
  let balance = 1 * SOL;
  let now = 1_000_000_000;
  const sent: string[] = [];
  const chain: GasChain = {
    balance: async () => balance,
    simulate: async () => ({ err: sim.err ?? null, logs: sim.logs ?? [], sponsorAfter: balance - 5_000 - (sim.rent ?? 0) }),
    submit: async (tx) => {
      balance -= 5_000 + (sim.rent ?? 0);
      const sig = `sig${sent.length}`;
      sent.push(sig);
      void tx;
      return sig;
    },
  };
  const gas = new GasSponsor(keypairSigner(sponsor), chain, store, { ...gasLimitsFromEnv({}), ...over }, () => now);
  const tx = async () => {
    const t = new Transaction({ feePayer: sponsor.publicKey, blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1 }).add(
      SystemProgram.transfer({ fromPubkey: sponsor.publicKey, toPubkey: Keypair.generate().publicKey, lamports: 1 }),
    );
    return signWith(t, [keypairSigner(sponsor)]);
  };
  return { gas, store, sent, tx, tick: (ms: number) => (now += ms), setBalance: (l: number) => (balance = l) };
}

test("gas: sends, records cost; failing simulation costs nothing and gives a plain reason", async () => {
  const a = setup({}, { rent: 2_000_000 });
  const sig = await a.gas.send("open", "W", await a.tx(), 1);
  assert.equal(sig, "sig0");
  assert.equal(a.store.d.gas.length, 1);
  assert.ok(a.store.d.gas[0]!.lamports >= 2_005_000);
  const b = setup({}, { err: { InstructionError: [2, { Custom: 6000 }] }, logs: ["Program log: AnchorError occurred. Error Code: AccountNotInitialized"] });
  await assert.rejects(b.gas.send("open", "W", await b.tx(), 1), /owner turned it off/);
  assert.equal(b.sent.length, 0);
});

test("gas: hourly limit stops opens but never exits; kill switch stops both but never a revoke", async () => {
  const a = setup({ maxSolPerHour: 0.005 }, { rent: 2_000_000 });
  await a.gas.send("open", "W", await a.tx(), 1);
  await a.gas.send("open", "W", await a.tx(), 1);
  await assert.rejects(a.gas.send("open", "W", await a.tx(), 1), /paused for a moment/);
  assert.equal(await a.gas.send("close", "W", await a.tx(), 1), "sig2", "exits always go through the spend limits");
  a.tick(3_600_001);
  assert.ok(await a.gas.send("open", "W", await a.tx(), 1), "the window rolls");
  const p = setup({ paused: true });
  await assert.rejects(p.gas.send("open", "W", await p.tx(), 1), /paused/);
  await assert.rejects(p.gas.send("close", "W", await p.tx(), 1), /paused/);
  assert.ok(await p.gas.send("revoke", "W", await p.tx(), 1), "an owner can always turn an agent off");
});

test("gas: reserve and per-owner counts", async () => {
  const a = setup({ reserveSol: 0.5 });
  a.setBalance(0.5 * SOL + 1_000);
  await assert.rejects(a.gas.send("open", "W", await a.tx(), 1), /paused for a moment/);
  assert.ok(await a.gas.send("close", "W", await a.tx(), 1), "exits ignore the reserve");
  const b = setup({ grantsPerOwnerPerDay: 2 });
  await b.gas.send("grant", "W", await b.tx(), 1);
  await b.gas.send("grant", "W", await b.tx(), 1);
  await assert.rejects(b.gas.send("grant", "W", await b.tx(), 1), /Too many approvals/);
  assert.ok(await b.gas.send("grant", "OTHER", await b.tx(), 1), "counts are per owner");
  const st = await b.gas.status();
  assert.equal(st.paused, false);
  assert.ok(st.spentDaySol > 0);
});

test("gas: refusals are worded for what the user was doing", async () => {
  const { failure } = await import("./gas");
  const generic = new Error("Transaction simulation failed");
  assert.match(failure("grant", generic, []), /^The approval didn't go through/);
  assert.match(failure("revoke", generic, []), /^Turning off the agent didn't go through/);
  assert.match(failure("faucet", generic, []), /^Getting test USDC didn't go through/);
  assert.match(failure("open", generic, []), /^The trade didn't go through/);
  assert.match(failure("revoke", generic, ["AnchorError: AccountNotInitialized"]), /already off/);
  assert.match(failure("close", generic, ["AnchorError: AccountNotInitialized"]), /owner turned it off/);
  assert.match(failure("grant", new Error("Blockhash not found"), []), /took too long/);
  const f = setup({});
  await f.gas.send("faucet", "W", await f.tx(), 1);
  await assert.rejects(f.gas.send("faucet", "W", await f.tx(), 1), /already got test USDC today/);
});
