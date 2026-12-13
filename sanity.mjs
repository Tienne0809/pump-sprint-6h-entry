// Local synthetic sanity test. No dependencies, no network.
// Run: node --experimental-strip-types sanity.mjs   (Node 22)
//      node sanity.mjs                              (Node 23+)
import assert from "node:assert/strict";
import {
  DEFAULT_CONFIG,
  createGenericAdapter,
  runPaperReplay,
} from "./main.ts";

const T0 = Date.parse("2026-12-14T08:30:00Z");

// Deterministic LCG so the synthetic tape is identical on every run.
function lcg(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function tick(mint, i, priceSol, buy, sell, extra = {}) {
  return {
    mint,
    ts: T0 + i * 30_000,
    priceSol,
    liquiditySol: 80,
    buyVolumeSol: buy,
    sellVolumeSol: sell,
    holderCount: 200,
    ageSeconds: 600 + i * 30,
    ...extra,
  };
}

// 1) Empty series: no crash, no trades, exactly cash.
{
  const r = runPaperReplay([]);
  assert.equal(r.trades, 0);
  assert.equal(r.netPnlSol, 0);
  assert.equal(r.liquidationEquitySol, DEFAULT_CONFIG.startingCapitalSol);
  console.log("empty: ok", JSON.stringify({ trades: r.trades, pnl: r.netPnlSol }));
}

// 2) Flat series with balanced flow: refusal is the default, stays in cash.
{
  const ticks = [];
  for (let i = 0; i < 240; i++) ticks.push(tick("FLAT", i, 0.001, 0.3, 0.3));
  const r = runPaperReplay(ticks);
  assert.equal(r.trades, 0, "flat tape must not trade");
  assert.equal(r.netPnlSol, 0);
  console.log("flat: ok", JSON.stringify({ trades: r.trades, pnl: r.netPnlSol }));
}

// 3) Confirmed rise then rollover: must enter, then exit (trailing/take/time),
//    ticket never above the per-mint cap, reserve never deployed.
{
  const ticks = [];
  let price = 0.001;
  for (let i = 0; i < 60; i++) {
    price *= 1.012;
    ticks.push(tick("RISE", i, price, 0.6, 0.2));
  }
  for (let i = 60; i < 90; i++) {
    price *= 0.985;
    ticks.push(tick("RISE", i, price, 0.15, 0.5));
  }
  const r = runPaperReplay(ticks);
  assert.ok(r.buys >= 1, "confirmed momentum should produce an entry");
  assert.ok(r.sells >= 1, "rollover should produce an exit");
  assert.ok(Number.isFinite(r.netPnlSol));
  const cap = DEFAULT_CONFIG.startingCapitalSol * DEFAULT_CONFIG.winnerCapFraction;
  for (const o of r.orders) {
    if (o.side === "buy") assert.ok(o.notionalSol <= cap + 1e-9, "buy above cap");
  }
  console.log(
    "rise-rollover: ok",
    JSON.stringify({
      buys: r.buys,
      sells: r.sells,
      pnlSol: Number(r.netPnlSol.toFixed(4)),
      beatsCash: r.beatsCash,
      reasons: r.orders.map((o) => o.reason),
    }),
  );
}

// 4) Violent chop across several mints: no crash, finite result, bounded loss.
{
  const rnd = lcg(123456789);
  const ticks = [];
  const prices = { A: 0.002, B: 0.0005, C: 0.01, D: 0.001, E: 0.003 };
  for (let i = 0; i < 720; i++) {
    for (const mint of Object.keys(prices)) {
      const shock = (rnd() - 0.52) * 0.5; // +-25% ticks, slight down drift
      prices[mint] = Math.max(1e-9, prices[mint] * (1 + shock));
      ticks.push(
        tick(mint, i, prices[mint], rnd() * 1.2, rnd() * 1.2, {
          liquiditySol: 10 + rnd() * 120,
        }),
      );
    }
  }
  // Junk rows must be ignored, not crash the replay.
  ticks.push({ mint: "A", ts: T0, priceSol: Number.NaN });
  ticks.push({ mint: "", ts: T0, priceSol: 1 });
  ticks.push({ mint: "B", ts: Number.NaN, priceSol: 1 });

  const r1 = runPaperReplay(ticks);
  const r2 = runPaperReplay(ticks);
  assert.ok(Number.isFinite(r1.liquidationEquitySol));
  assert.ok(r1.liquidationEquitySol > 0, "equity must stay positive");
  assert.ok(
    r1.maxDrawdownFraction <= 0.35,
    "drawdown guard should bound damage, got " + r1.maxDrawdownFraction,
  );
  // 5) Determinism: identical input, byte-identical summary.
  const summary = (r) =>
    JSON.stringify({
      pnl: r.netPnlSol,
      buys: r.buys,
      sells: r.sells,
      halted: r.halted,
      orders: r.orders,
    });
  assert.equal(summary(r1), summary(r2), "replay must be deterministic");
  console.log(
    "volatile-chop: ok",
    JSON.stringify({
      buys: r1.buys,
      sells: r1.sells,
      pnlSol: Number(r1.netPnlSol.toFixed(4)),
      maxDrawdown: Number(r1.maxDrawdownFraction.toFixed(4)),
      halted: r1.halted,
    }),
  );
  console.log("determinism: ok");
}

// 6) Entry then hard crash: stop-loss/loser-cut must bound the damage to a
//    small fraction of the 10 SOL start, never a wipeout.
{
  const ticks = [];
  let price = 0.001;
  for (let i = 0; i < 30; i++) {
    price *= 1.012;
    ticks.push(tick("CRASH", i, price, 0.6, 0.2));
  }
  for (let i = 30; i < 70; i++) {
    price *= 0.93; // -7% per tick, relentless
    ticks.push(tick("CRASH", i, price, 0.05, 0.9));
  }
  const r = runPaperReplay(ticks);
  assert.ok(r.buys >= 1, "should have entered during the rise");
  assert.ok(r.sells >= 1, "crash should force an exit");
  assert.ok(r.netPnlSol > -1.0, "loss must stay bounded, got " + r.netPnlSol);
  assert.equal(r.openPositions, 0);
  console.log(
    "crash-after-entry: ok",
    JSON.stringify({
      buys: r.buys,
      sells: r.sells,
      pnlSol: Number(r.netPnlSol.toFixed(4)),
      reasons: r.orders.map((o) => o.reason),
    }),
  );
}

// 7) Adapter: tolerant field mapping, seconds->ms, junk rejected.
{
  const adapter = createGenericAdapter();
  const t = adapter.toTick({
    mintAddress: "MINTX",
    price: "0.0015",
    timestamp: 1797000000,
    liquidity: 50,
    buyVolume: 1,
    sellVolume: 0.4,
    holders: 90,
  });
  assert.equal(t.mint, "MINTX");
  assert.equal(t.ts, 1797000000000);
  assert.equal(t.priceSol, 0.0015);
  assert.equal(adapter.toTick(null), null);
  assert.equal(adapter.toTick({ mint: "X" }), null);
  const o = adapter.fromOrder({
    side: "buy",
    mint: "MINTX",
    ts: 1,
    notionalSol: 1,
    reason: "test",
  });
  assert.equal(o.side, "buy");
  console.log("adapter: ok");
}

console.log("ALL SANITY CHECKS PASSED");
