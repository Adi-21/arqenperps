// Real-money spot trading for agents. Each owner has one spot wallet; its key lives only in the spot signer, a separate
// service with its own key. This side builds the swap (a Jupiter route, SOL ↔ token), asks the signer to sign it (the
// signer checks it against its rules, the beta limits and an independent price), sends it and reads the real fill
// from the chain. Withdrawals are asked of the signer, which builds them itself and pays only the owner.
import {
  AddressLookupTableAccount,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
  type Connection,
} from "@solana/web3.js";
import { submitRaw } from "../keeper/chain";
import { UserError } from "./store";

export const WSOL = "So11111111111111111111111111111111111111112";
const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const TOKEN_2022_PROGRAM = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
const MAX_TX_BYTES = 1_232;
const SMALLER_ROUTES = [40, 30, 22];
/** SOL the wallet always keeps for network fees and token accounts. */
export const SOL_RESERVE_LAMPORTS = 10_000_000n; // 0.01 SOL

export interface SpotFill {
  tx: string;
  /** Tokens bought (buy) or sold (sell), raw units. */
  tokensRaw: bigint;
  decimals: number;
  /** SOL that left (buy) or arrived (sell), every network cost included, lamports. */
  lamports: bigint;
  /** That SOL in USD at the time. */
  usd: number;
  /** USD per token of this fill. */
  priceUsd: number;
}

export interface SpotWalletView {
  wallet: string | null;
  sol: number;
  solUsd: number | null;
  tokens: { mint: string; amount: string; decimals: number; uiAmount: number }[];
  usage: { day: string; buysUsd: number; swaps: number } | null;
  limits: { perTradeUsd: number; perDayUsd: number; maxWalletUsd: number; swapsPerDay: number } | null;
  paused: boolean;
}

/** What the engine and the app need for spot trading. */
export interface SpotExec {
  address(owner: string): Promise<string | null>;
  ensure(owner: string): Promise<string>;
  buy(owner: string, mint: string, usd: number, slippageBps: number): Promise<SpotFill>;
  sell(owner: string, mint: string, slippageBps: number): Promise<SpotFill>;
  /** Raw amount of `mint` in the owner's spot wallet. */
  holding(owner: string, mint: string): Promise<bigint>;
  view(owner: string): Promise<SpotWalletView>;
  withdraw(owner: string, asset: "SOL" | string, amount: "all" | bigint): Promise<{ signature: string; to: string }>;
}

type Fetch = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** HTTP client for the spot signer. */
export class SpotSignerClient {
  constructor(
    private readonly base: string,
    private readonly token: string,
    private readonly f: Fetch = (u, i) => fetch(u, i),
  ) {}

