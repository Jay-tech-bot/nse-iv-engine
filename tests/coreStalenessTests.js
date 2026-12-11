'use strict';

// GATE 12c — the ctx.isFresh injection in computeCycle (Phase 12).
//
// The existing phase4–10 gates already prove the DEFAULT path is unchanged (they
// pass with no policy). This proves the OTHER half: when a policy IS injected, the
// per-leg stale/held decision follows it — which is how live runs get rate-relative
// staleness without the flat --stale-ms. The default is re-checked here too, so the
// equivalence is stated in one place.

const { computeCycle } = require('../pipeline/core');

let pass = 0, fail = 0;
const fails = [];
const chk = (n, c, d = '') => {
  if (c) pass++; else { fail++; fails.push(`${n} :: ${d}`); }
  console.log(`  [${c ? 'PASS' : 'FAIL'}] ${n}${d ? '  ' + d : ''}`);
};

const NOW = Date.parse('2026-07-18T10:00:00+05:30');
const EXP = '2026-08-28';
const LEG = { token: 1001, strike: 100, type: 'CE', expiry: EXP };

// Solve the leg once (fresh), then run a later cycle where the LEG did not tick
// (same seq) but SPOT is fresh — so the leg lands in the held/stale branch, which
// is exactly where isFresh decides.
function scenario(isFresh, quoteAgeMs) {
  const state = new Map([[1001, { px: 5, tMs: NOW, seq: 1, uSpot: 100, spread: 0.2 }]]);
  const solvedState = new Map();
  // cycle 1 — solve
  computeCycle([LEG], state, solvedState, { nowMs: NOW, r: 0.065, spot: 100, spotMs: NOW, spotToken: 1000, futs: new Map(), staleMs: 5000 });
  // cycle 2 — leg unchanged (tMs=NOW, seq 1), spot fresh at the later time
  const later = NOW + quoteAgeMs;
  return computeCycle([LEG], state, solvedState, {
    nowMs: later, r: 0.065, spot: 100, spotMs: later, spotToken: 1000, futs: new Map(), staleMs: 5000,
    ...(isFresh ? { isFresh } : {}),
  });
}

console.log('=== 1. default (no policy) = the historical flat staleMs rule ===');
{
  const held = scenario(null, 3000);    // 3s < 5s -> held
  chk('quote 3s old, no policy -> held (not stale)', held.meta.held === 1 && held.meta.stale === 0, JSON.stringify(held.meta));
  const stale = scenario(null, 10000);  // 10s > 5s -> stale
  chk('quote 10s old, no policy -> stale', stale.meta.stale === 1 && stale.meta.held === 0, JSON.stringify(stale.meta));
}

console.log('\n=== 2. an injected policy overrides the flat rule ===');
{
  // A 10s-old quote is stale by the flat rule; a policy that says "still fresh"
  // must flip it to held (this is what rate-relative staleness does for a slow
  // instrument whose 10s gap is normal).
  const held = scenario(() => true, 10000);
  chk('10s-old quote + always-fresh policy -> held', held.meta.held === 1 && held.meta.stale === 0, JSON.stringify(held.meta));
  // ...and a policy that marks the LEG stale (but keeps spot fresh, so it can
  // still be priced) flips a young quote the other way.
  const stale = scenario((token) => token === 1000, 3000);   // spot fresh, leg stale
  chk('3s-old quote + leg-stale policy -> stale', stale.meta.stale === 1 && stale.meta.held === 0, JSON.stringify(stale.meta));
}

console.log('\n=== 3. the policy receives the instrument token + timestamps ===');
{
  const seen = [];
  scenario((token, now, tMs) => { seen.push({ token, now, tMs }); return true; }, 10000);
  chk('isFresh was called for the leg token', seen.some((s) => s.token === 1001), JSON.stringify(seen));
  const legCall = seen.find((s) => s.token === 1001);
  chk('...with the leg\'s own quote timestamp (tMs = NOW)', legCall && legCall.tMs === NOW, legCall && `${legCall.tMs}`);
  chk('...and the current cycle time', legCall && legCall.now === NOW + 10000, legCall && `${legCall.now}`);
  chk('isFresh was also consulted for the spot token', seen.some((s) => s.token === 1000));
}

console.log('\n=== 4. isFreshFn from feedHealth plugs in and warms up to flat ===');
{
  const { TickRateTracker } = require('../calc-engine/feedHealth');
  const t = new TickRateTracker();
  // never observed the leg -> unknown -> falls back to the flat staleMs (5s)
  const policy = t.isFreshFn(5000);
  const stale = scenario(policy, 10000);   // warming up -> flat rule -> 10s stale
  chk('unwarmed instrument falls back to flat staleMs (10s -> stale)', stale.meta.stale === 1, JSON.stringify(stale.meta));
  const held = scenario(policy, 3000);     // warming up -> flat rule -> 3s held
  chk('...and 3s -> held under the fallback', held.meta.held === 1, JSON.stringify(held.meta));
}

console.log(`\n${'='.repeat(52)}`);
console.log(`PASS ${pass}  /  FAIL ${fail}`);
if (fail) { console.log('FAILURES:'); fails.forEach((f) => console.log('  - ' + f)); }
console.log(fail === 0 ? 'GATE 12c (isFresh injection): PASS ✅' : 'GATE 12c (isFresh injection): FAIL ❌');
process.exit(fail === 0 ? 0 : 1);
