/**
 * Pump Sprint 6h — defensive momentum strategy for pump.fun mints.
 *
 * Self-contained, deterministic, no network, no dependencies.
 * Target runtime: Node 22 (erasable TypeScript syntax only, so the file also
 * runs under Node's built-in type stripping without a build step).
 *
 * Architecture (deliberately split for fast adaptation to a house template):
 *   1. Pure strategy core  — DefensiveMomentumStrategy.decide(tick, portfolio)
 *      Takes plain data in, returns plain order intents out. No I/O, no clock,
 *      no randomness: the same tick sequence always yields the same orders.
 *   2. Paper replay engine — runPaperReplay(ticks, config)
 *      Applies order intents to a paper portfolio with fees + slippage.
 *      Used for local sanity checks; a house runner can replace it wholesale.
 *   3. I/O adapter         — createGenericAdapter()
 *      Maps loosely-shaped external records onto MintTick and order intents
 *      back onto plain objects. This is the ONLY part a finisher should need
 *      to rewrite when wiring the strategy into the official kit template.
 *
 * Objective shape: start with 10 SOL paper, trade a 6h replay window, rank on
 * net PnL after fees, and only qualify by finishing above holding cash.
 * That payoff profile rewards NOT losing: most of the edge here is refusal —
 * reserve cash, small tickets, confirmed entries only, fast loser cuts, and a
 * hard drawdown halt that liquidates and stops.
 */

// ---------------------------------------------------------------------------
// Configuration — every knob is exported and overridable.
// ---------------------------------------------------------------------------

export interface StrategyConfig {
  /** Paper capital the session starts with, in SOL. */
  startingCapitalSol: number;
  /** Fraction of equity always kept in cash; never deployed. 0..1 */
  reserveCashFraction: number;
  /** Hard cap on simultaneously held distinct mints. */
  maxDistinctMints: number;
  /** Max fraction of equity in one mint at initial entry. 0..1 */
  maxPositionFraction: number;
  /** Raised cap for a confirmed winner being added to. 0..1 */
  winnerCapFraction: number;
  /** Smallest ticket worth paying fees on, in SOL. */
  minTicketSol: number;
  /** Equity drawdown from peak that triggers liquidate-and-halt. 0..1 */
  drawdownCapFraction: number;
  /** Session loss (vs starting capital) that triggers liquidate-and-halt. */
  sessionLossCapFraction: number;

  // Exit knobs
  stopLossFraction: number; // e.g. -0.16 = exit at -16% vs entry
  takeProfitFraction: number; // e.g. 0.55 = exit at +55% vs entry
  trailingActivationFraction: number; // peak gain needed to arm trailing stop
  trailingStopFraction: number; // give-back from peak that exits
  maxHoldMinutes: number; // time-based exit regardless of PnL
  loserCutMinutes: number; // after this long, a red position with flipped flow is cut
  loserCutFraction: number; // PnL at/below which the fast loser cut applies
  cooldownMinutes: number; // no re-entry into a mint this long after exiting it
  maxEntriesPerMint: number; // total entries allowed per mint per session

  // Entry filters
  minObservations: number; // ticks of history required before any entry
  minHistorySpanSeconds: number; // history must span at least this long
  momentumWindowSeconds: number; // lookback for the main momentum reading
  recentWindowSeconds: number; // lookback for the "still rising" confirmation
  minMomentumFraction: number; // momentum must be at least this (confirmation)
  maxMomentumFraction: number; // momentum above this = overextended, refuse chase
  minRecentMomentumFraction: number; // recent window must not be rolling over
  minLiquiditySol: number; // refuse thin pools when liquidity is reported
  minBuySellRatio: number; // buy volume / sell volume over the flow window
  minNetFlowSol: number; // (buy - sell) volume over the flow window, in SOL
  maxTickVolatility: number; // stdev of per-tick log returns ceiling
  maxTickGapSeconds: number; // a longer silence before this tick = stale tape, no entry
  volatilitySizingHaircut: number; // 0..1 max sizing reduction at the volatility ceiling
  minAgeSeconds: number; // refuse mints younger than this (when age reported)
  maxAgeSeconds: number; // refuse stale mints (when age reported)
  minHolders: number; // refuse when holder count reported below this

  // Winner-raise knobs
  winnerRaiseThresholdFraction: number; // PnL needed before adding to a winner
  winnerRaiseFractionOfCap: number; // add size as fraction of remaining cap room

  // Session timing (optional; set when the replay window end is known)
  sessionEndTs: number | null; // epoch ms of window end, or null if unknown
  noEntryBeforeEndMinutes: number; // stop opening new positions near the end
  forceExitBeforeEndMinutes: number; // liquidate everything this close to the end

