//! Volatility from closes. All results are annualised standard deviations
//! of log returns (0.8 = 80%), with the mean taken as zero.

pub const HOURS_PER_YEAR: f64 = 8_760.0;
pub const MINUTES_PER_YEAR: f64 = 525_600.0;
/// Half-life of the slow estimator, in hourly bars (10 days).
pub const EWMA_HALF_LIFE_HOURS: f64 = 240.0;
/// Bars the three estimators look at.
pub const SLOW_BARS: usize = 720;
pub const WEEK_BARS: usize = 168;
pub const DAY_MINUTES: usize = 1_440;
/// The 24 hour estimate counts for this much: one loud day should lift the
/// quote, not set it.
pub const DAY_WEIGHT: f64 = 0.8;

/// Log returns between consecutive closes. Non-positive closes are skipped
/// together with the return after them.
pub fn log_returns(closes: &[f64]) -> Vec<f64> {
    closes
        .windows(2)
        .filter(|pair| pair[0] > 0.0 && pair[1] > 0.0)
        .map(|pair| (pair[1] / pair[0]).ln())
        .collect()
}

/// Realised volatility of `returns`, each spanning `1 / periods_per_year`
/// years. `None` without a return.
pub fn realised(returns: &[f64], periods_per_year: f64) -> Option<f64> {
    if returns.is_empty() {
        return None;
    }
    let mean_square = returns.iter().map(|r| r * r).sum::<f64>() / returns.len() as f64;
    Some((mean_square * periods_per_year).sqrt())
}

/// Exponentially weighted volatility: the newest return weighs most and a
/// return `half_life` bars back weighs half as much. Weights are normalised
/// over the returns given, so a short history is not biased low.
pub fn ewma(returns: &[f64], half_life: f64, periods_per_year: f64) -> Option<f64> {
    if returns.is_empty() {
        return None;
    }
    let decay = 0.5f64.powf(1.0 / half_life);
    let (mut weighted, mut total, mut weight) = (0.0, 0.0, 1.0);
    for r in returns.iter().rev() {
        weighted += weight * r * r;
        total += weight;
        weight *= decay;
    }
    Some((weighted / total * periods_per_year).sqrt())
}

/// The largest of the three estimates the quoter uses, from closes of any
/// bar size: the 30 day exponentially weighted volatility (half-life 10
/// days), the 7 day realised volatility, and 0.8 times the 24 hour realised
/// volatility (left out when a day has fewer than 24 bars). `None` with
/// fewer than two closes.
pub fn sigma_from_bars(closes: &[f64], bars_per_day: usize) -> Option<f64> {
    let per_year = 365.0 * bars_per_day as f64;
    let tail = |days: usize| tail_returns(closes, days * bars_per_day);
    let half_life = EWMA_HALF_LIFE_HOURS / 24.0 * bars_per_day as f64;
    let slow = ewma(&tail(SLOW_BARS / 24), half_life, per_year)?;
    let week = realised(&tail(WEEK_BARS / 24), per_year)?;
    let day = if bars_per_day >= 24 {
        realised(&tail(1), per_year).unwrap_or(0.0)
    } else {
        0.0
    };
    Some(slow.max(week).max(DAY_WEIGHT * day))
}

/// The volatility the quoter prices with: [`sigma_from_bars`] of hourly
/// closes, and 0.8 times the 24 hour realised volatility of minute closes
/// when those are given.
pub fn sigma(hourly_closes: &[f64], minute_closes: &[f64]) -> Option<f64> {
    let hourly = sigma_from_bars(hourly_closes, 24)?;
    let day = realised(&tail_returns(minute_closes, DAY_MINUTES), MINUTES_PER_YEAR);
    Some(hourly.max(DAY_WEIGHT * day.unwrap_or(0.0)))
}

