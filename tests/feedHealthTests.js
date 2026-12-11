'use strict';

// GATE 12a — feed health: rate-relative staleness (12.2) + the network-vs-market
// discriminator (12.3).
//
// Same discipline as the calc engine and the B2 gate: every expected number is
// derived by hand in the comments, on synthetic ticks, so a formula regression
// fails HERE rather than in a live session.
//
// Three of these tests exist because the obvious implementation was wrong, and
// the data said so. They are regressions against real mistakes, not decoration:
//   §4  batching collapses a median-of-intervals to ~0  (93 false flags on Run-1)
//   §2  gapDiag's `exchGap > 2000` misfires AT 2000ms   (7 false NETWORKs on Run-3)
//   §7  a 60s time window cannot measure a 60s instrument (reinstates the Phase 8 bug)
//
// The real-capture anchors (Run-1 -> exactly 1 NETWORK, Run-2 -> 0, Run-3 -> 0)
// live in harness/feedReplay.js, not here: data/ is git-ignored, so a test that
// needed those files could not run on a clean checkout.

const F = require('../calc-engine/feedHealth');

let pass = 0, fail = 0;
const fails = [];
const chk = (n, c, d = '') => {
  if (c) pass++; else { fail++; fails.push(`${n} :: ${d}`); }
  console.log(`  [${c ? 'PASS' : 'FAIL'}] ${n}${d ? '  ' + d : ''}`);
};
const approx = (a, b, tol = 1e-9) => a != null && b != null && Math.abs(a - b) <= tol;

const TOK = 738561;

console.log('=== 1. exchangeMs — parse, or admit you cannot ===');
{
  chk('ISO string', F.exchangeMs('2026-07-08T06:55:53.000Z') === Date.parse('2026-07-08T06:55:53.000Z'));
  chk('Date object', F.exchangeMs(new Date(1700000000000)) === 1700000000000);
  chk('epoch number', F.exchangeMs(1700000000000) === 1700000000000);
  chk('null -> null', F.exchangeMs(null) === null);
  chk('undefined -> null', F.exchangeMs(undefined) === null);
  chk('garbage -> null (never a guess)', F.exchangeMs('not a date') === null);
  chk('invalid Date -> null', F.exchangeMs(new Date('nope')) === null);
}

console.log('\n=== 2. classifyGap — the discriminator (12.3) ===');
{
  // THE BUG THIS PHASE EXISTS TO KILL. On the thin afternoon the market ticks
  // every ~2s, so local=2001 and exch=2000. gapDiag asks `exchGap > 2000`, which
  // is FALSE at exactly 2000, and blames the network. It does this 7 times in
  // data/phase2_capture_2026-07-08T08-09-36.jsonl. Comparing the gaps to EACH
  // OTHER (divergence 1ms) instead of to a constant is the fix.
  const thin = F.classifyGap({ localGap: 2001, exchGap: 2000 });
  chk('the gapDiag boundary case: local 2001 / exch 2000 -> MARKET', thin.verdict === F.MARKET, thin.verdict);
  chk('...with a 1ms divergence', thin.divergence === 1, `${thin.divergence}`);

  // The genuine Run-1 stall, line 1501: we heard nothing for 16.7s while the
  // exchange stamped inside the same second. div = 16684 - 0 = 16684.
  const stall = F.classifyGap({ localGap: 16684, exchGap: 0 });
  chk('the real Run-1 stall: local 16684 / exch 0 -> NETWORK', stall.verdict === F.NETWORK, stall.verdict);
  chk('...divergence 16684ms', stall.divergence === 16684, `${stall.divergence}`);

  // Run-1 line 120: a 34.6s lull the exchange shared (34.0s). div = 579 -> MARKET.
  chk('a long lull the exchange shared -> MARKET', F.classifyGap({ localGap: 34579, exchGap: 34000 }).verdict === F.MARKET);

  // Run-1 line 1529: exchange gap LARGER than ours — we caught up on buffered
  // ticks. div = 2462 - 4000 = -1538. Negative divergence is never our fault.
  const caughtUp = F.classifyGap({ localGap: 2462, exchGap: 4000 });
  chk('negative divergence (we caught up) -> MARKET', caughtUp.verdict === F.MARKET, caughtUp.verdict);
  chk('...divergence -1538ms', caughtUp.divergence === -1538, `${caughtUp.divergence}`);

  // tolMs is a strict >, and 2000 is exactly the quantisation noise floor.
  chk('divergence exactly at tol (2000) -> MARKET (strict >)', F.classifyGap({ localGap: 5000, exchGap: 3000 }).verdict === F.MARKET);
  chk('divergence 2001 -> NETWORK', F.classifyGap({ localGap: 5001, exchGap: 3000 }).verdict === F.NETWORK);

  // No exchange stamp = no discriminator. Say so.
  chk('missing exchGap -> UNKNOWN', F.classifyGap({ localGap: 9999, exchGap: null }).verdict === F.UNKNOWN);
  chk('...and gives a reason', /no exchange timestamp/.test(F.classifyGap({ localGap: 9999, exchGap: null }).reason));
  chk('missing localGap -> UNKNOWN', F.classifyGap({ localGap: null, exchGap: 0 }).verdict === F.UNKNOWN);
}