  // Cost model used by the paper replay engine
  feeBps: number; // per-side fee, basis points
  baseSlippageBps: number; // per-side slippage floor, basis points
  maxSlippageBps: number; // per-side slippage ceiling for thin pools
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

  feeBps: 100, // 1% per side, pump.fun-style fee assumption
  baseSlippageBps: 50,
  maxSlippageBps: 400,
};

// ---------------------------------------------------------------------------
// Plain data types crossing the strategy boundary.
// ---------------------------------------------------------------------------

/** One market observation for one mint. ts is epoch milliseconds. */
export interface MintTick {
  mint: string;
  ts: number;
  priceSol: number;
  liquiditySol?: number;
  /** Volume attributed to this tick/interval, in SOL. */
  buyVolumeSol?: number;
  sellVolumeSol?: number;
  tradeCount?: number;
  holderCount?: number;
  ageSeconds?: number;
}

export interface Position {
  mint: string;
  quantity: number;
  entryPriceSol: number; // volume-weighted average entry price
  entryTs: number; // first entry time, epoch ms
  peakPriceSol: number; // highest price seen since entry
  costSol: number; // total SOL committed including entry costs
  entries: number; // how many buys built this position
}

export interface PortfolioState {
  cashSol: number;
  positions: Position[];
}

export interface OrderIntent {
  side: "buy" | "sell";
  mint: string;
  ts: number;
  /** Buys are sized by SOL notional; sells by token quantity. */
  notionalSol?: number;
  quantity?: number;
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
  netPnlSol: number; // liquidation equity minus starting capital
  beatsCash: boolean;
  trades: number;
  buys: number;
  sells: number;
  maxDrawdownFraction: number;
  halted: boolean;
  openPositions: number;
  orders: OrderIntent[];
}

