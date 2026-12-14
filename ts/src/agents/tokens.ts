// Any Solana token, on any DEX or launchpad: search, the pools it trades in, and a scanner of new, trending and
// moving tokens. Data: CoinGecko's on-chain market data (GeckoTerminal), which indexes the Solana venues (Raydium,
// Orca, Meteora, Pump.fun, PumpSwap, Raydium LaunchLab, Meteora DBC, …). Calls share the candles' paced queue
// (~28 a minute). Search is cached 60 s. The scanner keeps one list per kind (new, trending, movers) refreshed in
// the background every minute and answers from it at once; venue filtering is local. Requests carry only token or
// pool addresses.
import { getJson, marketDataBusy, MARKET_DATA_API } from "./candles";
import { isArqenMarket, MARKETS } from "./spec";
import { isVenueMarket } from "./venue-ids";
import { venueFeed } from "./venues";
import { TOKENS } from "../arqen-markets";
import { knownToken, rememberToken, type DexKind, type KnownToken, type TokenPool } from "./token-registry";
import { UserError } from "./store";

export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const USDT_MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
export const SOL_MINT = "So11111111111111111111111111111111111111112";
const STABLE_OR_SOL = new Set([USDC_MINT, USDT_MINT, SOL_MINT]);

/** Venue ids → names. Anything that launches tokens on a bonding curve counts as a launchpad. */
const VENUES: Record<string, { name: string; kind: DexKind }> = {
  "pump-fun": { name: "Pump.fun", kind: "launchpad" },
  // where Pump.fun tokens trade after their bonding curve fills: still launchpad tokens
  pumpswap: { name: "PumpSwap (Pump.fun)", kind: "launchpad" },
  "raydium-launchlab": { name: "Raydium LaunchLab", kind: "launchpad" },
  "meteora-dbc": { name: "Meteora DBC", kind: "launchpad" },
  moonshot: { name: "Moonshot", kind: "launchpad" },
  "boop-fun": { name: "Boop.fun", kind: "launchpad" },
  believe: { name: "Believe", kind: "launchpad" },
  "bags-fun": { name: "Bags", kind: "launchpad" },
  raydium: { name: "Raydium", kind: "dex" },
  "raydium-clmm": { name: "Raydium CLMM", kind: "dex" },
  "raydium-cp": { name: "Raydium CPMM", kind: "dex" },
  orca: { name: "Orca", kind: "dex" },
  meteora: { name: "Meteora DLMM", kind: "dex" },
  "meteora-damm-v2": { name: "Meteora DAMM", kind: "dex" },
  "meteora-damm": { name: "Meteora DAMM", kind: "dex" },
  lifinity: { name: "Lifinity", kind: "dex" },
  "lifinity-v2": { name: "Lifinity", kind: "dex" },
  phoenix: { name: "Phoenix", kind: "dex" },
  fluxbeam: { name: "FluxBeam", kind: "dex" },
};
const LAUNCHPAD_HINT = /pump-?fun|launch|dbc|moonshot|bonk|boop|believe|bags|studio|curve|fun$/i;
/** Token names come from token creators: drop control and text-direction characters, keep them short. */
export const cleanText = (s: string, max: number) => s.replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, "").trim().slice(0, max);

export function venueOf(dexId: string, dexName?: string): { name: string; kind: DexKind } {
  const v = VENUES[dexId];
  if (v) return v;
  const name = dexName || dexId.split("-").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
  return { name, kind: LAUNCHPAD_HINT.test(dexId) ? "launchpad" : "dex" };
}

// ---------- API shapes (only the fields we read) ----------
interface Rel { data?: { id?: string; type?: string } | null }
export interface ApiPool {
  id?: string;
  attributes: {
    address: string;
    name?: string;
    base_token_price_usd?: string | null;
    quote_token_price_usd?: string | null;
    reserve_in_usd?: string | null;
    pool_created_at?: string | null;
    volume_usd?: { h24?: string | null } | null;
    price_change_percentage?: { h1?: string | null; h24?: string | null } | null;
  };
  relationships?: { base_token?: Rel; quote_token?: Rel; dex?: Rel };
}
export interface ApiIncluded { id: string; type: string; attributes: { address?: string; name?: string; symbol?: string } }
export interface ApiPoolList { data?: ApiPool[]; included?: ApiIncluded[] }

export interface TokenView {
  mint: string;
  symbol: string;
  name: string;
  priceUsd: number | null;
  liquidityUsd: number;
  volume24hUsd: number;
  change24hPct: number | null;
  pools: TokenPool[];
  /** The Arqen perps market for this token (real money), or null (backtest and practice only). */
  arqenMarket: string | null;
  ageMinutes?: number | null;
}