console.log('\n=== 3. the rhythm: mean inter-tick interval, hand-checked ===');
{
  // floorMs 0 isolates the estimator from the floor (the floor gets its own test).
  const t = new F.TickRateTracker({ floorMs: 0 });
  // ticks at 0,100,200,300,400 -> 5 samples, 4 intervals of 100ms.
  // span = 400-0 = 400 ; expected = span/(n-1) = 400/4 = 100ms exactly.
  [0, 100, 200, 300, 400].forEach((ms) => t.observe(TOK, ms, ms));
  chk('expected = 400/4 = 100ms', approx(t.expectedIntervalMs(TOK), 100), `${t.expectedIntervalMs(TOK)}`);

  // threshold = max(k*expected, floor) = max(5*100, 0) = 500ms
  const at400 = t.staleness(TOK, 400);
  chk('threshold = 5 x 100 = 500ms', at400.threshold === 500, `${at400.threshold}`);
  chk('age 0 -> not stale', at400.stale === false);
  chk('known = true once the rhythm is measured', at400.known === true);

  // age exactly 500 -> `stale` is a strict >, so 500 is NOT stale; 501 is.
  chk('age exactly 500 (== threshold) -> not stale', t.staleness(TOK, 900).stale === false);
  chk('age 501 -> stale', t.staleness(TOK, 901).stale === true);
  chk('ratio at age 500 = 5.0x', approx(t.staleness(TOK, 900).ratio, 5));
}

console.log('\n=== 4. BATCH IMMUNITY — finding #1, the estimator that failed ===');
{
  // Kite delivers ticks in batches sharing a millisecond. A rolling MEDIAN of
  // inter-tick intervals sees mostly 0ms gaps and collapses to ~1ms; k x 1ms is
  // ~5ms, so every normal 500ms gap reads as a 100x stall. That produced 93 FALSE
  // FLAGS on Run-1 and is why this module takes the MEAN over a span instead.
  const t = new F.TickRateTracker({ floorMs: 0 });
  // 3 ticks at each of 0,500,1000,1500,2000 -> 15 samples, span 2000.
  // A median of the 14 intervals would be 0 (ten of them are 0ms).
  // The mean is span/(n-1) = 2000/14 = 142.857ms — batching moved neither the
  // span nor the count, so the mean rides through it.
  for (const base of [0, 500, 1000, 1500, 2000]) {
    for (let i = 0; i < 3; i++) t.observe(TOK, base, base);
  }
  const exp = t.expectedIntervalMs(TOK);
  chk('expected = 2000/14 = 142.857ms', approx(exp, 2000 / 14, 1e-9), `${exp}`);
  chk('did NOT collapse toward 0 (the median failure)', exp > 100, `${exp}`);

  // threshold = 5 * 142.857 = 714.3ms, so the next NORMAL 500ms gap must pass.
  // Under the median estimator this gap flagged. It must not here.
  const g = t.observe(TOK, 2500, 2500);
  chk('a normal 500ms gap after batches -> NOT stale', g.stale === false, `threshold ${g.threshold && g.threshold.toFixed(1)}`);

  // Degenerate: every retained sample in ONE instant. There is no rate to read,
  // so refuse to judge rather than divide by a zero span.
  const t2 = new F.TickRateTracker({ floorMs: 0 });
  for (let i = 0; i < 10; i++) t2.observe(TOK, 5000, 5000);
  chk('all samples in one instant -> expected null (no rate to read)', t2.expectedIntervalMs(TOK) === null);
  chk('...and staleness says known:false, not stale', t2.staleness(TOK, 9999).known === false);
}

