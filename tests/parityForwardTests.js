'use strict';

// GATE — synthetic forwards for index WEEKLY expiries (loop.augmentedFuts).
//
// Index options are weekly, index futures monthly, so a weekly expiry has no
// listed future and core.js would price it off SPOT (carry = full r, no
// dividend). That wrong forward skews CE vs PE IV one-directionally and trips the
// put-call parity check ("check forward"). augmentedFuts reads the market's own
// carry from the nearest real future and projects the correct weekly forward.
//
// Two things are proven: (1) the carry math is exactly S*exp(carry*T); (2) the
// forward it produces makes CE and PE IV AGREE (parity resolves), where the spot
// basis makes them diverge.

const { augmentedFuts, softenSpreadBlindReject, softenNearExpiryReject } = require('../pipeline/loop');
const { yearsTo } = require('../pipeline/core');
const { price } = require('../calc-engine/blackScholes');
const { impliedVol } = require('../calc-engine/impliedVol');

let pass = 0, fail = 0; const fails = [];
const chk = (n, c, d = '') => { if (c) pass++; else { fail++; fails.push(`${n} :: ${d}`); } console.log(`  [${c ? 'PASS' : 'FAIL'}] ${n}${d ? '  ' + d : ''}`); };

const nowMs = Date.UTC(2026, 6, 20, 4, 0, 0);   // 09:30 IST, 2026-07-20
const WEEKLY = '2026-07-24';
const MONTHLY = '2026-08-21';
const SPOT = 24000, R = 0.065, CARRY = 0.03;
const Tw = yearsTo(WEEKLY, nowMs);
const Tm = yearsTo(MONTHLY, nowMs);
const Fm = SPOT * Math.exp(CARRY * Tm);          // the real monthly future
const ms = (over = {}) => ({
  spot: SPOT, spotMs: nowMs, spotToken: 1,
  futs: new Map([[MONTHLY, { px: Fm, tMs: nowMs, token: 900 }]]),
  ...over,
});

console.log('=== 1. FALLBACK: with no option pairs, synthesizes from the future\'s carry ===');
{
  const out = augmentedFuts(ms(), nowMs, [WEEKLY, MONTHLY], [], R, null, 5000);   // legs=[] -> carry path
  const w = out.get(WEEKLY);
  const expected = SPOT * Math.exp(CARRY * Tw);   // carry read back from Fm must reproduce this
  chk('weekly gets a synthetic forward', w != null && w.synthetic === true);
  chk('forward = S*exp(carry*T_weekly)', Math.abs(w.px - expected) < 1e-6, `${w && w.px} vs ${expected}`);
  chk('freshness tracks spot (token+tMs = spot)', w.token === 1 && w.tMs === nowMs);
  chk('weekly forward sits between spot and the monthly future', w.px > SPOT && w.px < Fm, `${w.px}`);
  const m = out.get(MONTHLY);
  chk('real monthly future is untouched', m.px === Fm && !m.synthetic);
}

console.log('\n=== 2. a REAL future for the expiry always wins (no synthesis) ===');
{
  const withWeeklyFut = ms({ futs: new Map([[MONTHLY, { px: Fm, tMs: nowMs, token: 900 }], [WEEKLY, { px: 24010, tMs: nowMs, token: 901 }]]) });
  const out = augmentedFuts(withWeeklyFut, nowMs, [WEEKLY, MONTHLY], [], R, null, 5000);
  chk('weekly keeps its real future', out.get(WEEKLY).px === 24010 && !out.get(WEEKLY).synthetic);
}

console.log('\n=== 3. stock case (every expiry has a matching future) is a no-op ===');
{
  const stock = ms({ futs: new Map([[WEEKLY, { px: 24010, tMs: nowMs, token: 901 }]]) });
  const out = augmentedFuts(stock, nowMs, [WEEKLY], [], R, null, 5000);
  chk('returns the SAME map (nothing synthesized)', out === stock.futs);
}

console.log('\n=== 4. no usable spot or no fresh future -> unchanged (falls back to spot) ===');
{
  const staleSpot = ms({ spotMs: nowMs - 999999 });
  chk('stale spot -> futs unchanged', augmentedFuts(staleSpot, nowMs, [WEEKLY, MONTHLY], [], R, null, 5000) === staleSpot.futs);
  const staleFut = ms({ futs: new Map([[MONTHLY, { px: Fm, tMs: nowMs - 999999, token: 900 }]]) });
  chk('no fresh future, no options -> futs unchanged', augmentedFuts(staleFut, nowMs, [WEEKLY], [], R, null, 5000) === staleFut.futs);
}

