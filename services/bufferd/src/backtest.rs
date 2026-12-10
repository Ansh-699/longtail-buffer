//! Milestone M0: would the pool have made money quoting caps from the
//! prices it would have seen? `bufferd backtest` replays closes, quotes a
//! cap each day exactly as the quoter does (with no funding history, so no
//! forward drift), and settles each position against the close at expiry.
//!
//! Per unit of notional the pool's result on one position is `1 - payoff -
//! protocol fee`. That is a short call spread and a long put, so on its own
//! it loses in a rising market. The hedged result adds a daily rebalanced
//! holding of the asset worth the position's Black-76 delta, less a cost on
//! every unit traded. `--hedge-hours` rebalances more often when the bars
//! allow it. `--funding` charges the hedge a constant annual funding rate
//! on what it holds, as a perpetual would (zero by default: CoinGecko has no
//! funding history to replay).
//!
//! [`sweep`] runs the same history once per edge (`--edges`), which is how
//! the table in `docs/backtest.md` was made.

use anyhow::{anyhow, bail, Result};
use pricing::{cap, mark, vol};

#[derive(Clone, Debug)]
pub struct Params {
    pub term_days: usize,
    /// 0.10 for a 10% buffer.
    pub buffer: f64,
    pub protocol_fee_bps: u16,
    /// The pool's own edge in bps (`pricing::cap::edge`).
    pub edge_bps: u16,
    /// Quote at the worst of three volatilities (the product), or at the
    /// estimate alone (to show what the margin costs).
    pub vol_margin: bool,
    pub max_cap_bps: u16,
    /// Pool utilisation assumed when pricing the edge, 0 to 1.
    pub utilisation: f64,
    /// Cost of trading the hedge, as a share of the value traded.
    pub hedge_cost: f64,
    /// Bars between hedge rebalances; 0 = once a day.
    pub hedge_every_bars: usize,
    /// Annual funding the hedge pays on what it holds (0.10 = 10%); the
    /// pool is long the asset, so positive funding is a cost.
    pub funding: f64,
}

impl Default for Params {
    fn default() -> Self {
        Self {
            term_days: 30,
            buffer: 0.10,
            protocol_fee_bps: 10,
            edge_bps: cap::DEFAULT_EDGE_BPS,
            vol_margin: true,
            max_cap_bps: 5_000,
            utilisation: 0.0,
            hedge_cost: 0.0005,
            hedge_every_bars: 0,
            funding: 0.0,
        }
    }
}

/// One position opened at the close of bar `start`.
#[derive(Clone, Debug, PartialEq)]
pub struct Outcome {
    pub start: usize,
    pub expiry_time: i64,
    pub sigma: f64,
    pub cap_bps: u16,
    /// The fair cap that day: no edge, no margin.
    pub fair_cap_bps: u16,
    /// Price at expiry over price at the start.
    pub q: f64,
    pub pool_unhedged: f64,
    pub pool_hedged: f64,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Month {
    /// `YYYY-MM` of the expiry.
    pub month: String,
    pub positions: usize,
    pub unhedged: f64,
    pub hedged: f64,
}

#[derive(Clone, Debug, Default)]
pub struct Report {
    pub bars_per_day: usize,
    /// Days on which a cap was quoted and the position ran to expiry.
    pub outcomes: Vec<Outcome>,
    /// Days on which the quote was zero (cap under 2%).
    pub unquoted: usize,
    /// The fair cap of each unquoted day.
    pub unquoted_fair_bps: Vec<u16>,
    pub months: Vec<Month>,
}

fn median(values: &mut [f64]) -> Option<f64> {
    values.sort_by(f64::total_cmp);
    let n = values.len();
    match n {
        0 => None,
        _ if n % 2 == 1 => Some(values[n / 2]),
        _ => Some((values[n / 2 - 1] + values[n / 2]) / 2.0),
    }
}

impl Report {
    /// Median quoted cap in bps, over every day including unquoted ones
    /// (which count as zero).
    pub fn median_cap_bps(&self) -> Option<f64> {
        let mut caps: Vec<f64> = self.outcomes.iter().map(|o| f64::from(o.cap_bps)).collect();
        caps.extend(std::iter::repeat_n(0.0, self.unquoted));
        median(&mut caps)
    }

