// The Arqen Agents engine: one loop for practice and live trading.
//   - Prices: the on-chain Arqen price feeds, the same prices the program fills at.
//   - Candles: built from those prices, warmed up with real market history, so indicators work from the first minute.
//   - Rules: the same pure entry/exit/risk functions the backtester uses (no AI in the loop: the AI writes the
//     rules, the engine follows them exactly).
//   - Practice: fills with the program's own maths (entry vs average price, fees on top, borrow by the hour,
//     profit cap, liquidation), so practice results match what the program would do.
//   - Live: the agent key opens/closes on the owner's behalf through the on-chain grant; the chain is the source of
//     truth for the position, and the program enforces the owner's limits whatever this code does.
import type { PublicKey } from "@solana/web3.js";
import type { TxSigner } from "./signer";
import { bpsOf, closePnl, liquidationPnl, liquidationPrice, positionPnl, quoteOpen, scaledToUsd, LONG, SHORT, type FeedLike, type MarketLike } from "../math";
import type { Store, StrategyRow, TradeRow } from "./store";
import { newId, UserError } from "./store";

export interface Bar { t: number; o: number; h: number; l: number; c: number }
export type Side = "long" | "short";
export interface PosView { side: Side; entryPrice: number; openedAt: number; peakPrice: number; troughPrice: number }

/** The strategy rule functions (pure; shared with the backtester). */
export interface Brain {
  entrySignal(spec: unknown, closedBars: Bar[]): { side: Side | null; reason: string };
  exitCheck(spec: unknown, pos: PosView, price: number, nowMs: number): { close: boolean; reason: string };
  canEnter(spec: unknown, st: { dayPnlUsd: number; lastLossAt?: number }, nowMs: number): { ok: boolean; reason: string };
  /** Real history for indicator warm-up (newest last). */
  history(market: string, timeframe: string, bars: number): Promise<Bar[]>;
}

export interface MarketState {
  symbol: string;
  address: PublicKey;
  market: MarketLike & { collateralMint: PublicKey; feed: PublicKey };
  feed: FeedLike;
}

/** Live trading through the on-chain agent grant. */
export interface LiveExec {
  open(owner: PublicKey, agent: TxSigner, m: MarketState, side: Side, collateral: bigint, leverageBps: number, acceptablePrice: bigint): Promise<string>;
  close(owner: PublicKey, agent: TxSigner, m: MarketState): Promise<{ tx: string; receivedUsd: number }>;
  /** The owner's position in this market on chain, or null. */
  position(owner: PublicKey, m: MarketState): Promise<{ side: number; collateral: bigint; notional: bigint; size: bigint; entryPrice: bigint; maxProfit: bigint; openedAt: bigint; borrowBpsPerHour: number } | null>;
}

export interface EngineDeps {
  store: Store;
  brain: Brain;
  /** All Arqen markets by symbol with fresh feed data (one batched read per tick). */
  markets(): Promise<Map<string, MarketState>>;
  live: LiveExec;
  /** The owner's agent signer (its key never leaves the key store). */
  agentSigner(wallet: string): Promise<TxSigner>;
  toPubkey(s: string): PublicKey;
  tickMs?: number;
  log?: (o: Record<string, unknown>) => void;
}

interface Spec {
  name: string;
  market: string;
  timeframe: "1m" | "5m" | "15m" | "1h";
  entry: { collateral_usd: number; leverage: number; max_slippage_bps?: number };
  risk: { capital_usd: number };
}
/** Engine-owned position record (stored on the strategy row). */
interface Pos {
  side: Side;
  entryPrice: number;
  openedAt: number;
  peakPrice: number;
  troughPrice: number;
  collateralUsd: number;
  notionalUsd: number;
  openFeeUsd: number;
  // program-exact values (as strings: JSON can't hold bigint)
  size: string;
  notional: string;
  collateral: string;
  maxProfit: string;
  borrowBpsPerHour: number;
  openedAtSec: string;
  tx?: string;
}

const TF_MS: Record<Spec["timeframe"], number> = { "1m": 60_000, "5m": 300_000, "15m": 900_000, "1h": 3_600_000 };
const WARMUP_BARS = 3000; // covers the longest averages a spec allows, so live indicators match the backtest
const MAX_FAILURES = 3;
const USDC = 1_000_000;
const usd = (x: bigint) => Number(x) / USDC;
const toUnits = (x: number) => BigInt(Math.round(x * USDC));
const dayKey = (ms: number) => new Date(ms).toISOString().slice(0, 10);

