'use strict';

// ---------------------------------------------------------------------------
// FEED HEALTH (Phase 12) — is the feed broken, or is the market just quiet?
//
// The monitor's honesty depends on telling those two apart. A flat threshold
// cannot: a 3s silence is normal on a 1-tick/2s afternoon and a real stall on a
// 6-tick/s morning. So staleness here is RATE-RELATIVE (12.2) — measured against
// each instrument's OWN recent rhythm — and the network-vs-market call (12.3) is
// made by comparing our local silence to the exchange's.
//
// TWO SEPARATE QUESTIONS, deliberately kept apart:
//   staleness()    is this quote too old to trust?   -> LIVE / HELD / STALE
//   classifyGap()  if it is, whose fault?            -> NETWORK / MARKET
// A quote can be honestly stale because the market is quiet. That is not a feed
// fault, and saying so is the whole point of the phase.
//
// THREE FINDINGS FROM THE DATA SHAPED THIS (each re-checked in feedHealthTests):
//
// 1. A rolling MEDIAN OF INTER-TICK INTERVALS does not work. Kite delivers ticks
//    in BATCHES that share a millisecond, so the median collapses to ~1ms, k x
//    median becomes ~3ms, and every normal 500ms gap looks like a 500x stall:
//    93 false flags on the 2026-07-08 Run-1 capture. Counting ticks over a fixed
//    TIME SPAN is immune to batching by construction, so that is what we do.
//
// 2. Testing the exchange gap against a constant is unreliable AT the constant.
//    `exchange_timestamp` is SECOND-RESOLUTION, so on a calm ~2s-per-tick
//    afternoon the exchange gap reads exactly 2000ms, and `exchGap > 2000` is
//    false -> the gap gets blamed on the network. That is ingestion/gapDiag.js's
//    bug, and it mislabels 7 of 10 gaps in the thin-afternoon capture. We compare
//    the two gaps RELATIVELY instead (see classifyGap).
//
// 3. The real stall is not subtle once measured correctly. In Run-1 the genuine
//    network stall diverges by 16,684ms; every market lull diverges by <600ms.
//
// PURE: no I/O, no clock, no globals. Callers pass timestamps in. Same discipline
// as calc-engine/blackScholes.js and calc-engine/microstructure.js.
// ---------------------------------------------------------------------------

// Defaults, chosen from a sweep over the three Phase 2 captures rather than
// intuition. Every combination of k in {4,5,6,8} x windowMs in {30s,60s} passes
// the gate, so these sit on a broad plateau, not a knife edge:
//
//   capture                        flags   NETWORK   what it is
//   06-55-53 (Run-1)                 4        1      the real 16.7s stall, caught
//   07-34-45 (Run-2)                 0        0      the clean run, silent
//   08-09-36 (Run-3)                 2        0      thin afternoon, no false alarm
//
const DEFAULTS = {
  // Silence beyond k x the instrument's own expected interval is stale. 5 is
  // mid-plateau: clear of normal jitter, well under the 32x the real stall hit.
  k: 5,
  // How many recent ticks define "recent rhythm".
  //
  // COUNT-based, not time-based, and that is load-bearing. A fixed 60s window
  // cannot measure an instrument slower than the window: a back-month future
  // ticking once a minute would never accumulate minTicks inside it, would report
  // "warming up" forever, and would fall back to the flat threshold — reinstating
  // the exact Phase 8 bug this is meant to fix (verified: it did). Counting the
  // last N ticks makes the lookback scale with the instrument: ~19s of history for
  // a 1.6/s equity, ~10min for a once-a-minute future.
  sampleCount: 30,
  // Below this many ticks we have no idea what "normal" is for this instrument,
  // so we return null and REFUSE TO JUDGE rather than guess.
  minTicks: 5,
  // Ceiling on how far back a sample may sit BEHIND THE NEWEST TICK. Stops a busy
  // morning from defining the rhythm of a thin afternoon. Measured tick-to-tick,
  // never against "now", so a stall cannot age out the very history that proves
  // it is a stall.
  maxAgeMs: 600000,
  // Never call anything stale below this, however fast the instrument ticks. A leg
  // printing 20/s would otherwise get a 250ms threshold and flap constantly. It is
  // also the backstop for the degenerate all-in-one-batch window (finding #1).
  floorMs: 2000,
  // NETWORK requires local silence to exceed exchange silence by this much.
  // DERIVED, not picked: exchange stamps quantise to 1s, so a PAIR of them can be
  // off by ~2000ms between them. Anything under that is quantisation noise, not
  // evidence. This is the direct fix for finding #2.
  tolMs: 2000,
};

