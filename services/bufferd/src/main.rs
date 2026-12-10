//! `bufferd`: Buffer's service.
//!
//! ```text
//! bufferd run
//! bufferd backtest --asset solana [--days 90|max] [--from 2021-01-01] [--term 30] [--buffers 5,10,20]
//!                  [--hedge-hours 1] [--funding 10] [--edge 35 | --edges 0,35,100 [--no-margin-too]]
//!                  [--file chart.json]
//! ```
//!
//! `run` starts the reporter, the quoter, the keeper, the hedger and the
//! status endpoint (see `service.rs`; configuration is in `.env.example`).
//!
//! `backtest` reads closes from CoinGecko's `/coins/{id}/market_chart`
//! (hourly for up to 90 days, daily beyond) or from a file of the same
//! shape, keeps them in memory only, and prints the pool's result: in
//! detail at one edge, or one table row per edge with `--edges`.

mod backtest;
mod chain;
mod hedger;
mod keeper;
#[cfg(test)]
mod live;
mod market;
mod quoter;
mod risk;
mod service;

use std::sync::Arc;

use anyhow::{anyhow, bail, Context, Result};
use feed_kit::{budget::Budget, client::Client, client::MarketChart, plan::Plan};

/// `--name value` from the arguments.
fn option(args: &[String], name: &str) -> Option<String> {
    let at = args.iter().position(|arg| arg == name)?;
    args.get(at + 1).cloned()
}

fn number<T: std::str::FromStr>(args: &[String], name: &str, default: T) -> Result<T> {
    match option(args, name) {
        Some(text) => text
            .parse()
            .map_err(|_| anyhow!("{name} must be a number, not {text:?}")),
        None => Ok(default),
    }
}

/// Unix seconds of midnight UTC on `YYYY-MM-DD` (Howard Hinnant's
/// days-from-civil).
fn unix_from_date(text: &str) -> Result<i64> {
    let parts: Vec<i64> = text
        .split('-')
        .map(|part| part.parse::<i64>())
        .collect::<Result<_, _>>()
        .map_err(|_| anyhow!("--from must be YYYY-MM-DD, not {text:?}"))?;
    let [year, month, day] = parts[..] else {
        bail!("--from must be YYYY-MM-DD, not {text:?}");
    };
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        bail!("--from must be YYYY-MM-DD, not {text:?}");
    }
    let year = if month <= 2 { year - 1 } else { year };
    let era = year.div_euclid(400);
    let yoe = year - era * 400;
    let doy = (153 * (month + if month > 2 { -3 } else { 9 }) + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    Ok((era * 146_097 + doe - 719_468) * 86_400)
}

/// The bars from 30 days before `from` on, so the first position opens on
/// `from` with a month of history behind it.
fn since(times: Vec<i64>, closes: Vec<f64>, from: Option<i64>) -> (Vec<i64>, Vec<f64>) {
    let Some(from) = from else {
        return (times, closes);
    };
    let warm = from - 30 * 86_400;
    times
        .into_iter()
        .zip(closes)
        .filter(|(time, _)| *time >= warm)
        .unzip()
}

