'use strict';

// ---------------------------------------------------------------------------
// Phase 4 -> 5/7 bridge: verify the calc engine on a REAL captured chain.
// READ-ONLY. Opens the instruments DB read-only, streams a JSONL capture,
// carries spot forward across interleaved tokens, computes IV+Greeks per option
// leg, prints the nearest-expiry chain, and runs sanity + a put-call-parity
// implied-forward/carry diagnostic (the empirical test of the q=0 assumption).
//
// Usage:
//   node harness/verifyOnCapture.js [captureFile] [--db data/dashboard.db] [--r 0.065] [--q 0] [--underlying RELIANCE]
// Defaults: newest data/phase3_chain_capture_*.jsonl, db data/dashboard.db, r 6.5%, q 0.
// ---------------------------------------------------------------------------

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { computeLeg } = require('../calc-engine/engine');
const { price } = require('../calc-engine/blackScholes');

// ---- args ----
const args = process.argv.slice(2);
function opt(name, def) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
}
const positional = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--')));
const DB_PATH = opt('db', 'data/dashboard.db');
const R = parseFloat(opt('r', '0.065'));
const Q = parseFloat(opt('q', '0'));
const UNDERLYING = opt('underlying', 'RELIANCE');

// resolve capture file
let capture = positional[0];
if (!capture) {
  const dir = 'data';
  const found = fs.existsSync(dir)
    ? fs.readdirSync(dir).filter(f => f.startsWith('phase3_chain_capture') && f.endsWith('.jsonl')).sort()
    : [];
  capture = found.length ? path.join(dir, found[found.length - 1]) : null;
}
if (!capture || !fs.existsSync(capture)) {
  console.error(`Capture file not found. Pass a path: node harness/verifyOnCapture.js <file.jsonl>`);
  process.exit(1);
}
if (!fs.existsSync(DB_PATH)) {
  console.error(`Instruments DB not found at ${DB_PATH}. Pass --db <path>.`);
  process.exit(1);
}
console.log(`Capture : ${capture}`);
console.log(`DB      : ${DB_PATH}`);
console.log(`r=${(R * 100).toFixed(2)}%  q=${(Q * 100).toFixed(2)}%  underlying=${UNDERLYING}\n`);

// ---- load instruments (defensive on column names) ----
const db = new Database(DB_PATH, { readonly: true, fileMustExist: true });
const cols = db.prepare(`PRAGMA table_info(instruments)`).all().map(c => c.name);
const need = ['instrument_token', 'tradingsymbol', 'strike', 'instrument_type', 'expiry'];
const missing = need.filter(c => !cols.includes(c));
if (missing.length) {
  console.error(`instruments table is missing expected columns: ${missing.join(', ')}`);
  console.error(`actual columns: ${cols.join(', ')}`);
  process.exit(1);
}
const hasName = cols.includes('name');
const rows = db.prepare(`SELECT * FROM instruments`).all();
db.close();

const meta = new Map(); // token -> {symbol, strike, type, expiry, name}
for (const r of rows) {
  meta.set(Number(r.instrument_token), {
    symbol: r.tradingsymbol,
    strike: Number(r.strike),
    type: r.instrument_type, // 'CE' | 'PE' | 'EQ' | 'FUT'
    expiry: r.expiry,        // 'YYYY-MM-DD'
    name: hasName ? r.name : undefined,
  });
}

// spot token: the underlying equity (no strike, type EQ/blank, matching symbol)
let spotToken = null;
for (const [tok, m] of meta) {
  const isEq = (m.type === 'EQ' || m.type === '' || m.type == null) && (!m.strike || m.strike === 0);
  if (isEq && (m.symbol === UNDERLYING || m.name === UNDERLYING)) { spotToken = tok; break; }
}
if (!spotToken && UNDERLYING === 'RELIANCE' && meta.has(738561)) spotToken = 738561; // known fallback
console.log(spotToken ? `Spot token: ${spotToken} (${meta.get(spotToken).symbol})` : `WARN: spot token not identified; relying on capture`);

