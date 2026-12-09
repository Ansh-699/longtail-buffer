//! What the service takes from CoinGecko and how it becomes what is posted:
//! a price reading per asset (with a cross-check when two sources are
//! configured), the volatility the caps are priced with, and optionally a
//! forward drift from perpetual funding.
//!
//! Responses are parsed, reduced to these few numbers and dropped; nothing
//! is written to disk. What reaches the chain goes into the ephemeral
//! board, which is overwritten every few seconds and cannot be committed.

use buffer::state::MAX_FWD_BPS;
use feed_kit::reference::Reading;
use pricing::{cap, vol};
use serde::Deserialize;

/// A price from one source and when the source last updated it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Sourced {
    pub price: f64,
    pub as_of: u64,
}

/// Two sources further apart than this do not post: 1%.
pub const MAX_SOURCE_GAP: f64 = 0.01;

/// The reading to post from. `primary` is the on-chain token price (when
/// one is configured for the asset, `expect_primary`), `reference` the
/// `simple/price` of the coin. With both, the primary is posted and the
/// reading is degraded (nothing is posted) when they are more than
/// [`MAX_SOURCE_GAP`] apart or either is missing. With only the reference
/// configured it is posted as it is.
pub fn reading(
    primary: Option<Sourced>,
    reference: Option<Sourced>,
    expect_primary: bool,
) -> Reading {
    let degraded = |reason: String| Reading {
        degraded: true,
        reasons: vec![reason],
        ..Reading::default()
    };
    let valid = |s: &Sourced| s.price.is_finite() && s.price > 0.0;
    let Some(reference) = reference.filter(valid) else {
        return degraded("no reference price".into());
    };
    if !expect_primary {
        return Reading {
            value: Some(reference.price),
            as_of: Some(reference.as_of),
            ..Reading::default()
        };
    }
    let Some(primary) = primary.filter(valid) else {
        return degraded("no on-chain price to check against".into());
    };
    let gap = (primary.price / reference.price - 1.0).abs();
    if gap > MAX_SOURCE_GAP {
        return degraded(format!(
            "sources disagree by {:.2}%: {} on chain, {} reference",
            gap * 100.0,
            primary.price,
            reference.price
        ));
    }
    Reading {
        value: Some(primary.price),
        // Half the gap between the sources is what is not known.
        confidence: (primary.price - reference.price).abs() / 2.0,
        // The older of the two: old data never gets a fresh publish time.
        as_of: Some(primary.as_of.min(reference.as_of)),
        ..Reading::default()
    }
}

/// Volatility in bps for the board, from hourly closes. `None` with fewer
/// than a week of bars: a cap priced on less would be a guess.
pub fn vol_bps(hourly_closes: &[f64]) -> Option<(f64, u32)> {
    if hourly_closes.len() < vol::WEEK_BARS {
        return None;
    }
    let sigma = vol::sigma(hourly_closes, &[])?;
    (sigma.is_finite() && sigma > 0.0).then(|| (sigma, (sigma * 1e4).round() as u32))
}

/// Forward drift in bps for the board: inside what the program accepts.
pub fn fwd_bps(drift: f64) -> i32 {
    if !drift.is_finite() {
        return 0;
    }
    ((drift * 1e4).round() as i32).clamp(-MAX_FWD_BPS, MAX_FWD_BPS)
}

/// One row of CoinGecko's `/derivatives`.
#[derive(Clone, Debug, Deserialize)]
pub struct Ticker {
    pub index_id: Option<String>,
    pub contract_type: Option<String>,
    /// Percent per funding interval.
    pub funding_rate: Option<f64>,
    /// Dollars.
    pub open_interest: Option<f64>,
}

/// Funding intervals in a year. ASSUMPTION: CoinGecko reports the rate per
/// 8 hour interval, as most venues quote it; not checked against a key.
/// The quoter only uses the drift when `QUOTE_USE_FUNDING=1` (the backtest
/// priced with none).
pub const FUNDING_INTERVALS_PER_YEAR: f64 = 3.0 * 365.0;

