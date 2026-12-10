//! The cap the pool can quote for a buffer.
//!
//! With the strike at 1, a position pays `1 + (q - 1)^+ - (q - 1 - cap)^+ -
//! (1 - buffer - q)^+`: the holder is long a call spread from 1 to `1 + cap`
//! and short a put struck at `1 - buffer`. The position costs exactly its
//! notional, so the cap is where the call spread is worth the put, less the
//! edge the pool keeps:
//!
//! ```text
//! C(F, 1) - C(F, 1 + cap) = P(F, 1 - buffer) - edge,   F = exp(drift * t)
//! ```

use crate::black76::{call, put};

/// Funding is clamped to this, as an annual rate, before it becomes a forward.
pub const MAX_DRIFT: f64 = 0.40;
/// The default of the one explicit edge parameter (`QUOTE_EDGE_BPS`, the
/// backtest's `--edges`): what the pool keeps beyond the protocol fee, in bps
/// of notional. The M0 backtest priced with it; `docs/backtest.md` has what
/// other values do.
pub const DEFAULT_EDGE_BPS: u16 = 35;
/// The surcharge grows linearly from zero at this utilisation...
pub const SURCHARGE_FROM: f64 = 0.50;
/// ...to this at full utilisation.
pub const MAX_SURCHARGE: f64 = 0.0050;
/// Quotes are multiples of this many bps, rounded down.
pub const CAP_STEP_BPS: u32 = 10;
/// A cap under this is not worth showing: the quote is zero and the program
/// refuses the buy.
pub const MIN_CAP_BPS: u32 = 200;

/// Volatility margin: quotes must hold `margin` either side of the estimate.
pub fn margin(sigma: f64) -> f64 {
    0.10f64.max(0.15 * sigma)
}

/// What the pool keeps of a position's value, as a share of notional: the
/// protocol fee it pays out, its own `edge_bps`, and a surcharge once
/// `utilisation` (locked capital over all pool capital, 0 to 1) is past half.
pub fn edge(protocol_fee_bps: u16, edge_bps: u16, utilisation: f64) -> f64 {
    let over = ((utilisation - SURCHARGE_FROM) / (1.0 - SURCHARGE_FROM)).clamp(0.0, 1.0);
    (f64::from(protocol_fee_bps) + f64::from(edge_bps)) / 10_000.0 + MAX_SURCHARGE * over
}

/// Annual forward drift from perpetual funding: the median annualised
/// funding rate weighted by open interest, clamped to +-[`MAX_DRIFT`].
/// Entries are `(annualised funding, open interest)`; entries that are not
/// finite or carry no open interest are ignored, and no entry means no drift.
pub fn drift(fundings: &[(f64, f64)]) -> f64 {
    let mut entries: Vec<(f64, f64)> = fundings
        .iter()
        .copied()
        .filter(|(rate, weight)| rate.is_finite() && weight.is_finite() && *weight > 0.0)
        .collect();
    entries.sort_by(|a, b| a.0.total_cmp(&b.0));
    let total: f64 = entries.iter().map(|entry| entry.1).sum();
    let mut seen = 0.0;
    for (rate, weight) in entries {
        seen += weight;
        if seen * 2.0 >= total {
            return rate.clamp(-MAX_DRIFT, MAX_DRIFT);
        }
    }
    0.0
}

/// The cap, as a share of notional, at which the position is worth its
/// notional less `edge`. `0.0` when even no upside at all would leave the
/// pool short of its edge; `f64::INFINITY` when the put is worth more than
/// the whole upside, so no cap is needed.
pub fn solve(vol: f64, t: f64, buffer: f64, drift: f64, edge: f64) -> f64 {
    let forward = (drift * t).exp();
    let at_the_money = call(forward, 1.0, vol, t);
    // What the upside the pool gives away may be worth.
    let budget = put(forward, 1.0 - buffer, vol, t) - edge;
    if budget <= 0.0 {
        return 0.0;
    }
    if budget >= at_the_money {
        return f64::INFINITY;
    }
    // The call spread's value rises with the cap: bisect.
    let given = |cap: f64| at_the_money - call(forward, 1.0 + cap, vol, t);
    let (mut low, mut high) = (0.0, 1.0);
    while given(high) < budget {
        high *= 2.0;
        if high > 1e6 {
            return f64::INFINITY;
        }
    }
    for _ in 0..80 {
        let mid = (low + high) / 2.0;
        if given(mid) < budget {
            low = mid;
        } else {
            high = mid;
        }
    }
    low
}