async fn run_backtest(args: &[String]) -> Result<()> {
    let asset = option(args, "--asset").unwrap_or_else(|| "solana".into());
    let days = option(args, "--days").unwrap_or_else(|| "90".into());
    let from = option(args, "--from")
        .map(|text| unix_from_date(&text))
        .transpose()?;
    let params = backtest::Params {
        term_days: number(args, "--term", 30)?,
        edge_bps: number(args, "--edge", pricing::cap::DEFAULT_EDGE_BPS)?,
        funding: number::<f64>(args, "--funding", 0.0)? / 100.0,
        ..backtest::Params::default()
    };
    let buffers = option(args, "--buffers")
        .or_else(|| option(args, "--buffer"))
        .unwrap_or_else(|| "10".into());
    let buffers: Vec<f64> = buffers
        .split(',')
        .map(|b| b.trim().parse::<f64>().map(|b| b / 100.0))
        .collect::<Result<_, _>>()
        .map_err(|_| anyhow!("--buffers is a comma separated list of percents, not {buffers:?}"))?;
    let hedge_hours: usize = number(args, "--hedge-hours", 0)?;
    let chart = match option(args, "--file") {
        Some(path) => MarketChart::from_json(&serde_json::from_str(
            &std::fs::read_to_string(&path).with_context(|| format!("reading {path}"))?,
        )?)?,
        None => {
            // One call; the response stays in memory.
            let plan = Plan::from_env()?;
            let budget = Arc::new(Budget::from_env(plan.kind)?);
            let daily: &[(&str, &str)] =
                if days == "max" || days.parse::<u32>().is_ok_and(|d| d > 90) {
                    &[("interval", "daily")]
                } else {
                    &[]
                };
            Client::new(plan, budget)?
                .market_chart(&asset, "usd", &days, daily)
                .await?
        }
    };
    let (times, closes) = chart.bars();
    let (times, closes) = since(times, closes, from);
    // Hours become bars of the series: one for hourly closes, none (so
    // daily) when the bars are days.
    let params = backtest::Params {
        hedge_every_bars: hedge_hours * backtest::bars_per_day(&times)? / 24,
        ..params
    };
    for buffer in buffers {
        let params = backtest::Params {
            buffer,
            ..params.clone()
        };
        match option(args, "--edges") {
            Some(list) => {
                let edges: Vec<u16> = list
                    .split(',')
                    .map(|edge| edge.trim().parse())
                    .collect::<Result<_, _>>()
                    .map_err(|_| {
                        anyhow!("--edges is a comma separated list of bps, not {list:?}")
                    })?;
                let rows = backtest::sweep(
                    &times,
                    &closes,
                    &params,
                    &edges,
                    args.iter().any(|arg| arg == "--no-margin-too"),
                )?;
                println!(
                    "\n{asset}: {} day term, {:.0}% buffer, protocol fee {} bps, hedge funding {:.0}% a year, {} days",
                    params.term_days,
                    params.buffer * 100.0,
                    params.protocol_fee_bps,
                    params.funding * 100.0,
                    rows.first().map_or(0, |row| row.days)
                );
                print!("{}", backtest::table(&rows));
            }
            None => backtest::simulate(&times, &closes, &params)?.print(&asset, &params),
        }
    }
    println!("Data by CoinGecko API (https://www.coingecko.com/en/api)");
    Ok(())
}

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("run") => service::run().await,
        Some("backtest") => run_backtest(&args[1..]).await,
        _ => bail!("usage: bufferd run | bufferd backtest --asset <coingecko id> [--days 90|max] [--from YYYY-MM-DD] [--term 30] [--buffer 10] [--hedge-hours 1] [--edge 35 | --edges 0,35,100 [--no-margin-too]] [--file chart.json]"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dates_are_midnight_utc() {
        assert_eq!(unix_from_date("1970-01-01").unwrap(), 0);
        assert_eq!(unix_from_date("2021-01-01").unwrap(), 1_609_459_200);
        assert_eq!(unix_from_date("2024-02-29").unwrap(), 1_709_164_800);
        assert_eq!(unix_from_date("2027-01-01").unwrap(), 1_798_761_600);
        for bad in ["2021-13-01", "2021-01", "yesterday", "2021-01-00"] {
            assert!(unix_from_date(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn history_starts_a_month_before_the_first_position() {
        let day = 86_400;
        let times: Vec<i64> = (0..100).map(|d| d * day).collect();
        let closes: Vec<f64> = (0..100).map(f64::from).collect();
        let (t, c) = since(times.clone(), closes.clone(), Some(50 * day));
        assert_eq!((t[0], c[0], t.len()), (20 * day, 20.0, 80));
        assert_eq!(since(times.clone(), closes, None).0, times);
    }
}
