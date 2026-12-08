// Instruction builders, PDAs and account readers for the Arqen Maker program (web3.js v1).
// Account order and signer/writable flags come from the IDL, never typed by hand.
import { Connection, GetProgramAccountsFilter, PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { accountDiscriminator, camel, decodeAccount, encodeValue, type IdlType } from "./borsh";
import idl from "./idl.json";

export const PROGRAM_ID = new PublicKey(idl.address);
export const TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const ASSOCIATED_TOKEN_PROGRAM_ID = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
export const BPF_UPGRADEABLE_LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");

const enc = (s: string) => new TextEncoder().encode(s);

export const pda = {
  config: () => PublicKey.findProgramAddressSync([enc("config")], PROGRAM_ID)[0],
  feed: (baseMint: PublicKey) => PublicKey.findProgramAddressSync([enc("feed"), baseMint.toBytes()], PROGRAM_ID)[0],
  market: (baseMint: PublicKey, authority: PublicKey) =>
    PublicKey.findProgramAddressSync([enc("market"), baseMint.toBytes(), authority.toBytes()], PROGRAM_ID)[0],
  vault: (market: PublicKey) => PublicKey.findProgramAddressSync([enc("vault"), market.toBytes()], PROGRAM_ID)[0],
  lpMint: (market: PublicKey) => PublicKey.findProgramAddressSync([enc("lp"), market.toBytes()], PROGRAM_ID)[0],
  position: (market: PublicKey, owner: PublicKey) =>
    PublicKey.findProgramAddressSync([enc("position"), market.toBytes(), owner.toBytes()], PROGRAM_ID)[0],
  programData: () => PublicKey.findProgramAddressSync([PROGRAM_ID.toBytes()], BPF_UPGRADEABLE_LOADER)[0],
  /** A wallet's permission for one trading agent's key (also the approved spender of its USDC). */
  agent: (owner: PublicKey, agent: PublicKey) =>
    PublicKey.findProgramAddressSync([enc("agent"), owner.toBytes(), agent.toBytes()], PROGRAM_ID)[0],
};

export const ata = (owner: PublicKey, mint: PublicKey) =>
  PublicKey.findProgramAddressSync([owner.toBytes(), TOKEN_PROGRAM_ID.toBytes(), mint.toBytes()], ASSOCIATED_TOKEN_PROGRAM_ID)[0];

// ---------- account types (camelCase of the IDL) ----------

export interface Config {
  admin: PublicKey;
  keeper: PublicKey;
  collateralMint: PublicKey;
  protocolFeeShareBps: number;
  bump: number;
}

export interface PriceFeed {
  baseMint: PublicKey;
  label: number[];
  price: bigint;
  conf: bigint;
  ema: bigint;
  publishTs: bigint;
  sources: number;
  testFeed: boolean;
  bump: number;
}

export interface Market {
  authority: PublicKey;
  baseMint: PublicKey;
  collateralMint: PublicKey;
  feed: PublicKey;
  vault: PublicKey;
  lpMint: PublicKey;
  maxLeverageBps: number;
  maintenanceBps: number;
  maxOiBps: number;
  maxPositionBps: number;
  maxProfitBps: number;
  tradingFeeBps: number;
  borrowBpsPerHour: number;
  riskMaxLeverageBps: number;
  riskMaxOiBps: number;
  paused: boolean;
  lpLiquidity: bigint;
  collateralHeld: bigint;
  reserved: bigint;
  protocolFees: bigint;
  longNotional: bigint;
  shortNotional: bigint;
  longSize: bigint;
  shortSize: bigint;
  openPositions: number;
  totalVolume: bigint;
  totalFees: bigint;
  realizedTraderPnl: bigint;
  createdAt: bigint;
  bump: number;
  vaultBump: number;
  lpBump: number;
}

export interface Position {
  owner: PublicKey;
  market: PublicKey;
  side: number;
  collateral: bigint;
  notional: bigint;
  size: bigint;
  entryPrice: bigint;
  maxProfit: bigint;
  openedAt: bigint;
  borrowBpsPerHour: number;
  rentPayer: PublicKey;
  bump: number;
}

/** On-chain permission for a trading agent (decoded `AgentGrant`). */
export interface AgentGrant {
  owner: PublicKey;
  agent: PublicKey;
  maxCollateralPerTrade: bigint;
  maxCollateralPerDay: bigint;
  spentInWindow: bigint;
  windowStart: bigint;
  maxLeverageBps: number;
  /** Unix seconds; 0n = no end. */
  expiresAt: bigint;
  /** Four entries; all PublicKey.default = any market. */
  markets: PublicKey[];
  paused: boolean;
  rentPayer: PublicKey;
  bump: number;
}

/** What the owner lets an agent do. `markets`: 0 to 4 market addresses; empty = any market. */
export interface AgentParams {
  maxCollateralPerTrade: bigint;
  maxCollateralPerDay: bigint;
  maxLeverageBps: number;
  /** Unix seconds the permission ends; 0n = no end. */
  expiresAt: bigint;
  markets: PublicKey[];
}

export const AGENT_MAX_MARKETS = 4;

export interface MarketParams {
  maxLeverageBps: number;
  maintenanceBps: number;
  maxOiBps: number;
  maxPositionBps: number;
  maxProfitBps: number;
  tradingFeeBps: number;
  borrowBpsPerHour: number;
}

export const decode = {
  config: (d: Uint8Array) => decodeAccount<Config>("Config", d),
  feed: (d: Uint8Array) => decodeAccount<PriceFeed>("PriceFeed", d),
  market: (d: Uint8Array) => decodeAccount<Market>("Market", d),
  position: (d: Uint8Array) => decodeAccount<Position>("Position", d),
  agentGrant: (d: Uint8Array) => decodeAccount<AgentGrant>("AgentGrant", d),
};

export const feedLabel = (f: PriceFeed) => new TextDecoder().decode(Uint8Array.from(f.label)).replace(/\0+$/, "");
export const labelBytes = (s: string) => {
  const b = new Uint8Array(16);
  b.set(enc(s).subarray(0, 16));
  return Array.from(b);
};

// ---------- generic IDL instruction builder ----------

interface IdlIxAccount {
  name: string;
  writable?: boolean;
  signer?: boolean;
  address?: string;
}
interface IdlIx {
  name: string;
  discriminator: number[];
  accounts: IdlIxAccount[];
  args: Array<{ name: string; type: IdlType }>;
}
const IXS = new Map<string, IdlIx>((idl.instructions as IdlIx[]).map((i) => [camel(i.name), i]));

const DEFAULT_ADDRESSES: Record<string, PublicKey> = {
  systemProgram: SystemProgram.programId,
  tokenProgram: TOKEN_PROGRAM_ID,
  associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
};

export function buildIx(name: string, accounts: Record<string, PublicKey>, args: Record<string, unknown> = {}): TransactionInstruction {
  const ix = IXS.get(name);
  if (!ix) throw new Error(`unknown instruction ${name}`);
  const keys = ix.accounts.map((a) => {
    const key = accounts[camel(a.name)] ?? (a.address ? new PublicKey(a.address) : DEFAULT_ADDRESSES[camel(a.name)]);
    if (!key) throw new Error(`${name}: missing account ${camel(a.name)}`);
    return { pubkey: key, isSigner: !!a.signer, isWritable: !!a.writable };
  });
  const data: number[] = [...ix.discriminator];
  for (const arg of ix.args) encodeValue(arg.type, args[camel(arg.name)], data);
  return new TransactionInstruction({ programId: PROGRAM_ID, keys, data: Buffer.from(data) });
}

// ---------- SPL Token approve / revoke (encoded directly, no extra dependency) ----------

export const spl = {
  /** `Approve` (tag 4): `owner` lets `delegate` spend up to `amount` from `source`. */
  approve: (source: PublicKey, delegate: PublicKey, owner: PublicKey, amount: bigint) => {
    const data = Buffer.alloc(9);
    data[0] = 4;
    data.writeBigUInt64LE(amount, 1);
    return new TransactionInstruction({
      programId: TOKEN_PROGRAM_ID,
      keys: [
        { pubkey: source, isSigner: false, isWritable: true },
        { pubkey: delegate, isSigner: false, isWritable: false },
        { pubkey: owner, isSigner: true, isWritable: false },
      ],
      data,
    });
  },
  /** `Revoke` (tag 5): clears `source`'s approved spender. */
  revoke: (source: PublicKey, owner: PublicKey) =>
    new TransactionInstruction({
      programId: TOKEN_PROGRAM_ID,
      keys: [
        { pubkey: source, isSigner: false, isWritable: true },
        { pubkey: owner, isSigner: true, isWritable: false },
      ],
      data: Buffer.from([5]),
    }),
};

function agentParamsArg(p: AgentParams) {
  if (p.markets.length > AGENT_MAX_MARKETS) throw new Error(`an agent can be limited to at most ${AGENT_MAX_MARKETS} markets`);
  const markets = [...p.markets];
  while (markets.length < AGENT_MAX_MARKETS) markets.push(PublicKey.default);
  return { ...p, markets };
}

// ---------- typed builders ----------

export interface MarketKeys {
  market: PublicKey;
  feed: PublicKey;
  vault: PublicKey;
  lpMint: PublicKey;
  collateralMint: PublicKey;
}

export function marketKeys(baseMint: PublicKey, authority: PublicKey, collateralMint: PublicKey): MarketKeys {
  const market = pda.market(baseMint, authority);
  return { market, feed: pda.feed(baseMint), vault: pda.vault(market), lpMint: pda.lpMint(market), collateralMint };
}

export const keysOf = (marketAddr: PublicKey, m: Market): MarketKeys => ({
  market: marketAddr,
  feed: m.feed,
  vault: m.vault,
  lpMint: m.lpMint,
  collateralMint: m.collateralMint,
});

export const ix = {
  initializeConfig: (admin: PublicKey, collateralMint: PublicKey, keeper: PublicKey, protocolFeeShareBps: number) =>
    buildIx(
      "initializeConfig",
      { admin, config: pda.config(), collateralMint, program: PROGRAM_ID, programData: pda.programData() },
      { keeper, protocolFeeShareBps },
    ),

  setKeeper: (admin: PublicKey, keeper: PublicKey) => buildIx("setKeeper", { admin, config: pda.config() }, { keeper }),
  setAdmin: (admin: PublicKey, newAdmin: PublicKey) => buildIx("setAdmin", { admin, config: pda.config() }, { admin: newAdmin }),

  initFeed: (operator: PublicKey, payer: PublicKey, baseMint: PublicKey, label: string, testFeed: boolean) =>
    buildIx(
      "initFeed",
      { operator, payer, config: pda.config(), feed: pda.feed(baseMint) },
      { baseMint, label: labelBytes(label), testFeed },
    ),

  updatePrice: (keeper: PublicKey, feed: PublicKey, price: bigint, conf: bigint, sources: number) =>
    buildIx("updatePrice", { keeper, config: pda.config(), feed }, { price, conf, sources }),

  createMarket: (authority: PublicKey, payer: PublicKey, k: MarketKeys, params: MarketParams) =>
    buildIx(
      "createMarket",
      { authority, payer, config: pda.config(), feed: k.feed, market: k.market, vault: k.vault, lpMint: k.lpMint, collateralMint: k.collateralMint },
      { params },
    ),

  setPaused: (operator: PublicKey, market: PublicKey, paused: boolean) =>
    buildIx("setPaused", { operator, config: pda.config(), market }, { paused }),

  setRiskLimits: (keeper: PublicKey, market: PublicKey, maxLeverageBps: number, maxOiBps: number) =>
    buildIx("setRiskLimits", { keeper, config: pda.config(), market }, { maxLeverageBps, maxOiBps }),

  depositLiquidity: (depositor: PublicKey, payer: PublicKey, k: MarketKeys, amount: bigint) =>
    buildIx(
      "depositLiquidity",
      {
        depositor,
        payer,
        market: k.market,
        feed: k.feed,
        vault: k.vault,
        lpMint: k.lpMint,
        collateralMint: k.collateralMint,
        depositorToken: ata(depositor, k.collateralMint),
        depositorLp: ata(depositor, k.lpMint),
      },
      { amount },
    ),

  withdrawLiquidity: (owner: PublicKey, k: MarketKeys, shares: bigint) =>
    buildIx(
      "withdrawLiquidity",
      {
        owner,
        market: k.market,
        feed: k.feed,
        vault: k.vault,
        lpMint: k.lpMint,
        collateralMint: k.collateralMint,
        ownerLp: ata(owner, k.lpMint),
        ownerToken: ata(owner, k.collateralMint),
      },
      { shares },
    ),

  /** `payer` = the trader, or Arqen's gas sponsor (then the trader needs no SOL). */
  openPosition: (trader: PublicKey, payer: PublicKey, k: MarketKeys, side: number, collateral: bigint, leverageBps: number, acceptablePrice: bigint) =>
    buildIx(
      "openPosition",
      {
        trader,
        payer,
        config: pda.config(),
        market: k.market,
        feed: k.feed,
        position: pda.position(k.market, trader),
        traderToken: ata(trader, k.collateralMint),
        vault: k.vault,
        collateralMint: k.collateralMint,
      },
      { side, collateral, leverageBps, acceptablePrice },
    ),

  closePosition: (trader: PublicKey, k: MarketKeys, rentPayer: PublicKey) =>
    buildIx("closePosition", {
      trader,
      config: pda.config(),
      market: k.market,
      feed: k.feed,
      position: pda.position(k.market, trader),
      rentReceiver: rentPayer,
      traderToken: ata(trader, k.collateralMint),
      vault: k.vault,
      collateralMint: k.collateralMint,
    }),

  liquidatePosition: (liquidator: PublicKey, k: MarketKeys, owner: PublicKey, rentPayer: PublicKey) =>
    buildIx("liquidatePosition", {
      liquidator,
      config: pda.config(),
      market: k.market,
      feed: k.feed,
      position: pda.position(k.market, owner),
      owner,
      rentReceiver: rentPayer,
      ownerToken: ata(owner, k.collateralMint),
      liquidatorToken: ata(liquidator, k.collateralMint),
      vault: k.vault,
      collateralMint: k.collateralMint,
    }),

  emergencyClose: (caller: PublicKey, k: MarketKeys, owner: PublicKey, rentPayer: PublicKey) =>
    buildIx("emergencyClose", {
      caller,
      config: pda.config(),
      market: k.market,
      feed: k.feed,
      position: pda.position(k.market, owner),
      owner,
      rentReceiver: rentPayer,
      ownerToken: ata(owner, k.collateralMint),
      vault: k.vault,
      collateralMint: k.collateralMint,
    }),

  withdrawProtocolFees: (admin: PublicKey, k: MarketKeys, destination: PublicKey) =>
    buildIx("withdrawProtocolFees", {
      admin,
      config: pda.config(),
      market: k.market,
      vault: k.vault,
      collateralMint: k.collateralMint,
      destination,
    }),

  // ----- trading agents -----

  /** The owner signs both: approve `budget` (USDC base units, fees included) from their USDC account
   *  to the permission account, then create or update the permission. `payer` (the owner or Arqen's
   *  gas sponsor) pays the permission account's rent on creation. */
  grantAgent: (owner: PublicKey, payer: PublicKey, agent: PublicKey, params: AgentParams, collateralMint: PublicKey, budget: bigint) => {
    const grant = pda.agent(owner, agent);
    return [
      spl.approve(ata(owner, collateralMint), grant, owner, budget),
      buildIx("grantAgent", { owner, payer, agent, grant }, { params: agentParamsArg(params) }),
    ];
  },

  /** The owner signs both: clear the USDC approval, then close the permission. `rentPayer` must be
   *  the grant's `rentPayer` (it gets the rent back). */
  revokeAgent: (owner: PublicKey, agent: PublicKey, collateralMint: PublicKey, rentPayer: PublicKey) => [
    spl.revoke(ata(owner, collateralMint), owner),
    buildIx("revokeAgent", { owner, grant: pda.agent(owner, agent), rentReceiver: rentPayer }),
  ],

  /** `signer` = the owner (pause or resume) or the agent (pause only). */
  setAgentPaused: (signer: PublicKey, owner: PublicKey, agent: PublicKey, paused: boolean) =>
    buildIx("setAgentPaused", { authority: signer, grant: pda.agent(owner, agent) }, { paused }),

  /** Signed by the agent (and `payer`, who pays the position's rent); the owner doesn't sign.
   *  Collateral + fee come from the owner's USDC account under the approved budget. */
  openPositionAsAgent: (
    agent: PublicKey,
    payer: PublicKey,
    owner: PublicKey,
    k: MarketKeys,
    side: number,
    collateral: bigint,
    leverageBps: number,
    acceptablePrice: bigint,
  ) =>
    buildIx(
      "openPositionAsAgent",
      {
        agent,
        payer,
        owner,
        grant: pda.agent(owner, agent),
        config: pda.config(),
        market: k.market,
        feed: k.feed,
        position: pda.position(k.market, owner),
        ownerToken: ata(owner, k.collateralMint),
        vault: k.vault,
        collateralMint: k.collateralMint,
      },
      { side, collateral, leverageBps, acceptablePrice },
    ),

  /** Signed by the agent; pays out only to the owner's USDC account. `rentPayer` = the position's
   *  `rentPayer` (whoever paid for the open). Works while the agent is paused or expired. */
  closePositionAsAgent: (agent: PublicKey, owner: PublicKey, k: MarketKeys, rentPayer: PublicKey) =>
    buildIx("closePositionAsAgent", {
      agent,
      owner,
      grant: pda.agent(owner, agent),
      config: pda.config(),
      market: k.market,
      feed: k.feed,
      position: pda.position(k.market, owner),
      rentReceiver: rentPayer,
      ownerToken: ata(owner, k.collateralMint),
      vault: k.vault,
      collateralMint: k.collateralMint,
    }),
};

// ---------- reads ----------

const discFilter = (name: string): GetProgramAccountsFilter => ({
  memcmp: { offset: 0, bytes: Buffer.from(accountDiscriminator(name)).toString("base64"), encoding: "base64" },
});

type AccountName = "Config" | "Market" | "PriceFeed" | "Position" | "AgentGrant";

export async function fetchAll<T>(conn: Connection, name: Exclude<AccountName, "Config">, filters: GetProgramAccountsFilter[] = []) {
  const rows = await conn.getProgramAccounts(PROGRAM_ID, { filters: [discFilter(name), ...filters] });
  const out: Array<{ address: PublicKey; account: T }> = [];
  for (const r of rows) {
    try {
      out.push({ address: r.pubkey, account: decodeAccount<T>(name, r.account.data) });
    } catch {
      // not decodable (older layout): skip
    }
  }
  return out;
}

export const fetchMarkets = (conn: Connection) => fetchAll<Market>(conn, "Market");
export const fetchFeeds = (conn: Connection) => fetchAll<PriceFeed>(conn, "PriceFeed");
/** Positions of one market (Position.market sits right after the 8-byte discriminator and owner). */
export const fetchPositions = (conn: Connection, market?: PublicKey) =>
  fetchAll<Position>(conn, "Position", market ? [{ memcmp: { offset: 8 + 32, bytes: market.toBase58() } }] : []);
export const fetchPositionsOf = (conn: Connection, owner: PublicKey) =>
  fetchAll<Position>(conn, "Position", [{ memcmp: { offset: 8, bytes: owner.toBase58() } }]);
/** Every agent permission a wallet has given (AgentGrant.owner sits right after the discriminator). */
export const fetchAgentGrantsOf = (conn: Connection, owner: PublicKey) =>
  fetchAll<AgentGrant>(conn, "AgentGrant", [{ memcmp: { offset: 8, bytes: owner.toBase58() } }]);
export const fetchAgentGrant = (conn: Connection, owner: PublicKey, agent: PublicKey) =>
  fetchOne<AgentGrant>(conn, "AgentGrant", pda.agent(owner, agent));

export async function fetchOne<T>(conn: Connection, name: AccountName, address: PublicKey): Promise<T | null> {
  const a = await conn.getAccountInfo(address);
  if (!a) return null;
  return decodeAccount<T>(name, a.data);
}

// ---------- errors → plain words ----------

const ERRORS = new Map<number, string>((idl.errors as Array<{ code: number; msg: string }>).map((e) => [e.code, e.msg]));

/** Turn a failed transaction's error/logs into one plain sentence a trader can act on. Never
 *  returns raw program logs. */
export function plainError(err: unknown, logs: string[] = []): string {
  const text = `${err instanceof Error ? err.message : JSON.stringify(err)}\n${logs.join("\n")}`;
  const custom = /custom program error: 0x([0-9a-f]+)/i.exec(text) ?? /"Custom":\s*(\d+)/.exec(text);
  if (custom?.[1]) {
    const code = custom[0].includes("0x") ? parseInt(custom[1], 16) : Number(custom[1]);
    const msg = ERRORS.get(code);
    if (msg) return msg;
  }
  if (/insufficient funds|0x1\b/i.test(text)) return "Not enough USDC in your wallet for this.";
  if (/already in use/i.test(text)) return "You already have a position in this market. Close it first.";
  if (/blockhash|expired/i.test(text)) return "The network was busy and the trade didn't land. Nothing was charged; try again.";
  return "The trade didn't go through. Nothing was charged; try again.";
}
