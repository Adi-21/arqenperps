// Indicators shared by the trading rules (signals.ts) and the market read (read.ts). Pure; arrays aligned with
// the input, NaN until there is enough data.

export function sma(values: readonly number[], n: number): number[] {
  const out = new Array<number>(values.length).fill(NaN);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i]!;
    if (i >= n) sum -= values[i - n]!;
    if (i >= n - 1) out[i] = sum / n;
  }
  return out;
}

/** Exponential average, seeded with the simple average of the first n values; weight 2/(n+1). */
export function ema(values: readonly number[], n: number): number[] {
  const out = new Array<number>(values.length).fill(NaN);
  if (values.length < n) return out;
  const k = 2 / (n + 1);
  let e = values.slice(0, n).reduce((a, b) => a + b, 0) / n;
  out[n - 1] = e;
  for (let i = n; i < values.length; i++) {
    e += (values[i]! - e) * k;
    out[i] = e;
  }
  return out;
}

/** Wilder's RSI: first averages are simple means of `period` changes, then (prev × (period−1) + now) / period. */
export function rsi(values: readonly number[], period: number): number[] {
  const out = new Array<number>(values.length).fill(NaN);
  if (values.length <= period) return out;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = values[i]! - values[i - 1]!;
    if (d > 0) gain += d;
    else loss -= d;
  }
  gain /= period;
  loss /= period;
  const val = () => (loss === 0 ? (gain === 0 ? 50 : 100) : 100 - 100 / (1 + gain / loss));
  out[period] = val();
  for (let i = period + 1; i < values.length; i++) {
    const d = values[i]! - values[i - 1]!;
    gain = (gain * (period - 1) + Math.max(d, 0)) / period;
    loss = (loss * (period - 1) + Math.max(-d, 0)) / period;
    out[i] = val();
  }
  return out;
}

/** Highest of the last n values, including the current one. */
export function highest(values: readonly number[], n: number): number[] {
  return values.map((_, i) => (i < n - 1 ? NaN : Math.max(...values.slice(i - n + 1, i + 1))));
}

export function lowest(values: readonly number[], n: number): number[] {
  return values.map((_, i) => (i < n - 1 ? NaN : Math.min(...values.slice(i - n + 1, i + 1))));
}

/** Percent change over n values: (now / n-ago − 1) × 100. */
export function pctChange(values: readonly number[], n: number): number[] {
  return values.map((v, i) => (i < n ? NaN : (v / values[i - n]! - 1) * 100));
}

