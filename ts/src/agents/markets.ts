// Arqen perps markets as the agents see them: one market per symbol (the deepest unpaused pool in the configured
// collateral), refreshed from chain. The market list is re-scanned every minute; prices are one batched read per tick.
import { PublicKey, SYSVAR_CLOCK_PUBKEY, type Connection } from "@solana/web3.js";
import { TOKENS } from "../arqen-markets";
import { decode, fetchMarkets, scaledToUsdSafe, type Market } from "./chain-util";
import type { MarketState } from "./engine";

const RESCAN_MS = 60_000;

export class Markets {
  private list: Array<{ symbol: string; address: PublicKey; feed: PublicKey }> = [];
  private scannedAt = 0;

  constructor(
    private readonly conn: Connection,
    private readonly collateralMint: PublicKey,
    private readonly symbols: readonly string[] = ["BTC", "ETH", "SOL"],
  ) {}

  private async rescan() {
    const bySymbol = new Map(TOKENS.filter((t) => this.symbols.includes(t.symbol)).map((t) => [t.mint, t.symbol]));
    const best = new Map<string, { address: PublicKey; m: Market }>();
    for (const { address, account: m } of await fetchMarkets(this.conn)) {
      const sym = bySymbol.get(m.baseMint.toBase58());
      if (!sym || !m.collateralMint.equals(this.collateralMint) || m.paused) continue;
      const cur = best.get(sym);
      if (!cur || m.lpLiquidity > cur.m.lpLiquidity) best.set(sym, { address, m });
    }
    this.list = [...best].map(([symbol, { address, m }]) => ({ symbol, address, feed: m.feed }));
    this.scannedAt = Date.now();
  }

  /** Fresh market + feed state for every symbol. */
  async snapshot(): Promise<Map<string, MarketState>> {
    if (!this.list.length || Date.now() - this.scannedAt > RESCAN_MS) await this.rescan();
    // the chain's clock comes in the same read: price age is measured on the clock the program checks
    const keys = [...this.list.flatMap((x) => [x.address, x.feed]), SYSVAR_CLOCK_PUBKEY];
    const infos = this.list.length ? await this.conn.getMultipleAccountsInfo(keys, "confirmed") : [];
    const clock = infos.at(-1);
    const chainTs = clock && clock.data.length >= 40 ? Number(clock.data.readBigInt64LE(32)) : undefined;
    const out = new Map<string, MarketState>();
    this.list.forEach((x, i) => {
      const mi = infos[2 * i];
      const fi = infos[2 * i + 1];
      if (!mi || !fi) return;
      const market = decode.market(mi.data);
      out.set(x.symbol, { symbol: x.symbol, address: x.address, market, feed: decode.feed(fi.data), chainTs });
    });
    return out;
  }

  /** For list_markets: plain numbers a person (or an AI) can read. */
  static describe(m: MarketState) {
    const k = m.market;
    const maxLev = (k.riskMaxLeverageBps > 0 ? Math.min(k.riskMaxLeverageBps, k.maxLeverageBps) : k.maxLeverageBps) / 10_000;
    return {
      market: m.symbol,
      address: m.address.toBase58(),
      priceUsd: scaledToUsdSafe(m.feed.price),
      averagePriceUsd: scaledToUsdSafe(m.feed.ema),
      // seconds since the last price update, on the chain's own clock (the one the program's freshness check uses)
      priceAgeSeconds: Math.max(0, (m.chainTs ?? Math.floor(Date.now() / 1000)) - Number(m.feed.publishTs)),
      maxLeverage: maxLev,
      tradingFeePct: k.tradingFeeBps / 100,
      borrowPctPerHour: k.borrowBpsPerHour / 100,
      maintenanceMarginPct: k.maintenanceBps / 100,
      maxProfitPctOfCollateral: k.maxProfitBps / 100,
      poolUsd: Number(k.lpLiquidity) / 1e6,
      openInterestUsd: Number(k.longNotional + k.shortNotional) / 1e6,
      paused: k.paused,
    };
  }
}
