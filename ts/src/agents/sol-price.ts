// The SOL price for the agent wallet: sizing buys and showing the wallet in dollars. It must be fast and never wait
// behind the shared market-data queue (that queue paces candles for every strategy and can take minutes when busy).
// Order: a 30 s cache → Jupiter's price → the slower source (time-limited) → the last known price up to 10 min old.
// Other mints go to the slower source unchanged.
import type { PriceFetch } from "./token-markets";

const WSOL = "So11111111111111111111111111111111111111112";
const TTL_MS = 30_000;
const STALE_MS = 10 * 60_000;

type Fetch = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface SolPriceOpts {
  fallback: PriceFetch;
  fetch?: Fetch;
  /** Jupiter API key (the keyed host), optional. */
  jupKey?: string;
  /** Time limit for each source (default 2.5 s). */
  timeoutMs?: number;
  now?: () => number;
}

const within = <T>(p: Promise<T>, ms: number): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timeout")), ms);
    p.then((v) => (clearTimeout(t), resolve(v)), (e) => (clearTimeout(t), reject(e)));
  });

const good = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;

export function solPriceSource(o: SolPriceOpts): PriceFetch {
  const f: Fetch = o.fetch ?? ((u, i) => fetch(u, i));
  const now = o.now ?? Date.now;
  const limit = o.timeoutMs ?? 2_500;
  const url = `${o.jupKey ? "https://api.jup.ag" : "https://lite-api.jup.ag"}/price/v3?ids=${WSOL}`;
  let last: { usd: number; at: number } | null = null;
  let flight: Promise<number | null> | null = null;

  const fromJupiter = async (): Promise<number> => {
    const r = await within(f(url, { headers: o.jupKey ? { "x-api-key": o.jupKey } : {}, signal: AbortSignal.timeout(limit) }), limit);
    if (!r.ok) throw new Error(`price ${r.status}`);
    const usd = ((await r.json()) as Record<string, { usdPrice?: unknown } | undefined>)[WSOL]?.usdPrice;
    if (!good(usd)) throw new Error("no price");
    return usd;
  };
  const fromFallback = async (): Promise<number> => {
    const usd = (await within(o.fallback([WSOL]), limit)).get(WSOL);
    if (!good(usd)) throw new Error("no price");
    return usd;
  };
  const refresh = async (): Promise<number | null> => {
    for (const source of [fromJupiter, fromFallback]) {
      try {
        const usd = await source();
        last = { usd, at: now() };
        return usd;
      } catch {
        /* next source */
      }
    }
    return last && now() - last.at <= STALE_MS ? last.usd : null;
  };
  const sol = (): Promise<number | null> => {
    if (last && now() - last.at < TTL_MS) return Promise.resolve(last.usd);
    flight ??= refresh().finally(() => {
      flight = null;
    });
    return flight;
  };

  return async (mints) => {
    const others = mints.filter((m) => m !== WSOL);
    const [usd, rest] = await Promise.all([mints.includes(WSOL) ? sol() : Promise.resolve(null), others.length ? o.fallback(others) : Promise.resolve(new Map<string, number>())]);
    const out = new Map(rest);
    if (usd !== null) out.set(WSOL, usd);
    return out;
  };
}