const NETWORK = 'NETWORK';
const MARKET = 'MARKET';
const UNKNOWN = 'UNKNOWN';

// Parse a Kite `exchange_timestamp` (Date | string | epoch ms) to epoch ms.
// Returns null when absent or unparseable — the caller must not guess.
function exchangeMs(v) {
  if (v == null) return null;
  if (v instanceof Date) { const t = v.getTime(); return Number.isFinite(t) ? t : null; }
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const t = new Date(v).getTime();
  return Number.isFinite(t) ? t : null;
}

// 12.3 — the network-vs-market discriminator.
//
// Compares how long WE went silent against how long the EXCHANGE went silent
// across the same gap. If the exchange kept stamping while we heard nothing, the
// silence was ours: NETWORK. If both were quiet, the market was quiet: MARKET.
//
//   divergence = localGap - exchGap
//   divergence >  tolMs -> NETWORK   (we stalled; the exchange moved on)
//   otherwise           -> MARKET    (both quiet, within quantisation noise)
//
// A NEGATIVE divergence (exchange gap larger than ours) means we caught up on
// buffered ticks — still MARKET, never a fault.
function classifyGap({ localGap, exchGap, tolMs = DEFAULTS.tolMs } = {}) {
  if (!Number.isFinite(localGap)) {
    return { verdict: UNKNOWN, divergence: null, reason: 'no local gap' };
  }
  // No exchange stamp = no discriminator. Say so; do not fall back to a guess.
  if (!Number.isFinite(exchGap)) {
    return { verdict: UNKNOWN, divergence: null, reason: 'no exchange timestamp to compare' };
  }
  const divergence = localGap - exchGap;
  return divergence > tolMs
    ? { verdict: NETWORK, divergence, reason: `local silence exceeded exchange silence by ${Math.round(divergence)}ms` }
    : { verdict: MARKET, divergence, reason: 'the exchange was quiet too' };
}

// Per-instrument tick-rate tracker. One entry per token, bounded.
//
// Batch-immune BY CONSTRUCTION (finding #1): it counts ticks across a trailing
// TIME SPAN, so it does not care how they clump inside it.
class TickRateTracker {
  constructor(opts = {}) {
    const o = { ...DEFAULTS, ...opts };
    this.k = o.k;
    this.sampleCount = o.sampleCount;
    this.minTicks = o.minTicks;
    this.maxAgeMs = o.maxAgeMs;
    this.floorMs = o.floorMs;
    this.tolMs = o.tolMs;
    this.byToken = new Map();
  }

  _get(token) {
    let s = this.byToken.get(token);
    if (!s) {
      s = { times: [], lastMs: null, lastExchMs: null, ticks: 0 };
      this.byToken.set(token, s);
    }
    return s;
  }

  // Mean inter-tick interval over the retained samples — the instrument's rhythm.
  //
  // Depends ONLY on tick history, never on "now". That is what makes a stall
  // unable to inflate the very estimate used to detect it, and it means a silence
  // of any length still has a rhythm to be judged against (a time-windowed
  // estimator loses that the moment the silence exceeds the window).
  //
  // n samples is n-1 observed intervals, so the mean is span/(n-1) — exactly the
  // arithmetic mean of those intervals, and hand-verifiable.
  //
  // The MEAN, not the median: finding #1. Batching drags a median to ~0 but leaves
  // span and count almost untouched, so the mean rides through it.
  // Returns null when there is not enough to have an opinion.
  _expected(s) {
    const n = s.times.length;
    if (n < this.minTicks) return null;
    const span = s.times[n - 1] - s.times[0];
    // Every retained sample landed in the same instant: one batch and nothing
    // else. There is no rate to read from that — the floor covers this case.
    if (!(span > 0)) return null;
    return span / (n - 1);
  }

  // Keep the last `sampleCount` ticks, and drop any sitting further than
  // `maxAgeMs` BEHIND THE NEWEST TICK. Ageing tick-to-tick (not against "now")
  // is deliberate: during a stall nothing ages out, so the pre-stall rhythm — the
  // right thing to judge the stall against — survives intact.
  _trim(s) {
    if (s.times.length > this.sampleCount) s.times.splice(0, s.times.length - this.sampleCount);
    const newest = s.times[s.times.length - 1];
    const cutoff = newest - this.maxAgeMs;
    let i = 0;
    while (i < s.times.length - 1 && s.times[i] < cutoff) i++;
    if (i > 0) s.times.splice(0, i);
  }