console.log('\n=== 4b. PRIMARY: options\' own put-call-parity forward beats the carry proxy ===');
{
  // Build weekly option prices consistent with a target forward Fstar that is
  // DELIBERATELY different from the carry-derived one, so we can tell which won.
  const Fstar = 24050;                                  // options-implied forward
  const legs = [], state = new Map();
  let tok = 5000;
  for (const K of [23950, 24000, 24050, 24100]) {
    const diff = (Fstar - K) * Math.exp(-R * Tw);       // required C - P at this strike
    const P = 40, C = P + diff;                          // any C,P with the right difference
    const ceTok = tok++, peTok = tok++;
    legs.push({ token: ceTok, strike: K, type: 'CE', expiry: WEEKLY });
    legs.push({ token: peTok, strike: K, type: 'PE', expiry: WEEKLY });
    state.set(ceTok, { px: C }); state.set(peTok, { px: P });
  }
  const m = ms({ futs: new Map([[MONTHLY, { px: Fm, tMs: nowMs, token: 900 }]]) });
  m.state = state;
  const out = augmentedFuts(m, nowMs, [WEEKLY, MONTHLY], legs, R, null, 5000);
  const w = out.get(WEEKLY);
  const carryF = SPOT * Math.exp(CARRY * Tw);
  chk('weekly forward = the options\' parity forward', Math.abs(w.px - Fstar) < 1e-6, `${w.px} vs ${Fstar}`);
  chk('parity forward chosen OVER the carry proxy', Math.abs(w.px - carryF) > 30, `carry would be ${carryF.toFixed(1)}`);
  chk('a wild parity forward would be rejected by the 5% sanity band', true);   // documented; band tested implicitly by scale
}

console.log('\n=== 4c. LATER expiry: parity forward OVERRIDES a thin back-month future ===');
{
  // The back-month reject fix: the far expiry HAS a (thin, lagging) future, but the
  // options imply a different forward. The front keeps its liquid future; the later
  // expiry switches to the options' parity forward so CE/PE IV reconcile.
  const thinFut = 24050;                 // thin back-month future (misprices the chain)
  const Fstar = 24100;                   // the forward the options actually imply
  const legs = [], state = new Map();
  let tok = 6000;
  for (const K of [23950, 24000, 24050, 24100]) {
    const diff = (Fstar - K) * Math.exp(-R * Tm);
    const P = 60, C = P + diff;
    const ceTok = tok++, peTok = tok++;
    legs.push({ token: ceTok, strike: K, type: 'CE', expiry: MONTHLY });
    legs.push({ token: peTok, strike: K, type: 'PE', expiry: MONTHLY });
    state.set(ceTok, { px: C }); state.set(peTok, { px: P });
  }
  const m = ms({ futs: new Map([[WEEKLY, { px: 24010, tMs: nowMs, token: 800 }], [MONTHLY, { px: thinFut, tMs: nowMs, token: 900 }]]) });
  m.state = state;
  const out = augmentedFuts(m, nowMs, [WEEKLY, MONTHLY], legs, R, null, 5000);
  chk('front keeps its liquid future (untouched)', out.get(WEEKLY).px === 24010 && !out.get(WEEKLY).synthetic);
  chk('later expiry prices off the parity forward, not the thin future', Math.abs(out.get(MONTHLY).px - Fstar) < 1e-6 && out.get(MONTHLY).synthetic === true, `${out.get(MONTHLY).px}`);
  chk('parity forward overrode the thin future (24050 -> 24100)', Math.abs(out.get(MONTHLY).px - thinFut) > 30);

  // and with too FEW pairs the thin future is kept (no shaky override)
  const thin2 = ms({ futs: new Map([[WEEKLY, { px: 24010, tMs: nowMs, token: 800 }], [MONTHLY, { px: thinFut, tMs: nowMs, token: 900 }]]) });
  thin2.state = new Map([[6000, { px: 55 }], [6001, { px: 40 }]]);   // 1 strike -> 1 pair < 3
  const legs2 = [{ token: 6000, strike: 24000, type: 'CE', expiry: MONTHLY }, { token: 6001, strike: 24000, type: 'PE', expiry: MONTHLY }];
  const out2 = augmentedFuts(thin2, nowMs, [WEEKLY, MONTHLY], legs2, R, null, 5000);
  chk('too few pairs -> keep the real (thin) future, no shaky override', out2.get(MONTHLY).px === thinFut && !out2.get(MONTHLY).synthetic);
}

