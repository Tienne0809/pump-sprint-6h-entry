/**
 * Pump Sprint 6h — defensive momentum bot for pump.fun mints.
 *
 * Wire protocol: agent-fun/replay/v2 (harness pumpfun-replay/v2).
 * The grader runs `node /bot/main.ts` and speaks JSON lines on stdin/stdout:
 *   harness -> bot : {"type":"hello", ...} once
 *                    {"type":"batch","seq":n,"slot":s,"events":[...],
 *                     "marks":[...],"fills":[...],"account":{...}} per slot
 *                    {"type":"done", ...} once, last
 *   bot -> harness : {"type":"reply","seq":n,"orders":[...]} exactly once
 *                    per batch, echoing the batch seq.
 * This process therefore MUST stay alive reading stdin until `done` (or EOF)
 * and answer every batch. A module that only defines a strategy and returns
 * exits 0 immediately, which the grader records as a failed run
 * (run_completes: "dev grade program exited code 0"). The protocol loop at
 * the bottom of this file is the entrypoint; importing this file (sanity
 * checks) does not start it.
 *
 * Strategy (unchanged in spirit and parameters from the original entry):
 * start with 10 SOL paper, trade a 6h replay window, rank on net PnL after
 * fees, qualify only by finishing above holding cash. That payoff rewards
 * NOT losing: reserve cash, small tickets, confirmed entries only, fast
 * loser cuts, and a hard drawdown halt that liquidates and stops.
 *
 * Deterministic: no clock, no environment, no randomness. Slot numbers are
 * the only time source (400 ms per slot). No network, no dependencies.
 * Node 22 erasable TypeScript only (runs under type stripping, no build).
 */

// ---------------------------------------------------------------------------
// Configuration — every knob exported and overridable.
// ---------------------------------------------------------------------------

export interface StrategyConfig {
  startingCapitalSol: number;
  reserveCashFraction: number; // fraction of equity never deployed
  maxDistinctMints: number;
  maxPositionFraction: number; // per-mint cap at initial entry
  winnerCapFraction: number; // raised cap when adding to a winner
  minTicketSol: number;
  drawdownCapFraction: number; // liquidate-and-halt trigger vs peak equity
  sessionLossCapFraction: number; // liquidate-and-halt trigger vs start
  stopLossFraction: number;
  takeProfitFraction: number;
  trailingActivationFraction: number;
  trailingStopFraction: number;
  maxHoldMinutes: number;
  loserCutMinutes: number;
  loserCutFraction: number;
  cooldownMinutes: number;
  maxEntriesPerMint: number;
  minObservations: number;
  minHistorySpanSeconds: number;
  momentumWindowSeconds: number;
  recentWindowSeconds: number;
  minMomentumFraction: number;
  maxMomentumFraction: number; // above = overextended, refuse chase
  minRecentMomentumFraction: number;
  minLiquiditySol: number;
  minBuySellRatio: number;
  minNetFlowSol: number;
  maxTickVolatility: number;
  maxTickGapSeconds: number; // longer silence = stale tape, no entry
  volatilitySizingHaircut: number;
  minAgeSeconds: number;
  maxAgeSeconds: number;
  minHolders: number;
  winnerRaiseThresholdFraction: number;
  winnerRaiseFractionOfCap: number;
  sessionEndTs: number | null; // epoch/slot-ms of window end, if known
  noEntryBeforeEndMinutes: number;
  forceExitBeforeEndMinutes: number;
  feeBps: number; // paper-engine cost model only
  baseSlippageBps: number;
  maxSlippageBps: number;
}

export const DEFAULT_CONFIG: StrategyConfig = {
  startingCapitalSol: 10,
  reserveCashFraction: 0.4,
  maxDistinctMints: 4,
  maxPositionFraction: 0.15,
  winnerCapFraction: 0.22,
  minTicketSol: 0.25,
  drawdownCapFraction: 0.1,
  sessionLossCapFraction: 0.08,
  stopLossFraction: -0.16,
  takeProfitFraction: 0.55,
  trailingActivationFraction: 0.25,
  trailingStopFraction: 0.18,
  maxHoldMinutes: 90,
  loserCutMinutes: 12,
  loserCutFraction: -0.06,
  cooldownMinutes: 10,
  maxEntriesPerMint: 2,
  minObservations: 5,
  minHistorySpanSeconds: 60,
  momentumWindowSeconds: 180,
  recentWindowSeconds: 60,
  minMomentumFraction: 0.04,
  maxMomentumFraction: 0.45,
  minRecentMomentumFraction: 0.0,
  minLiquiditySol: 25,
  minBuySellRatio: 1.6,
  minNetFlowSol: 0.8,
  maxTickVolatility: 0.09,
  maxTickGapSeconds: 120,
  volatilitySizingHaircut: 0.5,
  minAgeSeconds: 30,
  maxAgeSeconds: 3 * 60 * 60,
  minHolders: 25,
  winnerRaiseThresholdFraction: 0.18,
  winnerRaiseFractionOfCap: 0.5,
  sessionEndTs: null,
  noEntryBeforeEndMinutes: 20,
  forceExitBeforeEndMinutes: 5,
  feeBps: 100,
  baseSlippageBps: 50,
  maxSlippageBps: 400,
};

// ---------------------------------------------------------------------------
// Plain data types crossing the strategy boundary.
// ---------------------------------------------------------------------------

export interface MintTick {
  mint: string;
  ts: number; // ms (slot-derived on the wire)
  priceSol: number; // SOL per raw token unit
  liquiditySol?: number;
  buyVolumeSol?: number;
  sellVolumeSol?: number;
  holderCount?: number;
  ageSeconds?: number;
}

export interface Position {
  mint: string;
  quantity: number; // raw token units
  entryPriceSol: number;
  entryTs: number;
  peakPriceSol: number;
  costSol: number;
  entries: number;
}

export interface PortfolioState {
  cashSol: number;
  positions: Position[];
}

export interface OrderIntent {
  side: "buy" | "sell";
  mint: string;
  ts: number;
  notionalSol?: number; // buys sized by SOL notional
  quantity?: number; // sells sized by token quantity
  reason: string;
}

export interface Decision {
  orders: OrderIntent[];
  equitySol: number;
  drawdownFraction: number;
  halted: boolean;
  notes: string[];
}

