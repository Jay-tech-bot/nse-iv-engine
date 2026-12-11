'use strict';

// ---------------------------------------------------------------------------
// Phase 7 — CYCLE RUNNER (source-agnostic).
//
// Lifted from the setInterval body of harness/liveGreeks.js. Given the legs,
// the shared MarketState, and a set of sinks, it produces one cycle when called:
//   1. computeCycle over the current state (IV + Greeks per leg)
//   2. per-expiry cross-sectional check (put-call parity + ParityBiasMonitor) —
//      the model-free safety net, computed every cycle
//   3. dispatch { rows, meta, chainChecks } to every sink
//
// It owns NO clock: the caller (a source's driver) decides WHEN to run a cycle
// and at WHAT instant. Live drives it on wall-clock setInterval(Date.now());
// replay drives it on the capture's virtual clock. Identical logic either way.
// ---------------------------------------------------------------------------

const { computeCycle, yearsTo, parityForward } = require('./core');
const { validateChain, ParityBiasMonitor } = require('../calc-engine/validate');

// How many near-ATM (within 3% of spot) strikes have BOTH a call and a put — the
// pairs a parity forward is a median over. Used to gate trusting that forward.
function nearAtmPairCount(rows, spot) {
  const byK = new Map();
  for (const x of rows) {
    if (!(x.px > 0) || Math.abs(x.strike - spot) > 0.03 * spot) continue;
    if (!byK.has(x.strike)) byK.set(x.strike, {});
    byK.get(x.strike)[x.type] = true;
  }
  let n = 0; for (const p of byK.values()) if (p.CE && p.PE) n++;
  return n;
}

// Choose each expiry's FORWARD for pricing. Two problems, one lever.
//
//   * Index WEEKLIES have no listed future (index futures are monthly), so core.js
//     would price them off SPOT with carry = full r — a wrong forward that skews
//     CE vs PE IV and trips the parity check.
//   * Back-month MONTHLIES do have a future, but a THIN one whose basis lags the
//     forward the options actually imply — the same one-directional skew, which
//     shows up as a parity REJECT on the far expiry (front z~1, back z~40).
//
// Both are the wrong-forward problem. The right forward for an option chain is the
// one the options imply via put-call parity, F = median[(C-P)e^rT + K] over the
// near-ATM pairs — model-free, no circular dependency on IV, and it makes CE and PE
// IV consistent (clearing a FALSE reject while a genuinely inconsistent chain the
// median can't reconcile still flags). So:
//
//   FRONT expiry  — keep its LISTED future when fresh. The front future is liquid,
//                   so it is a trustworthy INDEPENDENT forward and the parity check
//                   stays a real cross-check there.
//   LATER expiries — prefer the options' own parity forward (>= 3 near-ATM pairs,
//                    within 5% of spot), since the back-month future is the thin,
//                    lagging one. Fall back to that future, then to the nearest
//                    future's carry, then to core's spot default.
//
// It rides through the existing ctx.futs, so the (sacred) pricing engine is
// untouched. Stocks' FRONT month keeps its liquid future, so it is unchanged.
function augmentedFuts(marketState, nowMs, expiries, legs, r, isFreshFn, staleMs) {
  const futs = marketState.futs;
  const spot = marketState.spot;
  const fresh = isFreshFn || ((token, now, tMs) => (now - tMs) <= staleMs);
  if (!(spot > 0) || !fresh(marketState.spotToken, nowMs, marketState.spotMs)) return futs;
  const front = expiries[0];

  // nearest FRESH real future -> the market's implied cost-of-carry (the fallback)
  let ref = null, refT = 0;
  for (const [e, f] of futs) {
    if (!(f.px > 0) || !fresh(f.token, nowMs, f.tMs)) continue;
    const T = yearsTo(e, nowMs);
    if (T > 0 && (ref == null || T < refT)) { ref = f; refT = T; }
  }
  const carry = ref ? Math.log(ref.px / spot) / refT : null;

  let out = null;                                       // clone lazily, only if we add
  for (const e of expiries) {
    const have = futs.get(e);
    const hasRealFut = have && have.px > 0 && fresh(have.token, nowMs, have.tMs);
    const T = yearsTo(e, nowMs);
    if (!(T > 0)) continue;
    // FRONT keeps its liquid listed future — the independent parity cross-check.
    if (e === front && hasRealFut) continue;

    // the forward the options themselves imply (put-call parity, near-ATM median)
    let F = null;
    const rows = [];
    for (const leg of (legs || [])) {
      if (leg.expiry !== e) continue;
      const st = marketState.state.get(leg.token);
      if (st && st.px > 0) rows.push({ strike: leg.strike, type: leg.type, px: st.px, T });
    }
    const pf = parityForward(rows, r, spot);
    if (pf > 0 && nearAtmPairCount(rows, spot) >= 3 && Math.abs(pf - spot) <= 0.05 * spot) F = pf;

    // couldn't imply a trustworthy forward: keep a real future if there is one,
    // else project the nearest future's carry, else leave core's spot default.
    if (F == null && hasRealFut) continue;
    if (F == null && carry != null) { const c = spot * Math.exp(carry * T); if (c > 0) F = c; }
    if (F == null) continue;

    if (!out) out = new Map(futs);
    // freshness tracks SPOT (the forward is only as live as the underlying it hugs)
    out.set(e, { px: F, tMs: marketState.spotMs, token: marketState.spotToken, synthetic: true });
  }
  return out || futs;
}

