//! The value of a position before expiry, per unit of notional.
//!
//! `q` is the asset price over the position's strike. The floating-point
//! [`payoff`] is the twin of the program's integer `payoff.rs`, which is
//! the one that moves money.

use crate::black76::{call, call_delta, put, put_delta};

/// What a position pays at expiry.
pub fn payoff(q: f64, buffer: f64, cap: f64) -> f64 {
    if q >= 1.0 + cap {
        1.0 + cap
    } else if q >= 1.0 {
        q
    } else if q >= 1.0 - buffer {
        1.0
    } else {
        q + buffer
    }
}

/// What a position is worth `t` years before expiry at volatility `vol`
/// and annual forward drift `drift`. Always between `buffer` and `1 + cap`,
/// and equal to [`payoff`] at `t = 0`.
pub fn mark(q: f64, buffer: f64, cap: f64, vol: f64, drift: f64, t: f64) -> f64 {
    let forward = q * (drift * t.max(0.0)).exp();
    1.0 + call(forward, 1.0, vol, t)
        - call(forward, 1.0 + cap, vol, t)
        - put(forward, 1.0 - buffer, vol, t)
}

/// `d mark / d q`: the units of the asset, per unit of notional at the
/// strike, that hedge the position.
pub fn delta(q: f64, buffer: f64, cap: f64, vol: f64, drift: f64, t: f64) -> f64 {
    let growth = (drift * t.max(0.0)).exp();
    let forward = q * growth;
    growth
        * (call_delta(forward, 1.0, vol, t)
            - call_delta(forward, 1.0 + cap, vol, t)
            - put_delta(forward, 1.0 - buffer, vol, t))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cap;

    const MONTH: f64 = 30.0 / 365.0;

    #[test]
    fn payoff_has_four_segments() {
        let (b, c) = (0.10, 0.112);
        assert_eq!(payoff(0.0, b, c), 0.10);
        assert!((payoff(0.5, b, c) - 0.6).abs() < 1e-15);
        assert!((payoff(0.899_999, b, c) - 0.999_999).abs() < 1e-12);
        assert_eq!(payoff(0.90, b, c), 1.0);
        assert_eq!(payoff(0.97, b, c), 1.0);
        assert_eq!(payoff(1.0, b, c), 1.0);
        assert_eq!(payoff(1.05, b, c), 1.05);
        assert_eq!(payoff(1.112, b, c), 1.112);
        assert_eq!(payoff(3.0, b, c), 1.112);
    }

    #[test]
    fn the_mark_at_expiry_is_the_payoff() {
        for q in [0.0, 0.3, 0.89, 0.9, 0.95, 1.0, 1.06, 1.112, 1.5] {
            for t in [0.0, -1.0] {
                let m = mark(q, 0.10, 0.112, 0.8, 0.1, t);
                assert!((m - payoff(q, 0.10, 0.112)).abs() < 1e-15, "{q}: {m}");
            }
        }
    }

    #[test]
    fn a_position_opened_at_the_fair_cap_is_worth_its_notional_less_the_edge() {
        for (vol, buffer, drift, edge) in [
            (0.8, 0.10, 0.0, 0.0),
            (0.8, 0.10, 0.0, 0.0045),
            (0.55, 0.05, 0.12, 0.0045),
            (1.1, 0.20, -0.2, 0.0095),
        ] {
            let c = cap::solve(vol, MONTH, buffer, drift, edge);
            let m = mark(1.0, buffer, c, vol, drift, MONTH);
            assert!((m - (1.0 - edge)).abs() < 1e-12, "{vol} {buffer}: {m}");
        }
    }

    #[test]
    fn the_mark_stays_between_the_floor_and_the_cap() {
        let (b, c) = (0.10, 0.12);
        for vol in [0.2, 0.8, 2.5] {
            for t in [1.0 / 365.0, MONTH, 1.0] {
                let mut last = 0.0;
                for i in 0..=400 {
                    let q = f64::from(i) / 100.0;
                    let m = mark(q, b, c, vol, 0.0, t);
                    assert!(m >= b - 1e-12 && m <= 1.0 + c + 1e-12, "{q} {vol} {t}: {m}");
                    assert!(m >= last - 1e-12, "not monotonic at {q}");
                    last = m;
                }
            }
        }
    }

    #[test]
    fn delta_is_the_slope_of_the_mark() {
        let h = 1e-6;
        for q in [0.7, 0.9, 1.0, 1.1, 1.3] {
            for drift in [0.0, 0.3] {
                let slope = (mark(q + h, 0.1, 0.12, 0.8, drift, MONTH)
                    - mark(q - h, 0.1, 0.12, 0.8, drift, MONTH))
                    / (2.0 * h);
                let d = delta(q, 0.1, 0.12, 0.8, drift, MONTH);
                assert!((d - slope).abs() < 1e-7, "{q}: {d} vs {slope}");
                assert!((0.0..=1.2).contains(&d));
            }
        }
        // At expiry the delta is the payoff's slope.
        assert_eq!(delta(1.05, 0.1, 0.12, 0.8, 0.0, 0.0), 1.0);
        assert_eq!(delta(0.95, 0.1, 0.12, 0.8, 0.0, 0.0), 0.0);
        assert_eq!(delta(0.5, 0.1, 0.12, 0.8, 0.0, 0.0), 1.0);
        assert_eq!(delta(1.5, 0.1, 0.12, 0.8, 0.0, 0.0), 0.0);
    }
}