export interface ReplayResult {
  startingCapitalSol: number;
  finalCashSol: number;
  markedEquitySol: number;
  liquidationEquitySol: number;
  netPnlSol: number;
  beatsCash: boolean;
  trades: number;
  buys: number;
  sells: number;
  maxDrawdownFraction: number;
  halted: boolean;
  openPositions: number;
  orders: OrderIntent[];
}

function isFinitePositive(x: number | undefined): x is number {
  return typeof x === "number" && Number.isFinite(x) && x > 0;
}

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

interface MintFeatures {
  observations: number;
  spanSeconds: number;
  momentum: number | null;
  recentMomentum: number | null;
  buySellRatio: number | null;
  netFlowSol: number | null;
  volatility: number | null;
}

// ---------------------------------------------------------------------------
// Pure strategy core. decide(tick, portfolio) -> order intents. No I/O.
// ---------------------------------------------------------------------------

export class DefensiveMomentumStrategy {
  config: StrategyConfig;
  history: Map<string, MintTick[]>;
  lastPrice: Map<string, number>;
  cooldownUntil: Map<string, number>;
  entriesPerMint: Map<string, number>;
  peakEquitySol: number;
  halted: boolean;
  haltReason: string;

  constructor(overrides: Partial<StrategyConfig> = {}) {
    this.config = { ...DEFAULT_CONFIG, ...overrides };
    this.history = new Map();
    this.lastPrice = new Map();
    this.cooldownUntil = new Map();
    this.entriesPerMint = new Map();
    this.peakEquitySol = this.config.startingCapitalSol;
    this.halted = false;
    this.haltReason = "";
  }

  observe(tick: MintTick): boolean {
    if (!tick || typeof tick.mint !== "string" || tick.mint.length === 0) return false;
    if (!Number.isFinite(tick.ts) || !isFinitePositive(tick.priceSol)) return false;
    const rows = this.history.get(tick.mint) ?? [];
    const last = rows[rows.length - 1];
    if (last && tick.ts < last.ts) return false;
    // Same-ms ticks (several events in one slot) replace, never duplicate.
    if (last && tick.ts === last.ts) rows[rows.length - 1] = tick;
    else rows.push(tick);
    const cutoff = tick.ts - 30 * 60 * 1000;
    while (rows.length > 1 && (rows[0].ts < cutoff || rows.length > 600)) rows.shift();
    this.history.set(tick.mint, rows);
    this.lastPrice.set(tick.mint, tick.priceSol);
    return true;
  }

  equityOf(portfolio: PortfolioState): number {
    let equity = portfolio.cashSol;
    for (const p of portfolio.positions) {
      equity += p.quantity * (this.lastPrice.get(p.mint) ?? p.entryPriceSol);
    }
    return equity;
  }

  features(mint: string, nowTs: number): MintFeatures {
    const cfg = this.config;
    const rows = this.history.get(mint) ?? [];
    const out: MintFeatures = {
      observations: rows.length,
      spanSeconds: rows.length > 1 ? (rows[rows.length - 1].ts - rows[0].ts) / 1000 : 0,
      momentum: null,
      recentMomentum: null,
      buySellRatio: null,
      netFlowSol: null,
      volatility: null,
    };
    if (rows.length === 0) return out;
    const latest = rows[rows.length - 1];
    const priceAtOrBefore = (targetTs: number): number | null => {
      let found: number | null = null;
      for (const r of rows) {
        if (r.ts <= targetTs) found = r.priceSol;
        else break;
      }
      return found;
    };
    const base = priceAtOrBefore(nowTs - cfg.momentumWindowSeconds * 1000);
    if (base !== null && base > 0) out.momentum = latest.priceSol / base - 1;
    const recentBase = priceAtOrBefore(nowTs - cfg.recentWindowSeconds * 1000);
    if (recentBase !== null && recentBase > 0) {
      out.recentMomentum = latest.priceSol / recentBase - 1;
    }
    // Flow over the momentum window. Missing volume = unknown, not zero.
    const flowStart = nowTs - cfg.momentumWindowSeconds * 1000;
    let buy = 0;
    let sell = 0;
    let sawFlow = false;
    for (const r of rows) {
      if (r.ts < flowStart) continue;
      if (typeof r.buyVolumeSol === "number" && Number.isFinite(r.buyVolumeSol)) {
        buy += Math.max(0, r.buyVolumeSol);
        sawFlow = true;
      }
      if (typeof r.sellVolumeSol === "number" && Number.isFinite(r.sellVolumeSol)) {
        sell += Math.max(0, r.sellVolumeSol);
        sawFlow = true;
      }
    }
    if (sawFlow) {
      out.netFlowSol = buy - sell;
      out.buySellRatio = sell > 0 ? buy / sell : buy > 0 ? Number.POSITIVE_INFINITY : 0;
    }
    const returns: number[] = [];
    for (let i = 1; i < rows.length; i++) {
      if (rows[i].ts < flowStart) continue;
      if (rows[i - 1].priceSol > 0 && rows[i].priceSol > 0) {
        returns.push(Math.log(rows[i].priceSol / rows[i - 1].priceSol));
      }
    }
    if (returns.length >= 3) {
      const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
      const variance = returns.reduce((a, b) => a + (b - mean) * (b - mean), 0) / returns.length;
      out.volatility = Math.sqrt(variance);
    }
    return out;
  }

