// Boots the Arqen Agents service (MCP + REST + web page + engine) with the given signers and key store.
import { PublicKey, type Connection } from "@solana/web3.js";
import { Auth } from "./auth";
import { makeBrain, makeCore } from "./core";
import { Engine } from "./engine";
import type { AgentKeys } from "./keys";
import { LiveAgent } from "./live";
import { Markets } from "./markets";
import { startServer } from "./server";
import type { TxSigner } from "./signer";
import { Store } from "./store";
import { serveWeb } from "./web";

export interface BootOptions {
  conn: Connection;
  collateralMint: PublicKey;
  /** Pays network fees and rent for agents; holds no user money. */
  sponsor: TxSigner;
  store: Store;
  keys: AgentKeys;
  /** 32 bytes: signs sign-in sessions. */
  sessionSecret: Buffer;
  port: number;
  publicUrl: string;
  domain: string;
  allowedOrigins: string[];
  symbols?: string[];
}

export function boot(o: BootOptions) {
  const auth = new Auth(o.store, o.sessionSecret, o.domain);
  const markets = new Markets(o.conn, o.collateralMint, o.symbols ?? ["BTC", "ETH", "SOL", "BONK", "WIF", "JUP", "PENGU", "FARTCOIN"]);
  const live = new LiveAgent(o.conn, o.sponsor, o.collateralMint, markets);
  const engine = new Engine({
    store: o.store,
    brain: makeBrain(),
    markets: () => markets.snapshot(),
    live,
    agentSigner: (w) => o.keys.signer(w),
    toPubkey: (s) => new PublicKey(s),
  });
  const core = makeCore({ markets, live, engine });
  const server = startServer({ store: o.store, core, engine, agentOf: (w) => o.keys.address(w) }, auth, o.store, {
    port: o.port,
    publicUrl: o.publicUrl,
    allowedOrigins: o.allowedOrigins,
    live,
    keys: o.keys,
    web: serveWeb,
  });
  engine.run();
  const shutdown = () => {
    engine.stop();
    o.store.flush();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  console.log(JSON.stringify({ t: new Date().toISOString(), e: "started", port: o.port, publicUrl: o.publicUrl, sponsor: o.sponsor.publicKey.toBase58() }));
  return { server, engine, auth, live, markets };
}
