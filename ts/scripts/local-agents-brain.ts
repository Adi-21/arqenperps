// Fixed strategy rules for the local end-to-end run (long on every closed 1-minute bar, take profit +2 %,
// stop −5 %), so the chain flow can be checked on its own. The real rules live in src/agents.
import type { Brain, PosView } from "../src/agents/engine";
import type { AgentCore } from "../src/agents/tools";

const SPEC = { name: "SOL test long", market: "SOL", timeframe: "1m", direction: "long", entry: { collateral_usd: 10, leverage: 3, max_slippage_bps: 100 }, exits: { stop_loss_pct: 5, take_profit_pct: 2 }, risk: { capital_usd: 100, daily_loss_limit_usd: 20 } };

export const CORE: Omit<AgentCore, "markets" | "wallet"> = {
  parseSpec: (s) => ({ ok: true, spec: s as typeof SPEC }),
  describe: () => ["Market: SOL perps, 1-minute bars.", "Enter long on every closed bar with $10 at 3x.", "Take profit at +2 %, stop loss at −5 %."],
  warnings: () => [],
  presets: () => [{ id: "e2e", title: "SOL test long", spec: SPEC }],
  backtest: async () => ({ trades: [] }),
};

export const BRAIN: Omit<Brain, never> = {
  entrySignal: () => ({ side: "long", reason: "test: every bar" }),
  exitCheck: (_s, p: PosView, price) =>
    price >= p.entryPrice * 1.02 ? { close: true, reason: "take profit +2 %" } : price <= p.entryPrice * 0.95 ? { close: true, reason: "stop loss −5 %" } : { close: false, reason: "" },
  canEnter: () => ({ ok: true, reason: "" }),
  history: async () => [],
};
