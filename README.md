# nse-iv-engine

**An implied volatility and Greeks engine for NSE options, built so that bad data can't quietly turn into a bad number.**

This is the pricing core of a real-time options monitor I built for RELIANCE (NSE) on the Zerodha Kite feed. Every cycle it solves implied volatility and the full Greek set for the whole option chain (203 contracts plus spot), puts an error bar on every IV, and checks the chain against no-arbitrage rules before any number is trusted.

The engine has no dependencies and no I/O. Same input, same output, so every result can be tested and replayed exactly.

## Why this exists

Computing an implied vol is easy. Knowing whether to trust it is the hard part. Every serious bug I found while building the monitor was a **data** bug, never a **math** bug, and each one was first caught by a person staring at a chart. This engine is my attempt to make the system catch them instead.

## What's in it

| File | What it does |
|---|---|
| `calc-engine/normal.js` | Normal PDF and CDF (Graeme West 2009, accurate to about 1e-16) |
| `calc-engine/blackScholes.js` | Generalized Black-Scholes-Merton with a carry term: price, delta, gamma, vega, theta, rho, no-arbitrage bounds |
| `calc-engine/impliedVol.js` | IV solver: Manaster-Koehler seed, Halley steps, bisection fallback |
| `calc-engine/engine.js` | One option leg plus an injected underlying in, IV and display-scaled Greeks out |
| `calc-engine/validate.js` | Per-row and whole-chain validation, IV error bars, parity forward, parity bias monitor |
| `calc-engine/feedHealth.js` | Rate-relative staleness, and telling a broken feed from a quiet market |
| `pipeline/core.js` | One compute cycle over a chain snapshot. Pure: the caller passes the clock |
| `pipeline/marketState.js` | Tick reducer that stamps each quote with the underlying as of that instant |
| `pipeline/loop.js` | Cycle runner: compute, per-expiry parity checks, hand-off to sinks |
| `tests/` | 185 checks across five test files |
| `harness/` | The two audit scripts I ran on live captures (see below) |

### Design choices

- **One pricer for spot and futures.** The carry term `q` covers both: `q = 0` prices off spot, `q = r` is Black-76 on a future. Each expiry prices off its own future.
- **Raw Greek units in the core** (vega per 1.00 of sigma, theta per year, rho per 1.00 of r). Display scaling (vega per vol point, theta per day) happens one layer up, so the finite-difference test compares like with like.
- **Honest failure.** The solver returns a status (`ok`, `below_intrinsic`, `above_max`, `degenerate`) and never a fake IV.
- **Convergence on sigma, not price.** A price tolerance means different things for a Rs 400 premium and a Rs 0.10 wing. A vol tolerance means the same thing across the chain.
- **Re-solve only on a new quote.** If a quote hasn't changed, the last IV is held and labelled with its age, while Greeks reprice on the live underlying.
- **Relative thresholds.** Every validation threshold is a fraction of the IV level or a z-score, because absolute vol-point cutoffs don't carry across markets (RELIANCE ATM error bar: 0.3% of IV; MCX crude oil: 2.0%).

## How the engine was validated

I checked the IVs and Greeks four independent ways:

1. **Known values.** Hull's textbook case (S 42, K 40, r 10%, vol 20%, T 0.5) prices the call at 4.7594 and the put at 0.8086, to four decimals.
2. **Finite differences.** Every analytic Greek matches a bump-and-reprice estimate. Worst relative error: 5.9e-7.
3. **IV round-trip.** Solve IV from a price, reprice, compare. Worst error across 14 cases including deep wings, near-zero expiry and 3% to 150% vol: 3.7e-9. Near the money it's around 1e-15, in 3 to 6 iterations.
4. **Live checks on captured RELIANCE sessions** (`harness/liveEngineAudit.js`): reprice round-trip on top-of-book mids, stability of the parity-implied forward against the future's own price, and Greek P&L attribution, which asks whether delta, gamma, vega and theta predict each option's actual tick-to-tick price change.

### Three silent errors it caught

| Error | What it looked like | Fix |
|---|---|---|
| **Phantom IV from mismatched timestamps** | An option quote solved against an underlying price from a different instant gives a vol that never existed | Stamp each quote with its underlying at ingest. The parity check refuses to compare a call and put whose IV ages differ by more than 15 seconds |
| **Wrong underlying** | Pricing RELIANCE off spot with no carry put about 1.5 vol points of one-directional bias into ATM IV, because the forward sat about 2.3 points above spot. A later expiry silently fell back to spot and showed a parity z-score of 43 | Price each expiry off its own future with Black-76, or off a forward implied by the chain itself |
| **Call/put seam** | Calls and puts at the same strike implied vols 0.43 points apart on a consistent chain | The parity forward closed it to 0.05. A t-test on the signed gap over many cycles now catches a residual 0.41-point bias that is invisible one snapshot at a time |

