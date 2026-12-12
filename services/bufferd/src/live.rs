//! Every CoinGecko response bufferd decodes, against the live API. Ignored
//! by default: they need `COINGECKO_API_KEY` (and `COINGECKO_PLAN=pro` for a
//! paid key) and spend six calls. Nothing is recorded or written.
//!
//! ```sh
//! cargo test -p bufferd live -- --ignored --nocapture
//! ```
//!
//! Each test goes through the function the service uses, so a field name
//! the decoder gets wrong fails here instead of quietly reading `None`.

use std::sync::Arc;

use feed_kit::{budget::Budget, client::Client, plan::Plan};

use crate::backtest::bars_per_day;
use crate::market::{self, Sourced, MAX_SOURCE_GAP};

const WSOL: &str = "So11111111111111111111111111111111111111112";
const CBBTC: &str = "cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij";

fn client() -> Client {
    let plan = Plan::from_env().expect("COINGECKO_API_KEY");
    let budget = Arc::new(Budget::from_env(plan.kind).expect("budget"));
    Client::new(plan, budget).expect("client")
}

fn now() -> u64 {
    feed_kit::now_s()
}

#[tokio::test]
#[ignore = "needs COINGECKO_API_KEY; spends two live calls"]
async fn spot_prices_and_the_on_chain_cross_check() {
    let client = client();
    let prices = client
        .simple_price(&["solana", "bitcoin"], "usd")
        .await
        .expect("simple/price");
    for id in ["solana", "bitcoin"] {
        let row = &prices[id];
        let updated = row.last_updated_at.expect("last_updated_at");
        assert!(row.price > 0.0, "{id}");
        assert!(now().abs_diff(updated) < 3_600, "{id} updated {updated}");
        let r = market::reading(
            None,
            Some(Sourced {
                price: row.price,
                as_of: updated,
            }),
            false,
        );
        assert!(!r.degraded && r.value == Some(row.price), "{id}: {r:?}");
    }
    // The optional primary source: wSOL and cbBTC on Solana, as the service
    // reads them with ONCHAIN_TOKEN_SOL and ONCHAIN_TOKEN_BTC.
    let tokens = client
        .onchain_tokens_multi("solana", &[WSOL, CBBTC])
        .await
        .expect("onchain tokens");
    for (address, id) in [(WSOL, "solana"), (CBBTC, "bitcoin")] {
        let token = tokens
            .iter()
            .find(|token| token.address == address)
            .unwrap_or_else(|| panic!("{address} missing from the response"));
        let onchain = token.price_usd.expect("price_usd");
        let reference = prices[id].price;
        let gap = (onchain / reference - 1.0).abs();
        eprintln!(
            "{id}: on-chain and reference prices {:.3}% apart",
            gap * 100.0
        );
        // The service would post it only within 1%; this only checks the
        // two sources describe the same asset.
        assert!(gap < 5.0 * MAX_SOURCE_GAP, "{id}: {gap}");
    }
}

#[tokio::test]
#[ignore = "needs COINGECKO_API_KEY; spends two live calls"]
async fn thirty_days_of_hourly_closes_give_a_volatility() {
    let client = client();
    for id in ["solana", "bitcoin"] {
        let chart = client
            .market_chart(id, "usd", "30", &[])
            .await
            .expect("market_chart");
        let (times, closes) = chart.bars();
        assert_eq!(bars_per_day(&times).unwrap(), 24, "{id}: not hourly");
        assert!(closes.len() >= 700, "{id}: {} bars", closes.len());
        let (sigma, bps) = market::vol_bps(&closes).expect("a volatility");
        eprintln!(
            "{id}: {} hourly bars, volatility {:.0}%",
            closes.len(),
            sigma * 100.0
        );
        assert!((500..=50_000).contains(&bps), "{id}: {bps} bps");
    }
}

#[tokio::test]
#[ignore = "needs COINGECKO_API_KEY; spends one live call"]
async fn the_backtest_history_is_daily_and_reaches_back_before_2021() {
    let chart = client()
        .market_chart("solana", "usd", "max", &[("interval", "daily")])
        .await
        .expect("market_chart max");
    let (times, _) = chart.bars();
    assert_eq!(bars_per_day(&times).unwrap(), 1);
    // A month of warm-up before the first position on 2021-01-01.
    assert!(
        times[0] < 1_609_459_200 - 30 * 86_400,
        "starts at {}",
        times[0]
    );
}

#[tokio::test]
#[ignore = "needs COINGECKO_API_KEY; spends one live call"]
async fn derivatives_carry_both_assets_perpetuals_with_funding_and_open_interest() {
    let tickers = client().derivatives(250, 1).await.expect("derivatives");
    for symbol in ["SOL", "BTC"] {
        let perps: Vec<_> = tickers
            .iter()
            .filter(|t| t.contract_type.as_deref() == Some("perpetual"))
            .filter(|t| {
                t.index_id
                    .as_deref()
                    .is_some_and(|id| id.eq_ignore_ascii_case(symbol))
            })
            .collect();
        let priced: Vec<_> = perps
            .iter()
            .filter(|t| t.funding_rate.is_some() && t.open_interest.is_some_and(|oi| oi > 0.0))
            .collect();
        eprintln!(
            "{symbol}: {} perpetuals, {} with funding and open interest",
            perps.len(),
            priced.len()
        );
        assert!(
            priced.len() >= 3,
            "{symbol}: {} usable perpetuals",
            priced.len()
        );
        // Percent per funding interval: a typical rate is a few hundredths.
        let mut rates: Vec<f64> = priced
            .iter()
            .map(|t| t.funding_rate.unwrap().abs())
            .collect();
        rates.sort_by(f64::total_cmp);
        assert!(
            rates[rates.len() / 2] < 0.5,
            "{symbol}: median |funding| {}",
            rates[rates.len() / 2]
        );
        let drift = market::drift_from_tickers(&tickers, symbol);
        eprintln!(
            "{symbol}: drift {:.2}% a year if every venue paid every 8 hours",
            drift * 100.0
        );
        assert!(drift.is_finite() && drift.abs() <= pricing::cap::MAX_DRIFT);
    }
}

#[tokio::test]
#[ignore = "requires CoinGecko Pro WebSocket access"]
async fn streamed_usd_quotes_pass_the_rest_cross_check() {
    use std::time::Duration;
    let client = client();
    let ids = ["solana", "bitcoin"];
    let mut ticks = [None; 2];
    let (tx, mut rx) = tokio::sync::mpsc::channel(4);
    let stream = client.stream_prices(&ids, |id, price, as_of| {
        let _ = tx.try_send((id.to_string(), Sourced { price, as_of }));
    });
    tokio::pin!(stream);
    let limit = tokio::time::sleep(Duration::from_secs(45));
    tokio::pin!(limit);
    while ticks.iter().any(Option::is_none) {
        tokio::select! {
            result = &mut stream => panic!("stream stopped: {result:?}"),
            _ = &mut limit => panic!("missing one or both asset quotes"),
            Some((id, tick)) = rx.recv() => ticks[usize::from(id == "bitcoin")] = Some(tick),
        }
    }
    let rest = client.simple_price(&ids, "usd").await.unwrap();
    for (id, tick) in ids.into_iter().zip(ticks) {
        let price = &rest[id];
        let reference = Sourced {
            price: price.price,
            as_of: price.last_updated_at.unwrap(),
        };
        let reading = market::reading(tick, Some(reference), true);
        assert!(
            feed_kit::reference::index_target(&reading, now(), 120).is_ok(),
            "unusable quote for {id}"
        );
    }
}
