// A polite RPC client. Public endpoints (api.devnet / api.mainnet-beta) cut off any IP that
// bursts: ~100 requests / 10 s, ~40 per method, and a cap on new connections. The keeper and the
// API share one IP, so instead of firing at will and eating 429s, every request waits its turn:
// at most `rps` calls a second (a batch counts as its size) and `concurrency` in flight.
// Trades come first: sends, blockhashes and confirmations skip ahead of background reads.
// On a 429 the whole queue pauses (2 s, doubling to 30 s) and the call is retried after it:
// these endpoints drop the connection on a 429, so instant retries open new connections and
// keep the IP over the new-connection limit indefinitely. Calm clients are always let back in.
import { Connection, type ConnectionConfig } from "@solana/web3.js";

const URGENT = ["sendTransaction", "getLatestBlockhash", "getSignatureStatuses", "getTransaction"];

export interface Limiter {
  run<T>(job: { weight: number; urgent: boolean; go: () => Promise<T> }): Promise<T>;
  /** Start nothing new for `ms` (in-flight calls finish). */
  pause(ms: number): void;
  readonly waiting: number;
}

export function createLimiter(rps: number, concurrency: number, clock: () => number = Date.now): Limiter {
  type Job = { weight: number; urgent: boolean; start: () => void };
  const queue: Job[] = [];
  let active = 0;
  let tokens = rps;
  let last = clock();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pausedUntil = 0;

  const later = (ms: number) => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      pump();
    }, ms);
  };

  const pump = () => {
    const now = clock();
    if (now < pausedUntil) {
      if (queue.length > 0) later(pausedUntil - now);
      return;
    }
    tokens = Math.min(rps, tokens + ((now - last) / 1000) * rps);
    last = now;
    while (queue.length > 0 && active < concurrency && tokens >= 1) {
      const i = queue.findIndex((j) => j.urgent);
      const [job] = queue.splice(i >= 0 ? i : 0, 1);
      tokens -= job!.weight; // a big batch may go negative: later calls wait it off
      active++;
      job!.start();
    }
    if (queue.length > 0 && active < concurrency) later(Math.max(20, Math.ceil(((1 - tokens) / rps) * 1000)));
  };

  return {
    get waiting() {
      return queue.length;
    },
    pause(ms) {
      pausedUntil = Math.max(pausedUntil, clock() + ms);
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (queue.length > 0) later(ms);
    },
    run({ weight, urgent, go }) {
      return new Promise((resolve, reject) => {
        queue.push({
          weight: Math.max(1, weight),
          urgent,
          start: () =>
            go()
              .then(resolve, reject)
              .finally(() => {
                active--;
                pump();
              }),
        });
        pump();
      });
    },
  };
}

/** What a JSON-RPC body costs against the endpoint's limits, and whether it's trade-critical. */
export function costOf(body: unknown): { weight: number; urgent: boolean } {
  const text = typeof body === "string" ? body : "";
  const methods = [...text.matchAll(/"method"\s*:\s*"([A-Za-z]+)"/g)].map((m) => m[1]!);
  return { weight: Math.max(1, methods.length), urgent: methods.length > 0 && methods.every((m) => URGENT.includes(m)) };
}

/** fetch through the limiter, with the queue-wide pause + retry on 429. */
export function pacedFetch(limiter: Limiter, doFetch: typeof fetch = fetch, maxRetries = 4) {
  let backoff = 0;
  return async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const { weight, urgent } = costOf(init?.body);
    for (let attempt = 0; ; attempt++) {
      const r = await limiter.run({ weight, urgent, go: () => doFetch(input, init) });
      if (r.status !== 429) {
        backoff = 0;
        return r;
      }
      if (attempt >= maxRetries) return r;
      await r.arrayBuffer().catch(() => undefined);
      backoff = Math.min(backoff ? backoff * 2 : 2_000, 30_000);
      limiter.pause(backoff);
    }
  };
}

/** A Connection whose HTTP calls go through a limiter (websocket subscriptions aren't used). */
export function pacedConnection(url: string, rps: number, concurrency = 4): Connection {
  const f = pacedFetch(createLimiter(rps, concurrency));
  // Our fetch owns 429 handling; web3.js's own instant retries are what cause storms.
  return new Connection(url, { commitment: "confirmed", disableRetryOnRateLimit: true, fetch: f as unknown as ConnectionConfig["fetch"] });
}
