'use strict';

// GATE: the validator must catch every bug we actually hit on 2026-07-13.
// Run after ANY change to calc-engine/validate.js.
//
// NOTE ON UNITS: ivErrorBar returns VOL POINTS directly (0.0714 = +/-0.0714 vol pts).
// The first version of this test printed err*100 and asserted with a tolerance so wide
// that a factor-of-100 error passed. Assertions below are tight enough that they cannot.

const { validateLeg, validateChain, ivErrorBar, parityForward } = require('../calc-engine/validate');
const { price, greeks } = require('../calc-engine/blackScholes');
const { impliedVol } = require('../calc-engine/impliedVol');

let pass = 0, fail = 0;
const fails = [];
const chk = (n, c, d = '') => {
  if (c) pass++; else { fail++; fails.push(`${n} :: ${d}`); }
  console.log(`  [${c ? 'PASS' : 'FAIL'}] ${n}${d ? '  ' + d : ''}`);
};

console.log('=== 1. IV ERROR BAR (vol points) — must match the LIVE measurement ===');
const atm = ivErrorBar(0.15, 1.05);   // RELIANCE 1300 PE, measured live: spread Rs0.15, vega 1.05/pt
console.log(`  ATM      spread Rs0.15  vega 1.05/pt  ->  ${atm.toFixed(4)} vol pts   (measured live: 0.071)`);
chk('ATM error bar == 0.0714 vol pts', Math.abs(atm - 0.0714) < 0.001, `got ${atm.toFixed(4)}`);
chk('  (this tolerance would CATCH a x100 units bug)', Math.abs(atm - 7.14) > 1);

const tick = ivErrorBar(0.05, 1.05);
console.log(`  1-tick   spread Rs0.05  vega 1.05/pt  ->  ${tick.toFixed(4)} vol pts   <- the FLOOR`);
chk('one-tick floor == 0.0238 vol pts', Math.abs(tick - 0.0238) < 0.001, `got ${tick.toFixed(4)}`);

const wing = ivErrorBar(8.15, 0.28);  // p90 chain spread, wing vega
console.log(`  wing     spread Rs8.15  vega 0.28/pt  ->  ${wing.toFixed(2)} vol pts    <- UNUSABLE`);
chk('wing error bar > 10 vol pts', wing > 10, `got ${wing.toFixed(2)}`);
chk('vega=0 -> Infinity (IV unidentifiable)', !Number.isFinite(ivErrorBar(0.15, 0)));

console.log('\n=== 2. THE CE/PE SEAM — a wrong forward must be REJECTED ===');
const r = 0.065, T = 15 / 365, F_true = 1302.91, F_wrong = 1302.50, sig = 0.255;
const mkChain = (F_used, spread = 0.15) => {
  const rows = [];
  for (let K = 1260; K <= 1350; K += 10) {
    for (const type of ['CE', 'PE']) {
      const px = price(type, F_true, K, T, r, sig, r);       // TRUE market prices
      const s = impliedVol(type, px, F_used, K, T, r, r);    // solved against F_used
      if (s.status !== 'ok') continue;
      const g = greeks(type, F_used, K, T, r, s.iv, r);
      rows.push({
        strike: K, type, iv: s.iv, delta: g.delta, gamma: g.gamma, vega: g.vega / 100,
        theta: g.theta / 365, underlying: F_used, T, spread,
        ivStatus: 'ok', quoteAgeMs: 1000,
      });
    }
  }
  return rows;
};
const bad = validateChain(mkChain(F_wrong));
console.log(`  forward ${F_wrong} (true ${F_true}):  signed gap = ${bad.metrics.paritySignedGapVolPts?.toFixed(3)} vol pts, z=${bad.metrics.parityMedianZ?.toFixed(2)}`);
// A 0.41 forward error is only ~1.5 sigma PER SNAPSHOT — it is NOT reliably rejectable from
// one cycle, and pretending otherwise would mean either false alarms or a missed bug. It is
// caught by ParityBiasMonitor across cycles instead (see section 6).
chk('detects the signed gap (~+0.4 pts, CE above PE)',
  bad.metrics.paritySignedGapVolPts > 0.3 && bad.metrics.paritySignedGapVolPts < 0.5,
  `${bad.metrics.paritySignedGapVolPts?.toFixed(3)}`);

