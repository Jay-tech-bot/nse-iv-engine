'use strict';

// ---------------------------------------------------------------------------
// Rigorous engine audit on a captured session (offline, READ-ONLY).
// Three independent checks, strongest last:
//   A. Re-pricing round-trip: solve IV from price, re-price, recover price to <tick.
//   B. Parity-forward stability: rolling near-ATM implied forward; if a FUT token
//      is present, compare to the future's own price (direct ground truth).
//   C. Greek P&L attribution: do delta/gamma/vega/theta PREDICT the option's
//      actual tick-to-tick price change? The market is the ground truth.
//
// Uses TOP-OF-BOOK MID (from depth) instead of last_price to remove bid-ask
// bounce, which would otherwise masquerade as Greek error.
//
// Usage:
//   node harness/liveEngineAudit.js [capture.jsonl] [--db data/dashboard.db]
//        [--r 0.065] [--q 0] [--underlying RELIANCE] [--fresh-ms 3000]
// ---------------------------------------------------------------------------

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { price, greeks } = require('../calc-engine/blackScholes');
const { impliedVol } = require('../calc-engine/impliedVol');

// ---------- pure core (exported for unit testing) ----------

// Top-of-book mid from a Kite tick's depth; falls back to last_price.
function midFromTick(t) {
  const b = t.depth && t.depth.buy && t.depth.buy[0] && t.depth.buy[0].price;
  const s = t.depth && t.depth.sell && t.depth.sell[0] && t.depth.sell[0].price;
  if (b > 0 && s > 0 && s >= b) return (b + s) / 2;
  return t.last_price > 0 ? t.last_price : null;
}

// series: [{ tMs, spot, px, K, type, T, r, q }] sorted by tMs for ONE leg.
// Returns audit stats for that leg.
function auditLeg(series) {
  const rows = [];
  for (const p of series) {
    if (!(p.spot > 0) || !(p.px > 0) || !(p.T > 0)) continue;
    const sol = impliedVol(p.type, p.px, p.spot, p.K, p.T, p.r, p.q);
    if (sol.status !== 'ok' || !(sol.iv > 0)) continue;
    const g = greeks(p.type, p.spot, p.K, p.T, p.r, sol.iv, p.q);
    const reprice = price(p.type, p.spot, p.K, p.T, p.r, sol.iv, p.q);
    rows.push({ ...p, iv: sol.iv, g, reprice });
  }
  if (rows.length < 3) return null;

  // A. round-trip error
  let maxRt = 0;
  for (const r of rows) maxRt = Math.max(maxRt, Math.abs(r.reprice - r.px));

  // C. Greek attribution over consecutive pairs
  const pred = [], act = [];
  let sumResid = 0, sumAbsResid = 0, sumAbsAct = 0, n = 0;
  // for delta+gamma-only R^2 on spot moves with ~stable IV
  const dgPred = [], dgAct = [];
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1], b = rows[i];
    const dS = b.spot - a.spot;
    const dSig = b.iv - a.iv;
    const dTau = b.T - a.T; // negative (time passing)
    if (dS === 0 && dSig === 0) continue;
    // raw greeks at a
    const predDV =
      a.g.delta * dS +
      0.5 * a.g.gamma * dS * dS +
      a.g.vega * dSig +
      a.g.theta * dTau;
    const actDV = b.px - a.px;
    pred.push(predDV); act.push(actDV);
    const resid = actDV - predDV;
    sumResid += resid; sumAbsResid += Math.abs(resid); sumAbsAct += Math.abs(actDV); n++;
    if (Math.abs(dSig) < 5e-4 && Math.abs(dS) > 0) { // IV ~stable: isolate delta+gamma
      dgPred.push(a.g.delta * dS + 0.5 * a.g.gamma * dS * dS);
      dgAct.push(actDV - a.g.theta * dTau); // strip theta
    }
  }
  const r2 = (yp, ya) => {
    if (ya.length < 3) return NaN;
    const mean = ya.reduce((s, v) => s + v, 0) / ya.length;
    let ssRes = 0, ssTot = 0;
    for (let i = 0; i < ya.length; i++) { ssRes += (ya[i] - yp[i]) ** 2; ssTot += (ya[i] - mean) ** 2; }
    // If the target barely varies (a quiet tape), R^2 divides by ~0 and explodes into
    // meaningless large negatives. Report NaN rather than a scary number that is really
    // just "there was nothing to explain."
    if (!(ssTot > 1e-12)) return NaN;
    return 1 - ssRes / ssTot;
  };
  return {
    K: series[0].K, type: series[0].type, nRows: rows.length, nPairs: n,
    maxRoundTrip: maxRt,
    meanResid: n ? sumResid / n : NaN,          // bias — should be ~0
    meanAbsResid: n ? sumAbsResid / n : NaN,
    residPctOfMove: sumAbsAct > 0 ? sumAbsResid / sumAbsAct : NaN,
    r2Full: r2(pred, act),
    r2DeltaGamma: r2(dgPred, dgAct),
    ivFirst: rows[0].iv, ivLast: rows[rows.length - 1].iv,
  };
}

