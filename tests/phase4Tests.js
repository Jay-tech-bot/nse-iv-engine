'use strict';

const { price, greeks } = require('../calc-engine/blackScholes');
const { impliedVol } = require('../calc-engine/impliedVol');

let pass = 0, fail = 0;
const fails = [];
function check(name, cond, detail) {
  if (cond) { pass++; }
  else { fail++; fails.push(`${name} :: ${detail}`); }
}
function approx(a, b, tol) { return Math.abs(a - b) <= tol; }

// ---------------------------------------------------------------------------
// 4.1 HAND-VERIFIED TABLE (known S,K,T,r,q,sigma -> known price & Greeks)
// Reference case: Hull, Options Futures & Other Derivatives (the canonical
// S=42,K=40,r=.10,sig=.20,T=.5 example): call ~4.7594, put ~0.8086.
// ---------------------------------------------------------------------------
console.log('=== 4.1 Hand-verified pricing (Hull canonical) ===');
{
  const S = 42, K = 40, r = 0.10, sig = 0.20, T = 0.5, q = 0;
  const c = price('CE', S, K, T, r, sig, q);
  const p = price('PE', S, K, T, r, sig, q);
  console.log(`  call = ${c.toFixed(6)}  (Hull ~4.7594)`);
  console.log(`  put  = ${p.toFixed(6)}  (Hull ~0.8086)`);
  check('Hull call', approx(c, 4.759422, 1e-4), `got ${c}`);
  check('Hull put', approx(p, 0.808599, 1e-4), `got ${p}`);
  // Put-call parity: C - P = S*e^{-qT} - K*e^{-rT}
  const parity = S * Math.exp(-q * T) - K * Math.exp(-r * T);
  check('Put-call parity', approx(c - p, parity, 1e-10), `C-P=${c - p} vs ${parity}`);
}

// ---------------------------------------------------------------------------
// 4.2 IV round-trip: price at known sigma, recover sigma to +/-0.0001.
// Includes the required edges: deep ITM, deep OTM, near-zero T, vol extremes.
// ---------------------------------------------------------------------------
console.log('\n=== 4.2 IV round-trip (target +/-1e-4, incl. edges) ===');
const ivCases = [
  { name: 'ATM equity',        type: 'CE', S: 1290, K: 1290, T: 30 / 365, r: 0.065, q: 0, sig: 0.22 },
  { name: 'ATM put',           type: 'PE', S: 1290, K: 1290, T: 30 / 365, r: 0.065, q: 0, sig: 0.22 },
  { name: 'Hull call',         type: 'CE', S: 42,   K: 40,   T: 0.5,      r: 0.10,  q: 0, sig: 0.20 },
  { name: 'deep ITM call',     type: 'CE', S: 1500, K: 1000, T: 0.25,     r: 0.065, q: 0, sig: 0.47 },
  { name: 'deep OTM call',     type: 'CE', S: 1000, K: 1500, T: 0.25,     r: 0.065, q: 0, sig: 0.18 },
  { name: 'deep ITM put',      type: 'PE', S: 1000, K: 1500, T: 0.25,     r: 0.065, q: 0, sig: 0.53 },
  { name: 'deep OTM put',      type: 'PE', S: 1500, K: 1000, T: 0.25,     r: 0.065, q: 0, sig: 0.16 },
  { name: 'short-T deep OTM',  type: 'CE', S: 1290, K: 1400, T: 3 / 365,  r: 0.065, q: 0, sig: 0.42 },
  { name: 'near-zero T (1d)',  type: 'CE', S: 1305, K: 1300, T: 1 / 365,  r: 0.065, q: 0, sig: 0.20 },
  { name: 'near-zero T (2h)',  type: 'CE', S: 1301, K: 1300, T: 2 / (365 * 24), r: 0.065, q: 0, sig: 0.20 },
  { name: 'very high vol 150%',type: 'CE', S: 1290, K: 1290, T: 30 / 365, r: 0.065, q: 0, sig: 1.50 },
  { name: 'very low vol 3%',   type: 'CE', S: 1290, K: 1300, T: 30 / 365, r: 0.065, q: 0, sig: 0.03 },
  { name: 'dividend stock q=2%',type:'CE', S: 1290, K: 1290, T: 90 / 365, r: 0.065, q: 0.02, sig: 0.25 },
  { name: 'index Black76 (b=0)',type:'CE', S: 24000,K: 24000,T: 7 / 365,  r: 0.065, q: 0.065, sig: 0.12 },
];
let worstIvErr = 0, worstIters = 0;
for (const t of ivCases) {
  const px = price(t.type, t.S, t.K, t.T, t.r, t.sig, t.q);
  const { iv, status, iters } = impliedVol(t.type, px, t.S, t.K, t.T, t.r, t.q);
  const err = Math.abs(iv - t.sig);
  worstIvErr = Math.max(worstIvErr, err);
  worstIters = Math.max(worstIters, iters);
  const ok = status === 'ok' && err <= 1e-4;
  check(`IV ${t.name}`, ok, `status=${status} iv=${iv} target=${t.sig} err=${err} px=${px}`);
  console.log(`  ${t.name.padEnd(20)} px=${px.toExponential(3)} iv=${(iv||NaN).toFixed(6)} err=${err.toExponential(2)} iters=${iters} [${status}]`);
}
console.log(`  worst IV error = ${worstIvErr.toExponential(3)}   worst iters = ${worstIters}`);
check('All IV within 1e-4', worstIvErr <= 1e-4, `worst=${worstIvErr}`);