const good = validateChain(mkChain(F_true));
console.log(`  forward ${F_true} (correct):  signed gap = ${good.metrics.paritySignedGapVolPts?.toFixed(4)} vol pts, z=${good.metrics.parityMedianZ?.toFixed(2)}`);
chk('PASSES the correct forward', good.quality === 'good', good.findings.join(','));
chk('correct forward -> parity gap ~0', Math.abs(good.metrics.paritySignedGapVolPts) < 0.02);

// A LARGE forward error (August: priced off spot, ~13 pts low) IS rejectable instantly.
const aug = validateChain(mkChain(1290));   // forward 12.9 too low
console.log(`  forward 1290 (13 pts too low, August-style): quality=${aug.quality} z=${aug.metrics.parityMedianZ?.toFixed(0)}`);
console.log(`    findings: ${aug.findings.join(', ')}`);
chk('REJECTS a LARGE wrong forward instantly', aug.quality === 'reject');
chk('diagnoses it as SYSTEMATIC (check forward)', aug.findings.some(f => f.includes('SYSTEMATIC')));

console.log('\n=== 2b. MATERIALITY FLOOR — tight spreads + a tiny gap: high z but NOT reject ===');
// The live NIFTY case: razor-tight (1-tick) spreads shrink the error bar to ~0.04 pts, so the REAL
// but small future-vs-options-forward basis reads as z >> 4 and used to perma-REJECT (measured
// 2026-07-27: NIFTY 83-98% reject, gap p50 ~1.5 pts on ~13-pt IV). The relative floor (20% of IV)
// lets it through — calibrated so NIFTY passes (basis ~11% of IV) but RELIANCE's broken forward
// (gaps ~55% of IV) and a real 13-pt error (~52% of IV) still reject.
const tz = validateChain(mkChain(F_wrong, 0.05));   // 0.41-low forward, one-tick spreads
console.log(`  tight spreads, 0.41 forward err: z=${tz.metrics.parityMedianZ?.toFixed(1)} gap=${tz.metrics.parityMeanAbsGapVolPts?.toFixed(2)}pts refIv=${tz.metrics.parityRefIvPts?.toFixed(0)}pts -> ${tz.quality}`);
chk('z is high (>4) despite the tiny gap', tz.metrics.parityMedianZ > 4, `z=${tz.metrics.parityMedianZ?.toFixed(1)}`);
chk('does NOT reject an IMMATERIAL gap (< 20% of IV)', tz.quality !== 'reject', `${tz.quality}: ${tz.findings.join(',')}`);
chk('records it as parity_immaterial', tz.findings.some(f => f.includes('parity_immaterial')), tz.findings.join(','));
// A genuinely large gap still rejects even with tight spreads — the floor only kills the noise.
chk('a LARGE gap still rejects even at 1-tick spreads', validateChain(mkChain(1290, 0.05)).quality === 'reject');

console.log('\n=== 3. PARITY FORWARD recovers the true forward exactly ===');
const pairs = [];
for (let K = 1280; K <= 1330; K += 10) {
  pairs.push({ strike: K, ce: price('CE', F_true, K, T, r, sig, r), pe: price('PE', F_true, K, T, r, sig, r) });
}
const Fp = parityForward(pairs, T, r);
console.log(`  recovered F = ${Fp.toFixed(4)}   (true ${F_true})   err ${Math.abs(Fp - F_true).toExponential(2)}`);
chk('parity forward exact to 1e-6', Math.abs(Fp - F_true) < 1e-6);

