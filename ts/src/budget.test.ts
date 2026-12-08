import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_LIMITS, SponsorBudget, limitsFromEnv } from "./keeper/budget";

const clock = () => {
  let t = 1_000_000;
  return { now: () => t, add: (ms: number) => (t += ms) };
};

test("transactions without new accounts only count toward the hourly fee cap", () => {
  const c = clock();
  const b = new SponsorBudget({ ...DEFAULT_LIMITS, txPerHour: 3 }, c.now);
  assert.equal(b.take("w1", 0), null);
  assert.equal(b.take("w2", 0), null);
  assert.equal(b.take("w3", 0), null);
  assert.match(b.take("w4", 0)!, /busy/);
  c.add(3_600_001);
  assert.equal(b.take("w4", 0), null);
});

test("a wallet gets a few paid-for accounts a day (the deposit → withdraw → close loop stops)", () => {
  const c = clock();
  const b = new SponsorBudget({ ...DEFAULT_LIMITS, newAccountsPerWalletDay: 3 }, c.now);
  for (let i = 0; i < 3; i++) assert.equal(b.take("attacker", 1), null);
  assert.match(b.take("attacker", 1)!, /free account setups/);
  assert.equal(b.take("attacker", 0), null, "trades that need no new account still work");
  assert.equal(b.take("someone-else", 1), null);
  c.add(24 * 3_600_000 + 1);
  assert.equal(b.take("attacker", 1), null);
});

test("all wallets together are capped per hour, so many fresh wallets can't drain the sponsor", () => {
  const c = clock();
  const b = new SponsorBudget({ ...DEFAULT_LIMITS, newAccountsPerHour: 5 }, c.now);
  for (let i = 0; i < 5; i++) assert.equal(b.take(`fresh-${i}`, 1), null);
  assert.match(b.take("fresh-5", 1)!, /busy/);
  c.add(3_600_001);
  assert.equal(b.take("fresh-5", 1), null);
});

test("a refusal reserves nothing", () => {
  const c = clock();
  const b = new SponsorBudget({ ...DEFAULT_LIMITS, newAccountsPerWalletDay: 2, txPerHour: 100 }, c.now);
  assert.equal(b.take("w", 2), null);
  for (let i = 0; i < 5; i++) assert.notEqual(b.take("w", 1), null);
  assert.equal(b.take("w", 0), null);
});

test("market launches: one per wallet per day, a few per hour overall", () => {
  const c = clock();
  const b = new SponsorBudget({ ...DEFAULT_LIMITS, marketsPerHour: 2, marketsPerWalletDay: 1, newAccountsPerWalletDay: 10 }, c.now);
  assert.equal(b.take("p1", 1, true), null);
  assert.match(b.take("p1", 1, true)!, /already launched/);
  assert.equal(b.take("p2", 1, true), null);
  assert.match(b.take("p3", 1, true)!, /busy/);
});

test("limits come from env, bad values fall back to defaults", () => {
  const l = limitsFromEnv({ SPONSOR_TX_PER_HOUR: "50", SPONSOR_NEW_ACCOUNTS_PER_HOUR: "abc", SPONSOR_MARKETS_PER_HOUR: "" });
  assert.equal(l.txPerHour, 50);
  assert.equal(l.newAccountsPerHour, DEFAULT_LIMITS.newAccountsPerHour);
  assert.equal(l.marketsPerHour, DEFAULT_LIMITS.marketsPerHour);
});