console.log('\n=== 5. warm-up: refuse to judge what you have not measured ===');
{
  const t = new F.TickRateTracker();
  chk('never seen -> known:false', t.staleness(TOK, 1000).known === false);
  chk('never seen -> reason says so', /never seen/.test(t.staleness(TOK, 1000).reason));
  chk('never seen -> expectedIntervalMs null', t.expectedIntervalMs(TOK) === null);

  // minTicks = 5 by default; 4 ticks is not enough to claim a rhythm.
  [0, 100, 200, 300].forEach((ms) => t.observe(TOK, ms, ms));
  const st = t.staleness(TOK, 400);
  chk('4 ticks (< minTicks 5) -> known:false', st.known === false, `${st.expectedMs}`);
  chk('...reason says warming up', /warming up/.test(st.reason), st.reason);
  chk('...and NOT reported stale (unknown != stale)', st.stale === false);
  chk('first tick returns no gap (a gap needs two points)', new F.TickRateTracker().observe(TOK, 0, 0) === null);

  t.observe(TOK, 400, 400);        // the 5th
  chk('5th tick -> known:true', t.staleness(TOK, 400).known === true);
}

console.log('\n=== 6. a stall cannot hide itself, however long it runs ===');
{
  const t = new F.TickRateTracker({ floorMs: 0 });
  [0, 100, 200, 300, 400].forEach((ms) => t.observe(TOK, ms, ms));

  // The rhythm is read from TICK HISTORY, never from "now". If the estimator
  // measured span to `now` instead, a 5s silence would read as (5400-0)/5 =
  // 1080ms, inflating the threshold to 5.4s and MASKING the very stall.
  const st = t.staleness(TOK, 5400);
  chk('expected still 100ms at age 5000 (not inflated to 1080)', approx(st.expectedMs, 100), `${st.expectedMs}`);
  chk('...so the stall is caught', st.stale === true);

  // A time-WINDOWED estimator loses the rhythm entirely once the silence exceeds
  // the window — reporting "cannot say" for a 10-minute disconnect, exactly when
  // it most needs to say "stale". Ageing samples tick-to-tick avoids that.
  const far = t.staleness(TOK, 600000);
  chk('after a 10-MINUTE silence, rhythm survives -> known:true', far.known === true, far.reason || '');
  chk('...and it is stale, not "unknown"', far.stale === true);
  chk('...expected still 100ms', approx(far.expectedMs, 100), `${far.expectedMs}`);
}

console.log('\n=== 7. slow instruments — the Phase 8 --fut-stale-ms carry (12.2) ===');
{
  // Phase 8 live: back-month futures tick rarely, fell outside the flat 5s window,
  // and their legs silently dropped to a spot basis ~13pts wrong. The known fix was
  // a separate ~60s futures window. Rate-relative staleness should make that
  // unnecessary — the instrument's own rhythm should size its own window.
  //
  // THIS IS WHY sampleCount IS COUNT-BASED. A fixed 60s time window cannot measure
  // an instrument slower than the window: a once-a-minute future never gathers
  // minTicks inside 60s, reports "warming up" forever, and falls back to the flat
  // threshold — reinstating the exact bug. (Verified: it did.)
  const t = new F.TickRateTracker();
  const FUT = 12345;
  for (let i = 0; i <= 10; i++) t.observe(FUT, i * 60000, i * 60000);   // one tick a minute
  const last = 10 * 60000;

  chk('a once-a-minute future: expected = 60,000ms', approx(t.expectedIntervalMs(FUT), 60000), `${t.expectedIntervalMs(FUT)}`);
  const st = t.staleness(FUT, last + 90000);
  chk('...threshold = 5 x 60s = 300s', st.threshold === 300000, `${st.threshold}`);
  chk('...90s old -> FRESH on its own rhythm (flat 5s called this stale)', st.stale === false && st.known === true);
  chk('...400s old -> stale (even a slow future expires eventually)', t.staleness(FUT, last + 400000).stale === true);

  // maxAgeMs: a busy morning must not define a thin afternoon's rhythm. One tick
  // at 0, then five ~11 min later. cutoff = newest - 600000 = 100400, so the
  // sample at 0 is dropped: expected = 400/4 = 100, not (700400-0)/5 = 140,080.
  const t2 = new F.TickRateTracker({ floorMs: 0 });
  t2.observe(TOK, 0, 0);
  [700000, 700100, 700200, 700300, 700400].forEach((ms) => t2.observe(TOK, ms, ms));
  chk('samples >maxAgeMs behind the newest tick are dropped', approx(t2.expectedIntervalMs(TOK), 100), `${t2.expectedIntervalMs(TOK)}`);
}