// A QUOTE-ONLY expiry (later expiries ride quote — no depth, no bid/ask) leaves
// validate's IV error bar floored at tick size (spread is null). On a high-vega
// back-month that collapses the error bar and inflates the parity z into a FALSE
// REJECT — a ~0.4 vol-pt noise gap over a ~0.02 error bar reads as z~20. Without
// the spread we cannot hard-reject on parity, so soften REJECT -> suspect and
// record why. A chain WITH real book spreads (the focused front) is judged
// normally, so a genuine forward error still rejects there.
function softenSpreadBlindReject(cv, spreadBlind) {
  if (spreadBlind && cv.quality === 'reject') {
    return { ...cv, quality: 'suspect', findings: [...(cv.findings || []), 'parity_soft_quote_only_no_depth'] };
  }
  return cv;
}

// NEAR-EXPIRY softener. On its expiry day the front's option extrinsic value collapses (T -> 0),
// so IV solving turns numerically unstable and CE-PE gaps balloon (measured 2026-07-28 expiry day:
// NIFTY 16 / BANKNIFTY 33 / RELIANCE 39 vol pts) — that's T->0 noise, NOT a forward error, so a hard
// REJECT is alarm fatigue. Soften REJECT -> suspect on the last hours before expiry (mirrors the
// spread-blind softener). Per-expiry: only the expiry that is itself near expiry is softened; later
// expiries keep a normal parity verdict.
function softenNearExpiryReject(cv, tYears, minDays = 0.5) {
  if (cv.quality === 'reject' && tYears > 0 && tYears * 365 < minDays) {
    return { ...cv, quality: 'suspect', findings: [...(cv.findings || []), `parity_soft_near_expiry:${(tYears * 365 * 24).toFixed(1)}h`] };
  }
  return cv;
}

function createCycleRunner({ legs, chainExpiryList, marketState, r, staleMs = 5000, q, sinks = [], isFresh = null }) {
  const biasMon = new Map();       // expiry -> ParityBiasMonitor
  const chainQuality = new Map();  // expiry -> latest verdict (for a heartbeat)
  const qCount = {};               // running good/suspect/reject tally
  let cycles = 0;

  function runCycle(nowMs) {
    // Index weeklies have no listed future; synthesize their forward from the
    // nearest real future's carry so they price off a correct forward, not spot.
    const futs = augmentedFuts(marketState, nowMs, chainExpiryList, legs, r, isFresh, staleMs);
    const { rows, meta } = computeCycle(legs, marketState.state, marketState.solvedState, {
      nowMs, r, spot: marketState.spot, spotMs: marketState.spotMs, spotToken: marketState.spotToken,
      futs, staleMs,
      // Phase 12 — optional rate-relative freshness. null => core's flat default.
      isFresh: isFresh || undefined,
    });
    cycles++;

    const chainChecks = [];
    // P9-06: MCX legs carry their own expiry time (the evening close) and option tick (GOLD 0.50, not NSE's 0.05).
    // NSE legs carry neither, so this is empty and the check below is exactly as before.
    const legMeta = new Map();
    for (const l of legs) if (l.expiryTime || l.tickSize) legMeta.set(l.token, l);
    const expTime = new Map();
    for (const l of legMeta.values()) if (l.expiryTime && !expTime.has(l.expiry)) expTime.set(l.expiry, l.expiryTime);
    for (const e of chainExpiryList) {
      let legRows = rows.filter(x => x.expiry === e && x.iv > 0 && x.quality !== 'reject');
      if (legMeta.size) legRows = legRows.map((x) => { const m = legMeta.get(x.token); return m && m.tickSize ? { ...x, tickSize: m.tickSize } : x; });
      if (legRows.length < 6) continue;
      // spread-blind = no leg on this expiry carries a real book spread (quote-only).
      const spreadBlind = !rows.some(x => x.expiry === e && x.spread > 0);
      // Two softeners on top of the raw parity verdict: quote-only (no depth) and near-expiry (T->0).
      const cv = softenNearExpiryReject(
        softenSpreadBlindReject(validateChain(legRows, { q: q != null ? q : r }), spreadBlind),
        yearsTo(e, nowMs, expTime.get(e)));
      chainQuality.set(e, cv);

      if (!biasMon.has(e)) biasMon.set(e, new ParityBiasMonitor());
      if (cv.metrics.paritySignedGapVolPts != null) biasMon.get(e).push(cv.metrics.paritySignedGapVolPts);
      const bias = biasMon.get(e).check();

      chainChecks.push({
        ts: nowMs, expiry: e, metrics: cv.metrics, quality: cv.quality, findings: cv.findings, bias,
      });
    }

    for (const x of rows) if (x.quality) qCount[x.quality] = (qCount[x.quality] || 0) + 1;
    for (const sink of sinks) if (sink.onCycle) sink.onCycle({ nowMs, rows, meta, chainChecks, cycles, chainQuality });

    return { rows, meta, chainChecks };
  }

  return {
    runCycle,
    get cycles() { return cycles; },
    get qCount() { return qCount; },
    chainQuality,
    biasMon,
  };
}

module.exports = { createCycleRunner, augmentedFuts, softenSpreadBlindReject, softenNearExpiryReject };
