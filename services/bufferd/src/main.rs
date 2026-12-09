//! `bufferd`: Buffer's service.
//!
//! ```text
//! bufferd run
//! bufferd backtest --asset solana [--days 90] [--term 30] [--buffer 10] [--hedge-hours 1] [--file chart.json]
//! ```
//!
//! `run` starts the reporter, the quoter, the keeper, the hedger and the
//! status endpoint (see `service.rs`; configuration is in `.env.example`).
//!
//! `backtest` reads closes from CoinGecko's `/coins/{id}/market_chart`
//! (hourly for up to 90 days, daily beyond) or from a file of the same
//! shape, keeps them in memory only, and prints the pool's result.

mod backtest;
mod chain;
mod hedger;
mod keeper;
mod market;
mod quoter;
mod risk;
mod service;

use anyhow::{anyhow, bail, Context, Result};
use feed_kit::plan::Plan;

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

/// One `market_chart` request. feed-kit's client sends no `User-Agent`, and
/// the keyless API answers 403 without one, so this call is made here with
/// the plan's base address and key header.
async fn fetch_chart(asset: &str, days: u32) -> Result<backtest::MarketChart> {
    let plan = Plan::from_env()?;
    let path = format!("coins/{asset}/market_chart");
    let mut request = reqwest::Client::builder()
        .user_agent(concat!("bufferd/", env!("CARGO_PKG_VERSION")))
        .timeout(std::time::Duration::from_secs(30))
        .build()?
        .get(format!("{}{path}", plan.base))
        .query(&[("vs_currency", "usd"), ("days", &days.to_string())])
        .header("accept", "application/json");
    if let Some((name, key)) = plan.header() {
        request = request.header(name, key);
    }
    // `without_url`: neither the address nor a key may reach an error.
    let response = request.send().await.map_err(reqwest::Error::without_url)?;
    if !response.status().is_success() {
        bail!("CoinGecko {path}: HTTP {}", response.status().as_u16());
    }
    response
        .json()
        .await
        .map_err(reqwest::Error::without_url)
        .map_err(Into::into)
}

async fn run_backtest(args: &[String]) -> Result<()> {
    let asset = option(args, "--asset").unwrap_or_else(|| "solana".into());
    let days: u32 = number(args, "--days", 90)?;
    let params = backtest::Params {
        term_days: number(args, "--term", 30)?,
        buffer: number::<f64>(args, "--buffer", 10.0)? / 100.0,
        ..backtest::Params::default()
    };
    let hedge_hours: usize = number(args, "--hedge-hours", 0)?;
    let chart: backtest::MarketChart = match option(args, "--file") {
        Some(path) => serde_json::from_str(
            &std::fs::read_to_string(&path).with_context(|| format!("reading {path}"))?,
        )?,
        None => fetch_chart(&asset, days).await?,
    };
    let (times, closes) = chart.bars();
    // Hours become bars of the series: one for hourly closes, none (so
    // daily) when the bars are days.
    let params = backtest::Params {
        hedge_every_bars: hedge_hours * backtest::bars_per_day(&times)? / 24,
        ..params
    };
    let report = backtest::simulate(&times, &closes, &params)?;
    report.print(&asset, &params);
    println!("Powered by CoinGecko");
    Ok(())
}

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("run") => service::run().await,
        Some("backtest") => run_backtest(&args[1..]).await,
        _ => bail!("usage: bufferd run | bufferd backtest --asset <coingecko id> [--days 90] [--term 30] [--buffer 10] [--hedge-hours 1] [--file chart.json]"),
    }
}
