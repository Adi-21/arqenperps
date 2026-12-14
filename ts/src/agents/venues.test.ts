import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { Engine, isSpotLive, type Bar, type Brain, type LiveExec, type PosView } from "./engine";
import { describeSpec } from "./english";
import { keypairSigner } from "./signer";
import { paramsFor, parseSpec, specProblems } from "./spec";
import { Store, UserError, type StrategyRow } from "./store";
import { TokenMarkets } from "./token-markets";
import { isVenueMarket, normalizeVenueMarket, VENUE_PARAMS, venueLabel } from "./venue-ids";
import { VenueFeed, VenueMarkets, venueMarketState, type Fetch } from "./venues";

// Practice perps on Hyperliquid and Aster: names, lists, prices, candles, the practice market, and never real money.

const HL_META = { universe: [{ name: "BTC", maxLeverage: 40 }, { name: "ETH", maxLeverage: 25 }, { name: "kPEPE", maxLeverage: 10 }, { name: "ATOM", maxLeverage: 3 }, { name: "OLD", maxLeverage: 5, isDelisted: true }] };
const HL_MIDS = { BTC: "46732.5", ETH: "1446.75", kPEPE: "0.0071", ATOM: "4.1", OLD: "1", "@107": "33.1" };
const ASTER_INFO = {
  symbols: [
    { symbol: "BTCUSDT", baseAsset: "BTC", quoteAsset: "USDT", status: "TRADING", contractType: "PERPETUAL", requiredMarginPercent: "1" },
    { symbol: "ETHUSDT", baseAsset: "ETH", quoteAsset: "USDT", status: "TRADING", contractType: "PERPETUAL", requiredMarginPercent: "2" },
    { symbol: "ETHUSDC", baseAsset: "ETH", quoteAsset: "USDC", status: "TRADING", contractType: "PERPETUAL", requiredMarginPercent: "2" },
    { symbol: "XYZUSDT", baseAsset: "XYZ", quoteAsset: "USDT", status: "SETTLING", contractType: "PERPETUAL", requiredMarginPercent: "5" },
  ],
};
const ASTER_PX = [{ symbol: "BTCUSDT", price: "46727.9" }, { symbol: "ETHUSDT", price: "1445.1" }, { symbol: "ETHUSDC", price: "1" }];
const TF = 900_000; // 15m

function fakeVenues(o: { hlCandleCalls?: unknown[]; asterCandleCalls?: string[]; failHl?: boolean } = {}): Fetch {
  return (async (url: string, init?: RequestInit) => {
    const ok = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
    if (url === "https://api.hyperliquid.xyz/info") {
      if (o.failHl) return new Response("{}", { status: 503 });
      const body = JSON.parse(String(init?.body));
      if (body.type === "meta") return ok(HL_META);
      if (body.type === "allMids") return ok(HL_MIDS);
      if (body.type === "candleSnapshot") {
        o.hlCandleCalls?.push(body.req);
        const out = [];
        for (let t = Math.ceil(body.req.startTime / TF) * TF; t <= body.req.endTime; t += TF) out.push({ t, o: "100", h: "101", l: "99", c: "100.5", v: "3" });
        return ok(out);
      }
    }
    if (url.startsWith("https://fapi.asterdex.com/fapi/v1/exchangeInfo")) return ok(ASTER_INFO);
    if (url.startsWith("https://fapi.asterdex.com/fapi/v1/ticker/price")) return ok(ASTER_PX);
    if (url.startsWith("https://fapi.asterdex.com/fapi/v1/klines")) {
      o.asterCandleCalls?.push(url);
      const q = new URL(url).searchParams;
      const out = [];
      for (let t = Number(q.get("startTime")), n = 0; t <= Number(q.get("endTime")) && n < Number(q.get("limit")); t += TF, n++) out.push([t, "10", "11", "9", "10.5", "7", t + TF - 1]);
      return ok(out);
    }
    return new Response("not found", { status: 404 });
  }) as Fetch;
}