// ---------------------------------------------------------------------------
// 4.5 FINITE-DIFFERENCE CROSS-CHECK: bump each input, compare to analytic Greek.
// Central differences. Rho bumps r while holding q fixed (matches analytic conv).
// ---------------------------------------------------------------------------
console.log('\n=== 4.5 Finite-difference Greek cross-check ===');
const fdCases = [
  { type: 'CE', S: 1290, K: 1290, T: 30 / 365, r: 0.065, q: 0,    sig: 0.22 },
  { type: 'PE', S: 1290, K: 1290, T: 30 / 365, r: 0.065, q: 0,    sig: 0.22 },
  { type: 'CE', S: 1290, K: 1350, T: 60 / 365, r: 0.065, q: 0.01, sig: 0.28 },
  { type: 'PE', S: 1290, K: 1200, T: 90 / 365, r: 0.065, q: 0,    sig: 0.35 },
  { type: 'CE', S: 24000,K: 24000,T: 7 / 365,  r: 0.065, q: 0.065,sig: 0.12 },
];
let worstGreekRelErr = 0;
for (const t of fdCases) {
  const g = greeks(t.type, t.S, t.K, t.T, t.r, t.sig, t.q);
  const P = (S = t.S, K = t.K, T = t.T, r = t.r, sig = t.sig, q = t.q) =>
    price(t.type, S, K, T, r, sig, q);

  const hS = t.S * 1e-5;
  const fdDelta = (P(t.S + hS) - P(t.S - hS)) / (2 * hS);
  const fdGamma = (P(t.S + hS) - 2 * P() + P(t.S - hS)) / (hS * hS);
  const hV = 1e-5;
  const fdVega = (P(t.S, t.K, t.T, t.r, t.sig + hV) - P(t.S, t.K, t.T, t.r, t.sig - hV)) / (2 * hV);
  const hT = 1e-6;
  const fdTheta = -(P(t.S, t.K, t.T + hT) - P(t.S, t.K, t.T - hT)) / (2 * hT);
  const hR = 1e-6;
  // Rho: hold q fixed -> b = r - q moves with r, so bump only r.
  const fdRho = (P(t.S, t.K, t.T, t.r + hR) - P(t.S, t.K, t.T, t.r - hR)) / (2 * hR);

  const rel = (fd, an) => Math.abs(an) > 1e-8 ? Math.abs(fd - an) / Math.abs(an) : Math.abs(fd - an);
  const errs = {
    delta: rel(fdDelta, g.delta),
    gamma: rel(fdGamma, g.gamma),
    vega: rel(fdVega, g.vega),
    theta: rel(fdTheta, g.theta),
    rho: rel(fdRho, g.rho),
  };
  for (const [k, v] of Object.entries(errs)) {
    worstGreekRelErr = Math.max(worstGreekRelErr, v);
    check(`FD ${k} ${t.type} K=${t.K}`, v < 1e-5, `relerr=${v.toExponential(3)}`);
  }
  console.log(`  ${t.type} S=${t.S} K=${t.K}  ` +
    Object.entries(errs).map(([k, v]) => `${k}:${v.toExponential(1)}`).join('  '));
}
console.log(`  worst Greek rel-err vs FD = ${worstGreekRelErr.toExponential(3)}`);
check('All Greeks match FD < 1e-5', worstGreekRelErr < 1e-5, `worst=${worstGreekRelErr}`);