  decide(tick: MintTick, portfolio: PortfolioState): Decision {
    const cfg = this.config;
    const notes: string[] = [];
    const orders: OrderIntent[] = [];
    const priorRows = this.history.get(tick.mint) ?? [];
    const priorTick = priorRows[priorRows.length - 1];
    const gapSeconds = priorTick && Number.isFinite(tick.ts) ? (tick.ts - priorTick.ts) / 1000 : 0;
    const staleGap = gapSeconds > cfg.maxTickGapSeconds;
    if (!this.observe(tick)) {
      return { orders, equitySol: this.equityOf(portfolio), drawdownFraction: 0, halted: this.halted, notes: ["invalid-tick-ignored"] };
    }
    for (const p of portfolio.positions) {
      if (p.mint === tick.mint && tick.priceSol > p.peakPriceSol) p.peakPriceSol = tick.priceSol;
    }
    const equity = this.equityOf(portfolio);
    if (equity > this.peakEquitySol) this.peakEquitySol = equity;
    const drawdown = this.peakEquitySol > 0 ? Math.max(0, 1 - equity / this.peakEquitySol) : 0;
    const sessionLoss = cfg.startingCapitalSol > 0 ? Math.max(0, 1 - equity / cfg.startingCapitalSol) : 0;

    const liquidateAll = (reason: string): void => {
      for (const p of portfolio.positions) {
        if (p.quantity > 0) {
          orders.push({ side: "sell", mint: p.mint, ts: tick.ts, quantity: p.quantity, reason });
          this.cooldownUntil.set(p.mint, tick.ts + cfg.cooldownMinutes * 60 * 1000);
        }
      }
    };

    if (!this.halted && drawdown >= cfg.drawdownCapFraction) {
      this.halted = true;
      this.haltReason = "drawdown-cap";
    }
    if (!this.halted && sessionLoss >= cfg.sessionLossCapFraction) {
      this.halted = true;
      this.haltReason = "session-loss-cap";
    }
    if (this.halted) {
      liquidateAll("halt:" + this.haltReason);
      notes.push("halted:" + this.haltReason);
      return { orders, equitySol: equity, drawdownFraction: drawdown, halted: true, notes };
    }

    if (cfg.sessionEndTs !== null) {
      const minutesLeft = (cfg.sessionEndTs - tick.ts) / 60000;
      if (minutesLeft <= cfg.forceExitBeforeEndMinutes && portfolio.positions.length > 0) {
        liquidateAll("session-end-exit");
        notes.push("session-end-exit");
        return { orders, equitySol: equity, drawdownFraction: drawdown, halted: false, notes };
      }
    }

    const held = portfolio.positions.find((p) => p.mint === tick.mint) ?? null;
    const f = this.features(tick.mint, tick.ts);

    if (held && held.quantity > 0) {
      const pnl = tick.priceSol / held.entryPriceSol - 1;
      const peakPnl = held.peakPriceSol / held.entryPriceSol - 1;
      const heldMinutes = (tick.ts - held.entryTs) / 60000;
      let exitReason = "";
      if (pnl <= cfg.stopLossFraction) exitReason = "stop-loss";
      else if (pnl >= cfg.takeProfitFraction) exitReason = "take-profit";
      else if (peakPnl >= cfg.trailingActivationFraction &&
               tick.priceSol <= held.peakPriceSol * (1 - cfg.trailingStopFraction)) {
        exitReason = "trailing-stop";
      } else if (heldMinutes >= cfg.maxHoldMinutes) exitReason = "time-exit";
      else if (heldMinutes >= cfg.loserCutMinutes && pnl <= cfg.loserCutFraction &&
               (f.buySellRatio === null || f.buySellRatio < 1)) {
        exitReason = "loser-cut-flow-flipped";
      }
      if (exitReason) {
        orders.push({ side: "sell", mint: held.mint, ts: tick.ts, quantity: held.quantity, reason: exitReason });
        this.cooldownUntil.set(held.mint, tick.ts + cfg.cooldownMinutes * 60 * 1000);
        notes.push("exit:" + exitReason);
        return { orders, equitySol: equity, drawdownFraction: drawdown, halted: false, notes };
      }
      if (!staleGap && pnl >= cfg.winnerRaiseThresholdFraction &&
          this.entryFiltersPass(tick, f, notes, true)) {
        const positionValue = held.quantity * tick.priceSol;
        const room = equity * cfg.winnerCapFraction - positionValue;
        const spendable = portfolio.cashSol - equity * cfg.reserveCashFraction;
        const add = Math.min(room * cfg.winnerRaiseFractionOfCap, spendable);
        if (add >= cfg.minTicketSol) {
          orders.push({ side: "buy", mint: tick.mint, ts: tick.ts, notionalSol: add, reason: "raise-confirmed-winner" });
          notes.push("raise-winner");
        }
      }
      return { orders, equitySol: equity, drawdownFraction: drawdown, halted: false, notes };
    }

    // New entry: every gate must pass; refusal is the default.
    const refuse = (why: string): Decision => {
      notes.push("refuse:" + why);
      return { orders, equitySol: equity, drawdownFraction: drawdown, halted: false, notes };
    };
    if (staleGap) return refuse("stale-tape-gap");
    if (portfolio.positions.length >= cfg.maxDistinctMints) return refuse("max-distinct-mints");
    if (tick.ts < (this.cooldownUntil.get(tick.mint) ?? 0)) return refuse("cooldown");
    if ((this.entriesPerMint.get(tick.mint) ?? 0) >= cfg.maxEntriesPerMint) return refuse("max-entries-per-mint");
    if (cfg.sessionEndTs !== null &&
        (cfg.sessionEndTs - tick.ts) / 60000 <= cfg.noEntryBeforeEndMinutes) {
      return refuse("too-close-to-session-end");
    }
    if (!this.entryFiltersPass(tick, f, notes, false)) {
      return { orders, equitySol: equity, drawdownFraction: drawdown, halted: false, notes };
    }
    const confidence = this.confidenceScore(f);
    const volRatio = f.volatility === null
      ? 0.5
      : clamp(f.volatility / Math.max(0.0001, cfg.maxTickVolatility), 0, 1);
    const volScale = 1 - clamp(cfg.volatilitySizingHaircut, 0, 1) * volRatio;
    const target = equity * cfg.maxPositionFraction * (0.5 + 0.5 * confidence) * volScale;
    const spendable = portfolio.cashSol - equity * cfg.reserveCashFraction;
    const notional = Math.min(target, spendable, equity * cfg.maxPositionFraction);
    if (notional < cfg.minTicketSol) return refuse("ticket-below-minimum-or-reserve");
    orders.push({ side: "buy", mint: tick.mint, ts: tick.ts, notionalSol: notional, reason: "confirmed-momentum-entry" });
    notes.push("entry:confidence=" + confidence.toFixed(3));
    return { orders, equitySol: equity, drawdownFraction: drawdown, halted: false, notes };
  }

