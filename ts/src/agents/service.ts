// Boots the Arqen Agents service (MCP + REST + web page + engine) with the given signers and key store.
import { PublicKey, type Connection } from "@solana/web3.js";
import { Auth } from "./auth";
import { makeBrain, makeCore } from "./core";
import { Engine } from "./engine";
import { Keeper } from "../keeper/keeper";
import { gasLimitsFromEnv, GasSponsor, rpcGasChain, type GasLimits } from "./gas";
import type { AgentKeys } from "./keys";
import { LiveAgent } from "./live";
import { Markets } from "./markets";
import { TokenMarkets } from "./token-markets";
import { VenueMarkets } from "./venues";
import { startServer } from "./server";
import type { TxSigner } from "./signer";
import type { SpotExec } from "./spot";
import { Store } from "./store";
import { serveWeb } from "./web";

export interface BootOptions {
  conn: Connection;
  collateralMint: PublicKey;
  /** The gas sponsor wallet: pays network fees and rent for agents; holds no user money. */
  sponsor: TxSigner;
  gasLimits?: GasLimits;
  /** Awaited on shutdown after the last save (e.g. copy the state to durable storage). */
  onShutdown?: () => Promise<void>;
  store: Store;
  keys: AgentKeys;
  /** 32 bytes: signs sign-in sessions. */
  sessionSecret: Buffer;
  port: number;
  publicUrl: string;
  /** The Arqen app (OAuth consent page + docs); default https://perps.arqen.trade. */
  appUrl?: string;
  /** The MCP address users paste ({mcpBaseUrl}/mcp); the app forwards to this service. Default: publicUrl. */
  mcpBaseUrl?: string;
  domain: string;
  allowedOrigins: string[];
  symbols?: string[];
  /** Devnet only: test USDC mint whose mint authority is the sponsor (enables the page's Get test USDC). */
  faucetMint?: PublicKey;
  /** Real-money spot trading on Solana tokens through the spot signer (absent = not offered). */
  spot?: SpotExec;
  /** Beta: only these owners may use spot (empty/absent = every owner). */
  spotOwners?: string[];
  /** Runs the price keeper in this process (posts prices, tightens limits, liquidates) with its own key. */
  keeper?: { signer: TxSigner; tickMs?: number; heartbeatSecs?: number; minMoveBps?: number };
}

export function boot(o: BootOptions) {
  const auth = new Auth(o.store, o.sessionSecret, o.domain);
  const markets = new Markets(o.conn, o.collateralMint, o.symbols ?? ["BTC", "ETH", "SOL", "BONK", "WIF", "JUP", "PENGU", "FARTCOIN"]);
  const gas = new GasSponsor(o.sponsor, rpcGasChain(o.conn), o.store, o.gasLimits ?? gasLimitsFromEnv());
  const live = new LiveAgent(o.conn, gas, o.collateralMint, markets, o.faucetMint);
  // The keeper and the backtests/warm-ups share the free market-data API (~30 calls/min): with the keeper in this
  // process, it checks that source every 2 minutes (its other price sources stay at full speed).
  if (o.keeper) process.env.GECKO_EVERY_MS ??= "120000";
  const keeper = o.keeper ? new Keeper(o.conn, o.keeper.signer, undefined, { heartbeatSecs: o.keeper.heartbeatSecs ?? 8, minMoveBps: o.keeper.minMoveBps ?? 10 }) : null;
  const tokenMarkets = new TokenMarkets(o.store);
  const venueMarkets = new VenueMarkets(o.store);
  const engine = new Engine({
    store: o.store,
    brain: makeBrain(),
    markets: async () => venueMarkets.add(await tokenMarkets.add(await markets.snapshot())), // + practice markets for any Solana token and Hyperliquid / Aster perps
    live,
    spot: o.spot,
    agentSigner: (w) => o.keys.signer(w),
    toPubkey: (s) => new PublicKey(s),
  });
  const core = makeCore({ markets, live, engine });
  const spotOwners = new Set(o.spotOwners ?? []);
  const spotAllowed = spotOwners.size ? (w: string) => spotOwners.has(w) : undefined;
  const server = startServer({ store: o.store, core, engine, agentOf: (w) => o.keys.address(w), spot: o.spot, spotAllowed }, auth, o.store, {
    port: o.port,
    publicUrl: o.publicUrl,
    appUrl: o.appUrl,
    mcpBaseUrl: o.mcpBaseUrl,
    allowedOrigins: o.allowedOrigins,
    live,
    keys: o.keys,
    web: serveWeb,
    gasStatus: async () => ({ ...(await gas.status()), keeper: keeper && { address: keeper.keeper.publicKey.toBase58(), lastTickAt: keeper.stats.lastTickAt, pushes: keeper.stats.pushes, errors: keeper.stats.errors } }),
  });
  engine.run();
  let stopping = false;
  if (keeper) {
    // a keeper must outlive transient RPC failures: log and keep going
    process.on("unhandledRejection", (e) => console.error(JSON.stringify({ e: "unhandled_rejection", err: String((e as Error)?.message ?? e).slice(0, 300) })));
    void keeper.run(o.keeper!.tickMs ?? 3000, () => stopping);
  }
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    engine.stop();
    o.store.flush();
    const done = (o.onShutdown ?? (async () => {}))().catch((e) => console.error(JSON.stringify({ e: "shutdown_save_failed", msg: String(e) })));
    server.close(() => void done.then(() => process.exit(0)));
    setTimeout(() => process.exit(0), 8000).unref();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  console.log(JSON.stringify({ t: new Date().toISOString(), e: "started", port: o.port, publicUrl: o.publicUrl, sponsor: o.sponsor.publicKey.toBase58() }));
  return { server, engine, auth, live, markets, gas };
}