// ---- replay: carry spot forward, keep latest solve per option token ----
const expiryMsCache = new Map();
function expiryToMs(expiry) {
  if (expiryMsCache.has(expiry)) return expiryMsCache.get(expiry);
  const ms = new Date(`${expiry}T15:30:00+05:30`).getTime(); // NSE F&O expire 15:30 IST
  expiryMsCache.set(expiry, ms);
  return ms;
}

let lastSpot = null;
let ticksSeen = 0, optionTicks = 0, spotTicks = 0;
const latest = new Map(); // token -> {price, out, tickMs, T}

const lines = fs.readFileSync(capture, 'utf8').split('\n');
for (const line of lines) {
  if (!line.trim()) continue;
  let t;
  try { t = JSON.parse(line); } catch { continue; }
  ticksSeen++;
  const tok = Number(t.instrument_token);
  const m = meta.get(tok);
  const tickMs = t.exchange_timestamp
    ? new Date(t.exchange_timestamp).getTime()
    : (t.capturedAt || Date.now());

  if (tok === spotToken || (m && (m.type === 'EQ'))) {
    if (t.last_price > 0) { lastSpot = t.last_price; spotTicks++; }
    continue;
  }
  if (!m || (m.type !== 'CE' && m.type !== 'PE')) continue;
  optionTicks++;
  if (!(lastSpot > 0) || !(t.last_price > 0)) continue;

  const T = Math.max((expiryToMs(m.expiry) - tickMs) / (365 * 24 * 3600 * 1000), 0);
  if (T <= 0) continue;
  const out = computeLeg({ strike: m.strike, type: m.type, T, last_price: t.last_price }, lastSpot, { r: R, q: Q });
  latest.set(tok, { strike: m.strike, type: m.type, expiry: m.expiry, price: t.last_price, spot: lastSpot, T, out });
}

console.log(`\nReplayed ${ticksSeen} ticks: ${spotTicks} spot, ${optionTicks} option. Last spot = ${lastSpot}\n`);
if (!latest.size) { console.error('No option legs solved — check spot token / expiry columns.'); process.exit(1); }

// ---- pick nearest expiry ----
const byExpiry = new Map();
for (const v of latest.values()) {
  if (!byExpiry.has(v.expiry)) byExpiry.set(v.expiry, []);
  byExpiry.get(v.expiry).push(v);
}
const nearest = [...byExpiry.keys()].sort()[0];
const chain = byExpiry.get(nearest);
console.log(`Nearest expiry: ${nearest}  (${chain.length} legs solved of that expiry)\n`);

// index by strike
const strikes = new Map(); // strike -> {CE, PE}
for (const v of chain) {
  if (!strikes.has(v.strike)) strikes.set(v.strike, {});
  strikes.get(v.strike)[v.type] = v;
}
const sortedStrikes = [...strikes.keys()].sort((a, b) => a - b);
const atmStrike = sortedStrikes.reduce((best, k) =>
  Math.abs(k - lastSpot) < Math.abs(best - lastSpot) ? k : best, sortedStrikes[0]);

// ---- print chain table (near ATM window) ----
const band = sortedStrikes.filter(k => Math.abs(k - lastSpot) <= 0.06 * lastSpot);
console.log('  strike |  CE ltp   CE IV   CE Δ  |  PE ltp   PE IV   PE Δ  | F_impl  q_impl');
console.log('  ' + '-'.repeat(78));
const fmt = (x, w, d = 2) => (x == null || Number.isNaN(x) ? '—' : x.toFixed(d)).padStart(w);
const pct = (x) => (x == null || Number.isNaN(x) ? '—' : (x * 100).toFixed(1) + '%').padStart(6);
const impliedForwards = [];
for (const k of band) {
  const c = strikes.get(k).CE, p = strikes.get(k).PE;
  let Fimpl = null, qimpl = null;
  if (c && p) {
    Fimpl = (c.price - p.price) * Math.exp(R * c.T) + k;
    qimpl = R - Math.log(Fimpl / lastSpot) / c.T;
    if (Math.abs(k - lastSpot) <= 0.03 * lastSpot) impliedForwards.push({ k, Fimpl, qimpl });
  }
  const mark = k === atmStrike ? '*' : ' ';
  console.log(
    `${mark} ${String(k).padStart(6)} | ${fmt(c?.price, 7)}  ${pct(c?.out.iv)}  ${fmt(c?.out.delta, 5)} |` +
    ` ${fmt(p?.price, 7)}  ${pct(p?.out.iv)}  ${fmt(p?.out.delta, 5)} |` +
    ` ${fmt(Fimpl, 7)} ${pct(qimpl)}`
  );
}