const num = (s: string | null | undefined) => {
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
};
const idAddr = (id?: string) => (id ? id.replace(/^solana_/, "") : "");

/** Flattens one API pool into the token side `mint` (or its base token) and that pool, as we show them. */
export function readPool(p: ApiPool, included: readonly ApiIncluded[] = [], sideOf?: string) {
  const inc = new Map(included.map((x) => [x.id, x]));
  const baseId = p.relationships?.base_token?.data?.id;
  const quoteId = p.relationships?.quote_token?.data?.id;
  const dexId = p.relationships?.dex?.data?.id ?? "unknown";
  const side = (id?: string) => ({ mint: idAddr(id), symbol: cleanText(inc.get(id ?? "")?.attributes.symbol ?? "", 20), name: cleanText(inc.get(id ?? "")?.attributes.name ?? "", 60) });
  const base = side(baseId);
  const quote = side(quoteId);
  const isBase = !sideOf || sideOf === base.mint;
  const me = isBase ? base : quote;
  const other = isBase ? quote : base;
  const venue = venueOf(dexId, inc.get(p.relationships?.dex?.data?.id ?? "")?.attributes.name);
  const a = p.attributes;
  const pool: TokenPool = {
    address: a.address,
    dex: venue.name,
    dexId,
    dexKind: venue.kind,
    quote: other.symbol || (other.mint === SOL_MINT ? "SOL" : other.mint === USDC_MINT ? "USDC" : other.mint.slice(0, 4)),
    quoteMint: other.mint,
    liquidityUsd: num(a.reserve_in_usd) ?? 0,
    volume24hUsd: num(a.volume_usd?.h24) ?? 0,
    createdAt: a.pool_created_at ?? null,
  };
  return {
    token: me,
    pool,
    priceUsd: num(isBase ? a.base_token_price_usd : a.quote_token_price_usd),
    change24hPct: isBase ? num(a.price_change_percentage?.h24) : null,
  };
}

const arqenMarketOf = (mint: string) => {
  const t = TOKENS.find((x) => x.mint === mint);
  return t && (MARKETS as readonly string[]).includes(t.symbol) ? t.symbol : null;
};

/** The pool to read a token's prices from: the deepest one against USDC or SOL with some trading. */
export function choosePricePool(pools: readonly TokenPool[]): (TokenPool & { quoteKind: "USDC" | "SOL" }) | null {
  const ok = pools
    .filter((p) => p.quoteMint === USDC_MINT || p.quoteMint === SOL_MINT)
    .sort((a, b) => (b.volume24hUsd >= 100 ? 1 : 0) - (a.volume24hUsd >= 100 ? 1 : 0) || b.liquidityUsd - a.liquidityUsd);
  const p = ok[0];
  return p ? { ...p, quoteKind: p.quoteMint === USDC_MINT ? "USDC" : "SOL" } : null;
}

/** Groups pools by token into the views the app and the tools show (pools deepest first). */
export function tokensFromPools(list: ApiPoolList, sideOf?: string): TokenView[] {
  const byMint = new Map<string, TokenView>();
  for (const p of list.data ?? []) {
    const r = readPool(p, list.included ?? [], sideOf);
    if (!r.token.mint || (!sideOf && STABLE_OR_SOL.has(r.token.mint))) continue;
    const cur = byMint.get(r.token.mint);
    if (!cur) {
      byMint.set(r.token.mint, {
        mint: r.token.mint, symbol: r.token.symbol, name: r.token.name, priceUsd: r.priceUsd, liquidityUsd: r.pool.liquidityUsd,
        volume24hUsd: r.pool.volume24hUsd, change24hPct: r.change24hPct, pools: [r.pool], arqenMarket: arqenMarketOf(r.token.mint),
      });
    } else {
      cur.pools.push(r.pool);
      cur.liquidityUsd += r.pool.liquidityUsd;
      cur.volume24hUsd += r.pool.volume24hUsd;
      if (r.pool.liquidityUsd > (cur.pools[0]?.liquidityUsd ?? 0)) Object.assign(cur, { priceUsd: r.priceUsd ?? cur.priceUsd, change24hPct: r.change24hPct ?? cur.change24hPct });
    }
  }
  const out = [...byMint.values()];
  for (const t of out) {
    t.pools.sort((a, b) => b.liquidityUsd - a.liquidityUsd);
    t.liquidityUsd = Math.round(t.liquidityUsd);
    t.volume24hUsd = Math.round(t.volume24hUsd);
    const pricePool = choosePricePool(t.pools) ?? undefined;
    rememberToken({ mint: t.mint, symbol: t.symbol, name: t.name, ...(pricePool ? { pricePool } : {}) });
  }
  return out;
}

