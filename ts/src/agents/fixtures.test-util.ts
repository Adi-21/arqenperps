// Shared test fixtures (not a test file itself).
import { PerpStrategySpec, type PerpStrategySpecInput } from "./spec";
import type { Bar } from "./signals";

export const BASE: PerpStrategySpecInput = {
  name: "SOL breakout",
  market: "SOL",
  timeframe: "15m",
  direction: "both",
  signal: { type: "breakout", lookback: 20 },
  entry: { collateral_usd: 50, leverage: 3, max_slippage_bps: 20 },
  exits: { stop_loss_pct: 2, take_profit_pct: 4, trailing_stop_pct: 1.5, max_hold_minutes: 720 },
  risk: { capital_usd: 500, daily_loss_limit_usd: 25, cooldown_minutes: 30 },
};

type Patch = { [K in keyof PerpStrategySpecInput]?: PerpStrategySpecInput[K] extends object ? Partial<PerpStrategySpecInput[K]> | PerpStrategySpecInput[K] : PerpStrategySpecInput[K] };

/** BASE with sections shallow-merged, parsed (throws if invalid). */
export function spec(patch: Patch & Record<string, unknown> = {}): PerpStrategySpec {
  return PerpStrategySpec.parse(merge(patch));
}

export function merge(patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...BASE };
  for (const [k, v] of Object.entries(patch)) {
    const cur = out[k];
    out[k] = v && typeof v === "object" && !Array.isArray(v) && cur && typeof cur === "object" && k !== "signal" ? { ...cur, ...v } : v;
  }
  return out;
}

export const H = 3_600_000;

/** Candles from closes: o = previous close, h/l = max/min of o and c. */
export function fromCloses(closes: number[], tfMs: number, t0 = 0): Bar[] {
  return closes.map((c, i) => {
    const o = i === 0 ? c : closes[i - 1]!;
    return { t: t0 + i * tfMs, o, h: Math.max(o, c), l: Math.min(o, c), c };
  });
}

/** Small deterministic random generator (mulberry32). */
export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function randomWalk(n: number, tfMs: number, seed: number, start = 100): Bar[] {
  const r = rng(seed);
  const out: Bar[] = [];
  let p = start;
  for (let i = 0; i < n; i++) {
    const o = p;
    const c = o * (1 + (r() - 0.5) * 0.02);
    const h = Math.max(o, c) * (1 + r() * 0.005);
    const l = Math.min(o, c) * (1 - r() * 0.005);
    out.push({ t: i * tfMs, o, h, l, c });
    p = c;
  }
  return out;
}