/// The cap to quote, in bps: the smallest fair cap over the volatility
/// estimate and one margin either side, rounded down to [`CAP_STEP_BPS`]
/// and limited to `max_cap_bps`. Zero when that is under [`MIN_CAP_BPS`].
pub fn quote_bps(sigma: f64, t: f64, buffer: f64, drift: f64, edge: f64, max_cap_bps: u16) -> u16 {
    let m = margin(sigma);
    let cap = [sigma - m, sigma, sigma + m]
        .into_iter()
        .map(|vol| solve(vol, t, buffer, drift, edge))
        .fold(f64::INFINITY, f64::min);
    to_bps(cap, max_cap_bps)
}

/// The cap at one volatility, in bps, rounded the way quotes are: what
/// [`quote_bps`] would give without the volatility margin.
pub fn cap_bps(vol: f64, t: f64, buffer: f64, drift: f64, edge: f64, max_cap_bps: u16) -> u16 {
    to_bps(solve(vol, t, buffer, drift, edge), max_cap_bps)
}

/// The fair cap in bps: the cap at which the position is worth exactly its
/// notional at the volatility estimate, with no edge and no margin. Shown
/// beside the quote, never sold.
pub fn fair_bps(sigma: f64, t: f64, buffer: f64, drift: f64, max_cap_bps: u16) -> u16 {
    cap_bps(sigma, t, buffer, drift, 0.0, max_cap_bps)
}

