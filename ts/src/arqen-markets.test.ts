import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { PRESETS, TOKENS, USDC, arqenMarketIxs, base58, parseMarketList } from "./arqen-markets";
import { PROGRAM_ID, ata, pda } from "./sdk";

test("presets stay inside the program's limits", () => {
  for (const p of Object.values(PRESETS)) {
    assert.ok(p.maxLeverageBps >= 10_000 && p.maxLeverageBps <= 50_000);
    assert.ok(p.maxOiBps <= 4_000 && p.maxPositionBps <= 1_000);
    assert.ok(p.maintenanceBps >= 1_000 && p.maintenanceBps <= 5_000);
    assert.ok(p.maxProfitBps >= 1_000 && p.maxProfitBps <= 50_000);
    assert.ok(p.tradingFeeBps <= 100 && p.borrowBpsPerHour <= 10);
  }
});

test("majors get 5x, other tokens 3x", () => {
  const lev = (s: string) => PRESETS[TOKENS.find((t) => t.symbol === s)!.preset].maxLeverageBps;
  for (const s of ["BTC", "ETH", "SOL"]) assert.equal(lev(s), 50_000);
  for (const s of ["BONK", "WIF", "JUP", "PENGU", "FARTCOIN"]) assert.equal(lev(s), 30_000);
});

test("parseMarketList: per-market seeds, default seed, case, spaces", () => {
  const m = parseMarketList(" btc:1000, ETH:250.5 ,SOL ", 100);
  assert.deepEqual(m.map((x) => [x.token.symbol, x.seedUsdc]), [["BTC", 1000], ["ETH", 250.5], ["SOL", 100]]);
  assert.equal(m[0]!.params.maxLeverageBps, 50_000);
});

test("parseMarketList refuses unknown, duplicate, missing, tiny and over-precise seeds", () => {
  assert.throws(() => parseMarketList("DOGE:100", null), /unknown market DOGE/);
  assert.throws(() => parseMarketList("BTC:100,btc:200", null), /listed twice/);
  assert.throws(() => parseMarketList("BTC", null), /no seed for BTC/);
  assert.throws(() => parseMarketList("BTC:5", null), /at least 10 USDC/);
  assert.throws(() => parseMarketList("BTC:abc", null), /at least 10 USDC/);
  assert.throws(() => parseMarketList("BTC:10.0000001", null), /more than 6 decimals/);
  assert.throws(() => parseMarketList(" , ", 100), /no markets listed/);
});

test("arqenMarketIxs: the vault is the only signer, authority, payer and depositor; seed in USDC base units", () => {
  const vault = Keypair.generate().publicKey;
  const m = parseMarketList("BTC:1234.5", null)[0]!;
  const { keys, ixs } = arqenMarketIxs(vault, USDC, m);
  assert.equal(keys.market.toBase58(), pda.market(new PublicKey(m.token.mint), vault).toBase58());
  assert.equal(ixs.length, 2);
  for (const i of ixs) {
    assert.ok(i.programId.equals(PROGRAM_ID));
    const signers = i.keys.filter((k) => k.isSigner).map((k) => k.pubkey.toBase58());
    assert.deepEqual([...new Set(signers)], [vault.toBase58()]);
  }
  const deposit = ixs[1]!;
  assert.ok(deposit.keys.some((k) => k.pubkey.equals(ata(vault, USDC))));
  assert.ok(deposit.keys.some((k) => k.pubkey.equals(ata(vault, keys.lpMint))));
  assert.equal(deposit.data.readBigUInt64LE(8), 1_234_500_000n);
});

test("base58 matches web3.js for keys, and keeps leading zeros", () => {
  for (let i = 0; i < 20; i++) {
    const k = Keypair.generate().publicKey;
    assert.equal(base58(k.toBytes()), k.toBase58());
  }
  assert.equal(base58(new Uint8Array(32)), PublicKey.default.toBase58());
  assert.equal(base58(Uint8Array.from([0, 0, 1])), "112");
});