class Candles {
  closed: Bar[] = [];
  cur: Bar | null = null;
  constructor(readonly tfMs: number) {}
  /** Adds a price; returns true when a bar just closed. */
  push(price: number, nowMs: number): boolean {
    const t = Math.floor(nowMs / this.tfMs) * this.tfMs;
    let closed = false;
    if (this.cur && this.cur.t !== t) {
      if (this.cur.t > (this.closed.at(-1)?.t ?? -1)) this.closed.push(this.cur);
      if (this.closed.length > WARMUP_BARS * 2) this.closed.splice(0, this.closed.length - WARMUP_BARS * 2);
      this.cur = null;
      closed = true;
    }
    if (!this.cur) this.cur = { t, o: price, h: price, l: price, c: price };
    else Object.assign(this.cur, { h: Math.max(this.cur.h, price), l: Math.min(this.cur.l, price), c: price });
    return closed;
  }
}

export class Engine {
  private candles = new Map<string, Candles>();
  private warming = new Map<string, Promise<void>>();
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  /** Latest market snapshot (for tools and the web page). */
  last = new Map<string, MarketState>();
  private readonly log: (o: Record<string, unknown>) => void;

  constructor(private readonly d: EngineDeps) {
    this.log = d.log ?? ((o) => console.log(JSON.stringify({ t: new Date().toISOString(), ...o })));
  }

  run() {
    if (this.timer) return;
    const loop = async () => {
      await this.tick().catch((e) => this.log({ e: "tick_error", err: String(e) }));
      this.timer = setTimeout(loop, this.d.tickMs ?? 2000);
    };
    void loop();
  }

  stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  // ── control (from tools / the app) ──
  start(s: StrategyRow) {
    const spec = s.spec as Spec;
    if (s.status === "ended") throw new UserError("This strategy has ended. Save it again to run it.");
    if (s.mode === "live") {
      const clash = this.d.store.d.strategies.find((x) => x !== s && x.wallet === s.wallet && x.mode === "live" && x.status === "running" && (x.spec as Spec).market === spec.market);
      if (clash) throw new UserError(`"${clash.name}" already trades ${spec.market} with real money. One live strategy per market.`);
    } else if (!s.paper) {
      s.paper = { cashUsd: spec.risk.capital_usd, startUsd: spec.risk.capital_usd };
    }
    s.status = "running";
    s.pausedReason = undefined;
    s.updatedAt = Date.now();
    this.d.store.save();
    void this.warm(spec.market, spec.timeframe);
  }

  pause(s: StrategyRow, reason: string) {
    if (s.status === "ended") return;
    s.status = "paused";
    s.pausedReason = reason;
    s.updatedAt = Date.now();
    this.d.store.save();
  }

  /** Close any open position at market, then end the strategy. */
  async end(s: StrategyRow): Promise<string> {
    let msg = `"${s.name}" ended.`;
    if (s.position) {
      const m = this.last.get((s.spec as Spec).market) ?? (await this.d.markets()).get((s.spec as Spec).market);
      if (!m) throw new UserError("Market data is unavailable right now. Try again in a moment.");
      const r = await this.closePos(s, m, "ended by the owner");
      msg = r ? `"${s.name}" ended. Closed the open position: ${r}.` : `"${s.name}" could not close its position yet. It is paused; exits keep trying.`;
      if (!r) {
        this.pause(s, "closing the position failed; will retry");
        return msg;
      }
    }
    s.status = "ended";
    s.updatedAt = Date.now();
    this.d.store.save();
    return msg;
  }