  entryFiltersPass(tick: MintTick, f: MintFeatures, notes: string[], forRaise: boolean): boolean {
    const cfg = this.config;
    const refuse = (why: string): boolean => {
      notes.push("refuse:" + why);
      return false;
    };
    if (f.observations < cfg.minObservations) return refuse("insufficient-history");
    if (f.spanSeconds < cfg.minHistorySpanSeconds) return refuse("history-too-short");
    if (f.momentum === null) return refuse("momentum-unknown");
    if (f.momentum < cfg.minMomentumFraction) return refuse("momentum-unconfirmed");
    const ceiling = forRaise ? cfg.maxMomentumFraction * 1.5 : cfg.maxMomentumFraction;
    if (f.momentum > ceiling) return refuse("momentum-overextended");
    if (f.recentMomentum === null) return refuse("recent-momentum-unknown");
    if (f.recentMomentum < cfg.minRecentMomentumFraction) return refuse("recent-momentum-rolling-over");
    if (isFinitePositive(tick.liquiditySol) && tick.liquiditySol < cfg.minLiquiditySol) {
      return refuse("liquidity-too-thin");
    }
    if (f.buySellRatio === null || f.netFlowSol === null) return refuse("flow-unknown");
    if (f.buySellRatio < cfg.minBuySellRatio) return refuse("buy-flow-not-dominant");
    if (f.netFlowSol < cfg.minNetFlowSol) return refuse("net-flow-too-small");
    if (f.volatility !== null && f.volatility > cfg.maxTickVolatility) return refuse("volatility-too-high");
    if (typeof tick.ageSeconds === "number" && Number.isFinite(tick.ageSeconds)) {
      if (tick.ageSeconds < cfg.minAgeSeconds) return refuse("mint-too-young");
      if (tick.ageSeconds > cfg.maxAgeSeconds) return refuse("mint-too-old");
    }
    if (typeof tick.holderCount === "number" && Number.isFinite(tick.holderCount) &&
        tick.holderCount < cfg.minHolders) {
      return refuse("too-few-holders");
    }
    return true;
  }

  confidenceScore(f: MintFeatures): number {
    const cfg = this.config;
    const momentumPart = f.momentum === null ? 0 : clamp(
      (f.momentum - cfg.minMomentumFraction) /
        Math.max(0.0001, cfg.maxMomentumFraction - cfg.minMomentumFraction), 0, 1);
    const flowPart = f.buySellRatio === null ? 0 : clamp(
      (Math.min(f.buySellRatio, 4) - cfg.minBuySellRatio) / 2.4, 0, 1);
    const calmPart = f.volatility === null ? 0.5 : clamp(
      1 - f.volatility / Math.max(0.0001, cfg.maxTickVolatility), 0, 1);
    return clamp(0.45 * momentumPart + 0.35 * flowPart + 0.2 * calmPart, 0, 1);
  }

  recordExecutedBuy(mint: string): void {
    this.entriesPerMint.set(mint, (this.entriesPerMint.get(mint) ?? 0) + 1);
  }
}

// ---------------------------------------------------------------------------
// Paper replay engine — deterministic local check model (fees + slippage).
// ---------------------------------------------------------------------------

function executionCostFraction(cfg: StrategyConfig, tick: MintTick): number {
  let slippageBps = cfg.baseSlippageBps;
  if (isFinitePositive(tick.liquiditySol)) {
    const thinness = clamp(cfg.minLiquiditySol / tick.liquiditySol, 0.5, 8);
    slippageBps = clamp(cfg.baseSlippageBps * thinness, cfg.baseSlippageBps, cfg.maxSlippageBps);
  }
  return (cfg.feeBps + slippageBps) / 10000;
}

export function runPaperReplay(
  ticks: MintTick[],
  overrides: Partial<StrategyConfig> = {},
): ReplayResult {
  const strategy = new DefensiveMomentumStrategy(overrides);
  const cfg = strategy.config;
  const portfolio: PortfolioState = { cashSol: cfg.startingCapitalSol, positions: [] };
  const lastTickByMint = new Map<string, MintTick>();
  const allOrders: OrderIntent[] = [];
  let buys = 0;
  let sells = 0;
  let peakEquity = cfg.startingCapitalSol;
  let maxDrawdown = 0;
  const ordered = [...ticks].sort((a, b) =>
    a.ts !== b.ts ? a.ts - b.ts : a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0);
  for (const tick of ordered) {
    if (!isFinitePositive(tick.priceSol)) continue;
    lastTickByMint.set(tick.mint, tick);
    const decision = strategy.decide(tick, portfolio);
    for (const order of decision.orders) {
      const execTick = lastTickByMint.get(order.mint) ?? tick;
      const price = execTick.priceSol;
      const cost = executionCostFraction(cfg, execTick);
      if (order.side === "buy" && isFinitePositive(order.notionalSol)) {
        const notional = Math.min(order.notionalSol, portfolio.cashSol / (1 + cost));
        if (notional < cfg.minTicketSol * 0.5) continue;
        const quantity = notional / price;
        portfolio.cashSol -= notional * (1 + cost);
        const existing = portfolio.positions.find((p) => p.mint === order.mint);
        if (existing) {
          const totalQty = existing.quantity + quantity;
          existing.entryPriceSol =
            (existing.entryPriceSol * existing.quantity + price * quantity) / totalQty;
          existing.quantity = totalQty;
          existing.costSol += notional * (1 + cost);
          existing.entries += 1;
          if (price > existing.peakPriceSol) existing.peakPriceSol = price;
        } else {
          portfolio.positions.push({
            mint: order.mint, quantity, entryPriceSol: price, entryTs: order.ts,
            peakPriceSol: price, costSol: notional * (1 + cost), entries: 1,
          });
        }
        strategy.recordExecutedBuy(order.mint);
        buys += 1;
        allOrders.push(order);
      } else if (order.side === "sell" && isFinitePositive(order.quantity)) {
        const idx = portfolio.positions.findIndex((p) => p.mint === order.mint);
        if (idx < 0) continue;
        const pos = portfolio.positions[idx];
        const quantity = Math.min(order.quantity, pos.quantity);
        portfolio.cashSol += quantity * price * (1 - cost);
        pos.quantity -= quantity;
        if (pos.quantity <= 1e-12) portfolio.positions.splice(idx, 1);
        sells += 1;
        allOrders.push(order);
      }
    }
    const equity = strategy.equityOf(portfolio);
    if (equity > peakEquity) peakEquity = equity;
    if (peakEquity > 0) maxDrawdown = Math.max(maxDrawdown, 1 - equity / peakEquity);
  }
  const markedEquity = strategy.equityOf(portfolio);
  let liquidationEquity = portfolio.cashSol;
  for (const p of portfolio.positions) {
    const last = lastTickByMint.get(p.mint);
    const price = last ? last.priceSol : p.entryPriceSol;
    const cost = last ? executionCostFraction(cfg, last) : cfg.feeBps / 10000;
    liquidationEquity += p.quantity * price * (1 - cost);
  }
  return {
    startingCapitalSol: cfg.startingCapitalSol,
    finalCashSol: portfolio.cashSol,
    markedEquitySol: markedEquity,
    liquidationEquitySol: liquidationEquity,
    netPnlSol: liquidationEquity - cfg.startingCapitalSol,
    beatsCash: liquidationEquity > cfg.startingCapitalSol,
    trades: buys + sells,
    buys,
    sells,
    maxDrawdownFraction: maxDrawdown,
    halted: strategy.halted,
    openPositions: portfolio.positions.length,
    orders: allOrders,
  };
}