    /// Median fair cap in bps over every day, quoted or not.
    pub fn median_fair_cap_bps(&self) -> Option<f64> {
        let mut caps: Vec<f64> = self
            .outcomes
            .iter()
            .map(|o| f64::from(o.fair_cap_bps))
            .chain(self.unquoted_fair_bps.iter().map(|&bps| f64::from(bps)))
            .collect();
        median(&mut caps)
    }

    /// Share of days on which a cap was quoted.
    pub fn quoted_share(&self) -> f64 {
        let days = self.outcomes.len() + self.unquoted;
        if days == 0 {
            0.0
        } else {
            self.outcomes.len() as f64 / days as f64
        }
    }

    /// Mean result per position, as a share of notional: `(unhedged, hedged)`.
    pub fn mean(&self) -> Option<(f64, f64)> {
        let n = self.outcomes.len() as f64;
        let (unhedged, hedged) = self.total();
        (n > 0.0).then(|| (unhedged / n, hedged / n))
    }

    /// The worst single position of the hedged pool, as a share of notional.
    pub fn worst_hedged(&self) -> Option<f64> {
        self.outcomes.iter().map(|o| o.pool_hedged).reduce(f64::min)
    }

    /// Sum of the pool's result over all positions, per unit of notional
    /// each: `(unhedged, hedged)`.
    pub fn total(&self) -> (f64, f64) {
        self.outcomes.iter().fold((0.0, 0.0), |(u, h), o| {
            (u + o.pool_unhedged, h + o.pool_hedged)
        })
    }

    pub fn worst_month(&self, hedged: bool) -> Option<&Month> {
        let key = |m: &Month| if hedged { m.hedged } else { m.unhedged };
        self.months.iter().min_by(|a, b| key(a).total_cmp(&key(b)))
    }

    pub fn print(&self, asset: &str, params: &Params) {
        let n = self.outcomes.len();
        println!(
            "{asset}: {} day term, {:.0}% buffer, {} bars a day, {n} positions, {} days unquoted",
            params.term_days,
            params.buffer * 100.0,
            self.bars_per_day,
            self.unquoted
        );
        if n == 0 {
            println!("  not enough history for one position");
            return;
        }
        let mut sigmas: Vec<f64> = self.outcomes.iter().map(|o| o.sigma).collect();
        println!(
            "  median cap {:.2}% (unquoted days count as 0)   median volatility on quoted days {:.0}%",
            self.median_cap_bps().unwrap_or(0.0) / 100.0,
            median(&mut sigmas).unwrap_or(0.0) * 100.0
        );
        let (unhedged, hedged) = self.total();
        println!(
            "  pool result per position, as a share of notional: unhedged {:+.2}%   hedged {:+.2}%",
            unhedged / n as f64 * 100.0,
            hedged / n as f64 * 100.0
        );
        println!("  by expiry month (sum over positions, in notionals):");
        for m in &self.months {
            println!(
                "    {}  {:>3} positions   unhedged {:+.3}   hedged {:+.3}",
                m.month, m.positions, m.unhedged, m.hedged
            );
        }
        for hedged in [false, true] {
            if let Some(worst) = self.worst_month(hedged) {
                println!(
                    "  worst month {}: {} {:+.3}",
                    if hedged { "hedged" } else { "unhedged" },
                    worst.month,
                    if hedged { worst.hedged } else { worst.unhedged }
                );
            }
        }
    }
}

/// `YYYY-MM` of a unix time (UTC).
pub fn year_month(unix: i64) -> String {
    // Days since 1970-01-01 to a civil date (Howard Hinnant's algorithm).
    let z = unix.div_euclid(86_400) + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}")
}