### What validation checks

- **Every row:** IV solvable and between 3% and 300%, Greeks finite with the right signs, quote age, how far the underlying has moved since the IV was solved, and the IV's precision relative to its level.
- **Every chain, every cycle:** put-call parity judged as a z-score against both legs' error bars, delta falling with strike inside the liquid band, gamma peaking near the money, and smile roughness as a fraction of ATM IV.
- **Over time:** a bias monitor that names the direction to move the forward.

The IV error bar is `max(spread/2, tick/2) / vega`. On the RELIANCE 1300 put (spread Rs 0.15, vega 1.05 per vol point) that is about 0.07 vol points, which is exactly the size of the ATM "IV spikes" that turned out to be tick quantisation, not vol events.

## Running it

Needs Node.js (tested on 22). The engine and tests use no packages.

```bash
git clone https://github.com/Jay-tech-bot/nse-iv-engine.git
cd nse-iv-engine
npm test
```

```js
const { impliedVol } = require('./calc-engine/impliedVol');
const { greeks } = require('./calc-engine/blackScholes');

// type, market price, underlying, strike, years to expiry, rate, carry
const { iv, status } = impliedVol('CE', 4.7594, 42, 40, 0.5, 0.10, 0);
const g = greeks('CE', 42, 40, 0.5, 0.10, iv, 0);
console.log(status, iv.toFixed(4), g.delta.toFixed(4)); // ok 0.2000 0.7791
```

The audit scripts in `harness/` need `better-sqlite3`, an instrument table and a JSONL capture from a live Kite session. Captures are not included.

### Sample test output

```
=== 4.2 IV round-trip (target +/-1e-4, incl. edges) ===
  ATM equity           px=3.592e+1 iv=0.220000 err=1.17e-15 iters=3 [ok]
  deep OTM put         px=1.170e-6 iv=0.160000 err=3.72e-9 iters=31 [ok]
  near-zero T (2h)     px=2.130e+0 iv=0.200000 err=4.54e-14 iters=6 [ok]
  very high vol 150%   px=2.225e+2 iv=1.500000 err=2.69e-14 iters=26 [ok]
  index Black76 (b=0)  px=1.589e+2 iv=0.120000 err=9.02e-16 iters=3 [ok]
  ...
  worst IV error = 3.719e-9   worst iters = 34

=== 4.5 Finite-difference Greek cross-check ===
  CE S=1290 K=1290  delta:5.7e-10  gamma:4.1e-8  vega:2.2e-11  theta:1.3e-10  rho:1.8e-9
  PE S=1290 K=1290  delta:6.6e-10  gamma:2.4e-7  vega:1.7e-11  theta:2.8e-10  rho:2.0e-9
  worst Greek rel-err vs FD = 5.887e-7

=== 4.6 Timing at N=203 legs (full chain) ===
  203 legs, full IV+Greeks: 1.140 ms / cycle

===================  GATE 4  ===================
PASS 48  /  FAIL 0
```

Full IV and Greeks for the 203-contract chain take about 1 to 5 ms per cycle on a laptop, depending on the machine.

## What the live data showed

98.9% of the rows captured in live sessions were stale: the quote hadn't changed since the previous cycle. That is why the engine re-solves only on a new quote and carries the age of every held IV. It is also why feed health judges each instrument against its own recent tick rhythm instead of one flat timeout. A fixed 2-second gap test mislabelled 7 of 10 gaps on a thin afternoon. Measured properly, a real network stall diverged from exchange time by about 16.7 seconds, while every market lull stayed under 0.6 seconds.

## Limitations

- European Black-Scholes-Merton (NSE stock options are European) with a flat risk-free rate, 6.5% by default.
- ACT/365 calendar time to the 15:30 IST expiry, not trading time.
- No dividend model when falling back to spot. Pricing off the future avoids this.
- Validation thresholds were tuned on RELIANCE and checked on MCX crude oil. Other names may need tuning.
- This repo is the engine only. The live feed, storage and dashboard it runs inside are not included.

## Disclaimer

Research and educational software. Not investment advice. Nothing here places orders.

## License

MIT

## Author

Jay Shrivastava, MSc Investment and Finance, Queen Mary University of London.
