// Live trading on chain through the owner's agent permission.
//   - buildGrantTx: the transaction the owner signs to approve live trading: a USDC allowance (the budget) to the
//     permission account + the permission with its limits. Arqen's sponsor pays the network fee and the rent (rent
//     goes back to the sponsor on revoke), so the owner needs no SOL.
//   - open/close: signed by the agent key (holds nothing) + the sponsor (fees). The program checks every limit.
import { Transaction, type Connection, PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { withBudget } from "../keeper/chain";
import type { GasKind, GasSponsor } from "./gas";
import { signWith, type TxSigner } from "./signer";
import { ata, fetchAgentGrant, fetchOne, ix, pda, type MarketKeys, type Position } from "../sdk";
import type { LiveExec, MarketState, Side } from "./engine";
import type { LiveChain } from "./server";
import { UserError } from "./store";

const USDC = 1_000_000;
const DAY = 86_400;

export class LiveAgent implements LiveExec, LiveChain {
  private readonly sponsor: TxSigner;

  constructor(
    private readonly conn: Connection,
    private readonly gas: GasSponsor,
    private readonly collateralMint: PublicKey,
    private readonly markets?: { snapshot(): Promise<Map<string, MarketState>> },
  ) {
    this.sponsor = gas.signer;
  }

  private keys(m: MarketState): MarketKeys {
    return { market: m.address, feed: m.market.feed, vault: pda.vault(m.address), lpMint: pda.lpMint(m.address), collateralMint: m.market.collateralMint };
  }

  async buildGrantTx(owner: string, agent: string, caps: { perTradeUsd: number; perDayUsd: number; maxLeverage: number; budgetUsd: number; days: number }, market: string): Promise<string> {
    const ownerPk = new PublicKey(owner);
    const agentPk = new PublicKey(agent);
    // keep markets the agent already trades and add this one (≤ 4; otherwise any market)
    const existing = await fetchAgentGrant(this.conn, ownerPk, agentPk).catch(() => null);
    const markets = new Set((existing?.markets ?? []).filter((k) => !k.equals(PublicKey.default)).map((k) => k.toBase58()));
    const snap = this.markets ? await this.markets.snapshot() : null;
    const m = snap?.get(market);
    if (m) markets.add(m.address.toBase58());
    const list = markets.size <= 4 ? [...markets].map((s) => new PublicKey(s)) : [];
    const params = {
      maxCollateralPerTrade: BigInt(Math.round(caps.perTradeUsd * USDC)),
      maxCollateralPerDay: BigInt(Math.round(caps.perDayUsd * USDC)),
      maxLeverageBps: Math.round(caps.maxLeverage * 10_000),
      expiresAt: BigInt(Math.floor(Date.now() / 1000) + caps.days * DAY),
      markets: list,
    };
    const ixs = ix.grantAgent(ownerPk, this.sponsor.publicKey, agentPk, params, this.collateralMint, BigInt(Math.round(caps.budgetUsd * USDC)));
    const all = await withBudget(this.conn, ixs, { cuLimit: 60_000, feeAccounts: [] });
    const { blockhash, lastValidBlockHeight } = await this.conn.getLatestBlockhash("confirmed");
    const tx = new Transaction({ feePayer: this.sponsor.publicKey, blockhash, lastValidBlockHeight }).add(...all);
    await signWith(tx, [this.sponsor]);
    return tx.serialize({ requireAllSignatures: false }).toString("base64");
  }

  /** Sends a grant transaction the owner signed (for wallets that sign but don't send). Only our own grant
   *  transactions are relayed: the sponsor must be the fee payer with a valid signature over the exact bytes. */
  async submitSigned(owner: string, b64: string): Promise<string> {
    const tx = Transaction.from(Buffer.from(b64, "base64"));
    if (!tx.feePayer?.equals(this.sponsor.publicKey) || !tx.verifySignatures(true)) throw new UserError("This isn't the approval transaction we prepared. Start the approval again.");
    if (!tx.signatures.some((s) => s.publicKey.equals(new PublicKey(owner)) && s.signature)) throw new UserError("Your wallet didn't sign it.");
    // a deserialized tx has no expiry height: the latest one is an upper bound for this tx's blockhash
    const { lastValidBlockHeight } = await this.conn.getLatestBlockhash("confirmed");
    return this.gas.send("grant", owner, tx, lastValidBlockHeight);
  }

  async readGrant(owner: string, agent: string) {
    const g = await fetchAgentGrant(this.conn, new PublicKey(owner), new PublicKey(agent));
    if (!g) return null;
    return { perTradeUsd: Number(g.maxCollateralPerTrade) / USDC, perDayUsd: Number(g.maxCollateralPerDay) / USDC, maxLeverage: g.maxLeverageBps / 10_000, expiresAt: Number(g.expiresAt), paused: g.paused };
  }

  /** For get_wallet / the web page. */
  async walletView(owner: string, agent: string | null) {
    const ownerPk = new PublicKey(owner);
    const [g, usdc, sol] = await Promise.all([
      agent ? fetchAgentGrant(this.conn, ownerPk, new PublicKey(agent)).catch(() => null) : Promise.resolve(null),
      this.conn.getTokenAccountBalance(ata(ownerPk, this.collateralMint)).then((b) => Number(b.value.uiAmount ?? 0)).catch(() => 0),
      this.conn.getBalance(ownerPk).then((l) => l / 1e9).catch(() => 0),
    ]);
    return {
      wallet: owner,
      agent,
      usdc,
      sol,
      grant: g && {
        perTradeUsd: Number(g.maxCollateralPerTrade) / USDC,
        perDayUsd: Number(g.maxCollateralPerDay) / USDC,
        usedTodayUsd: Number(g.spentInWindow) / USDC,
        maxLeverage: g.maxLeverageBps / 10_000,
        expiresAt: Number(g.expiresAt) ? new Date(Number(g.expiresAt) * 1000).toISOString() : null,
        markets: g.markets.filter((k) => !k.equals(PublicKey.default)).map((k) => k.toBase58()),
        paused: g.paused,
        address: pda.agent(ownerPk, new PublicKey(agent!)).toBase58(),
      },
    };
  }

  async open(owner: PublicKey, agent: TxSigner, m: MarketState, side: Side, collateral: bigint, leverageBps: number, acceptablePrice: bigint): Promise<string> {
    const i = ix.openPositionAsAgent(agent.publicKey, this.sponsor.publicKey, owner, this.keys(m), side === "long" ? 0 : 1, collateral, leverageBps, acceptablePrice);
    return this.sendPlain("open", owner, [i], [this.sponsor, agent], m);
  }

  async close(owner: PublicKey, agent: TxSigner, m: MarketState): Promise<{ tx: string; receivedUsd: number }> {
    const pos = await fetchOne<Position>(this.conn, "Position", pda.position(m.address, owner));
    if (!pos) throw new Error("no position on chain");
    const ownerAta = ata(owner, this.collateralMint);
    const before = await this.balance(ownerAta);
    const tx = await this.sendPlain("close", owner, [ix.closePositionAsAgent(agent.publicKey, owner, this.keys(m), pos.rentPayer)], [this.sponsor, agent], m);
    const after = await this.balance(ownerAta);
    return { tx, receivedUsd: Number(after - before) / USDC };
  }

  async position(owner: PublicKey, m: MarketState) {
    return fetchOne<Position>(this.conn, "Position", pda.position(m.address, owner));
  }

  private async balance(a: PublicKey): Promise<bigint> {
    const b = await this.conn.getTokenAccountBalance(a, "confirmed").catch(() => null);
    return b ? BigInt(b.value.amount) : 0n;
  }

  /** Agent transactions: the sponsor pays, the agent signs, the gas sponsor checks and sends. */
  private async sendPlain(kind: GasKind, owner: PublicKey, ixs: TransactionInstruction[], signers: TxSigner[], m: MarketState): Promise<string> {
    const all = await withBudget(this.conn, ixs, { cuLimit: 300_000, feeAccounts: [m.address] });
    const { blockhash, lastValidBlockHeight } = await this.conn.getLatestBlockhash("confirmed");
    const tx = new Transaction({ feePayer: this.sponsor.publicKey, blockhash, lastValidBlockHeight }).add(...all);
    await signWith(tx, signers);
    return this.gas.send(kind, owner.toBase58(), tx, lastValidBlockHeight);
  }
}
