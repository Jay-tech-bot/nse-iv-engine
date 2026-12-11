'use strict';

// ---------------------------------------------------------------------------
// Phase 7 — PIPELINE CORE (pure).
//
// These functions were proven live in harness/liveGreeks.js and are lifted here
// VERBATIM so the same compute core drives both the replay pipeline (Phase 7) and
// the live pipeline (Phase 8). No math changed. liveGreeks.js now re-exports them.
//
// PURE: no I/O, no globals, no clock (the caller passes nowMs). Same input ->
// same output — which is exactly what makes replay reproducible.
// ---------------------------------------------------------------------------

const { greeks } = require('../calc-engine/blackScholes');
const { impliedVol } = require('../calc-engine/impliedVol');
const { validateLeg } = require('../calc-engine/validate');

// Top-of-book mid; falls back to last_price. Mid removes bid-ask bounce.
function midFromTick(t) {
  if (!t) return null;
  const b = t.depth && t.depth.buy && t.depth.buy[0] && t.depth.buy[0].price;
  const s = t.depth && t.depth.sell && t.depth.sell[0] && t.depth.sell[0].price;
  if (b > 0 && s > 0 && s >= b) return (b + s) / 2;
  return t.last_price > 0 ? t.last_price : null;
}

// Quoted spread — the input to the IV error bar: ivErr = (spread/2)/vega_per_vol_pt.
function spreadFromTick(t) {
  if (!t) return null;
  const b = t.depth && t.depth.buy && t.depth.buy[0] && t.depth.buy[0].price;
  const s = t.depth && t.depth.sell && t.depth.sell[0] && t.depth.sell[0].price;
  if (b > 0 && s > 0 && s >= b) return s - b;
  return null;
}

// P9-03 (approved sacred-file exception): optional per-contract expiry time 'HH:MM' IST — MCX expires at its session close; NSE omits it (15:30).
function yearsTo(expiry, nowMs, expiryTime) {
  const hhmm = /^\d{2}:\d{2}$/.test(expiryTime) ? expiryTime : '15:30';
  const ms = new Date(`${expiry}T${hhmm}:00+05:30`).getTime();
  return Math.max((ms - nowMs) / (365 * 24 * 3600 * 1000), 0);
}