test("market names: loose forms become HL:<COIN> / ASTER:<COIN>; specs accept them; tokens and Arqen markets unchanged", () => {
  assert.equal(normalizeVenueMarket("hl:btc"), "HL:BTC");
  assert.equal(normalizeVenueMarket("Hyperliquid:eth"), "HL:ETH");
  assert.equal(normalizeVenueMarket("aster/ethusdt"), "ASTER:ETH");
  assert.equal(normalizeVenueMarket("ASTER:SOL-PERP"), "ASTER:SOL");
  assert.equal(normalizeVenueMarket("BTC"), null);
  assert.equal(normalizeVenueMarket("HL:"), null);
  assert.ok(isVenueMarket("HL:BTC") && !isVenueMarket("hl:btc") && !isVenueMarket("BTC"));
  assert.equal(venueLabel("ASTER:ETH"), "ETH perp on Aster");
  const p = parseSpec({ name: "x", market: "hl:sol", signal: { type: "every", bars: 1 }, entry: { collateral_usd: 10, leverage: 3 }, exits: { stop_loss_pct: 2 }, risk: { capital_usd: 100, daily_loss_limit_usd: 20 } });
  assert.ok(p.ok, JSON.stringify(p));
  assert.equal(p.spec.market, "HL:SOL");
  assert.deepEqual(paramsFor("HL:SOL"), VENUE_PARAMS);
  const bad = parseSpec({ name: "x", market: "NOPE:BTC", signal: { type: "every", bars: 1 }, entry: { collateral_usd: 10, leverage: 3 }, exits: { stop_loss_pct: 2 }, risk: { capital_usd: 100, daily_loss_limit_usd: 20 } });
  assert.ok(!bad.ok && bad.errors.some((e) => /HL:BTC/.test(e)));
  const btc = parseSpec({ name: "x", market: "btc", signal: { type: "every", bars: 1 }, entry: { collateral_usd: 10, leverage: 3 }, exits: { stop_loss_pct: 2 }, risk: { capital_usd: 100, daily_loss_limit_usd: 20 } });
  assert.ok(btc.ok && btc.spec.market === "BTC");
});

test("practice rules: 0.05% fee, 2% maintenance, no borrow, up to 5x; the plain-English line says practice only", () => {
  assert.equal(VENUE_PARAMS.tradingFeeBps, 5);
  assert.equal(VENUE_PARAMS.maintenanceBps, 200);
  assert.equal(VENUE_PARAMS.borrowBpsPerHour, 0);
  assert.equal(VENUE_PARAMS.maxLeverageBps, 50_000);
  const p = parseSpec({ name: "HL trend", market: "HL:BTC", signal: { type: "every", bars: 1 }, entry: { collateral_usd: 10, leverage: 5 }, exits: { stop_loss_pct: 5 }, risk: { capital_usd: 100, daily_loss_limit_usd: 20 } });
  assert.ok(p.ok);
  assert.deepEqual(specProblems(p.spec, VENUE_PARAMS), []); // 5x: liquidation after an 18% move, a 5% stop acts first
  assert.match(describeSpec(p.spec)[0]!, /BTC perp on Hyperliquid with practice USDC.*Practice and backtest only/);
});