/// Annual forward drift of `symbol` (`"SOL"`, `"BTC"`): the median
/// annualised funding of its perpetuals weighted by open interest, clamped
/// to +-40%. Zero when there is none.
pub fn drift_from_tickers(tickers: &[Ticker], symbol: &str) -> f64 {
    let fundings: Vec<(f64, f64)> = tickers
        .iter()
        .filter(|t| t.contract_type.as_deref() == Some("perpetual"))
        .filter(|t| {
            t.index_id
                .as_deref()
                .is_some_and(|id| id.eq_ignore_ascii_case(symbol))
        })
        .filter_map(|t| {
            Some((
                t.funding_rate? / 100.0 * FUNDING_INTERVALS_PER_YEAR,
                t.open_interest?,
            ))
        })
        .collect();
    cap::drift(&fundings)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(price: f64, as_of: u64) -> Option<Sourced> {
        Some(Sourced { price, as_of })
    }

    #[test]
    fn one_configured_source_is_posted_as_it_is() {
        let r = reading(None, at(150.25, 1_000), false);
        assert_eq!(
            (r.value, r.as_of, r.degraded),
            (Some(150.25), Some(1_000), false)
        );
        assert_eq!(r.confidence, 0.0);
        // A primary that was not asked for is ignored.
        let r = reading(at(1.0, 5), at(150.25, 1_000), false);
        assert_eq!(r.value, Some(150.25));
    }

    #[test]
    fn two_sources_must_agree_within_one_percent() {
        // 0.5% apart: the on-chain price, half the gap as confidence, the
        // older timestamp.
        let r = reading(at(150.75, 1_010), at(150.0, 1_000), true);
        assert_eq!(
            (r.value, r.as_of, r.degraded),
            (Some(150.75), Some(1_000), false)
        );
        assert!((r.confidence - 0.375).abs() < 1e-12);
        let r = reading(at(149.0, 990), at(150.0, 1_000), true);
        assert_eq!((r.value, r.as_of), (Some(149.0), Some(990)));
        // Just under 1% still posts; beyond it nothing does.
        assert!(!reading(at(151.49, 1), at(150.0, 1), true).degraded);
        for primary in [151.6, 148.4, 300.0] {
            let r = reading(at(primary, 1), at(150.0, 1), true);
            assert!(r.degraded && r.value.is_none(), "{primary}");
            assert!(r.reasons[0].contains("disagree"), "{:?}", r.reasons);
        }
    }

    #[test]
    fn a_missing_or_broken_source_stops_the_post() {
        assert!(reading(None, None, false).degraded);
        assert!(reading(at(150.0, 1), None, true).degraded);
        assert!(reading(None, at(150.0, 1), true).degraded);
        for bad in [0.0, -3.0, f64::NAN, f64::INFINITY] {
            assert!(reading(None, at(bad, 1), false).degraded, "{bad}");
            assert!(reading(at(bad, 1), at(150.0, 1), true).degraded, "{bad}");
        }
        // feed-kit refuses a degraded reading, so nothing is posted.
        let r = reading(None, None, false);
        assert!(feed_kit::reference::index_target(&r, 10, 600).is_err());
    }

    #[test]
    fn volatility_needs_a_week_of_hourly_bars() {
        // Hourly log returns of +-1%: 0.01 * sqrt(8760) = 93.6%.
        let closes = |bars: usize| -> Vec<f64> {
            (0..=bars)
                .map(|i| {
                    if i % 2 == 0 {
                        100.0
                    } else {
                        100.0 * 0.01f64.exp()
                    }
                })
                .collect()
        };
        let (sigma, bps) = vol_bps(&closes(720)).unwrap();
        assert!((sigma - 0.01 * 8_760f64.sqrt()).abs() < 1e-9);
        assert_eq!(bps, 9_359);
        assert!(vol_bps(&closes(167)).is_some());
        assert_eq!(vol_bps(&closes(166)), None);
        assert_eq!(vol_bps(&[]), None);
        // A flat series has no volatility to quote with.
        assert_eq!(vol_bps(&[100.0; 500]), None);
    }

    #[test]
    fn drift_is_posted_inside_the_programs_limit() {
        assert_eq!(fwd_bps(0.0), 0);
        assert_eq!(fwd_bps(0.0825), 825);
        assert_eq!(fwd_bps(-0.0125), -125);
        assert_eq!(fwd_bps(0.9), MAX_FWD_BPS);
        assert_eq!(fwd_bps(-0.9), -MAX_FWD_BPS);
        assert_eq!(fwd_bps(f64::NAN), 0);
    }

    #[test]
    fn funding_drift_is_the_open_interest_weighted_median_of_the_assets_perpetuals() {
        // The shape of `/derivatives` rows, written by hand from the
        // documented fields (no response was recorded).
        let tickers: Vec<Ticker> = serde_json::from_str(
            r#"[
              {"market":"A","symbol":"SOLUSDT","index_id":"SOL","contract_type":"perpetual","funding_rate":0.01,"open_interest":900000000},
              {"market":"B","symbol":"SOL-PERP","index_id":"sol","contract_type":"perpetual","funding_rate":0.004,"open_interest":300000000},
              {"market":"C","symbol":"SOL_USD","index_id":"SOL","contract_type":"perpetual","funding_rate":-0.02,"open_interest":100000000},
              {"market":"A","symbol":"SOLUSD_260327","index_id":"SOL","contract_type":"futures","funding_rate":0.5,"open_interest":900000000000},
              {"market":"A","symbol":"BTCUSDT","index_id":"BTC","contract_type":"perpetual","funding_rate":0.003,"open_interest":5000000000},
              {"market":"D","symbol":"SOLX","index_id":"SOL","contract_type":"perpetual","funding_rate":null,"open_interest":null}
            ]"#,
        )
        .unwrap();
        // SOL: 0.01% per 8 h carries most of the open interest: 10.95% a year.
        let sol = drift_from_tickers(&tickers, "SOL");
        assert!((sol - 0.0001 * 1_095.0).abs() < 1e-12, "{sol}");
        let btc = drift_from_tickers(&tickers, "BTC");
        assert!((btc - 0.00003 * 1_095.0).abs() < 1e-12, "{btc}");
        assert_eq!(drift_from_tickers(&tickers, "DOGE"), 0.0);
        assert_eq!(drift_from_tickers(&[], "SOL"), 0.0);
    }
}