// ---- diagnostics ----
console.log('\n=== Diagnostics ===');
const atm = strikes.get(atmStrike);
if (atm?.CE && atm?.PE) {
  const gap = Math.abs(atm.CE.out.iv - atm.PE.out.iv);
  console.log(`ATM strike ${atmStrike} (spot ${lastSpot}):  CE IV ${(atm.CE.out.iv*100).toFixed(2)}%  PE IV ${(atm.PE.out.iv*100).toFixed(2)}%  gap ${(gap*100).toFixed(2)} vol pts`);
}
if (impliedForwards.length) {
  const meanQ = impliedForwards.reduce((s, x) => s + x.qimpl, 0) / impliedForwards.length;
  const meanF = impliedForwards.reduce((s, x) => s + x.Fimpl, 0) / impliedForwards.length;
  console.log(`Parity-implied forward (near-ATM mean): ${meanF.toFixed(2)}  vs spot ${lastSpot}`);
  console.log(`  => market-implied carry q ≈ ${(meanQ*100).toFixed(2)}%  (you are feeding q=${(Q*100).toFixed(2)}%)`);
  console.log(`  => ${Math.abs(meanQ) < 0.01 ? 'q=0 is well justified for this tenor ✅' : 'consider feeding this q (or the forward) — smile is tilted ⚠'}`);
}

// ---- sanity assertions (over the liquid band, both legs solved) ----
console.log('\n=== Sanity checks ===');
let pass = 0, fail = 0;
const chk = (name, ok, detail = '') => { ok ? pass++ : fail++; console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? '  — ' + detail : ''}`); };

const solvedBoth = band.filter(k => strikes.get(k).CE?.out.iv > 0 && strikes.get(k).PE?.out.iv > 0);
chk('≥5 near-ATM strikes solved on both legs', solvedBoth.length >= 5, `${solvedBoth.length} strikes`);

if (atm?.CE && atm?.PE) {
  chk('ATM IV in [3%,150%]', atm.CE.out.iv > 0.03 && atm.CE.out.iv < 1.5, `${(atm.CE.out.iv*100).toFixed(1)}%`);
  chk('ATM CE≈PE IV (gap < 3 vol pts)', Math.abs(atm.CE.out.iv - atm.PE.out.iv) < 0.03,
    `${(Math.abs(atm.CE.out.iv - atm.PE.out.iv)*100).toFixed(2)} pts`);
}
// delta monotonicity over solved band
const ceD = solvedBoth.map(k => strikes.get(k).CE.out.delta);
const peD = solvedBoth.map(k => strikes.get(k).PE.out.delta);
const nonIncr = arr => arr.every((v, i) => i === 0 || v <= arr[i - 1] + 1e-6);
chk('CE delta non-increasing in strike', nonIncr(ceD));
chk('PE delta non-increasing in strike', nonIncr(peD));
// gamma peaks near ATM
const gammas = solvedBoth.map(k => ({ k, g: strikes.get(k).CE.out.gamma }));
if (gammas.length) {
  const peak = gammas.reduce((b, x) => x.g > b.g ? x : b, gammas[0]);
  chk('gamma peaks near ATM', Math.abs(peak.k - atmStrike) <= 2 * (sortedStrikes[1] - sortedStrikes[0] || 5),
    `peak at ${peak.k}, ATM ${atmStrike}`);
}
// call-put delta parity at ATM (e^{-qT})
if (atm?.CE && atm?.PE) {
  const parity = atm.CE.out.delta - atm.PE.out.delta;
  chk('CE Δ − PE Δ ≈ e^{-qT}', Math.abs(parity - Math.exp(-Q * atm.CE.T)) < 1e-3, `got ${parity.toFixed(4)}`);
}

console.log(`\n${'='.repeat(40)}`);
console.log(`Sanity: PASS ${pass} / FAIL ${fail}`);
console.log(fail === 0 ? 'Calc engine looks correct on real data ✅' : 'Investigate failures above ⚠');