  private async call(method: string, path: string, body?: unknown): Promise<Record<string, unknown>> {
    const r = await this.f(`${this.base.replace(/\/$/, "")}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
    if (r.status === 403 || r.status === 400 || r.status === 404) throw new UserError(String(j.error ?? "The spot signer refused this."));
    if (!r.ok) throw new Error(`spot signer ${path}: ${r.status} ${String(j.error ?? "")}`);
    return j;
  }
  ensure(owner: string) {
    return this.call("POST", "/v1/wallets", { owner }).then((j) => String(j.wallet));
  }
  info(owner: string) {
    return this.call("GET", `/v1/wallets/${owner}`) as Promise<{ wallet: string | null; usage: SpotWalletView["usage"]; limits: SpotWalletView["limits"]; paused: boolean }>;
  }
  sign(owner: string, messageB64: string, mint: string) {
    return this.call("POST", "/v1/sign", { owner, message: messageB64, mint }) as Promise<{ signature: string; kind: string; usd: number }>;
  }
  withdraw(owner: string, asset: string, amount: "all" | bigint) {
    return this.call("POST", "/v1/withdraw", { owner, asset, amount: amount === "all" ? "all" : amount.toString() }) as Promise<{ signature: string; to: string }>;
  }
}

/**
 * Fast landing (the bot's tested path): the transaction carries a tiny tip (0.000005 SOL, the agent wallet pays)
 * and, once the RPC has simulated and accepted it, the SAME signed bytes also go to a staked fast sender.
 * A sender outage only loses the speed-up. The spot signer allows one tip, to the known tip accounts, capped.
 */
export interface SenderOpts {
  /** The fast sender's full send URL. */
  url: string;
  /** Its tip accounts (one is picked per transaction); the spot signer accepts only its own known list. */
  tipAccounts: readonly string[];
  tipLamports?: bigint;
  fetch?: Fetch;
}
export const SENDER_TIP_LAMPORTS = 5_000n;
const CONFIRM_POLL_MS = 400;

export interface JupiterOpts {
  base?: string;
  key?: string;
  fetch?: Fetch;
  /** Priority fee ceiling per swap (lamports); the signer refuses more than 0.001 SOL. */
  maxPriorityLamports?: number;
}

interface JupIx {
  programId: string;
  accounts: { pubkey: string; isSigner: boolean; isWritable: boolean }[];
  data: string;
}
interface JupSwapIxs {
  computeBudgetInstructions?: JupIx[];
  setupInstructions?: JupIx[];
  tokenLedgerInstruction?: JupIx | null;
  swapInstruction: JupIx;
  cleanupInstruction?: JupIx | null;
  otherInstructions?: JupIx[];
  addressLookupTableAddresses?: string[];
}
const toIx = (j: JupIx) =>
  new TransactionInstruction({ programId: new PublicKey(j.programId), keys: j.accounts.map((a) => ({ pubkey: new PublicKey(a.pubkey), isSigner: a.isSigner, isWritable: a.isWritable })), data: Buffer.from(j.data, "base64") });

export class SpotTrader implements SpotExec {
  private readonly jupBase: string;
  private readonly jupHeaders: Record<string, string>;
  private readonly f: Fetch;
  private readonly luts = new Map<string, AddressLookupTableAccount>();
  private readonly wallets = new Map<string, string>();
  private readonly decimals = new Map<string, { decimals: number; program: PublicKey }>();

  constructor(
    private readonly conn: Connection,
    private readonly signer: SpotSignerClient,
    /** USD prices by mint (WSOL for SOL). */
    private readonly prices: (mints: string[]) => Promise<Map<string, number>>,
    private readonly jup: JupiterOpts = {},
    private readonly sender: SenderOpts | null = null,
  ) {
    this.jupBase = (jup.base ?? (jup.key ? "https://api.jup.ag/swap/v1" : "https://lite-api.jup.ag/swap/v1")).replace(/\/$/, "");
    this.jupHeaders = { "content-type": "application/json", ...(jup.key ? { "x-api-key": jup.key } : {}) };
    this.f = jup.fetch ?? ((u, i) => fetch(u, i));
  }

  async address(owner: string): Promise<string | null> {
    const hit = this.wallets.get(owner);
    if (hit) return hit;
    const w = (await this.signer.info(owner)).wallet;
    if (w) this.wallets.set(owner, w);
    return w;
  }

  async ensure(owner: string): Promise<string> {
    const w = await this.signer.ensure(owner);
    this.wallets.set(owner, w);
    return w;
  }

  private async walletOf(owner: string): Promise<PublicKey> {
    const w = await this.address(owner);
    if (!w) throw new UserError("You have no agent wallet yet. Open it in the Arqen app, add SOL, then approve real-money trading.");
    return new PublicKey(w);
  }

  private async mintInfo(mint: PublicKey) {
    const hit = this.decimals.get(mint.toBase58());
    if (hit) return hit;
    const acc = await this.conn.getAccountInfo(mint, "confirmed");
    if (!acc || acc.data.length < 45) throw new UserError("This token address isn't a token.");
    const program = acc.owner.equals(TOKEN_2022_PROGRAM) ? TOKEN_2022_PROGRAM : TOKEN_PROGRAM;
    const info = { decimals: acc.data[44]!, program };
    this.decimals.set(mint.toBase58(), info);
    return info;
  }

  async holding(owner: string, mint: string): Promise<bigint> {
    const w = await this.walletOf(owner);
    const m = new PublicKey(mint);
    const r = await this.conn.getParsedTokenAccountsByOwner(w, { mint: m }, "confirmed");
    return r.value.reduce((a, x) => a + BigInt((x.account.data as { parsed?: { info?: { tokenAmount?: { amount?: string } } } }).parsed?.info?.tokenAmount?.amount ?? "0"), 0n);
  }

  private async solUsd(): Promise<number> {
    const p = (await this.prices([WSOL])).get(WSOL);
    if (!p) throw new UserError("The SOL price is unavailable right now. The agent will try again.");
    return p;
  }

  private async jupGet(path: string): Promise<Record<string, unknown>> {
    const r = await this.f(`${this.jupBase}${path}`, { headers: this.jupHeaders, signal: AbortSignal.timeout(8_000) });
    const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
    if (!r.ok) {
      if (/NO_ROUTES|COULD_NOT_FIND|TOKEN_NOT_TRADABLE/i.test(String(j.errorCode ?? j.error ?? ""))) throw new UserError("No market route for this token right now.");
      throw new Error(`jupiter ${path.split("?")[0]}: ${r.status} ${String(j.error ?? "")}`);
    }
    return j;
  }

  private async swapIxs(quote: Record<string, unknown>, wallet: PublicKey): Promise<JupSwapIxs> {
    const r = await this.f(`${this.jupBase}/swap-instructions`, {
      method: "POST",
      headers: this.jupHeaders,
      signal: AbortSignal.timeout(8_000),
      body: JSON.stringify({
        quoteResponse: quote,
        userPublicKey: wallet.toBase58(),
        wrapAndUnwrapSol: true,
        dynamicComputeUnitLimit: true,
        prioritizationFeeLamports: { priorityLevelWithMaxLamports: { maxLamports: this.jup.maxPriorityLamports ?? 400_000, priorityLevel: "high" } },
      }),
    });
    const j = (await r.json().catch(() => ({}))) as JupSwapIxs & { error?: string };
    if (!r.ok || !j.swapInstruction) throw new Error(`jupiter swap-instructions: ${r.status} ${j.error ?? ""}`);
    return j;
  }

  private async tables(addrs: string[]): Promise<AddressLookupTableAccount[]> {
    const out: AddressLookupTableAccount[] = [];
    for (const a of addrs) {
      let t = this.luts.get(a);
      if (!t) {
        const v = (await this.conn.getAddressLookupTable(new PublicKey(a))).value;
        if (!v) throw new Error(`lookup table ${a} not found`);
        t = v;
        this.luts.set(a, t);
      }
      out.push(t);
    }
    return out;
  }

  /** Quote → instructions → one transaction that fits; signed by the spot signer; sent and confirmed. */
  private async swap(owner: string, wallet: PublicKey, inputMint: string, outputMint: string, amount: bigint, slippageBps: number, mint: string, after: TransactionInstruction[] = []): Promise<string> {
    const q = (maxAccounts?: number) =>
      this.jupGet(`/quote?inputMint=${inputMint}&outputMint=${outputMint}&amount=${amount}&slippageBps=${slippageBps}&onlyDirectRoutes=false&asLegacyTransaction=false${maxAccounts ? `&maxAccounts=${maxAccounts}` : ""}`);
    const hash = this.conn.getLatestBlockhash("confirmed"); // fetched while Jupiter quotes
    hash.catch(() => undefined);
    const tip = this.sender ? [SystemProgram.transfer({ fromPubkey: wallet, toPubkey: new PublicKey(this.sender.tipAccounts[Math.floor(Math.random() * this.sender.tipAccounts.length)]!), lamports: this.sender.tipLamports ?? SENDER_TIP_LAMPORTS })] : [];
    let msgBytes: Uint8Array | null = null;
    let message: VersionedTransaction["message"] | null = null;
    for (const maxAccounts of [undefined, ...SMALLER_ROUTES]) {
      const quote = await q(maxAccounts).catch((e) => {
        if (maxAccounts && e instanceof UserError) return null; // no route this small: try the next size
        throw e;
      });
      if (!quote) continue;
      const ixs = await this.swapIxs(quote, wallet);
      const list = [
        ...(ixs.computeBudgetInstructions ?? []).map(toIx),
        ...(ixs.setupInstructions ?? []).map(toIx),
        toIx(ixs.swapInstruction),
        ...(ixs.cleanupInstruction ? [toIx(ixs.cleanupInstruction)] : []),
        ...after,
        ...tip,
      ];
      const { blockhash } = await hash;
      const msg = new TransactionMessage({ payerKey: wallet, recentBlockhash: blockhash, instructions: list }).compileToV0Message(await this.tables(ixs.addressLookupTableAddresses ?? []));
      let bytes: Uint8Array;
      try {
        bytes = msg.serialize(); // throws when the message can't fit in a packet at all
      } catch {
        continue;
      }
      // a signed transaction = 1 signature count + 64-byte signature + the message
      if (bytes.length + 65 <= MAX_TX_BYTES) {
        msgBytes = bytes;
        message = msg;
        break;
      }
    }
    if (!msgBytes || !message) throw new UserError("This trade's route is too long for one transaction right now. The agent will try again.");
    const { signature } = await this.signer.sign(owner, Buffer.from(msgBytes).toString("base64"), mint);
    const tx = new VersionedTransaction(message);
    tx.addSignature(wallet, base58Decode(signature));
    const raw = tx.serialize();
    const { lastValidBlockHeight } = await hash;
    return submitRaw(this.conn, raw, message.recentBlockhash, lastValidBlockHeight, 45_000, { pollMs: CONFIRM_POLL_MS, onSent: () => this.toSender(raw) });
  }

  /** Hand the signed bytes to the fast sender too. Fire and forget: never throws (the RPC send is what counts). */
  private toSender(raw: Uint8Array): void {
    const s = this.sender;
    if (!s) return;
    const f = s.fetch ?? this.f;
    const body = JSON.stringify({ jsonrpc: "2.0", id: "1", method: "sendTransaction", params: [Buffer.from(raw).toString("base64"), { encoding: "base64", skipPreflight: true, maxRetries: 0 }] });
    void Promise.resolve()
      .then(() => f(s.url, { method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(2_000) }))
      .catch(() => undefined);
  }

  /** The wallet's SOL and token change in a confirmed transaction (the network fee and rent included). */
  private async deltas(sig: string, wallet: PublicKey, mint: string): Promise<{ lamports: bigint; tokens: bigint }> {
    for (let i = 0; i < 8; i++) {
      const t = await this.conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 }).catch(() => null);
      if (t?.meta) {
        const keys = t.transaction.message.getAccountKeys({ accountKeysFromLookups: t.meta.loadedAddresses }).staticAccountKeys;
        const idx = keys.findIndex((k) => k.equals(wallet));
        const lamports = idx >= 0 ? BigInt(t.meta.postBalances[idx]!) - BigInt(t.meta.preBalances[idx]!) : 0n;
        const amt = (list: typeof t.meta.preTokenBalances) =>
          (list ?? []).filter((b) => b.owner === wallet.toBase58() && b.mint === mint).reduce((a, b) => a + BigInt(b.uiTokenAmount.amount), 0n);
        return { lamports, tokens: amt(t.meta.postTokenBalances) - amt(t.meta.preTokenBalances) };
      }
      await new Promise((r) => setTimeout(r, 750));
    }
    throw new Error(`transaction ${sig} confirmed but its details are not readable yet`);
  }

  async buy(owner: string, mint: string, usd: number, slippageBps: number): Promise<SpotFill> {
    const wallet = await this.walletOf(owner);
    const solUsd = await this.solUsd();
    const lamports = BigInt(Math.floor((usd / solUsd) * 1e9));
    const balance = BigInt(await this.conn.getBalance(wallet, "confirmed"));
    if (balance < lamports + SOL_RESERVE_LAMPORTS) {
      throw new UserError(`Not enough SOL in your agent wallet: this buy needs ${(Number(lamports + SOL_RESERVE_LAMPORTS) / 1e9).toFixed(4)} SOL (with 0.01 SOL kept for fees), the wallet has ${(Number(balance) / 1e9).toFixed(4)}.`);
    }
    const info = await this.mintInfo(new PublicKey(mint));
    const sig = await this.swap(owner, wallet, WSOL, mint, lamports, slippageBps, mint);
    const d = await this.deltas(sig, wallet, mint);
    const spent = -d.lamports;
    const spentUsd = (Number(spent) / 1e9) * solUsd;
    const tokens = Number(d.tokens) / 10 ** info.decimals;
    return { tx: sig, tokensRaw: d.tokens, decimals: info.decimals, lamports: spent, usd: spentUsd, priceUsd: tokens > 0 ? spentUsd / tokens : 0 };
  }

  async sell(owner: string, mint: string, slippageBps: number): Promise<SpotFill> {
    const wallet = await this.walletOf(owner);
    const held = await this.holding(owner, mint);
    if (held <= 0n) throw new UserError("The agent wallet holds none of this token.");
    const info = await this.mintInfo(new PublicKey(mint));
    const solUsd = await this.solUsd();
    // selling everything: close the emptied token account so its rent (~0.002 SOL) comes back to the wallet. Classic
    // tokens only: a Token-2022 account can hold withheld fees, and a close that fails would fail the whole sell.
    const close = info.program.equals(TOKEN_PROGRAM) ? [closeAccountIx(ataOf(wallet, new PublicKey(mint), TOKEN_PROGRAM), wallet)] : [];
    const sig = await this.swap(owner, wallet, mint, WSOL, held, slippageBps, mint, close);
    const d = await this.deltas(sig, wallet, mint);
    const usd = (Number(d.lamports) / 1e9) * solUsd;
    const tokens = Number(-d.tokens) / 10 ** info.decimals;
    return { tx: sig, tokensRaw: -d.tokens, decimals: info.decimals, lamports: d.lamports, usd, priceUsd: tokens > 0 ? usd / tokens : 0 };
  }

  /** Time limits for the wallet view: it feeds the app's main data call, so it must never hang. */
  timeouts = { viewPriceMs: 2_500, rpcMs: 6_000 };

  async view(owner: string): Promise<SpotWalletView> {
    const info = await this.signer.info(owner);
    if (!info.wallet) return { wallet: null, sol: 0, solUsd: null, tokens: [], usage: null, limits: info.limits, paused: info.paused };
    this.wallets.set(owner, info.wallet);
    const w = new PublicKey(info.wallet);
    const slow = () => new UserError("Your agent wallet's balance is slow to load right now. Try again in a moment.");
    const [lamports, accts, solUsd] = await Promise.all([
      within(this.conn.getBalance(w, "confirmed"), this.timeouts.rpcMs, slow),
      within(Promise.all([TOKEN_PROGRAM, TOKEN_2022_PROGRAM].map((programId) => this.conn.getParsedTokenAccountsByOwner(w, { programId }, "confirmed").then((r) => r.value).catch(() => []))), this.timeouts.rpcMs, slow),
      // the dollar value is a nice-to-have: shown when the price comes quickly, never waited for
      within(this.prices([WSOL]).then((m) => m.get(WSOL) ?? null), this.timeouts.viewPriceMs, () => new Error("price timeout")).catch(() => null),
    ]);
    const tokens = accts
      .flat()
      .map((a) => (a.account.data as { parsed?: { info?: { mint?: string; tokenAmount?: { amount?: string; decimals?: number; uiAmount?: number } } } }).parsed?.info)
      .filter((x): x is NonNullable<typeof x> => !!x?.mint && Number(x.tokenAmount?.amount ?? 0) > 0)
      .map((x) => ({ mint: x.mint!, amount: x.tokenAmount!.amount!, decimals: x.tokenAmount!.decimals ?? 0, uiAmount: x.tokenAmount!.uiAmount ?? 0 }));
    return { wallet: info.wallet, sol: lamports / 1e9, solUsd, tokens, usage: info.usage, limits: info.limits, paused: info.paused };
  }

  withdraw(owner: string, asset: "SOL" | string, amount: "all" | bigint) {
    return this.signer.withdraw(owner, asset, amount);
  }
}

/** Resolves like `p`, or rejects with `err()` after `ms`. */
function within<T>(p: Promise<T>, ms: number, err: () => Error): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(err()), ms);
    p.then((v) => (clearTimeout(t), resolve(v)), (e) => (clearTimeout(t), reject(e)));
  });
}

const ATA_PROGRAM = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const ataOf = (owner: PublicKey, mint: PublicKey, program: PublicKey) => PublicKey.findProgramAddressSync([owner.toBuffer(), program.toBuffer(), mint.toBuffer()], ATA_PROGRAM)[0];
/** SPL Token CloseAccount: the account's rent goes back to the wallet that owns it. */
const closeAccountIx = (account: PublicKey, wallet: PublicKey) =>
  new TransactionInstruction({ programId: TOKEN_PROGRAM, keys: [{ pubkey: account, isSigner: false, isWritable: true }, { pubkey: wallet, isSigner: false, isWritable: true }, { pubkey: wallet, isSigner: true, isWritable: false }], data: Buffer.from([9]) });

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function base58Decode(s: string): Uint8Array {
  let n = 0n;
  for (const c of s) {
    const i = B58.indexOf(c);
    if (i < 0) throw new Error("bad base58");
    n = n * 58n + BigInt(i);
  }
  let hex = n.toString(16);
  if (hex.length % 2) hex = "0" + hex;
  const body = n === 0n ? Buffer.alloc(0) : Buffer.from(hex, "hex");
  let zeros = 0;
  for (const c of s) {
    if (c !== "1") break;
    zeros++;
  }
  return Uint8Array.from(Buffer.concat([Buffer.alloc(zeros), body]));
}