// ---------- cached calls ----------
type Fetch = (url: string) => Promise<unknown>;
let fetchJson: Fetch = (url) => getJson(url);
let testMode = false;
/** Tests swap the network for fixtures (and never start the background scanner refresh). */
export const setFetchForTests = (f: Fetch) => {
  fetchJson = f;
  testMode = true;
  cache.clear();
  slots.clear();
  stopScannerWarmup();
};

const cache = new Map<string, { at: number; v: Promise<unknown> }>();
function cached<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.v as Promise<T>;
  const v = load();
  cache.set(key, { at: Date.now(), v });
  v.catch(() => cache.delete(key));
  if (cache.size > 500) cache.delete(cache.keys().next().value as string);
  return v;
}

const INCLUDE = "include=base_token,quote_token,dex";
const get = async (path: string): Promise<ApiPoolList> => {
  try {
    return (await fetchJson(`${MARKET_DATA_API}${path}`)) as ApiPoolList;
  } catch (e) {
    throw new UserError(e instanceof Error && /busy|unavailable/.test(e.message) ? e.message : "Token data is unavailable right now. Try again in a minute.");
  }
};

const MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** Tokens matching a token address or a name/symbol, each with every pool it trades in (deepest first). */
export function searchToken(q: string): Promise<TokenView[]> {
  const query = q.trim();
  if (!query) return Promise.resolve([]);
  if (query.length > 64) return Promise.reject(new UserError("That search is too long."));
  const arqen = TOKENS.find((t) => t.symbol === query.toUpperCase() && isArqenMarket(t.symbol));
  const mint = MINT_RE.test(query) ? query : arqen?.mint;
  return cached(`search:${mint ?? query.toLowerCase()}`, 60_000, async () => {
    if (mint) {
      const list = await get(`/networks/solana/tokens/${mint}/pools?${INCLUDE}&page=1`);
      return tokensFromPools(list, mint).filter((t) => t.mint === mint);
    }
    const list = await get(`/search/pools?query=${encodeURIComponent(query)}&network=solana&${INCLUDE}&page=1`);
    return tokensFromPools(list).sort((a, b) => b.liquidityUsd - a.liquidityUsd).slice(0, 10);
  });
}

export type ScanList = "new" | "trending" | "movers";
export type ScanVenue = "all" | "launchpads" | "dexes";

/** Rank movers: liquid enough to trade, biggest 24 h move first. */
export function rankMovers(tokens: TokenView[]): TokenView[] {
  return tokens.filter((t) => t.liquidityUsd >= 50_000 && t.change24hPct !== null).sort((a, b) => Math.abs(b.change24hPct!) - Math.abs(a.change24hPct!));
}

const SCAN_LISTS: readonly ScanList[] = ["trending", "new", "movers"];
const SCAN_FRESH_MS = 3 * 60_000; // older than this → refreshed in the background (the answer still comes from cache); the upstream allows only a few calls a minute
const SCAN_COLD_WAIT_MS = 6_000; // a request with no list yet waits at most this long
const SCAN_MAX_AGE_MS = 5 * 60_000; // the background refresh yields to backtests only while the list is younger
const LAUNCHPAD_MIN = 5;

interface ScanSlot { tokens: TokenView[] | null; at: number; loading: Promise<void> | null }
const slots = new Map<ScanList, ScanSlot>();
const slotOf = (list: ScanList) => {
  let s = slots.get(list);
  if (!s) slots.set(list, (s = { tokens: null, at: 0, loading: null }));
  return s;
};

/** One upstream call per list; a refresh already running is shared. A failed refresh keeps the old list. */
function refreshList(list: ScanList): Promise<void> {
  const s = slotOf(list);
  if (s.loading) return s.loading;
  const path = list === "new" ? "/networks/solana/new_pools" : list === "trending" ? "/networks/solana/trending_pools" : "/networks/solana/pools";
  s.loading = get(`${path}?${INCLUDE}&page=1`)
    .then((body) => {
      const tokens = tokensFromPools(body);
      s.tokens = list === "movers" ? rankMovers(tokens) : tokens;
      s.at = Date.now();
    })
    .catch(() => undefined)
    .finally(() => {
      s.loading = null;
    });
  return s.loading;
}

const isStale = (list: ScanList, now = Date.now()) => {
  const s = slotOf(list);
  return !s.tokens || now - s.at > SCAN_FRESH_MS;
};

