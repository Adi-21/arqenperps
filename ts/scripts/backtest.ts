// Backtest a perps strategy spec on real Solana price history.
//   npx tsx scripts/backtest.ts examples/sol-breakout-15m.json [--days 3] [--slippage-bps 5]
import { readFile } from "node:fs/promises";
import { backtest } from "../src/agents/backtest";
import { fetchCandles, poolOf } from "../src/agents/candles";
import { ensurePricePool } from "../src/agents/tokens";
import { describeSpec } from "../src/agents/english";
import { parseSpec } from "../src/agents/spec";

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const file = args.find((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--"));
if (!file) {
  console.error("Usage: tsx scripts/backtest.ts <spec.json> [--days 3] [--slippage-bps N]");
  process.exit(1);
}
const days = Number(flag("--days") ?? 3);
const slippage = flag("--slippage-bps");

const parsed = parseSpec(JSON.parse(await readFile(file, "utf8")));
if (!parsed.ok) {
  console.error("This strategy can't run:");
  for (const e of parsed.errors) console.error(`  • ${e}`);
  process.exit(1);
}
const spec = parsed.spec;
console.log(describeSpec(spec).map((l) => `  • ${l}`).join("\n"));

await ensurePricePool(spec.market);
const pool = poolOf(spec.market);
console.log(`\nPrice history: ${spec.market} ${spec.timeframe}, last ${days} day(s), ${pool.dex} pool ${pool.pool} (${pool.quote}-priced), via GeckoTerminal…`);
const bars = await fetchCandles(spec.market, spec.timeframe, Date.now() - days * 86_400_000);
if (bars.length < 2) {
  console.error("Not enough price history returned.");
  process.exit(1);
}
const r = backtest(spec, bars, undefined, slippage === undefined ? {} : { slippageBps: Number(slippage) });

const when = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ");
const usd = (v: number) => `${v < 0 ? "-" : ""}$${Math.abs(v).toFixed(2)}`;
const signed = (v: number) => `${v >= 0 ? "+" : ""}${v.toFixed(2)}%`;
const move = (bars[bars.length - 1]!.c / bars[0]!.o - 1) * 100;

console.log(
  `\nRESULT ${spec.market} ${spec.timeframe} ${when(r.from)} → ${when(r.to)} UTC · ${r.bars} candles · ${r.trades.length} trades · ` +
    `win ${r.winRate.toFixed(0)}% · P/L ${usd(r.pnlUsd)} (${signed(r.returnPct)} of ${usd(spec.risk.capital_usd)}) · max drawdown ${r.maxDrawdownPct.toFixed(2)}% · ` +
    `fees ${usd(r.feesUsd)} · borrow ${usd(r.borrowUsd)} · liquidations ${r.liquidations} · ${spec.market} itself ${signed(move)}`,
);
if (r.blocked.dailyLoss + r.blocked.cooldown + r.blocked.capital)
  console.log(`Entries skipped by risk rules: daily loss ${r.blocked.dailyLoss}, cooldown ${r.blocked.cooldown}, not enough capital ${r.blocked.capital}`);

const last = r.trades.slice(-10);
if (last.length) {
  console.log(`\nLast ${last.length} trades:`);
  for (const t of last) {
    const held = Math.round((t.exitTime - t.entryTime) / 60_000);
    console.log(
      `  ${when(t.entryTime)}  ${t.side.padEnd(5)}  ${t.entryPrice.toPrecision(6).padStart(10)} → ${t.exitPrice.toPrecision(6).padStart(10)}  ` +
        `${String(held).padStart(5)} min  ${t.exit.padEnd(13)}  ${usd(t.pnlUsd).padStart(8)} (${signed(t.returnPct)} on collateral)`,
    );
  }
}