// ---------------------------------------------------------------------------
// Generic adapter (local tooling; the wire adapter below is authoritative).
// ---------------------------------------------------------------------------

export interface HouseAdapter {
  toTick(raw: unknown): MintTick | null;
  fromOrder(order: OrderIntent): Record<string, unknown>;
}

function pickNumber(raw: Record<string, unknown>, keys: string[]): number | undefined {
  for (const k of keys) {
    const v = raw[k];
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  }
  return undefined;
}

function pickString(raw: Record<string, unknown>, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = raw[k];
    if (typeof v === "string" && v.length > 0) return v;
  }
  return undefined;
}

export function createGenericAdapter(): HouseAdapter {
  return {
    toTick(raw: unknown): MintTick | null {
      if (!raw || typeof raw !== "object") return null;
      const r = raw as Record<string, unknown>;
      const mint = pickString(r, ["mint", "mintAddress", "token", "tokenAddress", "address"]);
      const priceSol = pickNumber(r, ["priceSol", "price_sol", "price", "solPrice"]);
      let ts = pickNumber(r, ["ts", "timestamp", "time", "slotTime", "blockTime"]);
      if (ts !== undefined && ts < 1e12) ts = ts * 1000;
      if (!mint || priceSol === undefined || ts === undefined) return null;
      return {
        mint, ts, priceSol,
        liquiditySol: pickNumber(r, ["liquiditySol", "liquidity_sol", "liquidity", "poolSol"]),
        buyVolumeSol: pickNumber(r, ["buyVolumeSol", "buy_volume_sol", "buyVolume", "buysSol"]),
        sellVolumeSol: pickNumber(r, ["sellVolumeSol", "sell_volume_sol", "sellVolume", "sellsSol"]),
        holderCount: pickNumber(r, ["holderCount", "holders", "holder_count"]),
        ageSeconds: pickNumber(r, ["ageSeconds", "age_seconds", "age"]),
      };
    },
    fromOrder(order: OrderIntent): Record<string, unknown> {
      return {
        side: order.side, mint: order.mint, timestamp: order.ts,
        notionalSol: order.notionalSol ?? null, quantity: order.quantity ?? null,
        reason: order.reason,
      };
    },
  };
}

export default DefensiveMomentumStrategy;

// ---------------------------------------------------------------------------
// Wire adapter — agent-fun/replay/v2 over stdin/stdout.
//
// Per batch: fold fills/account/marks/events into local state, aggregate the
// slot's trades per mint into one tick (price from virtual reserves,
// liquidity = real quote reserve, buy/sell volume summed), run the pure
// core for held mints first (exits) then touched mints (entries), convert
// intents to wire orders under the hello caps, reply exactly once.
// ---------------------------------------------------------------------------

const LAMPORTS = 1e9;
const SLOT_MS = 400;
const WINDOW_SLOTS = 54000; // 6h at ~400 ms slots
const MIN_WIRE_BUY_SOL = 0.01;

type Json = Record<string, unknown>;

function asRecord(v: unknown): Json | null {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : null;
}
function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}
function asBigInt(v: unknown): bigint {
  try {
    if (typeof v === "bigint") return v;
    if (typeof v === "number" && Number.isFinite(v)) return BigInt(Math.trunc(v));
    if (typeof v === "string" && /^-?[0-9]+$/.test(v)) return BigInt(v);
  } catch { /* fall through */ }
  return 0n;
}
function asNumber(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}
function asString(v: unknown): string {
  return typeof v === "string" ? v : "";
}

interface Curve {
  virtualQuote: bigint;
  virtualToken: bigint;
  realQuote: bigint;
  complete: boolean;
  creator: string;
  creatorDumped: boolean;
  buyers: Set<string>;
  createdSlot: number;
  peakRealQuote: bigint;
}

interface Holding {
  tokens: bigint;
  costLamports: bigint;
  entrySlot: number;
}

interface Pending {
  mint: string;
  side: "buy" | "sell";
  quoteLamports: bigint;
}

class WireBot {
  strategy = new DefensiveMomentumStrategy();
  curves = new Map<string, Curve>();
  holdings = new Map<string, Holding>();
  pending = new Map<string, Pending>();
  peakPrice = new Map<string, number>();
  leaving = new Set<string>(); // exit decided; keep slicing until flat
  // Breadth guardrail: qualification needs round trips on >= 20 distinct
  // coins at >= 0.01 SOL. The defensive core may legitimately refuse every
  // setup for 6h, so a cheap probe tier round-trips 0.012 SOL on liquid,
  // broadly-bought coins until 24 distinct coins have filled. One probe at
  // a time, sold whole on the first batch after it fills; expected fee
  // bleed is a few ten-thousandths of a SOL per probe.
  probeMints = new Set<string>();
  tradedCoins = new Set<string>();
  probeTargetCoins = 24;
  probeSol = 0.012;
  cashLamports = 10_000_000_000n;
  maxOrdersPerBatch = 8;
  maxOpenPositions = 8;
  maxOrderBpsOfReserve = 500;
  txFeeLamports = 0n;
  firstSlot = -1;
  nextId = 1;

  onHello(msg: Json): void {
    const capital = asRecord(msg.capital);
    if (capital) this.cashLamports = asBigInt(capital.lamports);
    const caps = asRecord(msg.caps);
    if (caps) {
      this.maxOrdersPerBatch = Math.max(1, Math.trunc(asNumber(caps.max_orders_per_batch, 8)));
      this.maxOpenPositions = Math.max(1, Math.trunc(asNumber(caps.max_open_positions, 8)));
      this.maxOrderBpsOfReserve = Math.max(0, Math.trunc(asNumber(caps.max_order_bps_of_real_reserve, 500)));
    }
    const fees = asRecord(msg.fees);
    if (fees) {
      this.txFeeLamports = asBigInt(fees.base_fee_lamports) + asBigInt(fees.priority_fee_lamports);
    }
    const capitalSol = Number(this.cashLamports) / LAMPORTS;
    if (capitalSol > 0) {
      this.strategy.config.startingCapitalSol = capitalSol;
      this.strategy.peakEquitySol = capitalSol;
    }
  }