module.exports = { midFromTick, auditLeg };

// ---------- file-driven main ----------
if (require.main === module) {
  const args = process.argv.slice(2);
  const opt = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
  const positional = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--')));
  const DB_PATH = opt('db', 'data/dashboard.db');
  const R = parseFloat(opt('r', '0.065'));
  const Q = parseFloat(opt('q', '0'));
  const UNDERLYING = opt('underlying', 'RELIANCE');
  const FRESH_MS = parseFloat(opt('fresh-ms', '3000'));

  let capture = positional[0];
  if (!capture && fs.existsSync('data')) {
    const f = fs.readdirSync('data').filter(x => x.startsWith('phase3_chain_capture') && x.endsWith('.jsonl')).sort();
    capture = f.length ? path.join('data', f[f.length - 1]) : null;
  }
  if (!capture || !fs.existsSync(capture)) { console.error('capture not found'); process.exit(1); }
  if (!fs.existsSync(DB_PATH)) { console.error(`db not found: ${DB_PATH}`); process.exit(1); }
  console.log(`Capture: ${capture}\nDB: ${DB_PATH}\nr=${(R*100).toFixed(2)}% q=${(Q*100).toFixed(2)}% fresh<${FRESH_MS}ms\n`);

  const db = new Database(DB_PATH, { readonly: true, fileMustExist: true });
  const rows = db.prepare('SELECT * FROM instruments').all();
  db.close();
  const meta = new Map();
  let spotToken = null;
  const futCandidates = [];
  for (const r of rows) {
    const m = { symbol: r.tradingsymbol, name: r.name, strike: Number(r.strike), type: r.instrument_type, expiry: r.expiry };
    meta.set(Number(r.instrument_token), m);
    const isU = m.symbol === UNDERLYING || m.name === UNDERLYING;
    if (isU && (m.type === 'EQ' || m.type === '' || m.type == null) && !m.strike) spotToken = Number(r.instrument_token);
    if (isU && m.type === 'FUT') futCandidates.push({ token: Number(r.instrument_token), expiry: r.expiry });
  }
  // front-month future = smallest (non-expired) expiry
  futCandidates.sort((a, b) => String(a.expiry).localeCompare(String(b.expiry)));
  const futToken = futCandidates.length ? futCandidates[0].token : null;
  if (!spotToken && UNDERLYING === 'RELIANCE' && meta.has(738561)) spotToken = 738561;
  // Last resort: the equity row is the one with NO strike and NO expiry.
  if (!spotToken) {
    for (const [tok, m] of meta) {
      const isU = m.symbol === UNDERLYING || m.name === UNDERLYING;
      if (isU && !(Number(m.strike) > 0) && !m.expiry) { spotToken = tok; break; }
    }
  }
  // FAIL LOUDLY. An unresolved spot silently produces an empty audit table, which
  // looks like "no data" rather than "broken lookup" — exactly the failure mode this
  // project keeps having to stamp out.
  if (!spotToken) {
    console.error(`\nFATAL: could not resolve the ${UNDERLYING} spot token in ${DB_PATH}.`);
    console.error('Candidate rows (name/tradingsymbol matching the underlying):');
    let shown = 0;
    for (const [tok, m] of meta) {
      if ((m.symbol === UNDERLYING || m.name === UNDERLYING) && shown < 8) {
        console.error(`  token=${tok} symbol=${m.symbol} type=${m.type} strike=${m.strike} expiry=${m.expiry}`);
        shown++;
      }
    }
    process.exit(1);
  }
  console.log(`Spot token: ${spotToken} (${meta.get(spotToken)?.symbol})`);

  const expMs = e => new Date(`${e}T15:30:00+05:30`).getTime();
  const lines = fs.readFileSync(capture, 'utf8').split('\n');

  // First pass: pick nearest expiry + its ATM strike, referencing the FUTURE if present.
  let lastSpot = null, firstFut = null;
  const present = new Set();
  for (const ln of lines) { if (!ln.trim()) continue; let t; try { t = JSON.parse(ln); } catch { continue; }
    const tok = Number(t.instrument_token);
    if (tok === spotToken && t.last_price > 0) lastSpot = t.last_price;
    if (futToken && tok === futToken && t.last_price > 0) firstFut = t.last_price;
    if (meta.get(tok) && (meta.get(tok).type === 'CE' || meta.get(tok).type === 'PE')) present.add(tok); }
  const expiries = [...new Set([...present].map(tok => meta.get(tok).expiry))].sort();
  const nearest = expiries[0];
  const nearStrikes = [...new Set([...present].filter(tok => meta.get(tok).expiry === nearest).map(tok => meta.get(tok).strike))].sort((a, b) => a - b);
  const ref = firstFut > 0 ? firstFut : lastSpot;
  if (!(ref > 0)) {
    console.error('FATAL: no spot or future prices found in the capture. Wrong file?');
    process.exit(1);
  }
  const atm = nearStrikes.reduce((best, k) => Math.abs(k - ref) < Math.abs(best - ref) ? k : best, nearStrikes[0]);
  console.log(`Nearest expiry ${nearest}, underlying~${ref.toFixed(2)}, ATM ${atm}. Auditing ATM +/- a few strikes.`);
  console.log(futToken ? `RELIANCE FUT token present (${futToken}) — will compare parity forward to future.\n` : `No FUT token in capture — parity forward is the only basis handle.\n`);

  // Second pass: build per-leg mid-price series with FRESH underlying pairing, + FUT series.
  // Near-month legs price off the FUTURE (Black-76, q=r) — the basis fix proven this
  // morning. Pricing off raw spot with q=0 puts ~1.5 vol pts of one-directional bias
  // into ATM IV and would contaminate the attribution test.
  lastSpot = null; let lastSpotMs = 0; let lastFut = null; let lastFutMs = 0;
  const legSeries = new Map(); // token -> [{tMs, spot, px, K, type, T, r, q}]
  const auditTokens = new Set();
  for (const tok of present) {
    const m = meta.get(tok);
    if (m.expiry === nearest && Math.abs(m.strike - atm) <= 4 * ((nearStrikes[1] - nearStrikes[0]) || 10)) auditTokens.add(tok);
  }
  const fwdSeries = []; // {tMs, F, fut}
  const legLatest = new Map(); // token -> latest {mid,K,type,T} for parity snapshots
  const FUT_EXPIRY = futToken ? meta.get(futToken)?.expiry : null;
  for (const ln of lines) {
    if (!ln.trim()) continue; let t; try { t = JSON.parse(ln); } catch { continue; }
    const tok = Number(t.instrument_token);
    const tMs = t.capturedAt || (t.exchange_timestamp ? new Date(t.exchange_timestamp).getTime() : Date.now());
    if (tok === spotToken) { const mid = midFromTick(t); if (mid > 0) { lastSpot = mid; lastSpotMs = tMs; } continue; }
    if (tok === futToken) { const mid = midFromTick(t); if (mid > 0) { lastFut = mid; lastFutMs = tMs; } continue; }
    const m = meta.get(tok); if (!m || (m.type !== 'CE' && m.type !== 'PE')) continue;
    const mid = midFromTick(t); if (!(mid > 0)) continue;

    // Underlying: the future for the matching (near-month) expiry, else spot.
    const useFut = !!(FUT_EXPIRY && m.expiry === FUT_EXPIRY && lastFut > 0 && (tMs - lastFutMs) <= FRESH_MS);
    const U = useFut ? lastFut : lastSpot;
    const uMs = useFut ? lastFutMs : lastSpotMs;
    const q = useFut ? R : 0;
    if (!(U > 0) || (tMs - uMs) > FRESH_MS) continue; // require a contemporaneous underlying

    const T = Math.max((expMs(m.expiry) - tMs) / (365 * 24 * 3600 * 1000), 0);
    if (T <= 0) continue;
    if (auditTokens.has(tok)) {
      if (!legSeries.has(tok)) legSeries.set(tok, []);
      legSeries.get(tok).push({ tMs, spot: U, px: mid, K: m.strike, type: m.type, T, r: R, q });
    }
    // parity forward at ATM strike when both legs fresh
    if (m.expiry === nearest && m.strike === atm) {
      legLatest.set(m.type, { mid, T });
      const c = legLatest.get('CE'), p = legLatest.get('PE');
      if (c && p) { const F = (c.mid - p.mid) * Math.exp(R * c.T) + atm; fwdSeries.push({ tMs, F, fut: lastFut }); }
    }
  }

  // A + C per audited leg
  console.log('=== A. Round-trip  +  C. Greek P&L attribution (mid-price) ===');
  console.log('  strike/type  rows pairs  maxRoundTrip  residBias  resid%move  R2(full)  R2(deltaGamma)');
  const legs = [...legSeries.entries()].map(([tok, s]) => auditLeg(s)).filter(Boolean)
    .sort((a, b) => Math.abs(a.K - atm) - Math.abs(b.K - atm));
  if (!legs.length) {
    console.log('  (no legs produced an auditable series)');
    console.log(`  Diagnosis: ${auditTokens.size} legs in the ATM window, ${legSeries.size} got any paired rows.`);
    console.log(`  Most likely the --fresh-ms window (${FRESH_MS}ms) is tighter than the chain's tick rate.`);
    console.log(`  The 3.6 capture measured a MEDIAN of ~1 tick/min per leg. Try: --fresh-ms 60000`);
  }
  for (const a of legs) {
    console.log(`  ${String(a.K).padStart(5)} ${a.type}    ${String(a.nRows).padStart(4)} ${String(a.nPairs).padStart(4)}   ` +
      `${a.maxRoundTrip.toExponential(2).padStart(9)}   ${a.meanResid.toExponential(2).padStart(9)}  ` +
      `${(a.residPctOfMove*100).toFixed(1).padStart(6)}%   ${(a.r2Full).toFixed(4).padStart(7)}   ${(a.r2DeltaGamma).toFixed(4).padStart(7)}`);
  }

  // B parity forward stability
  if (fwdSeries.length > 3) {
    const Fs = fwdSeries.map(x => x.F);
    const mean = Fs.reduce((s, v) => s + v, 0) / Fs.length;
    const sd = Math.sqrt(Fs.reduce((s, v) => s + (v - mean) ** 2, 0) / Fs.length);
    console.log('\n=== B. Parity-implied forward stability (ATM strike over the session) ===');
    const ref = lastFut > 0 ? lastFut : lastSpot;
    console.log(`  samples ${Fs.length}  mean F ${mean.toFixed(2)}  sd ${sd.toFixed(2)}` +
      `  (underlying last ${ref > 0 ? ref.toFixed(2) : '—'})`);
    const withFut = fwdSeries.filter(x => x.fut > 0);
    if (withFut.length) {
      const diffs = withFut.map(x => x.F - x.fut);
      const md = diffs.reduce((s, v) => s + v, 0) / diffs.length;
      console.log(`  vs FUT: mean(F - future) = ${md.toFixed(3)}  (should be ~0 if engine + basis are right)`);
    } else if (futToken) {
      console.log('  FUT token present but no fresh future ticks paired.');
    }
  }
  console.log('\nInterpretation: residBias ~0 and high R2 => delta/gamma/vega/theta explain real price moves.');
}