// ---------------------------------------------------------------------------
// 4.6 TIMING at realistic scale. Phase 3 subscribes the full chain (~203 legs),
// so time ~200 IV solves + Greek sets, not 2. Must fit well inside 1s.
// ---------------------------------------------------------------------------
console.log('\n=== 4.6 Timing at N=203 legs (full chain) ===');
{
  const N = 203;
  const spot = 1290;
  const legs = [];
  for (let i = 0; i < N; i++) {
    const strike = 1000 + i * 5;
    const type = i % 2 === 0 ? 'CE' : 'PE';
    const px = price(type, spot, strike, 30 / 365, 0.065, 0.20 + (i % 10) * 0.01, 0);
    legs.push({ type, strike, px: Math.max(px, 0.05) });
  }
  // Warm up.
  for (const l of legs) impliedVol(l.type, l.px, spot, l.strike, 30 / 365, 0.065, 0);

  const cycles = 50;
  const t0 = process.hrtime.bigint();
  for (let c = 0; c < cycles; c++) {
    for (const l of legs) {
      const s = impliedVol(l.type, l.px, spot, l.strike, 30 / 365, 0.065, 0);
      if (s.status === 'ok') greeks(l.type, spot, l.strike, 30 / 365, 0.065, s.iv, 0);
    }
  }
  const t1 = process.hrtime.bigint();
  const msPerCycle = Number(t1 - t0) / 1e6 / cycles;
  console.log(`  ${N} legs, full IV+Greeks: ${msPerCycle.toFixed(3)} ms / cycle`);
  console.log(`  budget = 1000 ms/cycle -> headroom ${(1000 / msPerCycle).toFixed(0)}x`);
  check('Cycle < 1000ms at N=203', msPerCycle < 1000, `${msPerCycle}ms`);
  check('Cycle < 50ms (comfortable)', msPerCycle < 50, `${msPerCycle}ms`);
}

// ---------------------------------------------------------------------------
// Edge behavior: price at/below intrinsic must be FLAGGED, not silently solved.
// ---------------------------------------------------------------------------
console.log('\n=== Edge: below-intrinsic / degenerate handling ===');
{
  const S = 1500, K = 1000, T = 0.25, r = 0.065, q = 0;
  const intrinsic = Math.max(S * Math.exp((r - q) * T) - K, 0) * Math.exp(-r * T);
  const below = impliedVol('CE', intrinsic * 0.9, S, K, T, r, q);
  check('below-intrinsic flagged', below.status !== 'ok', `status=${below.status}`);
  const zeroT = impliedVol('CE', 5, 1305, 1300, 0, r, q);
  check('T<=0 flagged', zeroT.status !== 'ok', `status=${zeroT.status}`);
  console.log(`  below-intrinsic -> ${below.status};  T=0 -> ${zeroT.status}`);
}

// ---------------------------------------------------------------------------
console.log(`\n===================  GATE 4  ===================`);
console.log(`PASS ${pass}  /  FAIL ${fail}`);
if (fail) { console.log('FAILURES:'); fails.forEach(f => console.log('  - ' + f)); }
console.log(fail === 0 ? 'GATE 4: PASS ✅' : 'GATE 4: FAIL ❌');
process.exit(fail === 0 ? 0 : 1);
