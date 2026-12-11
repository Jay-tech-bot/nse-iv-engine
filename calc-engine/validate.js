'use strict';

// ---------------------------------------------------------------------------
// VALIDATOR — makes bad data structurally impossible, not merely unlikely.
//
// Every bug found on 2026-07-13 was a DATA bug, never a math bug. The engine was
// correct each time; what reached it was not. And each bug was found by a human
// noticing something odd — the system itself would have written all of them to
// disk without complaint. That is the gap this closes.
//
// Three jobs:
//   1. validateLeg(row)    — per-row invariants. Cheap. Runs on every leg, every cycle.
//   2. ivErrorBar(row)     — the honest precision of THIS row's IV, from ITS spread
//                            and vega. Not a global constant: an ATM leg (Rs 0.15
//                            spread) and a wing leg (Rs 8 spread) differ by ~50x.
//   3. validateChain(rows) — CROSS-SECTIONAL invariants that no single row can see:
//                            put-call parity, delta monotonicity, gamma peak, smile
//                            roughness. This is what catches a bad forward or a stale
//                            leg — the CE/PE seam would have been caught here instantly.
//
// PURE: no I/O, no globals, no clock. Same input -> same output. Unit-testable,
// and safe to call inside the live compute loop.
// ---------------------------------------------------------------------------

const GOOD = 'good';
const SUSPECT = 'suspect';
const REJECT = 'reject';

const DEFAULTS = {
  // per-row
  maxQuoteAgeMs: 60000,     // quote older than this -> suspect
  maxUDriftAbs: 3.0,        // underlying moved this far since IV was solved -> suspect
  ivMin: 0.03,              // 3% — below this on a liquid name is almost certainly bad data
  ivMax: 3.00,              // 300%
  // PRECISION THRESHOLD — RELATIVE, not absolute.
  // Absolute vol-point thresholds DO NOT TRANSFER ACROSS MARKETS. Measured 2026-07-14:
  //   RELIANCE ATM: IV 25%, error bar +/-0.07 pts  -> 0.3% relative
  //   MCX CRUDEOIL: IV 63%, error bar +/-1.28 pts  -> 2.0% relative
  // A 0.50-vol-point cutoff (calibrated on NSE) marks almost every crude leg "suspect" and
  // is meaningless there. What matters is precision RELATIVE to the vol being measured.
  maxIvErrFrac: 0.08,       // error bar may be up to 8% of the IV level itself
  // cross-sectional
  parityZReject: 4.0,        // |CE_iv - PE_iv| in SIGMAS of the legs' own error bars.
                             // A raw vol-pt threshold is meaningless: the same 1 pt gap is
                             // noise on a wing (+/-3 pts) and a 14-sigma error at ATM (+/-0.07).
  // MATERIALITY floor (RELATIVE, per this file's principle — never an absolute vol-pt cutoff).
  // z alone conflates "statistically significant" with "economically material": a tight-spread
  // index (NIFTY, err ~0.04 pts) turns the REAL but small future-vs-options-forward basis into a
  // huge z, so the front chain perma-REJECTS despite the forward being fine. A gap must ALSO exceed
  // this fraction of the tested legs' own IV level to flag. CALIBRATED on real captured sessions
  // (2026-07-27, ~74k cycles/name): NIFTY front basis sits at p50 1.46 / 13.3-pt IV ~= 11%, RELIANCE
  // (a genuinely broken forward) at p50 12.86 / 23.4-pt IV ~= 55%. A 20% floor makes 91% of NIFTY's
  // false rejects immaterial while 94% of RELIANCE's real ones still reject; the 13-pt August error
  // (52% of IV) still rejects instantly. A persistent SMALL directional bias is still surfaced by
  // the across-cycle ParityBiasMonitor, so nothing real is lost — only the per-cycle alarm fatigue.
  parityMinGapFrac: 0.20,    // reject/suspect only if mean|CE-PE gap| > 20% of the pairs' IV level
  // NOTE: there is deliberately NO absolute precision gate on the parity check any more.
  // The z-score is ALREADY scale-free — a noisy leg gives a big denominator and a small z,
  // so it cannot raise a false alarm. The old 0.35-vol-pt gate was both redundant AND
  // harmful: on MCX crude (error bars ~1.3 pts) it excluded EVERY strike, so the parity
  // check — the single most valuable invariant we have — silently never ran at all.
  maxParityErrFrac: 0.25,    // skip a strike only if its IV is truly unidentifiable (err > 25% of IV)
  maxParityAgeSkewMs: 15000, // both legs must carry vol info of comparable age. A stale CE vs a
                             // fresh PE manufactures a gap that is staleness, not model error.
  // Roughness, RELATIVE to the IV level. A 63%-vol market has a proportionally rougher smile
  // in absolute vol points than a 25%-vol one; judging both by the same absolute number is
  // the same category error as the precision gate above.
  maxSmileRoughnessFrac: 0.05,  // mean |2nd diff| may be up to 5% of ATM IV
                                // (RELIANCE July: 0.19/25.5 = 0.007 -> clean.
                                //  RELIANCE Sept: 3.96/22.8 = 0.174 -> noise.)
  minPairsForParity: 3,
  liquidBandFrac: 0.06,      // delta/gamma checks only inside +/-6% of the forward. The wings
                             // are legitimately ragged and would produce endless false alarms.
};

