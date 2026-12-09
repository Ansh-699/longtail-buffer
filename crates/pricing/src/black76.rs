//! Black-76 on a forward, undiscounted (rates are ignored: terms are 7 and
//! 30 days and the collateral is a dollar token).

/// Standard normal distribution function, absolute error about 1e-15 (Hart's rational
/// approximation as given by West, "Better approximations to cumulative
/// normal functions", 2005). `clients/buffer/src/mark.ts` uses the same
/// coefficients so both sides agree far below the golden-vector tolerance.
pub fn norm_cdf(x: f64) -> f64 {
    let a = x.abs();
    let c = if a > 37.0 {
        0.0
    } else {
        let e = (-a * a / 2.0).exp();
        if a < 7.071_067_811_865_47 {
            let mut n = 3.526_249_659_989_11e-2 * a + 0.700_383_064_443_688;
            n = n * a + 6.373_962_203_531_65;
            n = n * a + 33.912_866_078_383;
            n = n * a + 112.079_291_497_871;
            n = n * a + 221.213_596_169_931;
            n = n * a + 220.206_867_912_376;
            let mut d = 8.838_834_764_831_84e-2 * a + 1.755_667_163_182_64;
            d = d * a + 16.064_177_579_207;
            d = d * a + 86.780_732_202_946_1;
            d = d * a + 296.564_248_779_674;
            d = d * a + 637.333_633_378_831;
            d = d * a + 793.826_512_519_948;
            d = d * a + 440.413_735_824_752;
            e * n / d
        } else {
            let mut b = a + 0.65;
            b = a + 4.0 / b;
            b = a + 3.0 / b;
            b = a + 2.0 / b;
            b = a + 1.0 / b;
            e / b / 2.506_628_274_631
        }
    };
    if x > 0.0 {
        1.0 - c
    } else {
        c
    }
}

/// `d1` of Black-76. Callers have checked `vol * sqrt(t) > 0`.
fn d1(forward: f64, strike: f64, vol: f64, t: f64) -> f64 {
    let s = vol * t.sqrt();
    ((forward / strike).ln() + s * s / 2.0) / s
}

fn degenerate(forward: f64, strike: f64, vol: f64, t: f64) -> bool {
    !(vol > 0.0 && t > 0.0 && forward > 0.0 && strike > 0.0)
}

/// Value of a call struck at `strike` on `forward`, `t` years out.
/// With no time or no volatility left it is the intrinsic value.
pub fn call(forward: f64, strike: f64, vol: f64, t: f64) -> f64 {
    if degenerate(forward, strike, vol, t) {
        return (forward - strike).max(0.0);
    }
    let d1 = d1(forward, strike, vol, t);
    let d2 = d1 - vol * t.sqrt();
    forward * norm_cdf(d1) - strike * norm_cdf(d2)
}

pub fn put(forward: f64, strike: f64, vol: f64, t: f64) -> f64 {
    if degenerate(forward, strike, vol, t) {
        return (strike - forward).max(0.0);
    }
    let d1 = d1(forward, strike, vol, t);
    let d2 = d1 - vol * t.sqrt();
    strike * norm_cdf(-d2) - forward * norm_cdf(-d1)
}

/// `d call / d forward`.
pub fn call_delta(forward: f64, strike: f64, vol: f64, t: f64) -> f64 {
    if degenerate(forward, strike, vol, t) {
        return if forward > strike { 1.0 } else { 0.0 };
    }
    norm_cdf(d1(forward, strike, vol, t))
}

/// `d put / d forward`.
pub fn put_delta(forward: f64, strike: f64, vol: f64, t: f64) -> f64 {
    call_delta(forward, strike, vol, t) - 1.0
}

#[cfg(test)]
mod tests {
    use super::*;

    fn close(a: f64, b: f64, tolerance: f64) -> bool {
        (a - b).abs() <= tolerance
    }

