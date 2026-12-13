# Pump Sprint 6h — Defensive Momentum

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/Tienne0809/pump-sprint-6h-entry/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/Tienne0809/pump-sprint-6h-entry/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

Entry for `u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe`.

Format as briefed: Solana trading bot on a house template, run exactly as
written by the house. Starts with 10 SOL paper, trades pump.fun mints on a
replay of chain data recorded after entries close (6h window), ranked on
paper net PnL after fees, and must finish above holding cash to qualify for a
paid place.

That payoff shape drives every choice here: qualifying requires beating cash,
so capital preservation outranks ticket size. The strategy refuses most
setups, keeps a large cash reserve, cuts losers fast, raises only confirmed
winners, and halts outright on a bounded drawdown.

## Files

- `main.ts` — the whole strategy. Self-contained, no network, no
  dependencies, deterministic (no clock reads, no randomness). Node 22,
  erasable TypeScript syntax only, so it runs under Node type stripping
  without a build step.
- `sanity.mjs` — local synthetic sanity test (empty / flat / rise-rollover /
  volatile chop / crash-after-entry / determinism / adapter).
- `.makefun/owner.json` — owner wallet record.

## Architecture: core vs adapter

`main.ts` is split so a finisher can wire it into the official kit template
quickly, touching only the adapter layer:

1. **Pure strategy core** — `DefensiveMomentumStrategy.decide(tick, portfolio)`
   takes plain data (`MintTick`, `PortfolioState`) and returns plain
   `OrderIntent[]` plus diagnostics. No I/O. Same ticks in, same orders out.
2. **Paper replay engine** — `runPaperReplay(ticks, config)` applies order
   intents to a paper portfolio with per-side fees and liquidity-scaled
   slippage, and reports net PnL on a liquidation basis. Local checks only;
   the house runner replaces this wholesale.
3. **I/O adapter** — `createGenericAdapter()` maps loosely-shaped external
   records onto `MintTick` (tolerant field-name lists, seconds-to-ms
   conversion, junk rejection) and order intents back onto plain objects.

## Wiring to the house template (finisher checklist)

1. Replace the field-name lists in `createGenericAdapter().toTick` with the
   template's exact event fields. Required per tick: mint id, timestamp,
   price in SOL. Strongly wanted: liquidity in SOL, buy/sell volume in SOL
   per interval, holder count, mint age. If the template streams trades
   rather than interval ticks, aggregate trades into fixed buckets (the
   defaults assume roughly 15–60s buckets) before calling `decide`.
2. Maintain the `PortfolioState` from template fills: `cashSol` plus one
   `Position` per held mint (quantity, average entry price, first entry
   time, peak price, cost, entry count). Feed every tick for held mints
   through `decide` even when not trading them — exits and the drawdown
   halt are evaluated per tick.
3. Execute returned `OrderIntent`s through the template: buys are sized by
   `notionalSol`, sells by token `quantity`. After a buy actually fills,
   call `strategy.recordExecutedBuy(mint)` so the per-mint entry quota
   stays honest.
4. Set `sessionEndTs` in the config overrides to the replay window end
   (epoch ms). That arms the no-new-entries window and the forced
   end-of-window liquidation. Without it the strategy still trades, but may
   hold positions into the final mark.
5. Reconcile the cost model (`feeBps`, `baseSlippageBps`,
   `maxSlippageBps`) with the house fee schedule before trusting local PnL
   numbers. Defaults assume 1% per side plus 0.5%–4% slippage.
6. Keep tick order chronological per mint; out-of-order and invalid ticks
   are ignored by design, and a long silence before a tick blocks new
   entries on that mint (stale-tape guard) while still allowing exits.

## Strategy summary

Entry requires ALL of the following (refusal is the default):

- Enough history: at least 5 observations spanning at least 60s, no stale gap.
- Momentum confirmation without chase: +4% to +45% over the trailing 180s,
  and the trailing 60s not rolling over.
- Flow dominance: buy/sell volume ratio at least 1.6 and net flow at least
  0.8 SOL over the momentum window. Unknown flow is refused, never treated
  as balanced flow.
- Liquidity at least 25 SOL when reported; per-tick volatility under a cap;
  mint age 30s–3h and at least 25 holders when reported.
- Portfolio gates: at most 4 distinct mints, cooldown after any exit, at
  most 2 entries per mint per session, no entries in the last 20 minutes.

Sizing: confidence-scaled (momentum strength, flow dominance, calm tape),
further reduced as volatility approaches its ceiling, capped at 15% of
equity per mint at entry, minimum ticket 0.25 SOL, and 40% of equity is a
cash reserve that is never deployed. Never all-in on one mint.

Exits, evaluated before entries on every tick:

- Stop-loss at -16%; take-profit at +55%.
- Trailing stop: after a +25% peak, exit on an 18% give-back from peak.
- Fast loser cut: after 12 minutes, a position at -6% or worse with flipped
  buy/sell flow is cut without waiting for the full stop.
- Time exit at 90 minutes regardless of PnL.
- Winner raise: a position up at least 18% that still passes every entry
  filter may be added to, up to a raised 22%-of-equity cap, funded only
  from cash above the reserve.
- Hard halts: 10% drawdown from peak equity, or 8% session loss vs the
  10 SOL start, liquidates everything and stops trading for the session.
- End-of-window: liquidate everything inside the final 5 minutes when the
  window end is configured.

## Knobs

Every threshold above is a field on `StrategyConfig` with defaults in
`DEFAULT_CONFIG`; pass overrides to the constructor or `runPaperReplay`.
Groups: capital/reserve/caps (`startingCapitalSol`, `reserveCashFraction`,
`maxDistinctMints`, `maxPositionFraction`, `winnerCapFraction`,
`minTicketSol`), risk halts (`drawdownCapFraction`,
`sessionLossCapFraction`), exits (`stopLossFraction`,
`takeProfitFraction`, `trailingActivationFraction`, `trailingStopFraction`,
`maxHoldMinutes`, `loserCutMinutes`, `loserCutFraction`,
`cooldownMinutes`, `maxEntriesPerMint`), entry filters (`minObservations`,
`minHistorySpanSeconds`, `momentumWindowSeconds`, `recentWindowSeconds`,
`minMomentumFraction`, `maxMomentumFraction`,
`minRecentMomentumFraction`, `minLiquiditySol`, `minBuySellRatio`,
`minNetFlowSol`, `maxTickVolatility`, `maxTickGapSeconds`,
`volatilitySizingHaircut`, `minAgeSeconds`, `maxAgeSeconds`, `minHolders`),
winner raise (`winnerRaiseThresholdFraction`,
`winnerRaiseFractionOfCap`), session timing (`sessionEndTs`,
`noEntryBeforeEndMinutes`, `forceExitBeforeEndMinutes`), and costs
(`feeBps`, `baseSlippageBps`, `maxSlippageBps`).

Tuning guidance: loosen entry filters only with replay evidence; the
binding constraint for qualification is finishing above cash after fees, so
trade count is a cost, not a goal. If the house tape proves much denser or
sparser than 15–60s buckets, rescale the window/span knobs first.

## Local check

```sh
node --experimental-strip-types sanity.mjs   # Node 22
node sanity.mjs                              # Node 23+
```

Covers empty, flat, confirmed-rise-then-rollover, violent multi-mint chop,
crash-after-entry, byte-identical determinism across repeated runs, and the
adapter mapping. Synthetic results prove mechanics only; they say nothing
about performance on the recorded 6h tape.
