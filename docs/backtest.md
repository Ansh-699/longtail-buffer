# Buffer: the backtest

Reproduced inside this repository on 10 Dec 2026 with `bufferd backtest`, using this repository's own pricing crate (`crates/pricing`) as the quoter. Only derived statistics are kept here: CoinGecko's terms forbid storing the data, so the closes were read into memory and dropped. Data by CoinGecko API (https://www.coingecko.com/en/api).

## Method

* Daily closes from `/coins/{id}/market_chart?days=max&interval=daily` (paid key), for `solana` and `bitcoin`. One 30 day position opened on every day from 2021-01-01 until the last day with 30 days of history after it: 2,141 days per case.
* The cap of each day is what the quoter would have posted: volatility is the largest of the 30 day exponentially weighted estimate (half-life 10 days) and the 7 day realised volatility of the daily closes; the cap is solved with Black-76 at that volatility and at one margin either side (`max(10 points, 15%)`), and the smallest of the three is quoted, floored to 10 bps. Under 2% nothing is quoted. No forward drift.
* The edge is the pool's own edge in bps of notional (`QUOTE_EDGE_BPS`, default 35), on top of the protocol fee (10 bps here) and of a utilisation surcharge (zero here: utilisation 0).
* "Fair cap" is the cap with no edge and no margin at that day's volatility. Medians over every day; an unquoted day counts as a zero cap.
* The pool's result on one position is `1 - payoff - fee` per unit of notional. "Hedged" adds a holding of the asset worth the position's Black-76 delta, rebalanced daily at 5 bps a trade. The "10% funding" columns also charge that holding a constant 10% a year, as a perpetual hedge would pay in a market where longs pay; CoinGecko has no funding history to replay, so this is a stress, not a measurement.
* "Hedged worst position" is the single worst position of the hedged pool, as a share of its notional.

Commands (one CoinGecko call each, four calls for everything on this page; nothing is written to disk):

```sh
set -a; . <file with COINGECKO_API_KEY and COINGECKO_PLAN>; set +a
bufferd backtest --asset solana  --days max --from 2021-01-01 --term 30 --buffers 5,10,20 --funding 0  --edges 0,10,20,35,50,75,100,150 --no-margin-too
bufferd backtest --asset solana  --days max --from 2021-01-01 --term 30 --buffers 5,10,20 --funding 10 --edges 0,10,20,35,50,75,100,150 --no-margin-too
bufferd backtest --asset bitcoin --days max --from 2021-01-01 --term 30 --buffers 5,10,20 --funding 0  --edges 0,10,20,35,50,75,100,150 --no-margin-too
bufferd backtest --asset bitcoin --days max --from 2021-01-01 --term 30 --buffers 5,10,20 --funding 10 --edges 0,10,20,35,50,75,100,150 --no-margin-too
```

## Every buffer at the default edge (35 bps, margin on)

| Asset, buffer | Median fair cap | Median quoted cap | Days quoted | Unhedged pool, mean | Hedged, mean | Hedged, mean, 10% funding | Hedged worst position | Sold today |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| SOL 5% | 29.2% | 19.3% | 98% | -2.12% | +1.30% | +0.81% | -13.32% | no |
| SOL 10% | 17.0% | 10.5% | 92% | -2.30% | +0.96% | +0.60% | -15.15% | yes |
| SOL 20% | 6.3% | 2.7% | 57% | -2.91% | +0.25% | +0.03% | -18.24% | no |
| Bitcoin 5% | 10.4% | 5.3% | 75% | -0.69% | +0.52% | +0.09% | -7.62% | yes |
| Bitcoin 10% | 4.7% | 0.0% | 45% | -1.15% | +0.11% | -0.19% | -8.82% | no |
| Bitcoin 20% | 0.0% | 0.0% | 12% | -2.27% | -0.21% | -0.39% | -6.91% | no |

"Sold today" is what `services/bufferd/src/risk.rs` offers: still decided by the first-gate (M0) numbers, see "Against M0" below.

## The edge table: SOL, 10% buffer

No funding:

| Edge (bps) | Vol margin | Median fair cap | Median quoted cap | Days quoted | Unhedged pool, mean | Hedged pool, mean | Hedged worst position |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | on | 17.0% | 11.8% | 95% | -2.36% | +0.68% | -15.26% |
| 10 | on | 17.0% | 11.4% | 94% | -2.39% | +0.75% | -15.52% |
| 20 | on | 17.0% | 11.1% | 93% | -2.34% | +0.84% | -15.58% |
| 35 | on | 17.0% | 10.5% | 92% | -2.30% | +0.96% | -15.15% |
| 50 | on | 17.0% | 10.0% | 90% | -2.25% | +1.05% | -15.15% |
| 75 | on | 17.0% | 9.2% | 88% | -2.07% | +1.25% | -15.15% |
| 100 | on | 17.0% | 8.4% | 84% | -2.06% | +1.39% | -15.15% |
| 150 | on | 17.0% | 6.9% | 75% | -1.83% | +1.76% | -15.15% |
| 0 | off | 17.0% | 16.6% | 98% | -3.45% | -0.29% | -15.15% |
| 10 | off | 17.0% | 16.2% | 98% | -3.41% | -0.22% | -15.15% |
| 20 | off | 17.0% | 15.8% | 97% | -3.40% | -0.16% | -15.15% |
| 35 | off | 17.0% | 15.2% | 96% | -3.32% | -0.05% | -15.15% |
| 50 | off | 17.0% | 14.6% | 96% | -3.20% | +0.07% | -15.15% |
| 75 | off | 17.0% | 13.6% | 95% | -3.05% | +0.25% | -15.15% |
| 100 | off | 17.0% | 12.7% | 93% | -3.02% | +0.42% | -15.15% |
| 150 | off | 17.0% | 11.0% | 89% | -2.83% | +0.73% | -15.15% |

With 10% a year funding on the hedge:

| Edge (bps) | Vol margin | Median fair cap | Median quoted cap | Days quoted | Unhedged pool, mean | Hedged pool, mean | Hedged worst position |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | on | 17.0% | 11.8% | 95% | -2.36% | +0.32% | -15.82% |
| 10 | on | 17.0% | 11.4% | 94% | -2.39% | +0.39% | -16.07% |
| 20 | on | 17.0% | 11.1% | 93% | -2.34% | +0.48% | -16.12% |
| 35 | on | 17.0% | 10.5% | 92% | -2.30% | +0.60% | -15.66% |
| 50 | on | 17.0% | 10.0% | 90% | -2.25% | +0.69% | -15.66% |
| 75 | on | 17.0% | 9.2% | 88% | -2.07% | +0.90% | -15.66% |
| 100 | on | 17.0% | 8.4% | 84% | -2.06% | +1.04% | -15.66% |
| 150 | on | 17.0% | 6.9% | 75% | -1.83% | +1.41% | -15.66% |
| 0 | off | 17.0% | 16.6% | 98% | -3.45% | -0.70% | -15.66% |
| 10 | off | 17.0% | 16.2% | 98% | -3.41% | -0.63% | -15.66% |
| 20 | off | 17.0% | 15.8% | 97% | -3.40% | -0.56% | -15.66% |
| 35 | off | 17.0% | 15.2% | 96% | -3.32% | -0.44% | -15.66% |
| 50 | off | 17.0% | 14.6% | 96% | -3.20% | -0.32% | -15.66% |
| 75 | off | 17.0% | 13.6% | 95% | -3.05% | -0.14% | -15.66% |
| 100 | off | 17.0% | 12.7% | 93% | -3.02% | +0.04% | -15.66% |
| 150 | off | 17.0% | 11.0% | 89% | -2.83% | +0.36% | -15.66% |

## The edge table: bitcoin, 5% buffer

No funding:

| Edge (bps) | Vol margin | Median fair cap | Median quoted cap | Days quoted | Unhedged pool, mean | Hedged pool, mean | Hedged worst position |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | on | 10.4% | 6.5% | 83% | -0.76% | +0.26% | -8.62% |
| 10 | on | 10.4% | 6.1% | 81% | -0.67% | +0.35% | -8.54% |
| 20 | on | 10.4% | 5.8% | 79% | -0.72% | +0.41% | -8.13% |
| 35 | on | 10.4% | 5.3% | 75% | -0.69% | +0.52% | -7.62% |
| 50 | on | 10.4% | 4.8% | 72% | -0.64% | +0.62% | -7.52% |
| 75 | on | 10.4% | 4.0% | 66% | -0.55% | +0.75% | -6.76% |
| 100 | on | 10.4% | 3.3% | 61% | -0.45% | +0.87% | -6.35% |
| 150 | on | 10.4% | 2.0% | 51% | -0.15% | +1.17% | -6.72% |
| 0 | off | 10.4% | 9.9% | 96% | -1.10% | -0.36% | -7.93% |
| 10 | off | 10.4% | 9.5% | 95% | -1.04% | -0.29% | -7.52% |
| 20 | off | 10.4% | 9.1% | 94% | -1.06% | -0.23% | -7.08% |
| 35 | off | 10.4% | 8.5% | 91% | -1.04% | -0.14% | -7.50% |
| 50 | off | 10.4% | 8.0% | 89% | -0.99% | -0.05% | -7.45% |
| 75 | off | 10.4% | 7.1% | 85% | -0.88% | +0.11% | -7.43% |
| 100 | off | 10.4% | 6.3% | 81% | -0.77% | +0.27% | -8.02% |
| 150 | off | 10.4% | 4.7% | 71% | -0.73% | +0.57% | -8.13% |

With 10% a year funding on the hedge:

| Edge (bps) | Vol margin | Median fair cap | Median quoted cap | Days quoted | Unhedged pool, mean | Hedged pool, mean | Hedged worst position |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | on | 10.4% | 6.5% | 83% | -0.76% | -0.18% | -9.15% |
| 10 | on | 10.4% | 6.1% | 81% | -0.67% | -0.09% | -9.07% |
| 20 | on | 10.4% | 5.8% | 79% | -0.72% | -0.02% | -8.65% |
| 35 | on | 10.4% | 5.3% | 75% | -0.69% | +0.09% | -8.15% |
| 50 | on | 10.4% | 4.8% | 72% | -0.64% | +0.20% | -8.04% |
| 75 | on | 10.4% | 4.0% | 66% | -0.55% | +0.33% | -7.25% |
| 100 | on | 10.4% | 3.3% | 61% | -0.45% | +0.46% | -6.91% |
| 150 | on | 10.4% | 2.0% | 51% | -0.15% | +0.76% | -7.25% |
| 0 | off | 10.4% | 9.9% | 96% | -1.10% | -0.84% | -8.44% |
| 10 | off | 10.4% | 9.5% | 95% | -1.04% | -0.77% | -8.02% |
| 20 | off | 10.4% | 9.1% | 94% | -1.06% | -0.70% | -7.69% |
| 35 | off | 10.4% | 8.5% | 91% | -1.04% | -0.60% | -8.09% |
| 50 | off | 10.4% | 8.0% | 89% | -0.99% | -0.51% | -8.02% |
| 75 | off | 10.4% | 7.1% | 85% | -0.88% | -0.34% | -8.02% |
| 100 | off | 10.4% | 6.3% | 81% | -0.77% | -0.16% | -8.58% |
| 150 | off | 10.4% | 4.7% | 71% | -0.73% | +0.14% | -8.65% |

## What the tables say

* **The volatility margin, not the edge, takes most of the offer.** On SOL 10% the fair cap has a median of 17.0%. With no edge at all the quote is 11.8%; the default 35 bps takes it to 10.5%. Turning the margin off lifts it to 15.2% at 35 bps, and the hedged pool then loses (-0.05% a position, -0.44% with funding). The margin is what pays for the volatility estimate being wrong; it stays.
* **Every unhedged case loses.** The pool is short a call spread and long a put, and 2021 to 2026 rose more than it fell. The pool only works hedged, as M0 found.
* **Funding on the hedge is the largest cost the backtest did not model before.** At 10% a year it costs SOL 10% about 0.36% of notional a position and bitcoin 5% about 0.43%. Bitcoin 5% at 35 bps keeps +0.09%: nothing to absorb a bad month with.
* **The worst positions are smaller than M0 reported** (SOL 10%: -15.2% here, -32% in M0; bitcoin 5%: -7.6% here, -9% in M0), and the hedged means are higher. See below.

## Recommendation for the edge

**50 bps, with the volatility margin kept.** It is the smallest edge in the table at which both products on sale keep at least 0.2% of notional a position under the funding stress (a threshold chosen here, not derived): SOL 10% quotes a median 10.0% cap on 90% of days for +1.05% a position (+0.69% with funding, worst -15.7%), and bitcoin 5% quotes 4.8% on 72% of days for +0.62% (+0.20% with funding, worst -8.0%). Against 35 bps a buyer loses half a point of cap. Bitcoin 5% stays thin at any edge a buyer would accept; if bitcoin should carry more, the alternative is an edge per asset (not built), for example 35 bps on SOL and 75 bps on bitcoin.

The code still defaults to 35 bps (`pricing::cap::DEFAULT_EDGE_BPS`, the M0 value). Setting `QUOTE_EDGE_BPS=50` is the owner's call.

## Against M0

M0 (`design/06-m0-findings.md`) ran the same question on the same CoinGecko history with a throwaway script that is not in this repository. Its volatility was the larger of a plain 30 day and a 7 day realised volatility; this repository uses a 30 day exponentially weighted estimate. The differences in the hedged results and the worst positions are not reconciled: the M0 script cannot be rerun. `risk.rs` keeps M0's figures (which buffers are sold, and the per-asset size limits from M0's larger worst losses, 32% and 9%) until the owner chooses; the reproduction would also sell SOL 5% (+1.30%, +0.81% with funding) and would size SOL's limit from a 15.7% worst loss instead of 32%.

## What this does not show

* Daily closes and daily hedging only. CoinGecko's hourly history goes back 90 days, so hourly hedging over 2021 to 2026 cannot be replayed from it.
* No slippage beyond 5 bps a trade, no hedge venue outage, no gap between the CoinGecko price and the venue's.
* Positions are opened every day regardless of the pool's limits; the limits in `risk.rs` would have skipped some.