// Compute one cycle over a snapshot. See harness/liveGreeks.js for the full
// derivation of the contemporaneous-pair rule and the per-expiry future basis.
//   legs:   [{ token, strike, type, expiry }]
//   state:  Map token -> { px, tMs, seq, uSpot, uFut, spread }
//   solvedState: Map token -> { iv, ivAsOf, ivU, seq }  (persists across cycles; mutated)
//   ctx:    { nowMs, r, spot, spotMs, futs: Map(expiry -> {px,tMs}), staleMs }
// Returns { rows, meta }.
function computeCycle(legs, state, solvedState, ctx) {
  const { nowMs, r, spot, futs, staleMs } = ctx;
  const rows = [];
  let fresh = 0, held = 0, stale = 0, unsolved = 0;

  // Phase 12 — freshness POLICY, injectable. When the caller passes ctx.isFresh
  // (feedHealth's rate-relative rule, per instrument), it decides; otherwise the
  // default is EXACTLY the historical flat rule `(now - tMs) <= staleMs`, so a
  // cycle with no policy behaves byte-for-byte as before. The token is passed so a
  // rate-relative policy can look up that instrument's own rhythm; the default
  // ignores it.
  const isFresh = typeof ctx.isFresh === 'function'
    ? ctx.isFresh
    : (token, now, tMs) => (now - tMs) <= staleMs;

  const spotFresh = spot > 0 && isFresh(ctx.spotToken, nowMs, ctx.spotMs);
  const futFor = (expiry) => {
    const f = futs && futs.get(expiry);
    return (f && f.px > 0 && isFresh(f.token, nowMs, f.tMs)) ? f.px : null;
  };

  for (const leg of legs) {
    const st = state.get(leg.token);
    if (!st || !(st.px > 0)) { unsolved++; continue; }

    const quoteAgeMs = nowMs - st.tMs;
    const T = yearsTo(leg.expiry, nowMs, leg.expiryTime);
    if (!(T > 0)) { unsolved++; continue; }

    const fPx = futFor(leg.expiry);
    const useFut = fPx != null;
    const q = useFut ? r : 0;

    const Ulive = useFut ? fPx : (spotFresh ? spot : null);
    if (!(Ulive > 0)) { unsolved++; continue; }

    const prev = solvedState.get(leg.token);
    const quoteIsNew = !prev || prev.seq !== st.seq;

    let iv = null, ivAsOf = null, ivU = null, ivSpot = null, ivStatus = 'ok', ivFresh = false;

    if (quoteIsNew) {
      let Uq = useFut ? st.uFut : st.uSpot;
      if (!(Uq > 0)) {
        Uq = Ulive;
        if (useFut) st.uFut = Ulive; else st.uSpot = Ulive;
        st.tMs = nowMs;
      }
      if (!(Uq > 0)) { unsolved++; continue; }

      const sol = impliedVol(leg.type, st.px, Uq, leg.strike, T, r, q);
      if (sol.status !== 'ok' || !(sol.iv > 0)) {
        rows.push({
          ts: nowMs, token: leg.token, strike: leg.strike, type: leg.type, expiry: leg.expiry,
          px: st.px, underlying: Ulive, ivUnderlying: Uq, basis: useFut ? 'future' : 'spot',
          quoteAgeMs, iv: null, ivFresh: false, ivStatus: sol.status, greeksFrom: null,
          delta: null, gamma: null, vega: null, theta: null, rho: null,
        });
        unsolved++;
        continue;
      }
      iv = sol.iv; ivAsOf = st.tMs; ivU = Uq; ivFresh = true;
      solvedState.set(leg.token, { iv, ivAsOf, ivU, seq: st.seq });

      if (useFut && st.uSpot > 0) {
        // Spot-basis IV (the "IV: spot" toggle): price the leg treating SPOT as the
        // forward — no carry — so it reads like a broker that plugs spot into BS. Because
        // this engine builds F = S·e^((r-q)T), that means q=r → F = spot·e^0 = spot,
        // mirroring the FUTURE path (S=fut, q=r → F=fut). D2 fix: passing q=0 here gave
        // F = spot·e^(rT) (a forward ABOVE the future), which flipped the CE/PE split the
        // wrong way and matched neither a spot basis nor the broker.
        const s2 = impliedVol(leg.type, st.px, st.uSpot, leg.strike, T, r, r);
        if (s2.status === 'ok') ivSpot = s2.iv;
      }
      fresh++;
    } else {
      iv = prev.iv; ivAsOf = prev.ivAsOf; ivU = prev.ivU; ivFresh = false;
      if (!isFresh(leg.token, nowMs, st.tMs)) { stale++; ivStatus = 'stale_quote'; }
      else held++;
    }

    const g = greeks(leg.type, Ulive, leg.strike, T, r, iv, q);

    const row = {
      ts: nowMs, token: leg.token, strike: leg.strike, type: leg.type, expiry: leg.expiry,
      px: st.px,
      spread: st.spread,
      underlying: Ulive,
      ivUnderlying: ivU,
      uDriftSinceIv: Ulive - ivU,
      basis: useFut ? 'future' : 'spot',
      spot: spotFresh ? spot : null,
      fut: useFut ? fPx : null,
      T,
      iv, ivSpot, ivStatus,
      ivFresh,
      ivAsOf,
      ivAgeMs: nowMs - ivAsOf,
      quoteAgeMs,
      greeksFrom: ivFresh ? 'fresh_iv' : 'held_iv',
      delta: g.delta, gamma: g.gamma,
      vega: g.vega / 100, theta: g.theta / 365, rho: g.rho / 100,
    };

    const v = validateLeg(row);
    row.quality = v.quality;
    row.ivErr = Number.isFinite(v.ivErr) ? v.ivErr : null;
    if (v.reasons.length) row.qualityReasons = v.reasons;
    rows.push(row);
  }
  return { rows, meta: { fresh, held, stale, unsolved } };
}

// Robust near-ATM parity forward from the cycle's rows (paired strikes only).
function parityForward(rows, r, underlyingRef) {
  const byStrike = new Map();
  for (const x of rows) {
    if (!(x.px > 0) || !(x.T > 0)) continue;
    if (!byStrike.has(x.strike)) byStrike.set(x.strike, {});
    byStrike.get(x.strike)[x.type] = x;
  }
  const Fs = [];
  for (const [k, pair] of byStrike) {
    if (!pair.CE || !pair.PE) continue;
    if (underlyingRef && Math.abs(k - underlyingRef) > 0.03 * underlyingRef) continue;
    Fs.push((pair.CE.px - pair.PE.px) * Math.exp(r * pair.CE.T) + k);
  }
  if (!Fs.length) return null;
  Fs.sort((a, b) => a - b);
  return Fs[Math.floor(Fs.length / 2)];
}

module.exports = { midFromTick, spreadFromTick, yearsTo, computeCycle, parityForward };