console.log('\n=== 4. PER-ROW invariants ===');
const base = {
  iv: 0.255, ivStatus: 'ok', type: 'CE', strike: 1300, delta: 0.53, gamma: 0.005,
  vega: 1.05, theta: -0.9, spread: 0.15, quoteAgeMs: 2000, uDriftSinceIv: 0.2,
};
const clean = validateLeg(base);
chk('clean row -> good', clean.quality === 'good', `ivErr=${clean.ivErr.toFixed(4)} reasons=[${clean.reasons}]`);
chk('negative call delta -> reject', validateLeg({ ...base, delta: -0.5 }).quality === 'reject');
chk('negative gamma -> reject', validateLeg({ ...base, gamma: -1 }).quality === 'reject');
chk('below_intrinsic -> reject', validateLeg({ ...base, ivStatus: 'below_intrinsic' }).quality === 'reject');
chk('IV 400% -> reject', validateLeg({ ...base, iv: 4.0 }).quality === 'reject');
chk('IV 1% -> reject', validateLeg({ ...base, iv: 0.01 }).quality === 'reject');
chk('90s stale quote -> suspect', validateLeg({ ...base, quoteAgeMs: 90000 }).quality === 'suspect');
chk('underlying drifted 5 pts -> suspect', validateLeg({ ...base, uDriftSinceIv: 5 }).quality === 'suspect');
const wingRow = validateLeg({ ...base, spread: 8.15, vega: 0.28 });
chk('wide-spread wing -> suspect', wingRow.quality === 'suspect', `ivErr=${wingRow.ivErr.toFixed(2)} vol pts`);
// deep-ITM positive theta is CORRECT (discount on the strike unwinds). Must NOT be flagged.
chk('deep-ITM positive theta -> STILL GOOD (not a bug)',
  validateLeg({ ...base, theta: +0.031, delta: 0.996 }).quality === 'good');

console.log('\n=== 5. A NOISE SMILE (Sept-style, roughness 3.96) must be REJECTED ===');
const noisy = [];
for (let i = 0; i < 12; i++) {
  const K = 1240 + i * 20;
  const iv = 0.24 + (i % 2 ? 0.03 : -0.03);   // zigzag = noise, not vol
  const type = K >= 1300 ? 'CE' : 'PE';
  const g = greeks(type, 1300, K, T, r, iv, r);
  noisy.push({
    strike: K, type, iv, delta: g.delta, gamma: g.gamma, vega: g.vega / 100,
    theta: g.theta / 365, underlying: 1300, T, spread: 0.5, ivStatus: 'ok', quoteAgeMs: 1000,
  });
}
const nres = validateChain(noisy);
console.log(`  roughness = ${nres.metrics.smileRoughnessVolPts?.toFixed(2)} vol pts   quality=${nres.quality}`);
console.log(`  findings: ${nres.findings.join(', ')}`);
chk('REJECTS a noise smile', nres.quality === 'reject');

console.log('\n=== 6. PARITY BIAS MONITOR — catches a SMALL forward error across cycles ===');
const { ParityBiasMonitor } = require('../calc-engine/validate');
{
  const monOk = new ParityBiasMonitor();
  const monBad = new ParityBiasMonitor();
  for (let i = 0; i < 60; i++) {
    monOk.push(validateChain(mkChain(F_true)).metrics.paritySignedGapVolPts);
    monBad.push(validateChain(mkChain(F_wrong)).metrics.paritySignedGapVolPts);
  }
  const a = monOk.check(), b = monBad.check();
  console.log(`  correct forward : mean ${a.meanGapVolPts.toFixed(4)} pts  t=${a.t.toFixed(1)}  -> ${a.hint}`);
  console.log(`  wrong by 0.41   : mean ${b.meanGapVolPts.toFixed(4)} pts  t=${b.t.toFixed(0)}  -> ${b.hint}`);
  chk('bias monitor SILENT on a correct forward', !a.biased, `t=${a.t.toFixed(1)}`);
  chk('bias monitor CATCHES the 0.41 error', b.biased, `t=${b.t.toFixed(0)}`);
  chk('bias monitor names the direction (FORWARD_TOO_LOW)', b.hint === 'FORWARD_TOO_LOW');
}

console.log(`\n${'='.repeat(52)}`);
console.log(`PASS ${pass}  /  FAIL ${fail}`);
if (fail) { console.log('FAILURES:'); fails.forEach(f => console.log('  - ' + f)); }
console.log(fail === 0 ? 'VALIDATOR GATE: PASS ✅' : 'VALIDATOR GATE: FAIL ❌');
process.exit(fail === 0 ? 0 : 1);