  /** The open position with live numbers, for the app and the AI tools. */
  view(s: StrategyRow): Record<string, unknown> | null {
    const pos = s.position as Pos | null | undefined;
    if (!pos) return null;
    const spec = s.spec as Spec & { exits?: { stop_loss_pct?: number; take_profit_pct?: number } };
    const m = this.last.get(spec.market);
    const nowSec = BigInt(Math.floor(Date.now() / 1000));
    const p = this.progPos(pos);
    const sl = spec.exits?.stop_loss_pct;
    const tp = spec.exits?.take_profit_pct;
    const dir = pos.side === "long" ? 1 : -1;
    return {
      side: pos.side,
      leverage: pos.collateralUsd ? +(pos.notionalUsd / pos.collateralUsd).toFixed(2) : null,
      entryPrice: pos.entryPrice,
      markPrice: m ? scaledToUsd(m.feed.price) : null,
      notionalUsd: pos.notionalUsd,
      collateralUsd: pos.collateralUsd,
      pnlUsd: m ? +usd(positionPnl(p, m.feed.price, nowSec)).toFixed(4) : null,
      stopPrice: sl ? +(pos.entryPrice * (1 - (dir * sl) / 100)).toPrecision(8) : null,
      takeProfitPrice: tp ? +(pos.entryPrice * (1 + (dir * tp) / 100)).toPrecision(8) : null,
      liquidationPrice: m ? +scaledToUsd(liquidationPrice({ side: p.side, size: p.size, notional: p.notional, collateral: p.collateral }, m.market.maintenanceBps)).toPrecision(8) : null,
      openedAt: pos.openedAt,
      tx: pos.tx ?? null,
    };
  }

  // ── the loop ──
  async tick(nowMs = Date.now()) {
    if (this.busy) return;
    this.busy = true;
    try {
      const active = this.d.store.d.strategies.filter((s) => s.status === "running" || ((s.status === "paused") && s.position));
      if (!active.length && this.last.size) return;
      const markets = await this.d.markets();
      this.last = markets;
      const closedNow = new Set<string>();
      for (const [sym, m] of markets) {
        const px = scaledToUsd(m.feed.price);
        for (const tf of Object.keys(TF_MS) as Spec["timeframe"][]) {
          const key = `${sym}:${tf}`;
          const c = this.candles.get(key);
          if (c && px > 0 && c.push(px, nowMs)) closedNow.add(key);
        }
      }
      for (const s of active) {
        try {
          await this.step(s, markets, closedNow, nowMs);
        } catch (e) {
          this.fail(s, e);
        }
      }
    } finally {
      this.busy = false;
    }
  }

  private async step(s: StrategyRow, markets: Map<string, MarketState>, closedNow: Set<string>, nowMs: number) {
    const spec = s.spec as Spec;
    const m = markets.get(spec.market);
    if (!m) return;
    const price = scaledToUsd(m.feed.price);
    const nowSec = BigInt(Math.floor(nowMs / 1000));
    if (dayKey(nowMs) !== s.dayKey) Object.assign(s, { dayKey: dayKey(nowMs), dayPnlUsd: 0 });

    if (s.mode === "live") await this.reconcile(s, m, nowMs);
    const pos = s.position as Pos | null | undefined;

    // exits: every tick, also while paused
    if (pos) {
      pos.peakPrice = Math.max(pos.peakPrice, price);
      pos.troughPrice = Math.min(pos.troughPrice, price);
      if (s.mode === "paper") {
        const live = positionPnl(this.progPos(pos), m.feed.price, nowSec);
        const ema = positionPnl(this.progPos(pos), m.feed.ema, nowSec);
        if (liquidationPnl(live, ema, BigInt(pos.collateral), BigInt(pos.notional), m.market.maintenanceBps) !== null) {
          this.settle(s, pos, -pos.collateralUsd, 0, price, "liquidated: the loss reached the maintenance margin", nowMs);
          return;
        }
      }
      const x = this.d.brain.exitCheck(spec, pos, price, nowMs);
      if (x.close) await this.closePos(s, m, x.reason, nowMs);
      return;
    }

    // entries: only on a closed bar of the strategy's timeframe, only while running
    if (s.status !== "running") return;
    const key = `${spec.market}:${spec.timeframe}`;
    if (!this.candles.has(key)) return void this.warm(spec.market, spec.timeframe);
    if (!closedNow.has(key)) return;
    const gate = this.d.brain.canEnter(spec, { dayPnlUsd: s.dayPnlUsd ?? 0, lastLossAt: s.lastLossAt }, nowMs);
    if (!gate.ok) return;
    const sig = this.d.brain.entrySignal(spec, this.candles.get(key)!.closed);
    if (!sig.side) return;
    await this.openPos(s, m, sig.side, sig.reason, nowMs);
  }