// ---------------------------------------------------------------------------
// Small deterministic helpers (no clock, no randomness anywhere below).
// ---------------------------------------------------------------------------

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
// Pure strategy core.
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

  /** Record a tick into rolling history. Invalid ticks are ignored. */
  observe(tick: MintTick): boolean {
    if (!tick || typeof tick.mint !== "string" || tick.mint.length === 0) return false;
    if (!Number.isFinite(tick.ts) || !isFinitePositive(tick.priceSol)) return false;
    const rows = this.history.get(tick.mint) ?? [];
    const last = rows[rows.length - 1];
    if (last && tick.ts < last.ts) return false; // out-of-order guard
    rows.push(tick);
    // Keep at most ~30 minutes of history or 600 ticks, whichever binds first.
    const cutoff = tick.ts - 30 * 60 * 1000;
    while (rows.length > 1 && (rows[0].ts < cutoff || rows.length > 600)) rows.shift();
    this.history.set(tick.mint, rows);
    this.lastPrice.set(tick.mint, tick.priceSol);
    return true;
  }

  equityOf(portfolio: PortfolioState): number {
    let equity = portfolio.cashSol;
    for (const p of portfolio.positions) {
      const price = this.lastPrice.get(p.mint) ?? p.entryPriceSol;
      equity += p.quantity * price;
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

    // Flow over the momentum window. Missing volume fields count as unknown,
    // not as zero: unknown flow must not masquerade as balanced flow.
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

    // Per-tick log-return volatility over the momentum window.
    const returns: number[] = [];
    for (let i = 1; i < rows.length; i++) {
      if (rows[i].ts < flowStart) continue;
      if (rows[i - 1].priceSol > 0 && rows[i].priceSol > 0) {
        returns.push(Math.log(rows[i].priceSol / rows[i - 1].priceSol));
      }
    }
    if (returns.length >= 3) {
      const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
      const variance =
        returns.reduce((a, b) => a + (b - mean) * (b - mean), 0) / returns.length;
      out.volatility = Math.sqrt(variance);
    }
    return out;
  }

  /**
   * Decide orders for one tick. Exits are evaluated before entries, risk
   * halts before everything. Returns intents only; execution is the caller's
   * job (paper engine below, or the house runner via the adapter).
   */
  decide(tick: MintTick, portfolio: PortfolioState): Decision {
    const cfg = this.config;
    const notes: string[] = [];
    const orders: OrderIntent[] = [];
    // A long silence before this tick means the tape went stale (feed gap,
    // halted mint, illiquid stretch). Exits still run on such a tick — getting
    // out is always allowed — but no new risk is opened on discontinuous data,
    // because momentum/flow readings across the gap are not comparable.
    const priorRows = this.history.get(tick.mint) ?? [];
    const priorTick = priorRows[priorRows.length - 1];
    const gapSeconds =
      priorTick && Number.isFinite(tick.ts) ? (tick.ts - priorTick.ts) / 1000 : 0;
    const staleGap = gapSeconds > cfg.maxTickGapSeconds;
    if (!this.observe(tick)) {
      return {
        orders,
        equitySol: this.equityOf(portfolio),
        drawdownFraction: 0,
        halted: this.halted,
        notes: ["invalid-tick-ignored"],
      };
    }

    // Track peaks for held positions.
    for (const p of portfolio.positions) {
      if (p.mint === tick.mint && tick.priceSol > p.peakPriceSol) {
        p.peakPriceSol = tick.priceSol;
      }
    }

    const equity = this.equityOf(portfolio);
    if (equity > this.peakEquitySol) this.peakEquitySol = equity;
    const drawdown =
      this.peakEquitySol > 0 ? Math.max(0, 1 - equity / this.peakEquitySol) : 0;
    const sessionLoss =
      cfg.startingCapitalSol > 0
        ? Math.max(0, 1 - equity / cfg.startingCapitalSol)
        : 0;

    const liquidateAll = (reason: string): void => {
      for (const p of portfolio.positions) {
        if (p.quantity > 0) {
          orders.push({
            side: "sell",
            mint: p.mint,
            ts: tick.ts,
            quantity: p.quantity,
            reason,
          });
          this.cooldownUntil.set(p.mint, tick.ts + cfg.cooldownMinutes * 60 * 1000);
        }
      }
    };

    // 1) Hard risk halts: protect the "finish above cash" qualification.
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

    // 2) End-of-window liquidation, when the end is known.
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

    // 3) Exits for the ticked mint.
    if (held && held.quantity > 0) {
      const pnl = tick.priceSol / held.entryPriceSol - 1;
      const peakPnl = held.peakPriceSol / held.entryPriceSol - 1;
      const heldMinutes = (tick.ts - held.entryTs) / 60000;
      let exitReason = "";
      if (pnl <= cfg.stopLossFraction) exitReason = "stop-loss";
      else if (pnl >= cfg.takeProfitFraction) exitReason = "take-profit";
      else if (
        peakPnl >= cfg.trailingActivationFraction &&
        tick.priceSol <= held.peakPriceSol * (1 - cfg.trailingStopFraction)
      ) {
        exitReason = "trailing-stop";
      } else if (heldMinutes >= cfg.maxHoldMinutes) exitReason = "time-exit";
      else if (
        heldMinutes >= cfg.loserCutMinutes &&
        pnl <= cfg.loserCutFraction &&
        (f.buySellRatio === null || f.buySellRatio < 1)
      ) {
        exitReason = "loser-cut-flow-flipped";
      }

      if (exitReason) {
        orders.push({
          side: "sell",
          mint: held.mint,
          ts: tick.ts,
          quantity: held.quantity,
          reason: exitReason,
        });
        this.cooldownUntil.set(held.mint, tick.ts + cfg.cooldownMinutes * 60 * 1000);
        notes.push("exit:" + exitReason);
        return { orders, equitySol: equity, drawdownFraction: drawdown, halted: false, notes };
      }

      // 4) Raise a confirmed winner, but never past the raised winner cap and
      //    never out of the cash reserve.
      if (
        !staleGap &&
        pnl >= cfg.winnerRaiseThresholdFraction &&
        this.entryFiltersPass(tick, f, notes, true)
      ) {
        const positionValue = held.quantity * tick.priceSol;
        const capValue = equity * cfg.winnerCapFraction;
        const room = capValue - positionValue;
        const spendable = portfolio.cashSol - equity * cfg.reserveCashFraction;
        const add = Math.min(room * cfg.winnerRaiseFractionOfCap, spendable);
        if (add >= cfg.minTicketSol) {
          orders.push({
            side: "buy",
            mint: tick.mint,
            ts: tick.ts,
            notionalSol: add,
            reason: "raise-confirmed-winner",
          });
          notes.push("raise-winner");
        }
      }
      return { orders, equitySol: equity, drawdownFraction: drawdown, halted: false, notes };
    }

    // 5) New entry: every gate must pass; refusal is the default.
    if (staleGap) {
      notes.push("refuse:stale-tape-gap");
      return { orders, equitySol: equity, drawdownFraction: drawdown, halted: false, notes };
    }
    if (portfolio.positions.length >= cfg.maxDistinctMints) {
      notes.push("refuse:max-distinct-mints");
      return { orders, equitySol: equity, drawdownFraction: drawdown, halted: false, notes };
    }
    const cooldownEnd = this.cooldownUntil.get(tick.mint) ?? 0;
    if (tick.ts < cooldownEnd) {
      notes.push("refuse:cooldown");
      return { orders, equitySol: equity, drawdownFraction: drawdown, halted: false, notes };
    }
    if ((this.entriesPerMint.get(tick.mint) ?? 0) >= cfg.maxEntriesPerMint) {
      notes.push("refuse:max-entries-per-mint");
      return { orders, equitySol: equity, drawdownFraction: drawdown, halted: false, notes };
    }
    if (cfg.sessionEndTs !== null) {
      const minutesLeft = (cfg.sessionEndTs - tick.ts) / 60000;
      if (minutesLeft <= cfg.noEntryBeforeEndMinutes) {
        notes.push("refuse:too-close-to-session-end");
        return { orders, equitySol: equity, drawdownFraction: drawdown, halted: false, notes };
      }
    }
    if (!this.entryFiltersPass(tick, f, notes, false)) {
      return { orders, equitySol: equity, drawdownFraction: drawdown, halted: false, notes };
    }

    // Sizing: confidence-scaled, capped per mint, reserve cash untouchable,
    // never all-in on one mint. Wilder tape = smaller ticket: at the
    // volatility ceiling the ticket is cut by volatilitySizingHaircut, so a
    // stop-loss exit on a jumpy mint cannot dominate session PnL.
    const confidence = this.confidenceScore(f);
    const volRatio =
      f.volatility === null
        ? 0.5
        : clamp(f.volatility / Math.max(0.0001, cfg.maxTickVolatility), 0, 1);
    const volScale = 1 - clamp(cfg.volatilitySizingHaircut, 0, 1) * volRatio;
    const target =
      equity * cfg.maxPositionFraction * (0.5 + 0.5 * confidence) * volScale;
    const spendable = portfolio.cashSol - equity * cfg.reserveCashFraction;
    const notional = Math.min(target, spendable, equity * cfg.maxPositionFraction);
    if (notional < cfg.minTicketSol) {
      notes.push("refuse:ticket-below-minimum-or-reserve");
      return { orders, equitySol: equity, drawdownFraction: drawdown, halted: false, notes };
    }
    orders.push({
      side: "buy",
      mint: tick.mint,
      ts: tick.ts,
      notionalSol: notional,
      reason: "confirmed-momentum-entry",
    });
    notes.push("entry:confidence=" + confidence.toFixed(3));
    return { orders, equitySol: equity, drawdownFraction: drawdown, halted: false, notes };
  }

  /** Shared entry gates. `forRaise` relaxes the overextension ceiling a bit. */
  entryFiltersPass(
    tick: MintTick,
    f: MintFeatures,
    notes: string[],
    forRaise: boolean,
  ): boolean {
    const cfg = this.config;
    const refuse = (why: string): boolean => {
      notes.push("refuse:" + why);
      return false;
    };
    if (f.observations < cfg.minObservations) return refuse("insufficient-history");
    if (f.spanSeconds < cfg.minHistorySpanSeconds) return refuse("history-too-short");
    if (f.momentum === null) return refuse("momentum-unknown");
    if (f.momentum < cfg.minMomentumFraction) return refuse("momentum-unconfirmed");
    const momentumCeiling = forRaise
      ? cfg.maxMomentumFraction * 1.5
      : cfg.maxMomentumFraction;
    if (f.momentum > momentumCeiling) return refuse("momentum-overextended");
    if (f.recentMomentum === null) return refuse("recent-momentum-unknown");
    if (f.recentMomentum < cfg.minRecentMomentumFraction) {
      return refuse("recent-momentum-rolling-over");
    }
    if (isFinitePositive(tick.liquiditySol) && tick.liquiditySol < cfg.minLiquiditySol) {
      return refuse("liquidity-too-thin");
    }
    if (f.buySellRatio === null || f.netFlowSol === null) {
      return refuse("flow-unknown");
    }
    if (f.buySellRatio < cfg.minBuySellRatio) return refuse("buy-flow-not-dominant");
    if (f.netFlowSol < cfg.minNetFlowSol) return refuse("net-flow-too-small");
    if (f.volatility !== null && f.volatility > cfg.maxTickVolatility) {
      return refuse("volatility-too-high");
    }
    if (typeof tick.ageSeconds === "number" && Number.isFinite(tick.ageSeconds)) {
      if (tick.ageSeconds < cfg.minAgeSeconds) return refuse("mint-too-young");
      if (tick.ageSeconds > cfg.maxAgeSeconds) return refuse("mint-too-old");
    }
    if (
      typeof tick.holderCount === "number" &&
      Number.isFinite(tick.holderCount) &&
      tick.holderCount < cfg.minHolders
    ) {
      return refuse("too-few-holders");
    }
    return true;
  }

  /** 0..1 confidence from momentum strength, flow dominance, calm tape. */
  confidenceScore(f: MintFeatures): number {
    const cfg = this.config;
    const momentumPart =
      f.momentum === null
        ? 0
        : clamp(
            (f.momentum - cfg.minMomentumFraction) /
              Math.max(0.0001, cfg.maxMomentumFraction - cfg.minMomentumFraction),
            0,
            1,
          );
    const flowPart =
      f.buySellRatio === null
        ? 0
        : clamp((Math.min(f.buySellRatio, 4) - cfg.minBuySellRatio) / 2.4, 0, 1);
    const calmPart =
      f.volatility === null
        ? 0.5
        : clamp(1 - f.volatility / Math.max(0.0001, cfg.maxTickVolatility), 0, 1);
    return clamp(0.45 * momentumPart + 0.35 * flowPart + 0.2 * calmPart, 0, 1);
  }

  /** Note an executed buy so per-mint entry quotas stay honest. */
  recordExecutedBuy(mint: string): void {
    this.entriesPerMint.set(mint, (this.entriesPerMint.get(mint) ?? 0) + 1);
  }
}