/// Log returns of the last `bars` bars.
fn tail_returns(closes: &[f64], bars: usize) -> Vec<f64> {
    log_returns(&closes[closes.len().saturating_sub(bars + 1)..])
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Closes whose every hourly log return is `+r` or `-r`, alternating.
    fn zigzag(r: f64, bars: usize) -> Vec<f64> {
        let mut price = 100.0;
        let mut closes = vec![price];
        for i in 0..bars {
            price *= if i % 2 == 0 { r.exp() } else { (-r).exp() };
            closes.push(price);
        }
        closes
    }

    #[test]
    fn constant_size_returns_give_that_volatility() {
        let r = 0.01;
        let returns = log_returns(&zigzag(r, 100));
        assert_eq!(returns.len(), 100);
        let expected = r * HOURS_PER_YEAR.sqrt();
        assert!((realised(&returns, HOURS_PER_YEAR).unwrap() - expected).abs() < 1e-12);
        assert!((ewma(&returns, 240.0, HOURS_PER_YEAR).unwrap() - expected).abs() < 1e-12);
        assert_eq!(realised(&[], HOURS_PER_YEAR), None);
        assert_eq!(ewma(&[], 240.0, HOURS_PER_YEAR), None);
    }

    #[test]
    fn ewma_leans_to_recent_returns() {
        // 600 quiet bars then 120 loud ones.
        let mut returns = vec![0.002; 600];
        returns.extend(vec![0.02; 120]);
        let flat = realised(&returns, HOURS_PER_YEAR).unwrap();
        let weighted = ewma(&returns, 240.0, HOURS_PER_YEAR).unwrap();
        assert!(weighted > flat, "{weighted} <= {flat}");
        // And the other way round.
        returns.reverse();
        assert!(ewma(&returns, 240.0, HOURS_PER_YEAR).unwrap() < flat);
        // A return exactly one half-life back weighs half: two returns, the
        // older one 240 bars back, the rest zero.
        let mut two = vec![0.0; 241];
        two[0] = 0.03;
        two[240] = 0.03;
        let decay_sum: f64 = (0..241).map(|i| 0.5f64.powf(i as f64 / 240.0)).sum();
        let expected = (0.03f64.powi(2) * 1.5 / decay_sum * HOURS_PER_YEAR).sqrt();
        assert!((ewma(&two, 240.0, HOURS_PER_YEAR).unwrap() - expected).abs() < 1e-12);
    }

    #[test]
    fn sigma_is_the_largest_of_the_three() {
        // Quiet month, quiet week, quiet day: all equal.
        let quiet = zigzag(0.005, 720);
        let base = 0.005 * HOURS_PER_YEAR.sqrt();
        assert!((sigma(&quiet, &[]).unwrap() - base).abs() < 1e-9);

        // A loud last day in minute bars: 0.8 of it wins once it is large.
        let minute_r = 0.002;
        let minutes = zigzag(minute_r, DAY_MINUTES);
        let day = minute_r * MINUTES_PER_YEAR.sqrt();
        assert!(0.8 * day > base);
        assert!((sigma(&quiet, &minutes).unwrap() - 0.8 * day).abs() < 1e-9);

        // A loud last week in hourly bars beats the slow estimate.
        let mut closes = zigzag(0.002, 552);
        let mut price = *closes.last().unwrap();
        for i in 0..168 {
            price *= if i % 2 == 0 {
                0.02f64.exp()
            } else {
                (-0.02f64).exp()
            };
            closes.push(price);
        }
        let week = 0.02 * HOURS_PER_YEAR.sqrt();
        assert!((sigma(&closes, &[]).unwrap() - week).abs() < 1e-9);

        assert_eq!(sigma(&[100.0], &[]), None);
        assert_eq!(sigma(&[], &[]), None);
    }

    #[test]
    fn daily_bars_use_the_slow_and_weekly_estimates_only() {
        // 23 quiet days, then 7 loud ones, then one very loud last day.
        let mut returns = vec![0.01f64; 23];
        returns.extend(vec![0.03; 6]);
        returns.push(0.09);
        let mut price = 100.0;
        let mut closes = vec![price];
        for (i, r) in returns.iter().enumerate() {
            price *= if i % 2 == 0 { r.exp() } else { (-r).exp() };
            closes.push(price);
        }
        let week = realised(&returns[23..], 365.0).unwrap();
        let slow = ewma(&returns, 10.0, 365.0).unwrap();
        assert!(week > slow);
        assert!((sigma_from_bars(&closes, 1).unwrap() - week).abs() < 1e-12);
        // The last day alone (0.8 * 0.09 * sqrt(365) = 1.38) would be larger
        // still: one daily bar is not a 24 hour estimate.
        assert!(0.8 * 0.09 * 365f64.sqrt() > week);
        // Hourly closes agree with `sigma` when no minute bars are given.
        let hourly = zigzag(0.004, 720);
        assert_eq!(sigma_from_bars(&hourly, 24), sigma(&hourly, &[]));
    }

    #[test]
    fn bad_closes_are_skipped() {
        let returns = log_returns(&[100.0, 0.0, 101.0, 102.0]);
        assert_eq!(returns.len(), 1);
        assert!((returns[0] - (102.0f64 / 101.0).ln()).abs() < 1e-15);
    }
}
