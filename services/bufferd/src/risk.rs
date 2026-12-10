//! What the pool offers and how much of it, set from the first-gate
//! backtest (milestone M0, real CoinGecko daily closes from 2021-01-01 to
//! 2026-11-10, one 30 day series opened every day, hedged daily).
//!
//! Three things follow from those numbers and nothing else decides them:
//!
//! * **Which buffers are on offer.** An unhedged pool lost on every case,
//!   so the pool only works hedged, and a buffer is offered only where the
//!   hedged pool made money. The quoter posts a cap of zero for every other
//!   tier, which the program refuses to sell.
//! * **How much may be open per asset.** Even hedged, the worst position
//!   lost 9% (bitcoin) to 32% (SOL) of its notional on a gap day, and a gap
//!   hits every open series of an asset at once. Open notional per asset is
//!   held to what [`ASSET_RISK_BUDGET`] of the pool can lose in that case.
//! * **The edge.** The backtest quoted with the protocol fee plus 35 bps
//!   (`pricing::cap::edge`) and left the hedged pool about 0.3% per
//!   position. The quoter uses the same edge unless `QUOTE_EDGE_BPS` says
//!   otherwise.
//!
//! The backtest was reproduced in this repository on 10 Dec 2026
//! (`docs/backtest.md`): with this repository's volatility estimator it
//! finds higher hedged means and smaller worst positions than M0, and would
//! also sell SOL 5%. The table below stays at M0's figures, the more
//! cautious ones, until the owner chooses.
//!
//! A series the quoter could not quote is never listed
//! ([`crate::keeper`]).

use buffer::state::BUFFER_TIERS;

/// One row of the M0 table: a buffer on an asset over 30 days.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Backtest {
    /// Median cap quoted, as a share of notional.
    pub median_cap: f64,
    /// Share of days on which the cap was under 2% and nothing was quoted.
    pub unquotable: f64,
    /// Mean result of the pool per position, as a share of notional.
    pub unhedged_mean: f64,
    pub hedged_mean: f64,
    /// The worst single position of the hedged pool.
    pub hedged_worst: f64,
}

/// One asset and term the keeper lists series for.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Product {
    /// Index in `Config.assets` and on the board.
    pub asset: u8,
    pub symbol: &'static str,
    /// CoinGecko coin id (`simple/price`, `market_chart`).
    pub coingecko_id: &'static str,
    pub term_days: u32,
    /// The backtest per buffer tier; `None` = not backtested, so not sold.
    pub m0: [Option<Backtest>; 3],
}

/// The M0 table. Only 30 day terms were backtested: a 7 day term is not
/// listed until it has been (at 80% volatility a week is too short to pay
/// for a 10% buffer anyway).
pub const PRODUCTS: [Product; 2] = [
    Product {
        asset: 0,
        symbol: "SOL",
        coingecko_id: "solana",
        term_days: 30,
        m0: [
            None,
            Some(Backtest {
                median_cap: 0.122,
                unquotable: 0.06,
                unhedged_mean: -0.0301,
                hedged_mean: 0.0032,
                hedged_worst: -0.32,
            }),
            Some(Backtest {
                median_cap: 0.062,
                unquotable: 0.35,
                unhedged_mean: -0.0294,
                hedged_mean: -0.0006,
                hedged_worst: -0.33,
            }),
        ],
    },
    Product {
        asset: 1,
        symbol: "BTC",
        coingecko_id: "bitcoin",
        term_days: 30,
        m0: [
            Some(Backtest {
                median_cap: 0.085,
                unquotable: 0.18,
                unhedged_mean: -0.0066,
                hedged_mean: 0.0027,
                hedged_worst: -0.09,
            }),
            Some(Backtest {
                median_cap: 0.059,
                unquotable: 0.48,
                unhedged_mean: -0.0100,
                hedged_mean: -0.0001,
                hedged_worst: -0.09,
            }),
            None,
        ],
    },
];

/// Share of the pool's net asset value that the worst backtested day on one
/// asset may cost.
pub const ASSET_RISK_BUDGET: f64 = 0.10;
/// A series smaller than this is not worth a slot: 200 USDC.
pub const MIN_SERIES_NOTIONAL: u64 = 200_000_000;
/// A new series takes at most this share of the asset's limit, so the book
/// spreads over expiries instead of filling on one day.
pub const SERIES_SHARE: f64 = 2.0 / 30.0;

impl Product {
    /// Whether buffer tier `tier` is sold: backtested, and the hedged pool
    /// made money on it.
    pub fn offered(&self, tier: usize) -> bool {
        self.m0
            .get(tier)
            .copied()
            .flatten()
            .is_some_and(|backtest| backtest.hedged_mean > 0.0)
    }

