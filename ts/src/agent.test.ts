import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { accountDiscriminator, encodeValue } from "./borsh";
import idl from "./idl.json";
import { PROGRAM_ID, TOKEN_PROGRAM_ID, ata, decode, ix, marketKeys, pda, plainError, type AgentParams } from "./sdk";

const key = () => Keypair.generate().publicKey;
const owner = key();
const agent = key();
const sponsor = key();
const usdc = key();
const k = marketKeys(key(), key(), usdc);
const grant = pda.agent(owner, agent);

const discOf = (name: string) => (idl.instructions as Array<{ name: string; discriminator: number[] }>).find((i) => i.name === name)!.discriminator;
const u64 = (v: bigint) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(v);
  return [...b];
};
const i64 = (v: bigint) => {
  const b = Buffer.alloc(8);
  b.writeBigInt64LE(v);
  return [...b];
};
const u32 = (v: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(v);
  return [...b];
};
type Meta = { pubkey: PublicKey; isSigner: boolean; isWritable: boolean };
const metas = (keys: Meta[]) => keys.map((m) => [m.pubkey.toBase58(), m.isSigner ? "s" : "-", m.isWritable ? "w" : "-"].join(" "));
const row = (pubkey: PublicKey, signer: boolean, writable: boolean) => [pubkey.toBase58(), signer ? "s" : "-", writable ? "w" : "-"].join(" ");

const params: AgentParams = {
  maxCollateralPerTrade: 100_000_000n,
  maxCollateralPerDay: 500_000_000n,
  maxLeverageBps: 30_000,
  expiresAt: 1_765_000_000n,
  markets: [k.market],
};

test("the agent permission address is [\"agent\", owner, agent] under the program", () => {
  const [expected] = PublicKey.findProgramAddressSync([Buffer.from("agent"), owner.toBuffer(), agent.toBuffer()], PROGRAM_ID);
  assert.ok(grant.equals(expected));
  assert.ok(!pda.agent(agent, owner).equals(grant), "owner and agent aren't interchangeable");
});

test("grantAgent: approve the budget to the permission account, then grant (owner signs both)", () => {
  const [approve, g] = ix.grantAgent(owner, sponsor, agent, params, usdc, 300_000_000n);
  assert.ok(approve && g);
  assert.ok(approve.programId.equals(TOKEN_PROGRAM_ID));
  assert.deepEqual([...approve.data], [4, ...u64(300_000_000n)]);
  assert.deepEqual(metas(approve.keys), [row(ata(owner, usdc), false, true), row(grant, false, false), row(owner, true, false)]);

  assert.ok(g.programId.equals(PROGRAM_ID));
  assert.deepEqual(metas(g.keys), [
    row(owner, true, false),
    row(sponsor, true, true),
    row(agent, false, false),
    row(grant, false, true),
    row(SystemProgram.programId, false, false),
  ]);
  const markets = [k.market, PublicKey.default, PublicKey.default, PublicKey.default].flatMap((m) => [...m.toBytes()]);
  assert.deepEqual(
    [...g.data],
    [...discOf("grant_agent"), ...u64(100_000_000n), ...u64(500_000_000n), ...u32(30_000), ...i64(1_765_000_000n), ...markets],
  );
  assert.throws(() => ix.grantAgent(owner, sponsor, agent, { ...params, markets: [key(), key(), key(), key(), key()] }, usdc, 1n), /at most 4/);
});

test("revokeAgent: clear the approval, then close the permission (rent back to whoever paid it)", () => {
  const [revoke, r] = ix.revokeAgent(owner, agent, usdc, sponsor);
  assert.ok(revoke && r);
  assert.ok(revoke.programId.equals(TOKEN_PROGRAM_ID));
  assert.deepEqual([...revoke.data], [5]);
  assert.deepEqual(metas(revoke.keys), [row(ata(owner, usdc), false, true), row(owner, true, false)]);
  assert.deepEqual(metas(r.keys), [row(owner, true, false), row(grant, false, true), row(sponsor, false, true)]);
  assert.deepEqual([...r.data], discOf("revoke_agent"));
});