// ---------------------------------------------------------------------------
// 2. IV ERROR BAR — the single most important number the old system never carried.
//
// The mid-price can sit anywhere within +/- spread/2 with no trade occurring. Vega
// converts rupees into vol points. So:
//
//     ivErr (vol pts) = (spread / 2) / vega_per_vol_pt
//
// Measured live 2026-07-13 on the RELIANCE 1300 PE: spread Rs 0.15, vega 1.05/pt
//   => +/- 0.071 vol pts of IRREDUCIBLE noise.
// Observed mean |ATM IV jump| between snapshots was 0.059 vol pts — the same order.
// The "IV spikes" in the ATM series were tick quantisation, not vol events.
//
// This floor is a property of the MARKET (NSE Rs 0.05 tick, quoted spreads), not of
// Kite. No feed removes it. It must be carried, not wished away.
// ---------------------------------------------------------------------------
// RETURNS: vol POINTS (e.g. 0.071 means +/- 0.071 vol points, i.e. +/- 0.00071 in
// decimal IV). Vol points are the unit humans and the dashboard use, and returning
// decimals here invites a silent factor-of-100 error — which is exactly the class of
// bug this module exists to prevent.
function ivErrorBar(spread, vegaPerVolPt, tickSize = 0.05) {
  if (!(vegaPerVolPt > 1e-9)) return Infinity; // vega collapsed: IV is unidentifiable
  // Half-spread is the dominant term. Tick quantisation of the mid (tick/2) is a floor
  // even when the spread is one tick.
  const priceUncertainty = Math.max((spread || 0) / 2, tickSize / 2);
  return priceUncertainty / vegaPerVolPt;   // rupees / (rupees per vol pt) = vol pts
}