  private async openPos(s: StrategyRow, m: MarketState, side: Side, reason: string, nowMs: number) {
    const spec = s.spec as Spec;
    const sideN = side === "long" ? LONG : SHORT;
    const collateral = toUnits(spec.entry.collateral_usd);
    const levBps = Math.round(spec.entry.leverage * 10_000);
    const nowSec = BigInt(Math.floor(nowMs / 1000));
    const q = quoteOpen(m.market, m.feed, sideN, collateral, BigInt(levBps), nowSec);
    if (!q.ok) {
      this.note(s, `skipped a ${side} entry: ${q.message}`);
      return;
    }
    const feeUsd = usd(q.fee);
    let tx: string | undefined;
    if (s.mode === "paper") {
      if (!s.paper || s.paper.cashUsd < usd(collateral) + feeUsd) {
        this.note(s, "skipped an entry: not enough practice money left");
        return;
      }
      s.paper.cashUsd -= usd(collateral) + feeUsd;
    } else {
      const slip = BigInt(spec.entry.max_slippage_bps ?? 50);
      const acceptable = sideN === LONG ? q.entry + bpsOf(q.entry, slip) : q.entry - bpsOf(q.entry, slip);
      tx = await this.d.live.open(this.d.toPubkey(s.wallet), await this.d.agentSigner(s.wallet), m, side, collateral, levBps, acceptable);
    }
    const entryPrice = scaledToUsd(q.entry);
    const size = q.entry > 0n ? (q.notional * 10n ** 12n) / q.entry : 0n;
    const pos: Pos = {
      side, entryPrice, openedAt: nowMs, peakPrice: entryPrice, troughPrice: entryPrice,
      collateralUsd: usd(collateral), notionalUsd: usd(q.notional), openFeeUsd: feeUsd,
      size: size.toString(), notional: q.notional.toString(), collateral: collateral.toString(), maxProfit: q.maxProfit.toString(),
      borrowBpsPerHour: q.borrowBpsPerHour, openedAtSec: nowSec.toString(), tx,
    };
    s.position = pos as unknown as Record<string, unknown>;
    s.failures = 0;
    this.trade(s, { action: "open", side, price: entryPrice, collateralUsd: pos.collateralUsd, notionalUsd: pos.notionalUsd, feeUsd, pnlUsd: 0, reason, at: nowMs, tx });
  }

  /** Returns a short result text, or null if a live close failed. */
  private async closePos(s: StrategyRow, m: MarketState, reason: string, nowMs = Date.now()): Promise<string | null> {
    const pos = s.position as Pos | null | undefined;
    if (!pos) return "no open position";
    const nowSec = BigInt(Math.floor(nowMs / 1000));
    const fee = bpsOf(BigInt(pos.notional), BigInt(m.market.tradingFeeBps));
    const pnl = closePnl(positionPnl(this.progPos(pos), m.feed.price, nowSec), positionPnl(this.progPos(pos), m.feed.ema, nowSec));
    const equity = BigInt(pos.collateral) + pnl;
    const feeTaken = fee < equity ? fee : equity > 0n ? equity : 0n;
    let pnlUsd = usd(pnl);
    let tx: string | undefined;
    if (s.mode === "live") {
      try {
        const r = await this.d.live.close(this.d.toPubkey(s.wallet), await this.d.agentSigner(s.wallet), m);
        tx = r.tx;
        // chain truth: what actually arrived in the owner's wallet
        pnlUsd = r.receivedUsd + usd(feeTaken) - pos.collateralUsd;
      } catch (e) {
        this.fail(s, e);
        return null;
      }
    }
    return this.settle(s, pos, pnlUsd, usd(feeTaken), scaledToUsd(m.feed.price), reason, nowMs, tx);
  }

  private settle(s: StrategyRow, pos: Pos, pnlUsd: number, feeUsd: number, price: number, reason: string, nowMs: number, tx?: string) {
    if (s.mode === "paper" && s.paper) s.paper.cashUsd += Math.max(pos.collateralUsd + pnlUsd - feeUsd, 0);
    const net = pnlUsd - feeUsd - pos.openFeeUsd;
    s.dayPnlUsd = (s.dayPnlUsd ?? 0) + net;
    if (net < 0) s.lastLossAt = nowMs;
    s.position = null;
    s.failures = 0;
    this.trade(s, { action: "close", side: pos.side, price, collateralUsd: pos.collateralUsd, notionalUsd: pos.notionalUsd, feeUsd, pnlUsd, reason, at: nowMs, tx });
    return `${net >= 0 ? "+" : "−"}$${Math.abs(net).toFixed(2)} after fees (${reason})`;
  }