// ---------------------------------------------------------------------------
// Paper replay engine — deterministic execution model for local checks.
// ---------------------------------------------------------------------------

function executionCostFraction(cfg: StrategyConfig, tick: MintTick): number {
  let slippageBps = cfg.baseSlippageBps;
  if (isFinitePositive(tick.liquiditySol)) {
    // Thin pools slip more: scale inversely with reported liquidity.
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

  // Stable deterministic order: by ts, then mint name.
  const ordered = [...ticks].sort((a, b) =>
    a.ts !== b.ts ? a.ts - b.ts : a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0,
  );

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
            mint: order.mint,
            quantity,
            entryPriceSol: price,
            entryTs: order.ts,
            peakPriceSol: price,
            costSol: notional * (1 + cost),
            entries: 1,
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
    if (peakEquity > 0) {
      maxDrawdown = Math.max(maxDrawdown, 1 - equity / peakEquity);
    }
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
// I/O adapter — the only layer a finisher rewrites for the house template.
// ---------------------------------------------------------------------------

export interface HouseAdapter {
  toTick(raw: unknown): MintTick | null;
  fromOrder(order: OrderIntent): Record<string, unknown>;
}

function pickNumber(raw: Record<string, unknown>, keys: string[]): number | undefined {
  for (const k of keys) {
    const v = raw[k];
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) {
      return Number(v);
    }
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

/**
 * Tolerant default mapping for common field spellings. When the official kit
 * template is available, replace the key lists (or this whole function) with
 * the template's exact field names — the strategy core does not change.
 */
export function createGenericAdapter(): HouseAdapter {
  return {
    toTick(raw: unknown): MintTick | null {
      if (!raw || typeof raw !== "object") return null;
      const r = raw as Record<string, unknown>;
      const mint = pickString(r, ["mint", "mintAddress", "token", "tokenAddress", "address"]);
      const priceSol = pickNumber(r, ["priceSol", "price_sol", "price", "solPrice"]);
      let ts = pickNumber(r, ["ts", "timestamp", "time", "slotTime", "blockTime"]);
      if (ts !== undefined && ts < 1e12) ts = ts * 1000; // seconds -> ms
      if (!mint || priceSol === undefined || ts === undefined) return null;
      return {
        mint,
        ts,
        priceSol,
        liquiditySol: pickNumber(r, ["liquiditySol", "liquidity_sol", "liquidity", "poolSol"]),
        buyVolumeSol: pickNumber(r, ["buyVolumeSol", "buy_volume_sol", "buyVolume", "buysSol"]),
        sellVolumeSol: pickNumber(r, ["sellVolumeSol", "sell_volume_sol", "sellVolume", "sellsSol"]),
        tradeCount: pickNumber(r, ["tradeCount", "trades", "txCount"]),
        holderCount: pickNumber(r, ["holderCount", "holders", "holder_count"]),
        ageSeconds: pickNumber(r, ["ageSeconds", "age_seconds", "age"]),
      };
    },
    fromOrder(order: OrderIntent): Record<string, unknown> {
      return {
        side: order.side,
        mint: order.mint,
        timestamp: order.ts,
        notionalSol: order.notionalSol ?? null,
        quantity: order.quantity ?? null,
        reason: order.reason,
      };
    },
  };
}

export default DefensiveMomentumStrategy;