// ---------------------------------------------------------------------------
// 1. PER-ROW VALIDATION
// row: { iv, ivStatus, ivFresh, quoteAgeMs, ivAgeMs, uDriftSinceIv, delta, gamma,
//        vega, theta, type, strike, underlying, spread }
// Returns { quality, reasons[], ivErr }
// ---------------------------------------------------------------------------
function validateLeg(row, cfg = {}) {
  const c = { ...DEFAULTS, ...cfg };
  const reasons = [];
  let quality = GOOD;

  const bad = (r) => { reasons.push(r); quality = REJECT; };
  const iffy = (r) => { reasons.push(r); if (quality !== REJECT) quality = SUSPECT; };

  // --- solvability ---
  if (row.ivStatus && row.ivStatus !== 'ok' && row.ivStatus !== 'stale_quote') {
    bad(`unsolved:${row.ivStatus}`);            // below_intrinsic / degenerate
    return { quality, reasons, ivErr: Infinity };
  }
  if (!(row.iv > 0) || !Number.isFinite(row.iv)) {
    bad('iv_missing');
    return { quality, reasons, ivErr: Infinity };
  }

  // --- IV plausibility ---
  if (row.iv < c.ivMin) bad(`iv_too_low:${(row.iv * 100).toFixed(1)}%`);
  if (row.iv > c.ivMax) bad(`iv_too_high:${(row.iv * 100).toFixed(0)}%`);

  // --- Greeks: sign + finiteness. A sign error here silently poisons everything. ---
  const g = ['delta', 'gamma', 'vega', 'theta'];
  for (const k of g) {
    if (row[k] == null || !Number.isFinite(row[k])) bad(`${k}_not_finite`);
  }
  if (Number.isFinite(row.delta)) {
    if (row.type === 'CE' && !(row.delta >= 0 && row.delta <= 1.001)) bad(`call_delta_out_of_range:${row.delta.toFixed(3)}`);
    if (row.type === 'PE' && !(row.delta <= 0 && row.delta >= -1.001)) bad(`put_delta_out_of_range:${row.delta.toFixed(3)}`);
  }
  if (Number.isFinite(row.gamma) && row.gamma < 0) bad('gamma_negative');
  if (Number.isFinite(row.vega) && row.vega < 0) bad('vega_negative');
  // NOTE: theta > 0 is CORRECT for deep-ITM European options (the strike's discount
  // unwinds as expiry nears). Verified 2026-07-13: all 10,851 positive-theta rows were
  // deep ITM, zero elsewhere. Do NOT flag it.

  // --- contemporaneity: the bug class that caused every failure today ---
  if (row.quoteAgeMs != null && row.quoteAgeMs > c.maxQuoteAgeMs) {
    iffy(`stale_quote:${Math.round(row.quoteAgeMs / 1000)}s`);
  }
  if (row.uDriftSinceIv != null && Math.abs(row.uDriftSinceIv) > c.maxUDriftAbs) {
    // The underlying has moved materially since we last learned this leg's vol.
    // The IV is not wrong — it is OLD, and the world has moved. Say so.
    iffy(`underlying_drifted:${row.uDriftSinceIv.toFixed(2)}`);
  }

  // --- precision: how much can we actually trust this number? ---
  // tickSize is per-INSTRUMENT, not universal. NSE equity options: 0.05. MCX CRUDEOIL: 0.1.
  // The IV noise floor scales directly with it, so a hardcoded default silently misstates
  // the precision of every row on any market that is not NSE.
  const ivErr = ivErrorBar(row.spread, row.vega, row.tickSize != null ? row.tickSize : 0.05);
  if (!Number.isFinite(ivErr)) {
    bad('vega_collapsed_iv_unidentifiable');
  } else if (ivErr / (row.iv * 100) > c.maxIvErrFrac) {
    iffy(`iv_imprecise:${ivErr.toFixed(2)}pts=${(100 * ivErr / (row.iv * 100)).toFixed(0)}%_of_IV`);
  }

  return { quality, reasons, ivErr };
}