/// Bars in a day, from the median spacing of the timestamps.
pub fn bars_per_day(times: &[i64]) -> Result<usize> {
    let mut gaps: Vec<f64> = times.windows(2).map(|w| (w[1] - w[0]) as f64).collect();
    let gap = median(&mut gaps).ok_or_else(|| anyhow!("need at least two bars"))?;
    if gap <= 0.0 {
        bail!("timestamps are not increasing");
    }
    Ok(((86_400.0 / gap).round() as usize).max(1))
}

/// Replays `closes` (one per bar, at unix seconds `times`), opening one
/// position a day once 30 days of history exist.
pub fn simulate(times: &[i64], closes: &[f64], params: &Params) -> Result<Report> {
    if times.len() != closes.len() {
        bail!("{} timestamps for {} closes", times.len(), closes.len());
    }
    let per_day = bars_per_day(times)?;
    let term_bars = params.term_days * per_day;
    let t = params.term_days as f64 / 365.0;
    let edge = cap::edge(params.protocol_fee_bps, params.edge_bps, params.utilisation);
    let fee = f64::from(params.protocol_fee_bps) / 10_000.0;
    let mut report = Report {
        bars_per_day: per_day,
        ..Report::default()
    };

    let mut start = 30 * per_day;
    while start + term_bars < closes.len() {
        let open = closes[start];
        let sigma = vol::sigma_from_bars(&closes[..=start], per_day)
            .ok_or_else(|| anyhow!("no volatility at bar {start}"))?;
        let fair_cap_bps = cap::fair_bps(sigma, t, params.buffer, 0.0, params.max_cap_bps);
        let cap_bps = if params.vol_margin {
            cap::quote_bps(sigma, t, params.buffer, 0.0, edge, params.max_cap_bps)
        } else {
            cap::cap_bps(sigma, t, params.buffer, 0.0, edge, params.max_cap_bps)
        };
        if cap_bps == 0 {
            report.unquoted += 1;
            report.unquoted_fair_bps.push(fair_cap_bps);
            start += per_day;
            continue;
        }
        let cap = f64::from(cap_bps) / 10_000.0;
        let expiry = start + term_bars;
        let q = closes[expiry] / open;
        let unhedged = 1.0 - mark::payoff(q, params.buffer, cap) - fee;

        // The pool is short the position, so it holds `delta` of the asset.
        let (mut held, mut hedge) = (0.0, 0.0);
        let mut bar = start;
        while bar < expiry {
            let q_now = closes[bar] / open;
            let left = (expiry - bar) as f64 / (365.0 * per_day as f64);
            let delta = mark::delta(q_now, params.buffer, cap, sigma, 0.0, left);
            hedge -= (delta - held).abs() * q_now * params.hedge_cost;
            held = delta;
            let step = match params.hedge_every_bars {
                0 => per_day,
                bars => bars,
            };
            let next = (bar + step).min(expiry);
            hedge += held * (closes[next] - closes[bar]) / open;
            let years = (next - bar) as f64 / (365.0 * per_day as f64);
            hedge -= held * q_now * params.funding * years;
            bar = next;
        }
        hedge -= held.abs() * q * params.hedge_cost;

        report.outcomes.push(Outcome {
            start,
            expiry_time: times[expiry],
            sigma,
            cap_bps,
            fair_cap_bps,
            q,
            pool_unhedged: unhedged,
            pool_hedged: unhedged + hedge,
        });
        start += per_day;
    }

    for outcome in &report.outcomes {
        let month = year_month(outcome.expiry_time);
        if report.months.last().map(|m| m.month.as_str()) != Some(month.as_str()) {
            report.months.push(Month {
                month,
                ..Month::default()
            });
        }
        let last = report.months.last_mut().expect("just pushed");
        last.positions += 1;
        last.unhedged += outcome.pool_unhedged;
        last.hedged += outcome.pool_hedged;
    }
    Ok(report)
}