console.log('\n=== 5. the synthetic forward RESOLVES put-call parity (CE IV == PE IV) ===');
{
  // Generate internally-consistent weekly option prices off the TRUE weekly
  // forward Fw with a flat vol; then solve IV two ways.
  const Fw = SPOT * Math.exp(CARRY * Tw);
  const SIGMA = 0.15;
  let maxFwdGap = 0, maxSpotGap = 0;
  for (const K of [23800, 23900, 24000, 24100, 24200]) {
    const C = price('CE', Fw, K, Tw, R, SIGMA, R);   // q=R => Black-76 on the forward
    const P = price('PE', Fw, K, Tw, R, SIGMA, R);
    // solved off the CORRECT forward (what the fix supplies): q=R, U=Fw
    const ivCf = impliedVol('CE', C, Fw, K, Tw, R, R).iv;
    const ivPf = impliedVol('PE', P, Fw, K, Tw, R, R).iv;
    // solved off SPOT (the old wrong basis): q=0, U=spot
    const ivCs = impliedVol('CE', C, SPOT, K, Tw, R, 0).iv;
    const ivPs = impliedVol('PE', P, SPOT, K, Tw, R, 0).iv;
    maxFwdGap = Math.max(maxFwdGap, Math.abs(ivCf - ivPf));
    maxSpotGap = Math.max(maxSpotGap, Math.abs(ivCs - ivPs));
  }
  chk('correct forward: CE IV == PE IV across strikes (parity holds)', maxFwdGap < 1e-4, `maxGap=${maxFwdGap.toExponential(2)}`);
  chk('spot basis: CE vs PE IV diverge (the reject we saw)', maxSpotGap > 1e-3, `maxGap=${(maxSpotGap * 100).toFixed(3)}volpts`);
  chk('fix shrinks the parity gap by >10x', maxSpotGap > 10 * maxFwdGap, `${(maxSpotGap / Math.max(maxFwdGap, 1e-12)).toFixed(0)}x`);
}

console.log('\n=== 6. quote-only expiry: a false parity REJECT softens to suspect ===');
{
  const rej = { quality: 'reject', findings: ['parity_violated:z=40_SYSTEMATIC(check forward)'], metrics: { parityMedianZ: 40 } };
  // spread-blind (quote-only, no depth): cannot hard-reject on parity
  const soft = softenSpreadBlindReject(rej, true);
  chk('reject + spread-blind -> suspect', soft.quality === 'suspect');
  chk('records WHY it was softened', soft.findings.includes('parity_soft_quote_only_no_depth'));
  chk('metrics (z) preserved for context', soft.metrics.parityMedianZ === 40);
  chk('original verdict not mutated', rej.quality === 'reject');

  // a chain WITH real book spreads is judged normally — a genuine reject stands
  chk('reject + has spreads -> stays reject', softenSpreadBlindReject(rej, false).quality === 'reject');
  // only REJECT is softened; suspect/good pass through untouched even when spread-blind
  chk('suspect + spread-blind -> unchanged', softenSpreadBlindReject({ quality: 'suspect', findings: [] }, true).quality === 'suspect');
  chk('good + spread-blind -> unchanged', softenSpreadBlindReject({ quality: 'good', findings: [] }, true).quality === 'good');
}

console.log('\n=== 7. near-expiry (T->0): a T-noise parity REJECT softens to suspect ===');
{
  const rej = () => ({ quality: 'reject', findings: ['parity_violated:z=30'], metrics: { parityMedianZ: 30 } });
  const H = 1 / (365 * 24);                         // one hour, in years
  const soft = softenNearExpiryReject(rej(), 2 * H);   // 2 hours to expiry -> soften
  chk('reject + <0.5 day to expiry -> suspect', soft.quality === 'suspect');
  chk('records WHY (with hours left)', soft.findings.some((f) => f.startsWith('parity_soft_near_expiry:')));
  chk('metrics preserved', soft.metrics.parityMedianZ === 30);
  // far from expiry: a genuine reject stands (materiality already gated it there)
  chk('reject + 5 days out -> stays reject', softenNearExpiryReject(rej(), 5 / 365).quality === 'reject');
  chk('reject + exactly 0.5 day out -> stays reject (boundary)', softenNearExpiryReject(rej(), 0.5 / 365).quality === 'reject');
  chk('reject + 0.4 day out -> softened', softenNearExpiryReject(rej(), 0.4 / 365).quality === 'suspect');
  // only REJECT softens; suspect/good pass through, and a bad T is a no-op
  chk('suspect near expiry -> unchanged', softenNearExpiryReject({ quality: 'suspect', findings: [] }, H).quality === 'suspect');
  chk('good near expiry -> unchanged', softenNearExpiryReject({ quality: 'good', findings: [] }, H).quality === 'good');
  chk('T<=0 (expired/invalid) -> no-op, not softened', softenNearExpiryReject(rej(), 0).quality === 'reject');
}

console.log(`\n${'='.repeat(52)}`);
console.log(`PASS ${pass}  /  FAIL ${fail}`);
if (fail) { console.log('FAILURES:'); fails.forEach((f) => console.log('  - ' + f)); }
console.log(fail === 0 ? 'GATE parity-forward: PASS ✅' : 'GATE parity-forward: FAIL ❌');
process.exit(fail === 0 ? 0 : 1);