  // Record one tick. `localMs` is our receive time (Date.now() live, capturedAt on
  // replay). `exchMs` is the exchange stamp in ms, or null.
  //
  // Returns the gap this tick closed, already classified — null on the first tick
  // for a token, since a gap needs two points.
  observe(token, localMs, exchMs = null) {
    if (!Number.isFinite(localMs)) return null;
    const s = this._get(token);
    const prevMs = s.lastMs;
    const prevExch = s.lastExchMs;

    // Judge the gap against the rhythm measured BEFORE it — read the estimate
    // while `s.times` still holds only the history preceding this tick.
    const expectedMs = prevMs != null ? this._expected(s) : null;

    s.times.push(localMs);
    s.ticks++;
    s.lastMs = localMs;
    s.lastExchMs = Number.isFinite(exchMs) ? exchMs : null;
    this._trim(s);

    if (prevMs == null) return null;

    const localGap = localMs - prevMs;
    const exchGap = (Number.isFinite(exchMs) && Number.isFinite(prevExch)) ? exchMs - prevExch : null;
    const threshold = expectedMs != null ? Math.max(this.k * expectedMs, this.floorMs) : null;
    const stale = threshold != null && localGap > threshold;

    const cls = stale
      ? classifyGap({ localGap, exchGap, tolMs: this.tolMs })
      : { verdict: null, divergence: Number.isFinite(exchGap) ? localGap - exchGap : null, reason: null };

    return {
      token, localGap, exchGap, expectedMs, threshold, stale,
      ratio: expectedMs > 0 ? localGap / expectedMs : null,
      verdict: cls.verdict, divergence: cls.divergence, reason: cls.reason,
    };
  }

  // The instrument's measured rhythm, or null while warming up. Public: the
  // pipeline uses this to size each instrument's own window.
  expectedIntervalMs(token) {
    const s = this.byToken.get(token);
    if (!s || s.lastMs == null) return null;
    return this._expected(s);
  }

  // 12.2 — is this instrument's last quote too old, judged against its OWN rhythm?
  //
  // This is what replaces the flat `--stale-ms`. It also subsumes the separate
  // futures window Phase 8 wanted (`--fut-stale-ms`): a back-month future that
  // ticks once a minute has expectedMs ~60,000, so its threshold becomes ~5 min on
  // its own — no special case, no new flag. The instrument's rhythm sets its window.
  //
  // `known:false` means never seen or still warming up: the caller must NOT read
  // that as fresh OR as stale — it means we cannot say.
  staleness(token, nowMs) {
    const s = this.byToken.get(token);
    if (!s || s.lastMs == null) {
      return { known: false, ageMs: null, expectedMs: null, threshold: null, ratio: null, stale: false, reason: 'never seen' };
    }
    const ageMs = nowMs - s.lastMs;
    const expectedMs = this._expected(s);
    if (expectedMs == null) {
      return {
        known: false, ageMs, expectedMs: null, threshold: null, ratio: null, stale: false,
        reason: "warming up — too few ticks to know this instrument's rhythm",
      };
    }
    const threshold = Math.max(this.k * expectedMs, this.floorMs);
    return {
      known: true, ageMs, expectedMs, threshold,
      ratio: expectedMs > 0 ? ageMs / expectedMs : null,
      stale: ageMs > threshold,
      reason: null,
    };
  }

  // Convenience for the cycle path: the freshness POLICY that pipeline/core.js
  // injects, with the same signature as its built-in default. Falls back to the
  // caller's flat `staleMs` while an instrument is still warming up, so behaviour
  // degrades to today's rather than to "unknown".
  isFreshFn(fallbackStaleMs) {
    return (token, nowMs, tMs) => {
      const st = this.staleness(token, nowMs);
      if (!st.known) return (nowMs - tMs) <= fallbackStaleMs;
      return !st.stale;
    };
  }

  get tokenCount() { return this.byToken.size; }
}

module.exports = {
  DEFAULTS, NETWORK, MARKET, UNKNOWN,
  exchangeMs, classifyGap, TickRateTracker,
};
