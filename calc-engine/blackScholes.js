'use strict';

const { normPdf, normCdf } = require('./normal');

// Generalized Black-Scholes-Merton with continuous dividend/carry yield q.
//   b (cost of carry) = r - q  is applied internally.
//   q = 0        -> plain BSM (non-dividend stock)   [RELIANCE case today]
//   q = r        -> Black-76 on a future (b = 0)      [index/futures options later]
//   q = r - r_f  -> Garman-Kohlhagen (FX)
//
// All Greeks below are RAW units:
//   delta  per 1.00 of S
//   gamma  per 1.00 of S, per 1.00 of S
//   vega   per 1.00 (i.e. 100 vol points) of sigma
//   theta  per 1.00 year of calendar time (Theta = dV/dt = -dV/dT)
//   rho    per 1.00 (i.e. 100 rate points) of r, holding q fixed
// Display scaling (vega/100, theta/365, rho/100) lives in the engine layer,
// so the finite-difference cross-check compares like-for-like against these.

function d1d2(S, K, T, r, sigma, q) {
  const vs = sigma * Math.sqrt(T);
  const d1 = (Math.log(S / K) + (r - q + 0.5 * sigma * sigma) * T) / vs;
  const d2 = d1 - vs;
  return { d1, d2, vs };
}

// type: 'CE' (call) or 'PE' (put)
function price(type, S, K, T, r, sigma, q = 0) {
  const isCall = type === 'CE';
  // Degenerate guards: zero time or zero vol -> discounted intrinsic on the forward.
  if (T <= 0 || sigma <= 0) {
    const fwd = S * Math.exp((r - q) * T);
    const disc = Math.exp(-r * T);
    const intr = isCall ? Math.max(fwd - K, 0) : Math.max(K - fwd, 0);
    return disc * intr;
  }
  const { d1, d2 } = d1d2(S, K, T, r, sigma, q);
  const carry = Math.exp(-q * T);
  const disc = Math.exp(-r * T);
  if (isCall) {
    return S * carry * normCdf(d1) - K * disc * normCdf(d2);
  }
  return K * disc * normCdf(-d2) - S * carry * normCdf(-d1);
}

// Full analytic Greek set in RAW units (see header).
function greeks(type, S, K, T, r, sigma, q = 0) {
  const isCall = type === 'CE';
  const { d1, d2 } = d1d2(S, K, T, r, sigma, q);
  const carry = Math.exp(-q * T);
  const disc = Math.exp(-r * T);
  const sqrtT = Math.sqrt(T);
  const nd1 = normPdf(d1);

  const delta = isCall
    ? carry * normCdf(d1)
    : carry * (normCdf(d1) - 1); // = -carry * N(-d1)

  const gamma = (carry * nd1) / (S * sigma * sqrtT);

  const vega = S * carry * nd1 * sqrtT; // per 1.00 vol

  // Theta = -dV/dT, per year.
  const term1 = -(S * carry * nd1 * sigma) / (2 * sqrtT);
  let theta;
  if (isCall) {
    theta =
      term1 +
      q * S * carry * normCdf(d1) -
      r * K * disc * normCdf(d2);
  } else {
    theta =
      term1 -
      q * S * carry * normCdf(-d1) +
      r * K * disc * normCdf(-d2);
  }

  // Rho holding q fixed (so b = r - q moves 1:1 with r). This is the convention
  // the finite-difference check bumps against. Per 1.00 of r.
  const rho = isCall
    ? K * T * disc * normCdf(d2)
    : -K * T * disc * normCdf(-d2);

  return { delta, gamma, vega, theta, rho, d1, d2 };
}

// No-arbitrage price bounds (undiscounted-forward intrinsic <= price <= carry*S / disc*K).
function priceBounds(type, S, K, T, r, q = 0) {
  const carry = Math.exp(-q * T);
  const disc = Math.exp(-r * T);
  const fwd = S * Math.exp((r - q) * T);
  if (type === 'CE') {
    return { lo: Math.max(disc * (fwd - K), 0), hi: S * carry };
  }
  return { lo: Math.max(disc * (K - fwd), 0), hi: K * disc };
}

module.exports = { price, greeks, priceBounds, d1d2 };