test("lists: listed perps only (delisted, non-USDT and settling ones left out); unknown coins get a plain reason", async () => {
  const feed = new VenueFeed(fakeVenues());
  const hl = await feed.list("HL");
  assert.deepEqual([...hl.keys()], ["BTC", "ETH", "KPEPE", "ATOM"]);
  assert.equal(hl.get("KPEPE")!.symbol, "kPEPE");
  const aster = await feed.list("ASTER");
  assert.deepEqual([...aster.keys()], ["BTC", "ETH"]);
  assert.equal(aster.get("BTC")!.maxLeverage, 100);
  assert.equal(aster.get("ETH")!.symbol, "ETHUSDT");
  assert.equal((await feed.find("HL:KPEPE")).symbol, "kPEPE");
  await assert.rejects(feed.find("HL:OLD"), (e: unknown) => e instanceof UserError && /doesn't list a OLD perp/.test((e as Error).message));
  await assert.rejects(new VenueFeed(fakeVenues({ failHl: true })).find("HL:BTC"), (e: unknown) => e instanceof UserError && /isn't reachable/.test((e as Error).message));
});

test("prices: Hyperliquid mids and Aster last prices, by coin (spot pairs and other quotes ignored)", async () => {
  const feed = new VenueFeed(fakeVenues());
  const hl = await feed.prices("HL");
  assert.equal(hl.get("BTC"), 46732.5);
  assert.equal(hl.get("KPEPE"), 0.0071);
  assert.equal(hl.has("OLD"), false);
  assert.equal(hl.size, 4);
  const aster = await feed.prices("ASTER");
  assert.deepEqual([...aster.entries()], [["BTC", 46727.9], ["ETH", 1445.1]]);
});

test("candles: closed ones only, paged (5,000 a call on Hyperliquid, 1,500 on Aster), sorted, no duplicates", async () => {
  const hlCalls: unknown[] = [];
  const asterCalls: string[] = [];
  const feed = new VenueFeed(fakeVenues({ hlCandleCalls: hlCalls, asterCandleCalls: asterCalls }));
  const now = Date.UTC(2026, 11, 14, 12, 7, 0);
  const from = now - 60 * 86_400_000; // 60 days of 15m = 5,760 candles
  const hl = await feed.candles("HL:BTC", "15m", from, now);
  const lastClosed = Math.floor(now / TF) * TF - TF;
  assert.equal(hl.at(-1)!.t, lastClosed);
  assert.equal(hl.length, (lastClosed - Math.floor(from / TF) * TF) / TF + 1);
  assert.equal(hlCalls.length, 2);
  assert.ok(hl.every((b, i) => i === 0 || b.t - hl[i - 1]!.t === TF));
  const aster = await feed.candles("ASTER:ETH", "15m", from, now);
  assert.equal(aster.length, hl.length);
  assert.equal(asterCalls.length, 4);
  assert.ok(asterCalls.every((u) => new URL(u).searchParams.get("symbol") === "ETHUSDT"));
});

test("practice market: priced from the venue, leverage capped by the venue (ATOM 3x) and by practice (5x)", async () => {
  const st = venueMarketState("HL:BTC", 46732.5, 1_800_000_000, 40)!;
  assert.equal(st.symbol, "HL:BTC");
  assert.equal(st.market.maxLeverageBps, 50_000);
  assert.equal(st.market.tradingFeeBps, 5);
  assert.equal(venueMarketState("HL:ATOM", 4.1, 1_800_000_000, 3)!.market.maxLeverageBps, 30_000);
  assert.ok(venueMarketState("HL:BTC", 1, 1)!.address.equals(venueMarketState("HL:BTC", 2, 2)!.address), "a stable address per market");
  assert.equal(venueMarketState("BTC", 1, 1), null);

  const store = new Store(null);
  const row = (id: string, market: string, status = "running") => ({ id, wallet: "w", name: id, version: 1, specHash: "h", mode: "paper", status, createdBy: "t", createdAt: 0, updatedAt: 0, failures: 0, spec: { market } }) as unknown as StrategyRow;
  store.d.strategies.push(row("a", "HL:BTC"), row("b", "ASTER:ETH"), row("c", "HL:ATOM"), row("d", "HL:ETH", "stopped"), row("e", "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263"));
  const vm = new VenueMarkets(store, new VenueFeed(fakeVenues()));
  assert.deepEqual(vm.wanted().sort(), ["ASTER:ETH", "HL:ATOM", "HL:BTC"]);
  assert.deepEqual(new TokenMarkets(store, async () => new Map()).wanted(), ["DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263"], "venue perps never go to the token price source");
  const m = await vm.add(new Map(), Date.now());
  assert.deepEqual([...m.keys()].sort(), ["ASTER:ETH", "HL:ATOM", "HL:BTC"]);
  assert.equal(m.get("HL:ATOM")!.market.maxLeverageBps, 30_000);
});

test("the engine practices a venue perp (short) at venue prices, with practice money only", async () => {
  const store = new Store(null);
  let price = 46_000;
  const feed = new VenueFeed(fakeVenues());
  feed.prices = async (v) => new Map(v === "HL" ? [["BTC", price]] : []);
  const vm = new VenueMarkets(store, feed);
  const noLive: LiveExec = { open: async () => assert.fail("no real money on venue perps"), close: async () => assert.fail("no real money"), position: async () => null };
  const brain: Brain = {
    entrySignal: () => ({ side: "short", reason: "test signal" }),
    exitCheck: (_s, p: PosView, px) => (px <= p.entryPrice * 0.95 ? { close: true, reason: "take profit" } : { close: false, reason: "" }),
    canEnter: () => ({ ok: true, reason: "" }),
    history: async () => [] as Bar[],
  };
  let t = Date.UTC(2026, 11, 14, 12, 0, 0);
  // prices are stamped with the real clock (the engine refuses stale ones); ticks use the test clock for candles
  const engine = new Engine({ store, brain, markets: () => vm.add(new Map()), live: noLive, agentSigner: async () => keypairSigner(Keypair.generate()), toPubkey: (s) => new PublicKey(s), log: () => {} });
  const s: StrategyRow = {
    id: "str_v", wallet: Keypair.generate().publicKey.toBase58(), name: "HL short", version: 1, specHash: "h", mode: "paper", status: "stopped", createdBy: "test", createdAt: t, updatedAt: t, failures: 0,
    spec: { name: "HL short", market: "HL:BTC", timeframe: "1m", direction: "short", entry: { collateral_usd: 20, leverage: 3, max_slippage_bps: 50 }, exits: { stop_loss_pct: 3 }, risk: { capital_usd: 100, daily_loss_limit_usd: 50 } },
  };
  store.d.strategies.push(s);
  engine.start(s);
  await new Promise((r) => setTimeout(r, 5));
  await engine.tick(t);
  t += 61_000;
  await engine.tick(t);
  const pos = s.position as { side: string; entryPrice: number } | null;
  assert.ok(pos, "opened");
  assert.equal(pos.side, "short");
  assert.ok(Math.abs(pos.entryPrice - 46_000) / 46_000 < 0.002, String(pos.entryPrice));
  price = 43_000; // −6.5%: the short's take-profit
  t += 61_000;
  await new Promise((r) => setTimeout(r, 2_050)); // the venue price refreshes every 2 s
  t = Date.now();
  await engine.tick(t);
  await engine.tick(t + 1_000);
  assert.ok(!s.position, "closed");
  const close = store.d.trades.find((x) => x.strategyId === "str_v" && x.action === "close");
  assert.ok(close && close.pnlUsd > 0, JSON.stringify(close));
  assert.equal(isSpotLive({ mode: "live", spec: { market: "HL:BTC" } }), false, "a venue perp is never sent to the spot wallet");
});