/// One row of the edge table: the same history quoted at one edge.
#[derive(Clone, Debug, PartialEq)]
pub struct Row {
    pub edge_bps: u16,
    pub vol_margin: bool,
    /// Days, quoted or not.
    pub days: usize,
    pub median_fair_cap_bps: f64,
    /// Unquoted days count as zero.
    pub median_cap_bps: f64,
    pub quoted_share: f64,
    /// Mean per position as a share of notional; `None` with no position.
    pub unhedged_mean: Option<f64>,
    pub hedged_mean: Option<f64>,
    pub hedged_worst: Option<f64>,
}

/// Replays the same closes once per edge in `edges`, with the volatility
/// margin on and, when `with_no_margin`, off as well.
pub fn sweep(
    times: &[i64],
    closes: &[f64],
    params: &Params,
    edges: &[u16],
    with_no_margin: bool,
) -> Result<Vec<Row>> {
    let margins: &[bool] = if with_no_margin {
        &[true, false]
    } else {
        &[true]
    };
    let mut rows = vec![];
    for &vol_margin in margins {
        for &edge_bps in edges {
            let params = Params {
                edge_bps,
                vol_margin,
                ..params.clone()
            };
            let report = simulate(times, closes, &params)?;
            rows.push(Row {
                edge_bps,
                vol_margin,
                days: report.outcomes.len() + report.unquoted,
                median_fair_cap_bps: report.median_fair_cap_bps().unwrap_or(0.0),
                median_cap_bps: report.median_cap_bps().unwrap_or(0.0),
                quoted_share: report.quoted_share(),
                unhedged_mean: report.mean().map(|m| m.0),
                hedged_mean: report.mean().map(|m| m.1),
                hedged_worst: report.worst_hedged(),
            });
        }
    }
    Ok(rows)
}