console.log('\n=== 8. the floor: never flap on a fast instrument ===');
{
  // Default floorMs 2000. A leg ticking every 100ms would otherwise get a 500ms
  // threshold and flag constantly on ordinary jitter.
  const t = new F.TickRateTracker();
  [0, 100, 200, 300, 400].forEach((ms) => t.observe(TOK, ms, ms));
  const st = t.staleness(TOK, 400);
  chk('threshold = max(5 x 100, floor 2000) = 2000 (floor wins)', st.threshold === 2000, `${st.threshold}`);
  chk('age 1500 -> not stale (floor protects)', t.staleness(TOK, 1900).stale === false);
  chk('age 2500 -> stale', t.staleness(TOK, 2900).stale === true);
}

console.log('\n=== 9. isFreshFn — the policy pipeline/core.js injects ===');
{
  const t = new F.TickRateTracker({ floorMs: 0 });
  const isFresh = t.isFreshFn(5000);          // fallback = today's flat --stale-ms

  // While warming up it must degrade to TODAY's behaviour, not to "unknown":
  // an unmeasured instrument keeps the flat 5s rule.
  t.observe(TOK, 0, 0);
  chk('warming up -> falls back to flat staleMs (fresh inside 5s)', isFresh(TOK, 4000, 0) === true);
  chk('warming up -> falls back to flat staleMs (stale past 5s)', isFresh(TOK, 6000, 0) === false);

  // Once the rhythm is known, the rate-relative rule takes over: 100ms rhythm ->
  // 500ms threshold, so 1s of silence is stale even though the flat rule says fresh.
  [100, 200, 300, 400].forEach((ms) => t.observe(TOK, ms, ms));
  chk('known rhythm -> rate-relative wins over the flat rule', isFresh(TOK, 1400, 400) === false);
  chk('known rhythm -> fresh inside its own threshold', isFresh(TOK, 800, 400) === true);
}

console.log('\n=== 10. bounded memory (this runs for a whole session) ===');
{
  const t = new F.TickRateTracker({ sampleCount: 30 });
  for (let i = 0; i < 5000; i++) t.observe(TOK, i * 100, i * 100);
  const s = t.byToken.get(TOK);
  chk('retained samples capped at sampleCount', s.times.length <= 30, `${s.times.length}`);
  chk('...and the rhythm is still right (100ms)', approx(t.expectedIntervalMs(TOK), 100), `${t.expectedIntervalMs(TOK)}`);
  chk('one entry per token', t.tokenCount === 1);
  t.observe(999, 0, 0);
  chk('a second token gets its own state', t.tokenCount === 2);
}

console.log('\n=== 11. purity — no I/O, no clock, no globals ===');
{
  // The engine must be a function of its inputs. Same discipline as the B2 engine:
  // if it ever reaches for Date.now() or a DB, the whole replay/test story breaks.
  const raw = require('fs').readFileSync(require.resolve('../calc-engine/feedHealth'), 'utf8');
  // Strip comments first — the prose explains the clock it does NOT read, and
  // matching that would be a false alarm about the very discipline being checked.
  const code = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  chk('never reads the clock (no Date.now)', !/Date\.now\s*\(/.test(code));
  chk('no require() at all — nothing to do I/O with', !/require\s*\(/.test(code));

  // Same inputs -> same outputs, twice.
  const build = () => { const t = new F.TickRateTracker(); [0, 100, 200, 300, 400, 500].forEach((m) => t.observe(TOK, m, m)); return t.staleness(TOK, 3000); };
  chk('deterministic: identical input -> identical output', JSON.stringify(build()) === JSON.stringify(build()));
}

console.log(`\n${'='.repeat(52)}`);
console.log(`PASS ${pass}  /  FAIL ${fail}`);
if (fail) { console.log('FAILURES:'); fails.forEach((f) => console.log('  - ' + f)); }
console.log(fail === 0 ? 'GATE 12a (feed health): PASS ✅' : 'GATE 12a (feed health): FAIL ❌');
process.exit(fail === 0 ? 0 : 1);