test("setAgentPaused: one signer (owner or agent) and the permission", () => {
  const p = ix.setAgentPaused(agent, owner, agent, true);
  assert.deepEqual(metas(p.keys), [row(agent, true, false), row(grant, false, true)]);
  assert.deepEqual([...p.data], [...discOf("set_agent_paused"), 1]);
  assert.deepEqual([...ix.setAgentPaused(owner, owner, agent, false).data], [...discOf("set_agent_paused"), 0]);
});

test("openPositionAsAgent: the agent and payer sign, the owner doesn't; money moves owner → vault only", () => {
  const o = ix.openPositionAsAgent(agent, sponsor, owner, k, 1, 50_000_000n, 20_000, 123n);
  assert.deepEqual(metas(o.keys), [
    row(agent, true, false),
    row(sponsor, true, true),
    row(owner, false, false),
    row(grant, false, true),
    row(pda.config(), false, false),
    row(k.market, false, true),
    row(k.feed, false, false),
    row(pda.position(k.market, owner), false, true),
    row(ata(owner, usdc), false, true),
    row(k.vault, false, true),
    row(usdc, false, false),
    row(TOKEN_PROGRAM_ID, false, false),
    row(SystemProgram.programId, false, false),
  ]);
  assert.deepEqual([...o.data], [...discOf("open_position_as_agent"), 1, ...u64(50_000_000n), ...u32(20_000), ...u64(123n)]);
  assert.equal(o.keys.filter((m) => m.isSigner).length, 2);
});

test("closePositionAsAgent: only the agent signs; the payout account is the owner's", () => {
  const c = ix.closePositionAsAgent(agent, owner, k, sponsor);
  assert.deepEqual(metas(c.keys), [
    row(agent, true, false),
    row(owner, false, false),
    row(grant, false, false),
    row(pda.config(), false, false),
    row(k.market, false, true),
    row(k.feed, false, false),
    row(pda.position(k.market, owner), false, true),
    row(sponsor, false, true),
    row(ata(owner, usdc), false, true),
    row(k.vault, false, true),
    row(usdc, false, false),
    row(TOKEN_PROGRAM_ID, false, false),
  ]);
  assert.deepEqual([...c.data], discOf("close_position_as_agent"));
});

test("decode.agentGrant reads the on-chain layout", () => {
  const g = {
    owner,
    agent,
    maxCollateralPerTrade: 100n,
    maxCollateralPerDay: 250n,
    spentInWindow: 40n,
    windowStart: 1_765_000_000n,
    maxLeverageBps: 20_000,
    expiresAt: 0n,
    markets: [k.market, PublicKey.default, PublicKey.default, PublicKey.default],
    paused: true,
    rentPayer: sponsor,
    bump: 254,
  };
  const out: number[] = [...accountDiscriminator("AgentGrant")];
  encodeValue({ defined: { name: "AgentGrant" } }, g, out);
  const d = decode.agentGrant(Uint8Array.from(out));
  assert.ok(d.owner.equals(owner) && d.agent.equals(agent) && d.rentPayer.equals(sponsor));
  assert.equal(d.spentInWindow, 40n);
  assert.equal(d.maxLeverageBps, 20_000);
  assert.equal(d.paused, true);
  assert.ok(d.markets[0]!.equals(k.market) && d.markets[3]!.equals(PublicKey.default));
  assert.throws(() => decode.position(Uint8Array.from(out)), /not a Position/);
});

test("agent refusals read as plain sentences", () => {
  const msg = (code: number) => plainError(new Error(`custom program error: 0x${code.toString(16)}`));
  assert.equal(msg(6025), "This agent is paused");
  assert.equal(msg(6026), "Over the agent's per-trade limit");
  assert.equal(msg(6027), "Over the agent's daily limit");
  assert.equal(msg(6028), "Leverage above the agent's limit");
  assert.equal(msg(6029), "This agent's permission has expired");
  assert.equal(msg(6030), "This agent can't trade this market");
});