/// `rows` as a Markdown table. Only derived statistics: no price, no date.
pub fn table(rows: &[Row]) -> String {
    let pct = |v: Option<f64>| v.map_or("n/a".to_string(), |v| format!("{:+.2}%", v * 100.0));
    let mut out = String::from(
        "| Edge (bps) | Vol margin | Median fair cap | Median quoted cap | Days quoted | Unhedged pool, mean | Hedged pool, mean | Hedged worst position |\n\
         | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |\n",
    );
    for row in rows {
        out.push_str(&format!(
            "| {} | {} | {:.1}% | {:.1}% | {:.0}% | {} | {} | {} |\n",
            row.edge_bps,
            if row.vol_margin { "on" } else { "off" },
            row.median_fair_cap_bps / 100.0,
            row.median_cap_bps / 100.0,
            row.quoted_share * 100.0,
            pct(row.unhedged_mean),
            pct(row.hedged_mean),
            pct(row.hedged_worst),
        ));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const HOUR: i64 = 3_600;

    /// Hourly closes that zigzag by `r` (so volatility is known and the
    /// price is back at its start every second bar), with each close from
    /// `jump_at` on multiplied by `jump`.
    fn path(bars: usize, r: f64, jump_at: usize, jump: f64) -> (Vec<i64>, Vec<f64>) {
        let times = (0..=bars as i64)
            .map(|i| 1_700_000_000 + i * HOUR)
            .collect();
        let closes = (0..=bars)
            .map(|i| {
                let base = if i % 2 == 0 { 100.0 } else { 100.0 * r.exp() };
                if i >= jump_at {
                    base * jump
                } else {
                    base
                }
            })
            .collect();
        (times, closes)
    }

    /// A week with a 5% buffer. (At 80% volatility a week is too short to
    /// pay for a 10% buffer: the cap would be under 2% and is not quoted.)
    fn params() -> Params {
        Params {
            term_days: 7,
            buffer: 0.05,
            hedge_cost: 0.0,
            ..Params::default()
        }
    }

    #[test]
    fn a_flat_market_costs_the_pool_only_its_fee() {
        // 80% volatility: r = 0.8 / sqrt(8760).
        let r = 0.8 / 8_760f64.sqrt();
        let (times, closes) = path(24 * 45, r, usize::MAX, 1.0);
        let report = simulate(&times, &closes, &params()).unwrap();
        assert_eq!(report.bars_per_day, 24);
        // Day 30 to day 38 inclusive leave room for a 7 day term in 45 days.
        assert_eq!((report.outcomes.len(), report.unquoted), (9, 0));
        for outcome in &report.outcomes {
            assert!((outcome.sigma - 0.8).abs() < 1e-9);
            assert!(outcome.cap_bps >= 200 && outcome.cap_bps % 10 == 0);
            assert_eq!(outcome.q, 1.0);
            assert!((outcome.pool_unhedged + 0.001).abs() < 1e-15);
            // Every rebalance happens at the strike: the hedge earns nothing.
            assert!((outcome.pool_hedged - outcome.pool_unhedged).abs() < 1e-12);
        }
        let cap = report.outcomes[0].cap_bps;
        assert_eq!(report.median_cap_bps(), Some(f64::from(cap)));
        let (unhedged, _) = report.total();
        assert!((unhedged + 0.009).abs() < 1e-12);
    }

    #[test]
    fn a_rally_costs_the_cap_and_a_crash_pays_the_pool() {
        let r = 0.8 / 8_760f64.sqrt();
        let bars = 24 * 38;
        // The price jumps 30% a day after the only position opens (day 30).
        let (times, closes) = path(bars, r, 24 * 31, 1.30);
        let report = simulate(&times, &closes, &params()).unwrap();
        // The first position is the one opened before the jump.
        let first = &report.outcomes[0];
        let cap = f64::from(first.cap_bps) / 10_000.0;
        assert!(cap < 0.30);
        assert!((first.pool_unhedged - (-cap - 0.001)).abs() < 1e-12);
        // Held delta at the jump was between 0 and 1, so the hedge recovered
        // part of the loss and no more than the move.
        let recovered = first.pool_hedged - first.pool_unhedged;
        assert!(recovered > 0.0 && recovered < 0.30, "{recovered}");

        let (times, closes) = path(bars, r, 24 * 31, 0.60);
        let report = simulate(&times, &closes, &params()).unwrap();
        let first = &report.outcomes[0];
        // q = 0.6: the holder gets 0.6 + 0.05, the pool keeps 0.35 less its fee.
        assert!((first.pool_unhedged - (0.35 - 0.001)).abs() < 1e-12);
        assert!(first.pool_hedged < first.pool_unhedged);
    }

    #[test]
    fn hedging_costs_are_charged_on_what_is_traded() {
        let r = 0.8 / 8_760f64.sqrt();
        let (times, closes) = path(24 * 38, r, usize::MAX, 1.0);
        let free = simulate(&times, &closes, &params()).unwrap();
        let costly = simulate(
            &times,
            &closes,
            &Params {
                hedge_cost: 0.01,
                ..params()
            },
        )
        .unwrap();
        for (a, b) in free.outcomes.iter().zip(&costly.outcomes) {
            // Flat market: the hedge is bought once and its last size is
            // sold at expiry; in between it changes only as time passes.
            let paid = a.pool_hedged - b.pool_hedged;
            assert!(paid > 0.0 && paid < 0.03, "{paid}");
        }
    }

    #[test]
    fn funding_is_charged_on_what_the_hedge_holds() {
        let r = 0.8 / 8_760f64.sqrt();
        let (times, closes) = path(24 * 38, r, usize::MAX, 1.0);
        let free = simulate(&times, &closes, &params()).unwrap();
        let paying = simulate(
            &times,
            &closes,
            &Params {
                funding: 0.10,
                ..params()
            },
        )
        .unwrap();
        let earning = simulate(
            &times,
            &closes,
            &Params {
                funding: -0.10,
                ..params()
            },
        )
        .unwrap();
        for ((f, p), e) in free
            .outcomes
            .iter()
            .zip(&paying.outcomes)
            .zip(&earning.outcomes)
        {
            // The payoff side is untouched; the hedge pays what it earns back.
            assert_eq!((f.pool_unhedged, f.cap_bps), (p.pool_unhedged, p.cap_bps));
            let paid = f.pool_hedged - p.pool_hedged;
            assert!(
                paid > 0.0 && (paid - (e.pool_hedged - f.pool_hedged)).abs() < 1e-12,
                "{paid}"
            );
            // Under a week at 10% a year on at most the whole notional.
            assert!(paid < 0.10 * 7.0 / 365.0, "{paid}");
        }
    }

    #[test]
    fn the_hedge_can_be_rebalanced_more_often_than_daily() {
        // A market that zigzags 1% every hour and ends where it began.
        let (times, closes) = path(24 * 60, 0.01, usize::MAX, 1.0);
        let daily = simulate(&times, &closes, &params()).unwrap();
        let every_day = Params {
            hedge_every_bars: 24,
            ..params()
        };
        assert_eq!(
            simulate(&times, &closes, &every_day).unwrap().outcomes,
            daily.outcomes
        );
        // Rebalanced every hour the hedge holds through each move instead
        // of only seeing every 24th close: its result differs, and the
        // payoff side does not.
        let hourly = Params {
            hedge_every_bars: 1,
            ..params()
        };
        let often = simulate(&times, &closes, &hourly).unwrap();
        assert_eq!(often.outcomes.len(), daily.outcomes.len());
        for (a, b) in often.outcomes.iter().zip(&daily.outcomes) {
            assert_eq!(a.pool_unhedged, b.pool_unhedged);
            assert_ne!(a.pool_hedged, b.pool_hedged);
        }
        // With a cost on every trade, trading every hour costs more.
        let costly = |bars| Params {
            hedge_every_bars: bars,
            hedge_cost: 0.001,
            ..params()
        };
        let free = |bars| Params {
            hedge_every_bars: bars,
            ..params()
        };
        let paid = |bars| {
            simulate(&times, &closes, &free(bars)).unwrap().total().1
                - simulate(&times, &closes, &costly(bars)).unwrap().total().1
        };
        assert!(
            paid(1) > paid(24) && paid(24) > 0.0,
            "{} {}",
            paid(1),
            paid(24)
        );
    }

    #[test]
    fn a_larger_edge_quotes_lower_caps_on_fewer_days() {
        // Noisy history: volatility that moves, so some days fall under 2%.
        let mut seed = 7u64;
        let mut price = 100.0;
        let times: Vec<i64> = (0..400).map(|d| 1_600_000_000 + d * 86_400).collect();
        let closes: Vec<f64> = (0..400)
            .map(|d| {
                seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1);
                let u = (seed >> 11) as f64 / (1u64 << 53) as f64 - 0.5;
                let loud = if (d / 60) % 2 == 0 { 0.06 } else { 0.02 };
                price *= (u * 2.0 * loud).exp();
                price
            })
            .collect();
        let params = Params {
            term_days: 30,
            buffer: 0.10,
            ..Params::default()
        };
        let rows = sweep(&times, &closes, &params, &[0, 35, 100, 300], true).unwrap();
        assert_eq!(rows.len(), 8);
        let (with, without) = rows.split_at(4);
        for pair in with.windows(2).chain(without.windows(2)) {
            assert!(pair[0].median_cap_bps >= pair[1].median_cap_bps, "{pair:?}");
            assert!(pair[0].quoted_share >= pair[1].quoted_share, "{pair:?}");
        }
        for (m, n) in with.iter().zip(without) {
            // The same days and the same fair caps; the margin only lowers the quote.
            assert_eq!(
                (m.days, m.median_fair_cap_bps),
                (n.days, n.median_fair_cap_bps)
            );
            assert!(
                m.median_cap_bps <= n.median_cap_bps && n.median_cap_bps <= n.median_fair_cap_bps
            );
            assert!(m.vol_margin && !n.vol_margin);
        }
        // Each row is the plain simulation at that edge.
        let at_35 = simulate(
            &times,
            &closes,
            &Params {
                edge_bps: 35,
                ..params.clone()
            },
        )
        .unwrap();
        assert_eq!(with[1].hedged_worst, at_35.worst_hedged());
        assert_eq!(with[1].hedged_mean, at_35.mean().map(|m| m.1));
        assert!((with[1].quoted_share - at_35.quoted_share()).abs() < 1e-15);
        // The table has a header, a rule and one line per row, and no price.
        let text = table(&rows);
        assert_eq!(text.lines().count(), 2 + rows.len());
        assert!(text.lines().nth(2).unwrap().starts_with("| 0 | on |"));
        assert!(!text.contains("100.0"), "{text}");
    }

    #[test]
    fn quiet_markets_are_not_quoted() {
        let (times, closes) = path(24 * 45, 0.05 / 8_760f64.sqrt(), usize::MAX, 1.0);
        let report = simulate(&times, &closes, &params()).unwrap();
        assert_eq!((report.outcomes.len(), report.unquoted), (0, 9));
        assert_eq!(report.median_cap_bps(), Some(0.0));
        assert!(report.months.is_empty());
        assert_eq!(
            (report.quoted_share(), report.mean(), report.worst_hedged()),
            (0.0, None, None)
        );
        assert_eq!(report.unquoted_fair_bps.len(), 9);
    }

    #[test]
    fn results_are_grouped_by_expiry_month() {
        assert_eq!(year_month(0), "1970-01");
        assert_eq!(year_month(951_782_400), "2000-02"); // 29 Feb 2000
        assert_eq!(year_month(1_709_251_199), "2024-02"); // 23:59:59 on 29 Feb 2024
        assert_eq!(year_month(1_709_251_200), "2024-03");
        assert_eq!(year_month(1_798_761_600), "2027-01");
        let r = 0.8 / 8_760f64.sqrt();
        let (times, closes) = path(24 * 80, r, usize::MAX, 1.0);
        let report = simulate(&times, &closes, &params()).unwrap();
        let counted: usize = report.months.iter().map(|m| m.positions).sum();
        assert_eq!(counted, report.outcomes.len());
        assert!(report.months.len() >= 2);
        assert!(report.months.windows(2).all(|w| w[0].month < w[1].month));
        assert_eq!(
            report.worst_month(false).map(|m| m.unhedged < 0.0),
            Some(true)
        );
    }

    #[test]
    fn bar_size_comes_from_the_timestamps() {
        assert_eq!(bars_per_day(&[0, 3_600, 7_200, 10_805]).unwrap(), 24);
        assert_eq!(bars_per_day(&[0, 86_400, 172_800]).unwrap(), 1);
        assert!(bars_per_day(&[5]).is_err());
        assert!(simulate(&[0, 1], &[1.0], &params()).is_err());
        // The kit's decoder reads the chart the command is given.
        let chart = feed_kit::client::MarketChart::from_json(
            &serde_json::from_str(r#"{"prices": [[1700000000000, 10.5], [1700003600000, 0], [1700007200000, 11]], "market_caps": [], "total_volumes": []}"#)
                .unwrap(),
        )
        .unwrap();
        assert_eq!(
            chart.bars(),
            (vec![1_700_000_000, 1_700_007_200], vec![10.5, 11.0])
        );
    }
}