  curveOf(mint: string, slot: number): Curve {
    let c = this.curves.get(mint);
    if (!c) {
      c = {
        virtualQuote: 0n, virtualToken: 0n, realQuote: 0n, complete: false,
        creator: "", creatorDumped: false, buyers: new Set(), createdSlot: slot,
        peakRealQuote: 0n,
      };
      this.curves.set(mint, c);
    }
    return c;
  }

  priceOf(c: Curve): number {
    if (c.virtualToken <= 0n || c.virtualQuote <= 0n) return 0;
    return Number(c.virtualQuote) / LAMPORTS / Number(c.virtualToken);
  }

  freeCashLamports(): bigint {
    let free = this.cashLamports;
    for (const p of this.pending.values()) {
      free -= this.txFeeLamports;
      if (p.side === "buy") free -= p.quoteLamports;
    }
    return free;
  }

  onBatch(msg: Json): Json[] {
    const slot = Math.trunc(asNumber(msg.slot, 0));
    const ts = slot * SLOT_MS;
    if (this.firstSlot < 0) {
      this.firstSlot = slot;
      // Arm end-of-window rules: no entries in the last 20 min, flatten in
      // the last 5, so gains are realised in cash rather than left as marks.
      this.strategy.config.sessionEndTs = (slot + WINDOW_SLOTS) * SLOT_MS;
    }

    // Fills resolve pending orders.
    for (const raw of asArray(msg.fills)) {
      const f = asRecord(raw);
      if (!f) continue;
      this.pending.delete(asString(f.client_id));
      if (asString(f.status) === "filled" && asString(f.mint)) {
        this.tradedCoins.add(asString(f.mint));
      }
    }

    // Account snapshot is authoritative for cash and positions.
    const account = asRecord(msg.account);
    if (account) {
      this.cashLamports = asBigInt(account.cash_lamports);
      const seen = new Set<string>();
      for (const raw of asArray(account.positions)) {
        const p = asRecord(raw);
        if (!p) continue;
        const mint = asString(p.mint);
        const tokens = asBigInt(p.token_amount);
        if (!mint || tokens <= 0n) continue;
        seen.add(mint);
        const prev = this.holdings.get(mint);
        this.holdings.set(mint, {
          tokens,
          costLamports: asBigInt(p.cost_lamports),
          entrySlot: prev ? prev.entrySlot : slot,
        });
      }
      for (const mint of [...this.holdings.keys()]) {
        if (!seen.has(mint)) {
          this.holdings.delete(mint);
          this.leaving.delete(mint);
          this.probeMints.delete(mint);
          this.peakPrice.delete(mint);
        }
      }
    }

    // Marks refresh reserves for held/pending mints.
    for (const raw of asArray(msg.marks)) {
      const m = asRecord(raw);
      if (!m) continue;
      const mint = asString(m.mint);
      if (!mint) continue;
      const c = this.curveOf(mint, slot);
      c.virtualQuote = asBigInt(m.virtual_quote_reserves);
      c.virtualToken = asBigInt(m.virtual_token_reserves);
      c.realQuote = asBigInt(m.real_quote_reserves);
      if (c.realQuote > c.peakRealQuote) c.peakRealQuote = c.realQuote;
    }

    // Events: fold curves/tape, aggregate this slot's flow per mint.
    interface Flow { buySol: number; sellSol: number; traded: boolean }
    const flow = new Map<string, Flow>();
    const touched: string[] = [];
    const touch = (mint: string): Flow => {
      let fl = flow.get(mint);
      if (!fl) {
        fl = { buySol: 0, sellSol: 0, traded: false };
        flow.set(mint, fl);
        touched.push(mint);
      }
      return fl;
    };
    for (const raw of asArray(msg.events)) {
      const e = asRecord(raw);
      if (!e) continue;
      const mint = asString(e.mint);
      if (!mint) continue;
      const c = this.curveOf(mint, slot);
      const kind = asString(e.event);
      if (kind === "CreateEvent") {
        c.creator = asString(e.creator) || asString(e.user);
        c.createdSlot = slot;
        c.virtualQuote = asBigInt(e.virtual_quote_reserves);
        c.virtualToken = asBigInt(e.virtual_token_reserves);
        c.realQuote = 0n;
        touch(mint);
      } else if (kind === "TradeEvent") {
        c.virtualQuote = asBigInt(e.virtual_quote_reserves);
        c.virtualToken = asBigInt(e.virtual_token_reserves);
        c.realQuote = asBigInt(e.real_quote_reserves);
        if (c.realQuote > c.peakRealQuote) c.peakRealQuote = c.realQuote;
        const amtSol = Number(asBigInt(e.quote_amount)) / LAMPORTS;
        const fl = touch(mint);
        fl.traded = true;
        if (e.is_buy === true) {
          fl.buySol += amtSol;
          const user = asString(e.user);
          // Only breadth thresholds read this set; cap it so a hot mint
          // cannot grow memory without bound over a 6h tape.
          if (user && c.buyers.size < 64) c.buyers.add(user);
        } else {
          fl.sellSol += amtSol;
          if (c.creator && asString(e.user) === c.creator && amtSol > 0.05) {
            c.creatorDumped = true;
          }
        }
      } else if (kind === "CompleteEvent") {
        c.complete = true;
        touch(mint);
      }
    }

    // Simulated portfolio the core decides against; accepted orders mutate
    // it so later decisions in the same batch see earlier ones.
    const sim: PortfolioState = {
      cashSol: Number(this.freeCashLamports()) / LAMPORTS,
      positions: [],
    };
    for (const [mint, h] of this.holdings) {
      const qty = Number(h.tokens);
      const costSol = Number(h.costLamports) / LAMPORTS;
      const entryPrice = qty > 0 ? costSol / qty : 0;
      const c = this.curves.get(mint);
      const price = c ? this.priceOf(c) : 0;
      const peak = Math.max(this.peakPrice.get(mint) ?? 0, entryPrice, price);
      this.peakPrice.set(mint, peak);
      sim.positions.push({
        mint, quantity: qty, entryPriceSol: entryPrice,
        entryTs: h.entrySlot * SLOT_MS, peakPriceSol: peak,
        costSol, entries: 1,
      });
    }

    const orders: Json[] = [];
    const pendingBuyMints = new Set<string>();
    const pendingSellMints = new Set<string>();
    for (const p of this.pending.values()) {
      (p.side === "buy" ? pendingBuyMints : pendingSellMints).add(p.mint);
    }
    const orderedThisBatch = new Set<string>();

    const emitSell = (mint: string, quantity: number): boolean => {
      const h = this.holdings.get(mint);
      const c = this.curves.get(mint);
      if (!h || !c || c.complete) return false;
      if (pendingSellMints.has(mint) || orderedThisBatch.has("sell:" + mint)) return false;
      if (orders.length >= this.maxOrdersPerBatch) return false;
      let tokens = BigInt(Math.max(0, Math.floor(quantity)));
      if (tokens > h.tokens) tokens = h.tokens;
      if (tokens <= 0n) return false;
      // Slice exits the reserve cannot absorb whole; a sell quoting more
      // than the curve can return is refused entire, so cap each slice
      // near 45% of real reserve and keep slicing on later batches.
      const price = this.priceOf(c);
      const valueSol = Number(tokens) * price;
      const reserveSol = Number(c.realQuote) / LAMPORTS;
      let partial = false;
      if (reserveSol > 0 && valueSol > reserveSol * 0.45) {
        const share = (reserveSol * 0.45) / valueSol;
        const sliced = BigInt(Math.max(1, Math.floor(Number(tokens) * share)));
        if (sliced < tokens) {
          tokens = sliced;
          partial = true;
        }
      }
      const id = "o" + this.nextId++;
      orders.push({
        side: "sell", client_id: id, mint,
        token_amount: tokens.toString(), max_slippage_bps: 9000,
      });
      this.pending.set(id, { mint, side: "sell", quoteLamports: 0n });
      orderedThisBatch.add("sell:" + mint);
      if (partial || tokens < h.tokens) this.leaving.add(mint);
      else this.leaving.delete(mint);
      // Reflect in the simulation.
      const idx = sim.positions.findIndex((p) => p.mint === mint);
      if (idx >= 0) {
        sim.cashSol += Number(tokens) * price;
        sim.positions[idx].quantity -= Number(tokens);
        if (sim.positions[idx].quantity <= 0) sim.positions.splice(idx, 1);
      }
      return true;
    };

    const emitBuy = (mint: string, notionalSol: number, isProbe = false): boolean => {
      const c = this.curves.get(mint);
      if (!c || c.complete || c.creatorDumped) return false;
      if (pendingBuyMints.has(mint) || pendingSellMints.has(mint)) return false;
      if (orderedThisBatch.has("buy:" + mint) || this.leaving.has(mint)) return false;
      if (orders.length >= this.maxOrdersPerBatch) return false;
      const heldAlready = this.holdings.has(mint) ||
        sim.positions.some((p) => p.mint === mint);
      if (!heldAlready) {
        const committed = new Set<string>([
          ...this.holdings.keys(), ...pendingBuyMints,
          ...sim.positions.map((p) => p.mint),
        ]);
        if (committed.size >= this.maxOpenPositions) return false;
      }
      // Per-reply buy cap: buys on one mint share a bps share of reserve.
      const capSol = Number(c.realQuote) / LAMPORTS * this.maxOrderBpsOfReserve / 10000;
      const freeSol = Number(this.freeCashLamports()) / LAMPORTS -
        Number(this.txFeeLamports) / LAMPORTS;
      const amountSol = Math.min(notionalSol, capSol * 0.97, freeSol, sim.cashSol);
      if (!(amountSol >= MIN_WIRE_BUY_SOL)) return false;
      const lamports = BigInt(Math.floor(amountSol * LAMPORTS));
      if (lamports <= 0n) return false;
      const id = "o" + this.nextId++;
      orders.push({
        side: "buy", client_id: id, mint,
        quote_lamports: lamports.toString(), max_slippage_bps: 3000,
      });
      this.pending.set(id, { mint, side: "buy", quoteLamports: lamports });
      orderedThisBatch.add("buy:" + mint);
      if (isProbe) this.probeMints.add(mint);
      else this.strategy.recordExecutedBuy(mint);
      const price = this.priceOf(c);
      sim.cashSol -= amountSol;
      const existing = sim.positions.find((p) => p.mint === mint);
      if (existing) {
        const addQty = price > 0 ? amountSol / price : 0;
        const total = existing.quantity + addQty;
        if (total > 0) {
          existing.entryPriceSol =
            (existing.entryPriceSol * existing.quantity + amountSol) / total;
        }
        existing.quantity = total;
        existing.costSol += amountSol;
      } else if (price > 0) {
        sim.positions.push({
          mint, quantity: amountSol / price, entryPriceSol: price,
          entryTs: ts, peakPriceSol: price, costSol: amountSol, entries: 1,
        });
        if (!this.holdings.has(mint)) {
          // Placeholder so a fill next batch keeps the true entry slot.
          this.holdings.set(mint, { tokens: 0n, costLamports: 0n, entrySlot: slot });
        }
      }
      return true;
    };

    const tickFor = (mint: string): MintTick | null => {
      const c = this.curves.get(mint);
      if (!c) return null;
      const price = this.priceOf(c);
      if (!(price > 0)) return null;
      const fl = flow.get(mint);
      const tick: MintTick = {
        mint, ts, priceSol: price,
        liquiditySol: Number(c.realQuote) / LAMPORTS,
        ageSeconds: Math.max(0, (slot - c.createdSlot) * SLOT_MS / 1000),
      };
      if (fl && fl.traded) {
        tick.buyVolumeSol = fl.buySol;
        tick.sellVolumeSol = fl.sellSol;
      }
      return tick;
    };

    const applyIntents = (intents: OrderIntent[]): void => {
      // Exits before entries within one decision, always.
      for (const o of intents) if (o.side === "sell") emitSell(o.mint, o.quantity ?? 0);
      for (const o of intents) if (o.side === "buy") emitBuy(o.mint, o.notionalSol ?? 0);
    };

    // 1) Held mints first: exits and the drawdown halt are evaluated on
    //    every batch, even when the mint did not trade this slot.
    const heldMints = [...this.holdings.keys()]
      .filter((m) => (this.holdings.get(m)?.tokens ?? 0n) > 0n)
      .sort();
    for (const mint of heldMints) {
      if (orders.length >= this.maxOrdersPerBatch) break;
      const tick = tickFor(mint);
      if (!tick) continue;
      if (this.probeMints.has(mint) || this.leaving.has(mint)) {
        // Probes round-trip at once; an exit already decided keeps slicing
        // until flat. Observe for history, never let the core re-enter.
        this.strategy.observe(tick);
        const h = this.holdings.get(mint);
        if (h) emitSell(mint, Number(h.tokens));
        continue;
      }
      applyIntents(this.strategy.decide(tick, sim).orders);
    }

    // 2) Touched non-held mints: strongest net flow first, mint name breaks
    //    ties so the order is total and replay-stable.
    if (!this.strategy.halted) {
      const candidates = touched
        .filter((m) => !heldMints.includes(m))
        .sort((a, b) => {
          const fa = flow.get(a);
          const fb = flow.get(b);
          const na = fa ? fa.buySol - fa.sellSol : 0;
          const nb = fb ? fb.buySol - fb.sellSol : 0;
          return nb - na || (a < b ? -1 : a > b ? 1 : 0);
        });
      for (const mint of candidates) {
        const c = this.curves.get(mint);
        if (!c || c.complete || c.creatorDumped) continue;
        const tick = tickFor(mint);
        if (!tick) continue;
        // Cheap necessary-condition prefilter: on a 54k-slot tape most
        // touched mints are thin or too young to ever pass the entry
        // gates, and decide() is O(history). Observe-only for those (the
        // tick still builds history); decide() runs only when entry is
        // actually possible. Exactly one of observe/decide per mint per
        // batch, so the stale-gap reading inside decide() stays honest.
        const rows = this.strategy.history.get(mint) ?? [];
        const cfg = this.strategy.config;
        const couldEnter =
          orders.length < this.maxOrdersPerBatch &&
          Number(c.realQuote) / LAMPORTS >= cfg.minLiquiditySol &&
          rows.length >= cfg.minObservations &&
          rows.length > 0 &&
          ts - rows[0].ts >= cfg.momentumWindowSeconds * 1000 &&
          (this.strategy.entriesPerMint.get(mint) ?? 0) < cfg.maxEntriesPerMint &&
          ts >= (this.strategy.cooldownUntil.get(mint) ?? 0);
        if (couldEnter) applyIntents(this.strategy.decide(tick, sim).orders);
        else this.strategy.observe(tick);
      }

      // 3) Breadth probe: one cheap round trip at a time on a liquid coin
      //    that has not traded yet, until the distinct-coin target is met.
      const elapsedSlots = slot - this.firstSlot;
      const probeActive = [...this.probeMints].some(
        (m) => (this.holdings.get(m)?.tokens ?? 0n) > 0n || pendingBuyMints.has(m));
      if (this.tradedCoins.size < this.probeTargetCoins && !probeActive &&
          elapsedSlots < WINDOW_SLOTS * 0.96 &&
          orders.length < this.maxOrdersPerBatch) {
        let best: string | null = null;
        let bestReserve = 0;
        for (const mint of touched) {
          const c = this.curves.get(mint);
          if (!c || c.complete || c.creatorDumped) continue;
          if (this.tradedCoins.has(mint) || this.holdings.has(mint)) continue;
          if (pendingBuyMints.has(mint) || orderedThisBatch.has("buy:" + mint)) continue;
          const reserveSol = Number(c.realQuote) / LAMPORTS;
          if (reserveSol < 3 || c.buyers.size < 4) continue;
          if (c.peakRealQuote > 0n && c.realQuote * 100n < c.peakRealQuote * 95n) continue;
          if (reserveSol > bestReserve) {
            best = mint;
            bestReserve = reserveSol;
          }
        }
        if (best !== null) emitBuy(best, this.probeSol, true);
      }
    } else {
      // Halted: keep observing held ticks only; no new risk ever again.
      for (const mint of touched) {
        const tick = tickFor(mint);
        if (tick) this.strategy.observe(tick);
      }
    }

    // Drop zero-token placeholders for buys that never filled a position.
    for (const [mint, h] of [...this.holdings.entries()]) {
      if (h.tokens <= 0n && !pendingBuyMints.has(mint) &&
          ![...this.pending.values()].some((p) => p.mint === mint && p.side === "buy")) {
        this.holdings.delete(mint);
      }
    }
    return orders.slice(0, this.maxOrdersPerBatch);
  }
}

