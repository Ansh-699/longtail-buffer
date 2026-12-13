# Reproduce Buffer’s backtest

Use `bufferd backtest` with your own CoinGecko plan. It quotes each observation using the same Rust pricing library as the service. Keep price histories in memory. No historical data or result tables are distributed here.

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

This comparison uses historical closes. It cannot establish future returns, exchange execution, oracle reliability or the cost of real hedging. Buffer’s hedge is simulated.
