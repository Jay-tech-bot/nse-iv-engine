'use strict';

const { price, priceBounds } = require('./blackScholes');

// Result codes so callers never confuse "0 vol" with "couldn't solve".
const IV_OK = 'ok';
const IV_BELOW_INTRINSIC = 'below_intrinsic'; // price under no-arb lower bound
const IV_ABOVE_MAX = 'above_max';             // price above no-arb upper bound
const IV_DEGENERATE = 'degenerate';           // T<=0 or price at a bound; IV undefined

const SIGMA_MIN = 1e-9;
const SIGMA_MAX = 5.0; // 500% vol ceiling; brackets every realistic option
const PRICE_TOL = 1e-12;
const MAX_HALLEY = 8;
const MAX_BISECT = 100;

// Manaster-Koehler (1982) seed: the vol that maximises vega for these S,K,T,r,q.
// A genuinely good, moneyness-aware starting point (not a constant), clamped
// into the search bracket. Halley + bisection do the rest.
function seed(type, S, K, T, r, q) {
  const m = Math.log(S / K) + (r - q) * T;
  const s0 = Math.sqrt((2 * Math.abs(m)) / T);
  if (!Number.isFinite(s0) || s0 < 0.05) return 0.2;
  return Math.min(Math.max(s0, SIGMA_MIN), SIGMA_MAX);
}

// Solve implied vol from a target option price. Pure: no network, no globals.
// Returns { iv, status, iters }.
function impliedVol(type, targetPrice, S, K, T, r, q = 0) {
  if (!(T > 0) || !(targetPrice > 0)) {
    return { iv: NaN, status: IV_DEGENERATE, iters: 0 };
  }
  const { lo, hi } = priceBounds(type, S, K, T, r, q);
  // Small epsilon so a price sitting exactly on intrinsic is flagged, not solved.
  if (targetPrice < lo - 1e-10) return { iv: NaN, status: IV_BELOW_INTRINSIC, iters: 0 };
  if (targetPrice > hi + 1e-10) return { iv: NaN, status: IV_ABOVE_MAX, iters: 0 };
  if (targetPrice <= lo + 1e-12) return { iv: NaN, status: IV_DEGENERATE, iters: 0 };

  const f = (sig) => price(type, S, K, T, r, sig, q) - targetPrice;

  // Establish a valid bracket [a,b] with sign change (price is monotone in sigma).
  let a = SIGMA_MIN;
  let b = SIGMA_MAX;
  let fa = f(a);
  let fb = f(b);
  if (fa > 0) return { iv: NaN, status: IV_DEGENERATE, iters: 0 }; // price below even ~0 vol
  if (fb < 0) return { iv: SIGMA_MAX, status: IV_ABOVE_MAX, iters: 0 };

  // Halley (3rd order) using analytic vega and vomma, safeguarded to the bracket.
  const { greeks } = require('./blackScholes');
  let sig = seed(type, S, K, T, r, q);
  let iters = 0;
  for (; iters < MAX_HALLEY; iters++) {
    const val = f(sig);
    if (val > 0) { b = sig; } else { a = sig; } // tighten bracket every eval

    const g = greeks(type, S, K, T, r, sig, q);
    const vega = g.vega;
    if (!(vega > 1e-14)) break; // vega collapsed (deep wing) -> fall through to bisection
    const vomma = vega * (g.d1 * g.d2 / sig); // d(vega)/d(sigma)
    // Halley step: sig - 2 f f' / (2 f'^2 - f f'')
    const denom = 2 * vega * vega - val * vomma;
    let step = denom !== 0 ? (2 * val * vega) / denom : val / vega;
    let next = sig - step;
    if (!(next > a && next < b) || !Number.isFinite(next)) {
      next = 0.5 * (a + b); // out of bracket -> bisect this step
    }
    const dsig = Math.abs(next - sig);
    sig = next;
    // Converge on the vol increment (what we actually want to ±1e-4), not the
    // absolute price residual, which is unattainably tight for large premiums.
    if (dsig < 1e-10) return { iv: sig, status: IV_OK, iters: iters + 1 };
  }

  // Guaranteed-correct fallback: bisection to machine precision.
  for (let i = 0; i < MAX_BISECT; i++, iters++) {
    const m = 0.5 * (a + b);
    const fm = f(m);
    if (Math.abs(fm) < PRICE_TOL || (b - a) < 1e-13) {
      return { iv: m, status: IV_OK, iters };
    }
    if (fm > 0) b = m; else a = m;
  }
  return { iv: 0.5 * (a + b), status: IV_OK, iters };
}

module.exports = {
  impliedVol,
  IV_OK, IV_BELOW_INTRINSIC, IV_ABOVE_MAX, IV_DEGENERATE,
};