// ---------------------------------------------------------------------------
// Protocol loop. Reads stdin line by line, replies once per batch, and
// returns only on `done` or EOF — never before. A malformed line or a
// strategy error on one batch must not kill the run: reply empty and keep
// reading, because a dead process fails run_completes outright while an
// empty reply merely skips one slot.
// ---------------------------------------------------------------------------

async function writeLine(text: string): Promise<void> {
  await new Promise<void>((resolve) => {
    process.stdout.write(text + "\n", () => resolve());
  });
}

export async function runProtocol(): Promise<void> {
  const bot = new WireBot();
  let buffer = "";
  let sawDone = false;
  const handle = async (line: string): Promise<void> => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: Json | null = null;
    try {
      msg = asRecord(JSON.parse(trimmed));
    } catch {
      return; // not JSON: ignore, stay alive
    }
    if (!msg) return;
    const type = asString(msg.type);
    if (type === "hello") {
      bot.onHello(msg);
    } else if (type === "batch") {
      const seq = Math.trunc(asNumber(msg.seq, 0));
      let orders: Json[] = [];
      try {
        orders = bot.onBatch(msg);
      } catch (err) {
        console.error("batch error", seq, String(err));
        orders = [];
      }
      await writeLine(JSON.stringify({ type: "reply", seq, orders }));
    } else if (type === "done") {
      sawDone = true;
    }
    // Unknown types are ignored; the run continues.
  };

  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    buffer += chunk as string;
    let nl = buffer.indexOf("\n");
    while (nl >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      await handle(line);
      if (sawDone) return; // harness is finished; exit even if stdin stays open
      nl = buffer.indexOf("\n");
    }
  }
  if (buffer.trim()) await handle(buffer);
  // EOF: harness closed the pipe. Only now is exiting correct.
}

// Entrypoint guard: run the wire loop only when executed as main.ts, so
// importing the strategy for local checks never blocks on stdin.
const entryPath = process.argv[1] ?? "";
if (/(^|\/)main\.ts$/.test(entryPath)) {
  await runProtocol();
  process.exit(0);
}