function shape(tokens: readonly TokenView[], venue: ScanVenue, now: number): TokenView[] {
  return tokens
    .map((t) => ({ ...t, pools: t.pools.slice(0, 1), ageMinutes: t.pools[0]?.createdAt ? Math.max(0, Math.round((now - Date.parse(t.pools[0].createdAt)) / 60_000)) : null }))
    .filter((t) => t.liquidityUsd >= 100) // dust pools: nothing to trade or test
    .filter((t) => venue === "all" || (venue === "launchpads" ? t.pools[0]?.dexKind === "launchpad" : t.pools[0]?.dexKind === "dex"));
}

/** The rows for one list and venue from what is cached; a short launchpad list is topped up with new launches. */
function view(list: ScanList, venue: ScanVenue, now: number): TokenView[] {
  let out = shape(slotOf(list).tokens ?? [], venue, now);
  if (venue === "launchpads" && list !== "new" && out.length < LAUNCHPAD_MIN) {
    const seen = new Set(out.map((t) => t.mint));
    out = [...out, ...shape(slotOf("new").tokens ?? [], "launchpads", now).filter((t) => !seen.has(t.mint))];
  }
  return out.slice(0, 30);
}

function checkScan(list: ScanList, venue: ScanVenue) {
  if (!SCAN_LISTS.includes(list)) throw new UserError("List must be new, trending or movers.");
  if (!["all", "launchpads", "dexes"].includes(venue)) throw new UserError("Venue must be all, launchpads or dexes.");
}

/**
 * For the app: answers at once from the cached list (refreshing it in the background when it's over a minute old).
 * With no list yet it waits at most `waitMs`, then answers `loading: true` with what it has. Never hangs.
 */
export async function scanTokens(list: ScanList, venue: ScanVenue = "all", opts: { waitMs?: number; now?: number } = {}): Promise<{ tokens: TokenView[]; loading: boolean }> {
  checkScan(list, venue);
  startScannerWarmup();
  const topUp = venue === "launchpads" && list !== "new";
  if (isStale(list)) void refreshList(list);
  if (topUp && isStale("new")) void refreshList("new");
  const cold = () => !slotOf(list).tokens || (topUp && !slotOf("new").tokens);
  if (cold()) {
    const waits = [refreshList(list), ...(topUp ? [refreshList("new")] : [])];
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([Promise.all(waits), new Promise<void>((r) => (timer = setTimeout(r, opts.waitMs ?? SCAN_COLD_WAIT_MS)))]);
    clearTimeout(timer);
  }
  return { tokens: view(list, venue, opts.now ?? Date.now()), loading: !slotOf(list).tokens };
}

/** New, trending or moving tokens on Solana DEXes and launchpads: one row per token with its pool (waits for a cold list). */
export async function scanner(list: ScanList, venue: ScanVenue = "all", now = Date.now()): Promise<TokenView[]> {
  checkScan(list, venue);
  const topUp = venue === "launchpads" && list !== "new";
  const need = [list, ...(topUp ? (["new"] as ScanList[]) : [])].filter((l) => isStale(l));
  const cold = need.filter((l) => !slotOf(l).tokens);
  for (const l of need) void refreshList(l);
  if (cold.length) await Promise.all(cold.map(refreshList));
  if (!slotOf(list).tokens) throw new UserError("Token data is unavailable right now. Try again in a minute.");
  return view(list, venue, now);
}

let warmTimer: NodeJS.Timeout | null = null;
/**
 * Keeps the three lists fresh: one call per list a minute (≈3 calls a minute of the shared ~28). It yields to
 * backtests and practice: while other market-data calls are waiting it skips lists younger than five minutes.
 */
export function startScannerWarmup(everyMs = SCAN_FRESH_MS) {
  if (warmTimer || testMode) return;
  const tick = async () => {
    for (const list of SCAN_LISTS) {
      const s = slotOf(list);
      if (s.tokens && Date.now() - s.at < everyMs - 5_000) continue;
      if (s.tokens && marketDataBusy() > 0 && Date.now() - s.at < SCAN_MAX_AGE_MS) continue;
      await refreshList(list);
    }
  };
  void tick();
  warmTimer = setInterval(() => void tick(), everyMs);
  warmTimer.unref?.();
}

export function stopScannerWarmup() {
  if (warmTimer) clearInterval(warmTimer);
  warmTimer = null;
}

/** Makes sure a strategy's market has a price pool: Arqen markets have fixed pools; any other token is looked up. */
export async function ensurePricePool(market: string): Promise<KnownToken | null> {
  if (isArqenMarket(market)) return null;
  if (isVenueMarket(market)) {
    await venueFeed.find(market); // a plain reason when the venue doesn't list it
    return null;
  }
  const have = knownToken(market);
  if (have?.pricePool) return have;
  await searchToken(market);
  const t = knownToken(market);
  if (!t?.pricePool) throw new UserError("This token has no pool against USDC or SOL with trading yet, so there is no price history to test on.");
  return t;
}