// ---------------------------------------------------------------------------
// 3. CROSS-SECTIONAL VALIDATION — invariants no single row can see.
//
// rows: one contemporaneous snapshot of ONE expiry (array of validated legs, each
//       with { strike, type, iv, delta, gamma, vega, underlying, T })
// cfg.q: carry (r for Black-76 off a future)
//
// PUT-CALL PARITY is the crown jewel here. It is MODEL-FREE: it does not assume
// Black-Scholes. At a given strike, CE and PE must imply the SAME vol. A violation
// simultaneously catches: a wrong forward, a wrong r, a wrong T, a stale leg, a bad
// mid. On 2026-07-13 the CE/PE gap was +0.43 vol pts and NOTHING flagged it — it was
// found hours later by eyeballing a jagged chart. This check would have fired instantly.
// ---------------------------------------------------------------------------
function validateChain(rows, cfg = {}) {
  const c = { ...DEFAULTS, ...cfg };
  const findings = [];
  const usable = rows.filter(r => r.iv > 0 && Number.isFinite(r.delta));
  if (usable.length < 4) {
    return { quality: SUSPECT, findings: ['too_few_legs'], metrics: {} };
  }

  const metrics = {};
  let quality = GOOD;
  const flag = (f, sev) => {
    findings.push(f);
    if (sev === REJECT) quality = REJECT;
    else if (quality !== REJECT) quality = SUSPECT;
  };

  // --- A. PUT-CALL PARITY: same strike, CE IV must equal PE IV ---
  //
  // JUDGED AGAINST ITS OWN NOISE. A raw vol-point threshold is useless here: a 1.1 pt
  // gap between two wing legs each known only to +/-3 pts is nothing, while a 0.4 pt gap
  // between two ATM legs each known to +/-0.07 pts is a 4-sigma violation. So we compute
  //
  //     z = |CE_iv - PE_iv| / sqrt(errCE^2 + errPE^2)
  //
  // where err is that leg's OWN error bar, (spread/2)/vega. Only strikes where BOTH legs
  // are precisely known contribute. This is what makes the check fire on real input errors
  // (a wrong forward) and stay quiet on wing noise.
  const byK = new Map();
  for (const r of usable) {
    if (!byK.has(r.strike)) byK.set(r.strike, {});
    byK.get(r.strike)[r.type] = r;
  }
  const zs = [], gapsVolPts = [], ivPtsSamples = [];
  for (const [K, p] of byK) {
    if (!p.CE || !p.PE) continue;
    const tk = p.CE.tickSize != null ? p.CE.tickSize : 0.05;
    const eC = ivErrorBar(p.CE.spread, p.CE.vega, tk);
    const eP = ivErrorBar(p.PE.spread, p.PE.vega, tk);
    if (!Number.isFinite(eC) || !Number.isFinite(eP)) continue;
    // Skip a strike ONLY if its IV is genuinely unidentifiable. The z-score below is
    // scale-free and handles imprecise legs correctly on its own.
    const ivPtsC = p.CE.iv * 100, ivPtsP = p.PE.iv * 100;
    if (ivPtsC <= 0 || ivPtsP <= 0) continue;
    if (eC / ivPtsC > c.maxParityErrFrac || eP / ivPtsP > c.maxParityErrFrac) continue;
    // Both legs must carry CURRENT vol information — a stale leg vs a fresh one
    // manufactures a gap that is staleness, not a model error. (This was the 2026-07-13
    // "CE/PE seam": 0.43 vol pts from stale pairing, 0.05 once made contemporaneous.)
    if (p.CE.ivAgeMs != null && p.PE.ivAgeMs != null &&
        Math.abs(p.CE.ivAgeMs - p.PE.ivAgeMs) > c.maxParityAgeSkewMs) continue;

    const gapVolPts = (p.CE.iv - p.PE.iv) * 100;
    const sigma = Math.sqrt(eC * eC + eP * eP);
    zs.push({ K, z: gapVolPts / sigma, gap: gapVolPts });
    gapsVolPts.push(gapVolPts);
    ivPtsSamples.push(ivPtsC, ivPtsP);   // the IV LEVEL of the tested pairs, for the relative materiality floor
  }
  if (zs.length >= c.minPairsForParity) {
    const absZ = zs.map(x => Math.abs(x.z)).sort((a, b) => a - b);
    const medZ = absZ[Math.floor(absZ.length / 2)];
    const signedGap = gapsVolPts.reduce((s, v) => s + v, 0) / gapsVolPts.length;
    const meanAbsGap = gapsVolPts.reduce((s, v) => s + Math.abs(v), 0) / gapsVolPts.length;
    metrics.parityMedianZ = medZ;
    metrics.parityMeanAbsGapVolPts = meanAbsGap;
    metrics.paritySignedGapVolPts = signedGap;
    metrics.parityPairs = zs.length;

    // Materiality: a gap must be economically material (a fraction of the IV level), not merely
    // statistically significant, to flag. The IV level = median of the tested pairs' own IVs, so
    // the floor scales with the market (relative, never absolute). Without this the real-but-tiny
    // future-vs-options-forward basis on a tight-spread front chain perma-rejects.
    const sortedIv = ivPtsSamples.slice().sort((a, b) => a - b);
    const refIvPts = sortedIv.length ? sortedIv[Math.floor(sortedIv.length / 2)] : 0;
    metrics.parityRefIvPts = refIvPts;
    const material = refIvPts > 0 && meanAbsGap > c.parityMinGapFrac * refIvPts;

    if (medZ > c.parityZReject && material) {
      // A SIGNED (one-directional) gap => a systematic input error, almost always the
      // forward. A symmetric gap => noise, even if large.
      const systematic = Math.abs(signedGap) > 0.6 * meanAbsGap;
      flag(`parity_violated:z=${medZ.toFixed(1)}_gap=${meanAbsGap.toFixed(2)}pts` +
        (systematic ? '_SYSTEMATIC(check forward)' : '_symmetric'),
        systematic ? REJECT : SUSPECT);
    } else if (medZ > c.parityZReject) {
      // Statistically significant but immaterial (gap < parityMinGapFrac of IV): the forward is
      // effectively fine — record it for diagnostics, do NOT downgrade the chain. (The across-cycle
      // ParityBiasMonitor still catches a persistent small directional bias without alarm-fatiguing.)
      findings.push(`parity_immaterial:z=${medZ.toFixed(1)}_gap=${meanAbsGap.toFixed(2)}pts(<${(100 * c.parityMinGapFrac).toFixed(0)}%IV)`);
    }
  } else {
    metrics.parityPairs = zs.length;
    findings.push('parity_untestable:too_few_precise_pairs');
  }

  // --- B. DELTA MONOTONICITY in strike, INSIDE THE LIQUID BAND ONLY ---
  // Delta must be non-increasing in strike. But the far wings are quoted sporadically at
  // wide spreads; their deltas are legitimately ragged and would fire this check forever.
  // Alarm fatigue makes a validator worthless, so we only assert it where it must hold.
  const U0 = usable[0].underlying;
  const inBand = (r) => U0 > 0 && Math.abs(r.strike - U0) <= c.liquidBandFrac * U0;
  for (const type of ['CE', 'PE']) {
    const g = usable.filter(r => r.type === type && inBand(r)).sort((a, b) => a.strike - b.strike);
    if (g.length < 4) continue;
    let viol = 0;
    for (let i = 1; i < g.length; i++) {
      if (g[i].delta > g[i - 1].delta + 1e-3) viol++;
    }
    if (viol > 1) flag(`${type}_delta_not_monotonic_in_band:${viol}`, SUSPECT);
  }

  // --- C. GAMMA must peak near the money ---
  const U = usable[0].underlying;
  if (U > 0) {
    const withG = usable.filter(r => r.gamma > 0);
    if (withG.length >= 5) {
      const peak = withG.reduce((b, r) => (r.gamma > b.gamma ? r : b), withG[0]);
      const strikes = [...new Set(usable.map(r => r.strike))].sort((a, b) => a - b);
      const step = strikes.length > 1 ? (strikes[1] - strikes[0]) : 10;
      metrics.gammaPeakStrike = peak.strike;
      if (Math.abs(peak.strike - U) > 3 * step) {
        flag(`gamma_peak_far_from_atm:K=${peak.strike}_vs_U=${U.toFixed(0)}`, SUSPECT);
      }
    }
  }

  // --- D. (REMOVED) VEGA CE/PE match ---
  // This check was WRONG, and live-firing on 2026-07-14 exposed it. Each leg's vega is
  // computed at ITS OWN solved IV. So if CE IV != PE IV — which is precisely what the
  // parity check above already reports — their vegas MUST differ. The check was therefore
  // not independent evidence: it re-detected the parity gap and escalated it to REJECT,
  // double-counting one fault as two. Vega equality only holds when both legs are priced at
  // the SAME vol, which is an output of a correct forward, not an input to test.

  // --- E. SMILE ROUGHNESS: adjacent strikes must not wildly disagree ---
  // Measured 2026-07-13: July 0.19 (clean), Aug 0.49 (ok), Sep 3.96 (numerically noise).
  // A rough smile means the IVs are dominated by spread noise, not vol.
  // Only inside the liquid band: the wings jitter on the tick grid and legitimately produce
  // roughness of 2-3 even on a perfectly good chain. Measuring roughness there guarantees a
  // permanent false alarm, and an alarm that always fires is worse than none.
  const otm = usable
    .filter(r => ((r.type === 'CE' && r.strike >= U) || (r.type === 'PE' && r.strike <= U)) && inBand(r))
    .sort((a, b) => a.strike - b.strike);
  if (otm.length >= 5) {
    const iv = otm.map(r => r.iv * 100);
    let s = 0;
    for (let i = 2; i < iv.length; i++) s += Math.abs(iv[i] - 2 * iv[i - 1] + iv[i - 2]);
    const rough = s / Math.max(iv.length - 2, 1);
    metrics.smileRoughnessVolPts = rough;
    // Relative to the ATM vol level: a 63%-vol market is legitimately rougher in absolute
    // vol points than a 25%-vol one.
    const atmIv = otm.reduce((b, r) => Math.abs(r.strike - U) < Math.abs(b.strike - U) ? r : b, otm[0]).iv * 100;
    const roughFrac = atmIv > 0 ? rough / atmIv : Infinity;
    metrics.smileRoughnessFrac = roughFrac;
    if (roughFrac > c.maxSmileRoughnessFrac) {
      flag(`smile_is_noise:roughness=${rough.toFixed(2)}pts=${(100 * roughFrac).toFixed(0)}%_of_ATM_IV`, REJECT);
    }
  }

  return { quality, findings, metrics };
}

