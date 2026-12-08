// DEVNET ONLY: add the major markets (BTC, ETH, SOL by default) so agents can trade them on devnet.
// For each symbol: price feed (if missing and a clean multi-venue price exists) → market with the Arqen preset →
// test-USDC liquidity. Test USDC is minted by the devnet sponsor (the test mint's authority). Safe to re-run:
// existing feeds/markets are skipped.
//   SYMBOLS=BTC,ETH,SOL SEED_USDC=25000 npx tsx scripts/devnet-agent-markets.ts
import { Connection, PublicKey } from "@solana/web3.js";
import { homedir } from "node:os";
import { readFileSync } from "node:fs";
import { arqenMarketIxs, parseMarketList } from "../src/arqen-markets";
import { loadKeypair, send } from "../src/keeper/chain";
import { jupiterPrices, priceOf } from "../src/keeper/sources";
import { createAtaIdempotent, mintTo } from "../src/keeper/spl";
import { ata, ix, pda } from "../src/sdk";

const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const DIR = process.env.KEYS_DIR ?? `${homedir()}/.config/arqen-maker/devnet`;
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);

async function main() {
  const conn = new Connection(process.env.RPC_URL ?? "https://api.devnet.solana.com", "confirmed");
  if ((await conn.getGenesisHash()) !== DEVNET_GENESIS) throw new Error("refusing: devnet only");
  const keeper = loadKeypair(`${DIR}/keeper.json`);
  const sponsor = loadKeypair(`${DIR}/sponsor.json`);
  const usdc = new PublicKey((JSON.parse(readFileSync(`${DIR}/devnet.json`, "utf8")) as { usdc: string }).usdc);
  const planned = parseMarketList(process.env.SYMBOLS ?? "BTC,ETH,SOL", Number(process.env.SEED_USDC ?? 25_000));
  const jup = await jupiterPrices(planned.map((m) => m.token.mint)).catch(() => new Map());

  for (const m of planned) {
    const mint = new PublicKey(m.token.mint);
    if (!(await conn.getAccountInfo(pda.feed(mint)))) {
      const c = await priceOf(m.token.mint, jup).catch(() => null);
      if (!c || c.sources < 2 || c.conf * 10_000n > c.price * 200n) {
        log("skip", m.token.symbol, "(no clean multi-venue price right now)");
        continue;
      }
      await send(conn, [ix.initFeed(keeper.publicKey, keeper.publicKey, mint, m.token.symbol, false)], [keeper]);
      log("feed", m.token.symbol, `${c.sources} venues`);
    }
    const { keys, ixs } = arqenMarketIxs(sponsor.publicKey, usdc, m);
    if (await conn.getAccountInfo(keys.market)) {
      log("market exists", m.token.symbol, keys.market.toBase58());
      continue;
    }
    // the feed needs a fresh price before the market accepts liquidity: wait for the keeper's first push
    for (let i = 0; i < 30; i++) {
      const f = await conn.getAccountInfo(pda.feed(mint));
      if (f && f.data.readBigUInt64LE(8 + 32 + 16) > 0n) break;
      await new Promise((r) => setTimeout(r, 4000));
    }
    const amount = BigInt(Math.round(m.seedUsdc * 1e6));
    const sponsorAta = ata(sponsor.publicKey, usdc);
    await send(conn, [createAtaIdempotent(sponsor.publicKey, sponsor.publicKey, usdc), mintTo(usdc, sponsorAta, sponsor.publicKey, amount)], [sponsor]);
    const sig = await send(conn, ixs, [sponsor]);
    log("market", m.token.symbol, keys.market.toBase58(), `${m.seedUsdc} test USDC`, sig.slice(0, 12));
  }
}

main().catch((e) => {
  console.error("FAILED:", (e as Error).message);
  process.exit(1);
});