  /** Live: the chain decides. A position that vanished was closed outside the engine (liquidation, or the owner). */
  private async reconcile(s: StrategyRow, m: MarketState, nowMs: number) {
    const pos = s.position as Pos | null | undefined;
    if (!pos) return;
    const onChain = await this.d.live.position(this.d.toPubkey(s.wallet), m);
    if (onChain && onChain.openedAt.toString() !== pos.openedAtSec) {
      // adopt the chain's exact numbers for the position we opened
      Object.assign(pos, { size: onChain.size.toString(), notional: onChain.notional.toString(), collateral: onChain.collateral.toString(), maxProfit: onChain.maxProfit.toString(), borrowBpsPerHour: onChain.borrowBpsPerHour, openedAtSec: onChain.openedAt.toString(), entryPrice: scaledToUsd(onChain.entryPrice) });
    }
    if (!onChain && nowMs - pos.openedAt > 15_000) {
      this.settle(s, pos, 0, 0, scaledToUsd(m.feed.price), "closed outside the agent (liquidation or by the owner); see your wallet for the result", nowMs);
    }
  }

  private progPos(p: Pos) {
    return { side: p.side === "long" ? LONG : SHORT, size: BigInt(p.size), notional: BigInt(p.notional), collateral: BigInt(p.collateral), maxProfit: BigInt(p.maxProfit), openedAt: BigInt(p.openedAtSec), borrowBpsPerHour: p.borrowBpsPerHour };
  }

  private async warm(market: string, tf: Spec["timeframe"]) {
    const key = `${market}:${tf}`;
    if (this.candles.has(key) || this.warming.has(key)) return;
    // Candles start from live prices right away (a strategy that needs few bars can trade now); real history is
    // merged in front when its download finishes (slow on the free data API). Short history = no signal yet.
    const c = new Candles(TF_MS[tf]);
    this.candles.set(key, c);
    const p = (async () => {
      try {
        const bars = await this.d.brain.history(market, tf, WARMUP_BARS);
        const first = c.closed[0]?.t ?? Math.floor(Date.now() / TF_MS[tf]) * TF_MS[tf];
        c.closed = [...bars.filter((b) => b.t < first), ...c.closed].slice(-WARMUP_BARS * 2);
        this.log({ e: "warmup_done", market, tf, bars: c.closed.length });
      } catch (e) {
        this.log({ e: "warmup_failed", market, tf, err: String(e) }); // indicators fill up from live prices instead
      }
    })().finally(() => this.warming.delete(key));
    this.warming.set(key, p);
    await p;
  }

  private trade(s: StrategyRow, t: Omit<TradeRow, "id" | "strategyId" | "wallet" | "mode" | "market">) {
    const row: TradeRow = { id: newId("trd"), strategyId: s.id, wallet: s.wallet, mode: s.mode, market: (s.spec as Spec).market, ...t };
    this.d.store.d.trades.push(row);
    if (this.d.store.d.trades.length > 20_000) this.d.store.d.trades.splice(0, 1000);
    const pnl = t.action === "open" ? "" : ` ${t.pnlUsd - t.feeUsd >= 0 ? "+" : "−"}$${Math.abs(t.pnlUsd - t.feeUsd).toFixed(2)}`;
    this.d.store.log(s.wallet, s.name, `${s.mode === "live" ? "LIVE" : "practice"} ${t.action} ${t.side} ${row.market} @ $${t.price.toFixed(2)}${pnl} — ${t.reason}`);
    this.log({ e: "trade", strategy: s.id, mode: s.mode, action: t.action, side: t.side, market: row.market, price: t.price, tx: t.tx });
  }

  private note(s: StrategyRow, text: string) {
    const last = [...this.d.store.d.activity].reverse().find((a) => a.wallet === s.wallet && a.source === s.name);
    if (last?.text === text && Date.now() - last.at < 3_600_000) return; // don't repeat the same note every bar
    this.d.store.log(s.wallet, s.name, text);
  }

  private fail(s: StrategyRow, e: unknown) {
    s.failures = (s.failures ?? 0) + 1;
    this.log({ e: "strategy_error", strategy: s.id, failures: s.failures, err: String(e) });
    const plain = e instanceof Error && /limit|paused|expired|can't trade|permission/i.test(e.message) ? e.message : "a trade failed";
    this.note(s, `${plain} (attempt ${s.failures} of ${MAX_FAILURES})`);
    if (s.failures >= MAX_FAILURES && s.status === "running") this.pause(s, `paused after ${MAX_FAILURES} failed attempts: ${plain}. Exits keep running.`);
    this.d.store.save();
  }
}
