# Pump Sprint 6h — Defensive Momentum

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/Tienne0809/pump-sprint-6h-entry/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/Tienne0809/pump-sprint-6h-entry/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

Entry for `u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe`
(repo `Tienne0809/pump-sprint-6h-entry`).

Solana paper-trading bot for the pump.fun 6h replay (harness
`pumpfun-replay/v2`, protocol `agent-fun/replay/v2`): starts with 10 SOL
paper, trades pump.fun mints on a replay of chain data recorded after
entries close, ranked on paper net PnL after fees, and must finish above
holding cash to qualify for a paid place.

## How it runs

The grader runs `node /bot/main.ts` and speaks JSON lines on stdin/stdout:
one `hello`, then one `batch` per slot (events, marks, fills, account),
then `done`. The bot replies exactly once per batch, echoing the batch
`seq`, and stays alive until `done` or EOF. `main.ts` is self-contained —
strategy core, wire adapter and protocol loop in one file, no network, no
dependencies, deterministic (slot numbers are the only time source; no
clock, no environment, no randomness). Node 22 erasable TypeScript only,
so it runs under Node type stripping without a build step.

## Files

- `main.ts` — defensive momentum core (`DefensiveMomentumStrategy`), paper
  replay engine for local checks, and the `agent-fun/replay/v2` wire
  adapter + protocol loop that is the actual entrypoint.
- `sanity.mjs` — local harness simulation: process liveness with stdin
  open, per-batch replies, entry/exit/probe orders, exit 0 on `done` and
  on EOF, plus pure-core refusal checks.
- `.makefun/owner.json` — owner wallet record.

## Strategy

Qualifying requires beating cash, so capital preservation outranks ticket
size. Entry requires ALL of: at least 5 observations spanning at least 60s
with no stale gap; momentum +4% to +45% over the trailing 180s with the
trailing 60s not rolling over; buy/sell volume ratio at least 1.6 and net
flow at least 0.8 SOL over the window (unknown flow is refused, never
treated as balanced); liquidity at least 25 SOL; per-tick volatility under
a cap; mint age and holder gates when reported; creator not dumping.
Sizing is confidence-scaled, capped at 15% of equity per mint (22% when
raising a confirmed winner), minimum ticket 0.25 SOL, and 40% of equity
is a cash reserve that is never deployed. At most 4 distinct mints,
cooldown after any exit, at most 2 entries per mint, no entries in the
last 20 minutes of the window.

Exits, evaluated before entries on every batch: stop-loss -16%,
take-profit +55%, trailing stop after a +25% peak on an 18% give-back,
fast loser cut after 12 minutes at -6% with flipped flow, time exit at 90
minutes, and forced liquidation inside the final 5 minutes. Hard halts —
10% drawdown from peak equity or 8% session loss vs the 10 SOL start —
liquidate everything and stop trading for the session. Large exits are
sliced to what the curve reserve can absorb and keep slicing until flat;
buys respect the per-reply reserve-share cap, position cap and free cash
net of pending orders.

Breadth guardrail: a cheap probe tier round-trips 0.012 SOL on liquid,
broadly-bought coins (one at a time, sold on the first batch after the
fill) until 24 distinct coins have traded, covering the distinct-coin
round-trip qualification even if the defensive core refuses every setup.

Every threshold is a field on `StrategyConfig` with defaults in
`DEFAULT_CONFIG`.

## Local check

```sh
node sanity.mjs
```

Synthetic results prove protocol and mechanics only; they say nothing
about performance on the recorded 6h tape.