// ---------------------------------------------------------------------------
// PARITY FORWARD — model-free forward from the chain itself.
//   F = median[ (C - P) * e^{rT} + K ]  over contemporaneous paired strikes.
// Using THIS forward makes CE and PE imply the same vol BY CONSTRUCTION.
// Prefer it over the future's mid: on 2026-07-13 the future's mid left a 0.43 vol pt
// CE/PE seam; the parity forward closed it to 0.05.
// pairs: [{ strike, ce: mid, pe: mid }]
// ---------------------------------------------------------------------------
function parityForward(pairs, T, r) {
  const Fs = [];
  for (const p of pairs) {
    if (!(p.ce > 0) || !(p.pe > 0)) continue;
    Fs.push((p.ce - p.pe) * Math.exp(r * T) + p.strike);
  }
  if (!Fs.length) return null;
  Fs.sort((a, b) => a - b);
  const m = Math.floor(Fs.length / 2);
  return Fs.length % 2 ? Fs[m] : 0.5 * (Fs[m - 1] + Fs[m]);
}

// ---------------------------------------------------------------------------
// PARITY BIAS MONITOR — catches SMALL systematic errors that no single snapshot can.
//
// A large forward error (e.g. August priced off spot, ~13 pts low) shows up instantly:
// z = 43. But a SMALL one — the 0.41 pt error that produced the 2026-07-13 CE/PE seam —
// is only ~1.5 sigma per snapshot. It is invisible one cycle at a time, and unmistakable
// across many: it is a PERSISTENT ONE-DIRECTIONAL bias, while noise averages to zero.
//
// So: accumulate the signed CE-PE gap over cycles. Under a correct forward the running
// mean tends to 0. Under a wrong forward it converges to a non-zero constant, and the
// t-statistic grows as sqrt(n).
//
// Usage: keep one per expiry, call push() each cycle, read check() periodically.
// ---------------------------------------------------------------------------
class ParityBiasMonitor {
  constructor({ minSamples = 30, tReject = 4.0 } = {}) {
    this.samples = [];
    this.minSamples = minSamples;
    this.tReject = tReject;
  }
  push(signedGapVolPts) {
    if (!Number.isFinite(signedGapVolPts)) return;
    this.samples.push(signedGapVolPts);
    if (this.samples.length > 600) this.samples.shift();  // rolling window
  }
  check() {
    const n = this.samples.length;
    if (n < this.minSamples) return { ready: false, n };
    const mean = this.samples.reduce((s, v) => s + v, 0) / n;
    const varr = this.samples.reduce((s, v) => s + (v - mean) ** 2, 0) / Math.max(n - 1, 1);
    const se = Math.sqrt(varr / n);

    // DEGENERATE CASE, and it matters: if the gap is IDENTICAL every cycle, variance is 0
    // and a naive t = mean/se divides by zero. Returning t=0 ("looks fine") would be exactly
    // backwards — a perfectly constant, non-zero bias is the STRONGEST possible evidence of a
    // systematic input error, not the weakest. Treat it as infinitely significant.
    let t;
    if (se < 1e-9) {
      t = Math.abs(mean) < 1e-9 ? 0 : Math.sign(mean) * Infinity;
    } else {
      t = mean / se;
    }
    const biased = Math.abs(t) > this.tReject;
    return {
      ready: true, n, meanGapVolPts: mean, t,
      biased,
      // The sign tells you which way to move the forward:
      //   CE IV > PE IV (mean > 0) => forward is TOO LOW  (raise F: lowers call IV, raises put IV)
      //   CE IV < PE IV (mean < 0) => forward is TOO HIGH
      hint: !biased ? 'ok'
        : (mean > 0 ? 'FORWARD_TOO_LOW' : 'FORWARD_TOO_HIGH'),
    };
  }
}

module.exports = {
  validateLeg, validateChain, ivErrorBar, parityForward, ParityBiasMonitor,
  GOOD, SUSPECT, REJECT, DEFAULTS,
};
