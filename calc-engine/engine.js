'use strict';

const { greeks } = require('./blackScholes');
const { impliedVol } = require('./impliedVol');

// Compute IV + Greeks for one option leg from a record shaped like the Phase 3.6
// capture. Pure: spot is INJECTED (never fetched here), matching the chainBuilder
// contract. `leg` carries the option's own last_price/strike/type/T; `spot` is the
// underlying price fed from a REST quote (setup) or the live tick stream (Phase 8).
//
//   cfg = { r, q }   r = risk-free (config, not in tick stream); q = carry/div yield.
//
// Display conventions (what the dashboard shows):
//   vega  -> per 1 vol POINT  (raw / 100)
//   theta -> per calendar DAY (raw / 365)
//   rho   -> per 1 rate POINT (raw / 100)
// delta and gamma stay raw.
function computeLeg(leg, spot, cfg) {
  const { strike, type, T } = leg;
  const optPrice = leg.last_price;
  const { r = 0.065, q = 0 } = cfg || {};

  const solved = impliedVol(type, optPrice, spot, strike, T, r, q);
  if (solved.status !== 'ok' || !(solved.iv > 0)) {
    return { iv: null, ivStatus: solved.status, delta: null, gamma: null, vega: null, theta: null, rho: null };
  }
  const g = greeks(type, spot, strike, T, r, solved.iv, q);
  return {
    iv: solved.iv,
    ivStatus: solved.status,
    ivIters: solved.iters,
    delta: g.delta,
    gamma: g.gamma,
    vega: g.vega / 100,
    theta: g.theta / 365,
    rho: g.rho / 100,
  };
}

// Year-fraction to an expiry. Indian F&O expire at 15:30 IST on the expiry date.
// ACT/365 is the market convention for Greeks here.
function yearsToExpiry(nowMs, expiryMs) {
  return Math.max((expiryMs - nowMs) / (365 * 24 * 60 * 60 * 1000), 0);
}

module.exports = { computeLeg, yearsToExpiry };