/// A cap as bps: rounded down to [`CAP_STEP_BPS`], limited to `max_cap_bps`,
/// zero under [`MIN_CAP_BPS`].
fn to_bps(cap: f64, max_cap_bps: u16) -> u16 {
    // `as` saturates, so an unbounded cap becomes the limit and NaN zero.
    let bps = ((cap * 10_000.0).floor() as u32).min(u32::from(max_cap_bps));
    let bps = bps / CAP_STEP_BPS * CAP_STEP_BPS;
    if bps < MIN_CAP_BPS {
        0
    } else {
        bps as u16
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MONTH: f64 = 30.0 / 365.0;

    #[test]
    fn the_plan_example_gives_a_cap_near_thirteen_percent() {
        // SOL at 80% volatility, 30 days, 10% buffer, no edge and no drift.
        let cap = solve(0.8, MONTH, 0.10, 0.0, 0.0);
        assert!((0.125..0.135).contains(&cap), "{cap}");
        // The solution satisfies the equation it claims to solve.
        let given = call(1.0, 1.0, 0.8, MONTH) - call(1.0, 1.0 + cap, 0.8, MONTH);
        assert!((given - put(1.0, 0.9, 0.8, MONTH)).abs() < 1e-12);
    }

    #[test]
    fn the_edge_and_the_drift_move_the_cap_the_right_way() {
        let base = solve(0.8, MONTH, 0.10, 0.0, 0.0);
        let with_edge = solve(0.8, MONTH, 0.10, 0.0, edge(10, DEFAULT_EDGE_BPS, 0.0));
        assert!(with_edge < base);
        // A bigger buffer leaves less to pay for upside.
        assert!(solve(0.8, MONTH, 0.20, 0.0, 0.0) < base);
        assert!(solve(0.8, MONTH, 0.05, 0.0, 0.0) > base);
        // A positive drift makes the upside dearer and the put cheaper.
        assert!(solve(0.8, MONTH, 0.10, 0.40, 0.0) < base);
        assert!(solve(0.8, MONTH, 0.10, -0.40, 0.0) > base);
    }

    #[test]
    fn no_cap_when_the_put_cannot_pay_the_edge_and_no_limit_when_it_pays_everything() {
        // 20% volatility for a week: the 20% out-of-the-money put is worthless.
        assert_eq!(
            solve(0.2, 7.0 / 365.0, 0.20, 0.0, edge(10, DEFAULT_EDGE_BPS, 0.0)),
            0.0
        );
        assert_eq!(solve(0.0, MONTH, 0.10, 0.0, 0.001), 0.0);
        // A forward far below spot: the put is worth more than the whole upside.
        assert_eq!(solve(0.5, 1.0, 0.0, -3.0, 0.0), f64::INFINITY);
        assert_eq!(quote_bps(0.5, 1.0, 0.0, -3.0, 0.0, 5_000), 5_000);
    }

    #[test]
    fn quotes_take_the_worst_of_three_volatilities_and_round_down() {
        let e = edge(10, DEFAULT_EDGE_BPS, 0.0);
        let sigma = 0.8;
        let m = margin(sigma);
        assert!((m - 0.12).abs() < 1e-15);
        let worst = [sigma - m, sigma, sigma + m]
            .into_iter()
            .map(|vol| solve(vol, MONTH, 0.10, 0.0, e))
            .fold(f64::INFINITY, f64::min);
        let quote = quote_bps(sigma, MONTH, 0.10, 0.0, e, 5_000);
        assert_eq!(u32::from(quote) % CAP_STEP_BPS, 0);
        let exact = worst * 10_000.0;
        assert!(
            f64::from(quote) <= exact && exact < f64::from(quote) + 10.0,
            "{quote} {exact}"
        );
        // The limit applies after rounding.
        assert_eq!(quote_bps(sigma, MONTH, 0.10, 0.0, e, 505), 500);
        // Under 2% nothing is quoted.
        assert_eq!(quote_bps(sigma, MONTH, 0.10, 0.0, e, 190), 0);
        assert_eq!(quote_bps(0.05, MONTH, 0.10, 0.0, e, 5_000), 0);
        // Volatility under the margin: the low scenario has no volatility,
        // so nothing can be quoted.
        assert_eq!(quote_bps(0.09, MONTH, 0.05, 0.0, 0.0, 5_000), 0);
    }

    #[test]
    fn the_edge_grows_with_utilisation_above_half() {
        assert!((edge(10, 35, 0.0) - 0.0045).abs() < 1e-15);
        assert!((edge(10, 35, 0.5) - 0.0045).abs() < 1e-15);
        assert!((edge(10, 35, 0.75) - 0.0070).abs() < 1e-15);
        assert!((edge(10, 35, 1.0) - 0.0095).abs() < 1e-15);
        assert!((edge(0, 35, 7.0) - 0.0085).abs() < 1e-15);
        // The pool's own edge is the one parameter: it adds bp for bp.
        assert!((edge(10, 0, 0.0) - 0.0010).abs() < 1e-15);
        assert!((edge(10, 100, 0.25) - 0.0110).abs() < 1e-15);
        assert_eq!(DEFAULT_EDGE_BPS, 35);
    }

    #[test]
    fn the_fair_cap_has_no_edge_and_no_margin() {
        // SOL at 60% for 30 days with a 10% buffer: the fair cap is near 7%.
        let fair = fair_bps(0.6, MONTH, 0.10, 0.0, 5_000);
        let exact = solve(0.6, MONTH, 0.10, 0.0, 0.0) * 10_000.0;
        assert!((650..750).contains(&fair), "{fair}");
        assert!(f64::from(fair) <= exact && exact < f64::from(fair) + 10.0);
        // The quote keeps the edge and the margin: always at or under it.
        for sigma in [0.3, 0.45, 0.6, 0.8, 1.2] {
            for edge_bps in [0, 35, 100] {
                let quote = quote_bps(sigma, MONTH, 0.10, 0.0, edge(10, edge_bps, 0.0), 5_000);
                assert!(
                    quote <= fair_bps(sigma, MONTH, 0.10, 0.0, 5_000),
                    "{sigma} {edge_bps}"
                );
            }
        }
        // A larger edge never raises the quote.
        let at = |edge_bps| quote_bps(0.8, MONTH, 0.10, 0.0, edge(10, edge_bps, 0.0), 5_000);
        assert!(at(0) >= at(35) && at(35) >= at(100) && at(100) > 0);
        // Same rounding and limits as a quote.
        assert_eq!(fair_bps(0.6, MONTH, 0.10, 0.0, 505), 500);
        assert_eq!(fair_bps(0.6, MONTH, 0.10, 0.0, 190), 0);
        assert_eq!(fair_bps(0.0, MONTH, 0.10, 0.0, 5_000), 0);
    }

    #[test]
    fn drift_is_the_open_interest_weighted_median_clamped() {
        assert_eq!(drift(&[]), 0.0);
        assert_eq!(drift(&[(0.10, 0.0), (f64::NAN, 5.0)]), 0.0);
        // Half the open interest sits at or below 0.08.
        assert_eq!(drift(&[(0.30, 10.0), (0.08, 50.0), (-0.02, 40.0)]), 0.08);
        assert_eq!(drift(&[(0.30, 60.0), (0.08, 20.0), (-0.02, 20.0)]), 0.30);
        assert_eq!(drift(&[(0.90, 1.0)]), MAX_DRIFT);
        assert_eq!(drift(&[(-0.90, 1.0)]), -MAX_DRIFT);
    }
}