    /// The worst hedged position over the tiers on offer, as a positive
    /// share of notional. `None` when nothing is on offer.
    pub fn worst_loss(&self) -> Option<f64> {
        (0..BUFFER_TIERS.len())
            .filter(|tier| self.offered(*tier))
            .filter_map(|tier| self.m0[tier])
            .map(|backtest| -backtest.hedged_worst)
            .fold(None, |worst, loss| {
                Some(worst.map_or(loss, |w: f64| w.max(loss)))
            })
    }

    /// The most notional (USDC atoms) that may be open on this asset for a
    /// pool worth `nav`: what a repeat of the worst backtested day would
    /// turn into a loss of [`ASSET_RISK_BUDGET`] of the pool.
    pub fn asset_limit(&self, nav: u64) -> u64 {
        match self.worst_loss() {
            Some(worst) if worst > 0.0 => (nav as f64 * ASSET_RISK_BUDGET / worst) as u64,
            _ => 0,
        }
    }

    /// The notional limit to list a new series with, given what is already
    /// open on the asset and the limit the admin set on chain. `None` when
    /// there is not room for a series worth listing.
    pub fn series_room(&self, nav: u64, open_on_asset: u64, chain_limit: u64) -> Option<u64> {
        let limit = self.asset_limit(nav);
        let room = limit
            .saturating_sub(open_on_asset)
            .min((limit as f64 * SERIES_SHARE) as u64)
            .min(chain_limit);
        (room >= MIN_SERIES_NOTIONAL).then_some(room)
    }
}

pub fn product(asset: u8) -> Option<&'static Product> {
    PRODUCTS.iter().find(|product| product.asset == asset)
}

#[cfg(test)]
mod tests {
    use super::*;

    const USDC: u64 = 1_000_000;

    #[test]
    fn only_buffers_the_hedged_pool_made_money_on_are_offered() {
        let [sol, btc] = PRODUCTS;
        // SOL: 10% made 0.32% a position; 20% lost; 5% was never backtested.
        assert_eq!([0, 1, 2].map(|t| sol.offered(t)), [false, true, false]);
        // Bitcoin: 5% made 0.27%; 10% lost a basis point.
        assert_eq!([0, 1, 2].map(|t| btc.offered(t)), [true, false, false]);
        assert!(!sol.offered(3));
        // Every case lost unhedged: there is no offer without the hedge.
        for backtest in PRODUCTS.iter().flat_map(|p| p.m0).flatten() {
            assert!(backtest.unhedged_mean < 0.0);
        }
    }

    #[test]
    fn open_notional_is_held_to_what_the_worst_day_may_cost() {
        let [sol, btc] = PRODUCTS;
        assert_eq!(sol.worst_loss(), Some(0.32));
        assert_eq!(btc.worst_loss(), Some(0.09));
        let nav = 100_000 * USDC;
        // A tenth of the pool over the worst loss.
        assert_eq!(sol.asset_limit(nav), 31_250 * USDC);
        assert_eq!(btc.asset_limit(nav) / USDC, 111_111);
        assert_eq!(sol.asset_limit(0), 0);
        // A repeat of that day on a full book costs the budget and no more.
        let loss = sol.asset_limit(nav) as f64 * 0.32;
        assert!((loss - nav as f64 * ASSET_RISK_BUDGET).abs() < 1.0);
        let nothing = Product {
            m0: [None; 3],
            ..sol
        };
        assert_eq!((nothing.worst_loss(), nothing.asset_limit(nav)), (None, 0));
    }

    #[test]
    fn a_series_gets_a_slice_of_the_room_or_is_not_listed() {
        let sol = PRODUCTS[0];
        let nav = 100_000 * USDC;
        let limit = sol.asset_limit(nav);
        // An empty book: two thirtieths of the limit.
        let slice = (limit as f64 * SERIES_SHARE) as u64;
        assert_eq!(sol.series_room(nav, 0, u64::MAX), Some(slice));
        // The admin's limit on chain binds when it is lower.
        assert_eq!(sol.series_room(nav, 0, 500 * USDC), Some(500 * USDC));
        // Nearly full: what is left, while it is worth a slot.
        assert_eq!(
            sol.series_room(nav, limit - 300 * USDC, u64::MAX),
            Some(300 * USDC)
        );
        assert_eq!(sol.series_room(nav, limit - 199 * USDC, u64::MAX), None);
        assert_eq!(sol.series_room(nav, limit + 1, u64::MAX), None);
        // A pool too small to back a series lists nothing.
        assert_eq!(sol.series_room(5_000 * USDC, 0, u64::MAX), None);
        assert_eq!(product(1), Some(&PRODUCTS[1]));
        assert_eq!(product(2), None);
    }
}
