'use strict';

// ---------------------------------------------------------------------------
// Phase 7 — MARKET STATE (the tick reducer).
//
// The only difference between a live run and a replay run is WHERE ticks come
// from and WHAT CLOCK stamps them. The reduction of a raw Kite tick into the
// per-instrument state that computeCycle reads is IDENTICAL for both — so it
// lives here, once, and both sources feed it.
//
// This is the exact onTick logic from harness/liveGreeks.js, with the clock
// lifted out to a parameter: live passes Date.now(); replay passes the tick's
// own capture timestamp (a virtual clock), which is what makes replay
// deterministic and independent of machine speed.
// ---------------------------------------------------------------------------

const { midFromTick, spreadFromTick } = require('./core');

class MarketState {
  //   spotToken:          the underlying equity token
  //   futTokenToExpiry:   Map(futureToken -> option expiry it prices)
  //   legExpiry:          Map(optionToken -> its expiry)
  //   onTick:             optional per-tick observer (Phase 10.7). The
  //     microstructure engine needs EVERY snapshot — OFI is defined on
  //     consecutive books, and a wall that appears and vanishes between two 1 Hz
  //     cycles would be missed entirely — so it hooks here, not the cycle path.
  //     Both sources feed ingest(), so this one hook serves live and replay.
  // ignoreUntradedQuotes (P9-17, D22 — MCX): an OPTION tick with no two-sided book whose contract hasn't traded today
  // (volume_traded 0) carries a 'last price' that isn't a trade (GOLD 29-Jan, 3-Dec: it implied a forward 3.7 % off) —
  // leave the leg unsolved rather than invent an IV from it. Default off: NSE exactly as before.
  constructor({ spotToken, futTokenToExpiry, legExpiry, onTick = null, ignoreUntradedQuotes = false }) {
    this.ignoreUntradedQuotes = !!ignoreUntradedQuotes;
    this.spotToken = spotToken;
    this.futTokenToExpiry = futTokenToExpiry || new Map();
    this.legExpiry = legExpiry || new Map();
    this.onTickObserver = onTick;
    this.observerErrors = 0;

    this.spot = null;
    this.spotMs = 0;
    this.futs = new Map();          // expiry -> { px, tMs }
    this.state = new Map();         // token  -> { px, tMs, seq, uSpot, uFut, spread }
    this.solvedState = new Map();   // token  -> { iv, ivAsOf, ivU, seq }  (persists across cycles)
    // Phase 9.6 — last raw 5x5 book per token, for the depth ladder. computeCycle
    // rows carry only `spread`, not the book, and the sacred core is not changing
    // for a UI feature — so the ladder's data is retained here instead. Bounded:
    // one entry per subscribed token (~207), overwritten in place.
    this.depth = new Map();         // token  -> { buy: [...], sell: [...] }
    // P5-02 (GEX) — latest OPEN INTEREST per token, as Kite sends it on FULL-mode ticks (`oi`;
    // quote/ltp ticks carry none). Kept like the book: before the price guard, because a tick
    // can carry fresh OI even when its price is unusable. Bounded: one entry per token.
    this.oi = new Map();            // token  -> { oi, tMs, dayHigh, dayLow }
    this.seq = 0;
    this.ticksIngested = 0;
  }

  // Apply one raw tick, stamped at nowMs (Date.now() live, tick timestamp replay).
  ingest(tick, nowMs) {
    const tok = tick.instrument_token;

    // --- per-tick observer (10.7) ---
    // Fired FIRST, before any branch: ingest returns early for spot/future ticks,
    // for repeated identical quotes, and for ticks with no usable mid — but the
    // microstructure engine needs ALL of those (the 1290 wall was on the SPOT
    // book; a repeated quote can still carry new volume). The observer reads only
    // the raw tick, so ordering vs. the reduction below is irrelevant.
    //
    // SAFETY: the capture is the one thing the analytics layer may not
    // destabilise. A throw here must never reach the tick path.
    if (this.onTickObserver) {
      try { this.onTickObserver(tick, nowMs); }
      catch (e) {
        this.observerErrors++;
        if (this.observerErrors === 1) console.warn('[MarketState] onTick observer failed (suppressed):', e.message);
      }
    }

    // Retain the book before the price guard: a tick can carry a valid book even
    // when the mid is unusable, and the ladder should still show the truth.
    if (tick.depth && (tick.depth.buy || tick.depth.sell)) this.depth.set(tok, tick.depth);
    if (Number.isFinite(tick.oi) && tick.oi >= 0) {
      this.oi.set(tok, {
        oi: tick.oi, tMs: nowMs,
        dayHigh: Number.isFinite(tick.oi_day_high) ? tick.oi_day_high : null,
        dayLow: Number.isFinite(tick.oi_day_low) ? tick.oi_day_low : null,
      });
    }
    const px = midFromTick(tick);
    if (!(px > 0)) return;
    this.ticksIngested++;

    // SPOT is the LAST TRADED PRICE — it matches the broker's spot tick-for-tick.
    // The book mid (px) sits up to half a (wide equity) spread off the LTP and lags
    // it during moves, so it drifts from what the trader sees. The depth is still
    // retained above for the microstructure panel + ladder, which need the book.
    // Fall back to the mid only if a tick carries no last trade.
    if (tok === this.spotToken) {
      this.spot = (tick.last_price > 0 ? tick.last_price : px); this.spotMs = nowMs;
      // P3-26: the day's cumulative traded volume (quote/full ticks; absent for an index) → live chart volume
      if (Number.isFinite(tick.volume_traded)) this.spotVol = tick.volume_traded;
      return;
    }

    // P9-05: an MCX future can serve SEVERAL option expiries (an array; [] = a future no captured chain uses). NSE: one expiry.
    const fe = this.futTokenToExpiry.get(tok);
    if (fe) { for (const e of [].concat(fe)) this.futs.set(e, { px, tMs: nowMs, token: tok }); return; }   // token: for the rate-relative freshness lookup (Phase 12)

    if (this.ignoreUntradedQuotes && this.legExpiry.has(tok) && tick.volume_traded === 0 && !(spreadFromTick(tick) != null)) {
      this.state.delete(tok); return;   // no book, no trade today: no price (D22)
    }
    const prev = this.state.get(tok);
    const spr = spreadFromTick(tick);
    // seq only advances when the PRICE actually changes — a repeated identical
    // quote carries no new vol information, so it must not trigger a re-solve.
    if (prev && prev.px === px) { prev.tMs = nowMs; prev.spread = spr; return; }

    // Stamp the underlying AS OF THIS INSTANT, using THIS LEG'S OWN expiry's future.
    const myExp = this.legExpiry.get(tok);
    const myFut = myExp && this.futs.get(myExp);
    this.state.set(tok, {
      px, tMs: nowMs, seq: ++this.seq,
      uSpot: this.spot,
      uFut: myFut ? myFut.px : null,
      spread: spr,
    });
  }
}

// P5-02: open interest for a token, or null if none has arrived (quote-mode legs never carry it).
MarketState.prototype.oiFor = function oiFor(token) {
  const e = this.oi.get(token);
  return e ? e.oi : null;
};

module.exports = { MarketState };