    #[test]
    fn norm_cdf_matches_reference_values() {
        // Reference values to 16 digits. In the main branch the result is
        // good to a few units in the last place.
        for (x, expected) in [
            (0.0, 0.5),
            (0.5, 0.691_462_461_274_013_1),
            (1.0, 0.841_344_746_068_542_9),
            (2.0, 0.977_249_868_051_820_8),
            (-1.96, 0.024_997_895_148_220_435),
            (-3.0, 0.001_349_898_031_630_094_5),
        ] {
            let got = norm_cdf(x);
            assert!(
                close(got, expected, expected * 1e-13),
                "N({x}) = {got}, expected {expected}"
            );
        }
        // The far tail (a continued fraction) is good to 1e-8 of a value
        // that is itself below 1e-12.
        let tail = norm_cdf(-8.0);
        assert!(close(tail, 6.220_960_574_271_785e-16, 1e-23), "{tail}");
        assert_eq!(norm_cdf(-40.0), 0.0);
        assert_eq!(norm_cdf(40.0), 1.0);
        // Symmetric and monotonic across the switch between the two branches.
        let mut last = 0.0;
        for i in -900..=900 {
            let x = f64::from(i) / 100.0;
            let n = norm_cdf(x);
            assert!(n >= last, "not monotonic at {x}");
            assert!(close(n + norm_cdf(-x), 1.0, 1e-15));
            last = n;
        }
    }

    #[test]
    fn at_the_money_call_has_its_closed_form() {
        // F = K: call = F * (2 N(s/2) - 1) with s = vol * sqrt(t).
        let (vol, t) = (0.8, 30.0 / 365.0);
        let s = vol * f64::sqrt(t);
        let expected = 2.0 * norm_cdf(s / 2.0) - 1.0;
        assert!(close(call(1.0, 1.0, vol, t), expected, 1e-15));
        // The hand calculation in the plan: about 9.1% of spot.
        assert!(close(expected, 0.0913, 2e-4), "{expected}");
        // And the 10% out-of-the-money put: about 4.6%.
        assert!(close(put(1.0, 0.9, vol, t), 0.0457, 2e-4));
    }

    #[test]
    fn put_call_parity_holds() {
        for (f, k, vol, t) in [
            (1.0, 1.0, 0.8, 0.08),
            (1.07, 0.9, 0.45, 0.02),
            (0.93, 1.2, 1.5, 0.08),
            (250.0, 240.0, 0.6, 0.5),
        ] {
            let parity = call(f, k, vol, t) - put(f, k, vol, t);
            assert!(close(parity, f - k, 1e-12 * f), "{f} {k}: {parity}");
            assert!(close(
                call_delta(f, k, vol, t) - put_delta(f, k, vol, t),
                1.0,
                1e-15
            ));
        }
    }

    #[test]
    fn delta_is_the_slope_of_the_price() {
        let (k, vol, t, h) = (1.1, 0.7, 0.05, 1e-6);
        for f in [0.8, 1.0, 1.1, 1.3] {
            let slope = (call(f + h, k, vol, t) - call(f - h, k, vol, t)) / (2.0 * h);
            assert!(close(call_delta(f, k, vol, t), slope, 1e-7));
            let slope = (put(f + h, k, vol, t) - put(f - h, k, vol, t)) / (2.0 * h);
            assert!(close(put_delta(f, k, vol, t), slope, 1e-7));
        }
    }

    #[test]
    fn no_time_or_no_volatility_leaves_the_intrinsic_value() {
        assert_eq!(call(1.25, 1.0, 0.8, 0.0), 0.25);
        assert_eq!(call(0.9, 1.0, 0.0, 1.0), 0.0);
        assert_eq!(put(0.75, 1.0, 0.8, 0.0), 0.25);
        assert_eq!(put(1.2, 1.0, 0.8, -1.0), 0.0);
        assert_eq!(
            (
                call_delta(1.2, 1.0, 0.0, 1.0),
                call_delta(0.9, 1.0, 0.8, 0.0)
            ),
            (1.0, 0.0)
        );
        assert_eq!(put_delta(0.9, 1.0, 0.8, 0.0), -1.0);
        // Values stay inside the no-arbitrage bounds for extreme inputs.
        for vol in [0.01, 0.5, 5.0, 50.0] {
            let c = call(1.0, 1.3, vol, 1.0);
            assert!((0.0..=1.0).contains(&c));
            let p = put(1.0, 0.7, vol, 1.0);
            assert!((0.0..=0.7).contains(&p));
        }
    }
}
