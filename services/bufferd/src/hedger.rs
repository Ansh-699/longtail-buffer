//! The hedge. The pool is short every open position: it loses when the
//! asset rises toward the cap and gains when it falls through the buffer.
//! The first-gate backtest lost money on every case without a hedge, so the
//! pool only has a business hedged.
//!
//! This module decides the hedge and keeps its books:
//!
//! * [`target_units`]: the perp position (in units of the asset) that
//!   offsets the pool's book, the sum of each position's Black-76 delta.
//! * [`Band`]: when the position held is far enough from the target to
//!   trade, so the hedge does not pay costs on noise.
//! * [`Venue`]: where the hedge is traded. [`PaperVenue`] fills at the
//!   mark less a cost and keeps the position, cash and funding of a perp
//!   account without sending an order anywhere. No live venue is wired.
//! * [`Ledger`]: what the hedge has earned and what of that the pool is
//!   owed. Gains go to the pool through the program's `Donate`; a loss is
//!   carried and netted against later gains before anything is donated,
//!   because the program has no instruction that takes money out of the
//!   pool for the hedger.
//!
//! With the paper venue nothing is donated on chain: paper profit is not
//! money. The amount is reported so the result can be judged.

use buffer::state::{Position, POSITION_EMPTY};
use pricing::mark;

pub const SECONDS_PER_YEAR: f64 = 31_536_000.0;

/// What the board says about one asset.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct AssetMark {
    /// Micro-dollars; 0 = no price.
    pub price: u64,
    pub vol_bps: u32,
    pub fwd_bps: i32,
}

/// Units of the asset one open position moves with: the slope of its value
/// in the asset's price. Zero for an empty position, a missing price, and
/// from expiry on (the fixing, not the hedge, decides the payout then).
pub fn position_units(position: &Position, board: &AssetMark, now: i64) -> f64 {
    if position.state == POSITION_EMPTY || position.strike == 0 || board.price == 0 {
        return 0.0;
    }
    let left = (position.expiry - now) as f64 / SECONDS_PER_YEAR;
    if left <= 0.0 {
        return 0.0;
    }
    let q = board.price as f64 / position.strike as f64;
    let delta = mark::delta(
        q,
        f64::from(position.buffer_bps) / 1e4,
        f64::from(position.cap_bps) / 1e4,
        f64::from(board.vol_bps) / 1e4,
        f64::from(board.fwd_bps) / 1e4,
        left,
    );
    // Notional is USDC atoms and the strike micro-dollars: their ratio is
    // units of the asset.
    position.notional as f64 / position.strike as f64 * delta
}

/// The perp position, in units of the asset, that offsets the pool's
/// exposure to `positions` (all of one asset): long what the holders are
/// long. Between zero and the units the notionals would buy at their
/// strikes.
pub fn target_units<'a>(
    positions: impl IntoIterator<Item = &'a Position>,
    board: &AssetMark,
    now: i64,
) -> f64 {
    positions
        .into_iter()
        .map(|position| position_units(position, board, now))
        .sum()
}

/// When to trade toward the target.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Band {
    /// Trade when the gap is worth more than this many dollars...
    pub min_trade_usd: f64,
    /// ...and more than this share of the target position's value.
    pub rebalance_share: f64,
}

impl Band {
    /// 25 dollars and 5% of the target. The backtest hedged once a day at
    /// 5 bps a trade; the hedger checks every minute, and the band keeps
    /// the trading it adds to moves that matter.
    pub const DEFAULT: Self = Self {
        min_trade_usd: 25.0,
        rebalance_share: 0.05,
    };

    /// Units to trade now (positive buys), or `None` inside the band. A
    /// target of zero is always traded to, so a finished book leaves no
    /// position behind.
    pub fn trade(&self, held: f64, target: f64, price_usd: f64) -> Option<f64> {
        let gap = target - held;
        if gap == 0.0 || price_usd.is_nan() || price_usd <= 0.0 {
            return None;
        }
        if target == 0.0 {
            return Some(gap);
        }
        let threshold = self
            .min_trade_usd
            .max(self.rebalance_share * target.abs() * price_usd);
        (gap.abs() * price_usd > threshold).then_some(gap)
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Fill {
    /// Units traded; positive bought.
    pub units: f64,
    /// Dollars a unit, costs included.
    pub price: f64,
}

/// Where the hedge is traded.
pub trait Venue {
    /// Units of `asset` held; negative is short.
    fn position(&self, asset: u8) -> f64;
    /// Trades `units` (positive buys) around `mark_usd` a unit.
    fn trade(&mut self, asset: u8, units: f64, mark_usd: f64) -> anyhow::Result<Fill>;
    /// What the account is worth beyond what was paid in, in dollars, with
    /// every position valued at `marks_usd[asset]`.
    fn equity(&self, marks_usd: &[f64]) -> f64;
}

/// A perp account that exists only in memory. Fills at the mark moved
/// against the trade by `cost`, and charges funding on what is held.
#[derive(Clone, Debug)]
pub struct PaperVenue {
    /// Cost of a trade as a share of its value. The backtest used 5 bps.
    pub cost: f64,
    units: Vec<f64>,
    /// Dollars received less dollars paid, funding included.
    cash: f64,
    pub trades: u64,
    pub traded_usd: f64,
    pub funding_paid_usd: f64,
}

impl PaperVenue {
    pub fn new(assets: usize, cost: f64) -> Self {
        Self {
            cost,
            units: vec![0.0; assets],
            cash: 0.0,
            trades: 0,
            traded_usd: 0.0,
            funding_paid_usd: 0.0,
        }
    }

    /// Charges funding for `seconds` on the position in `asset`: a long
    /// pays a positive annual `rate`, a short receives it.
    pub fn accrue_funding(&mut self, asset: u8, rate: f64, mark_usd: f64, seconds: f64) {
        let Some(units) = self.units.get(asset as usize) else {
            return;
        };
        let paid = units * mark_usd * rate * seconds / SECONDS_PER_YEAR;
        self.cash -= paid;
        self.funding_paid_usd += paid;
    }
}

impl Venue for PaperVenue {
    fn position(&self, asset: u8) -> f64 {
        self.units.get(asset as usize).copied().unwrap_or(0.0)
    }

    fn trade(&mut self, asset: u8, units: f64, mark_usd: f64) -> anyhow::Result<Fill> {
        let held = self
            .units
            .get_mut(asset as usize)
            .ok_or_else(|| anyhow::anyhow!("the paper venue has no asset {asset}"))?;
        if !(units.is_finite() && mark_usd.is_finite() && mark_usd > 0.0) {
            anyhow::bail!("cannot trade {units} units at {mark_usd}");
        }
        // A buy pays above the mark, a sale receives below it.
        let price = mark_usd * (1.0 + self.cost * units.signum());
        *held += units;
        self.cash -= units * price;
        self.trades += 1;
        self.traded_usd += units.abs() * mark_usd;
        Ok(Fill { units, price })
    }

    fn equity(&self, marks_usd: &[f64]) -> f64 {
        let held: f64 = self
            .units
            .iter()
            .zip(marks_usd)
            .map(|(units, mark)| units * mark)
            .sum();
        self.cash + held
    }
}

/// One pass over one asset: trade toward `target` if outside the band.
pub fn rebalance(
    venue: &mut impl Venue,
    band: &Band,
    asset: u8,
    target: f64,
    mark_usd: f64,
) -> anyhow::Result<Option<Fill>> {
    match band.trade(venue.position(asset), target, mark_usd) {
        Some(units) => venue.trade(asset, units, mark_usd).map(Some),
        None => Ok(None),
    }
}

/// What the hedge has earned and what of it has gone to the pool.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Ledger {
    /// USDC atoms donated so far.
    pub donated: u64,
}

impl Ledger {
    /// A donation smaller than this waits: 5 USDC.
    pub const MIN_DONATION: u64 = 5_000_000;

    /// USDC atoms to donate now for a hedge account whose equity is
    /// `equity_usd`: what it has earned beyond everything donated before.
    /// A hedge in loss owes nothing and donates nothing until later gains
    /// have made the loss good, since equity is counted from the start.
    pub fn owed(&self, equity_usd: f64) -> Option<u64> {
        if !equity_usd.is_finite() {
            return None;
        }
        let earned = (equity_usd * 1e6).floor();
        let owed = earned - self.donated as f64;
        (owed >= Self::MIN_DONATION as f64).then_some(owed as u64)
    }

    /// Records a donation that landed. Only a live venue donates.
    #[allow(dead_code)]
    pub fn record(&mut self, atoms: u64) {
        self.donated += atoms;
    }
}

#[cfg(test)]
mod tests {
    use buffer::state::POSITION_OPEN;

    use super::*;

    const MONTH: i64 = 30 * 86_400;
    const SOL: AssetMark = AssetMark {
        price: 150_000_000,
        vol_bps: 8_000,
        fwd_bps: 0,
    };

    /// 1,500 USDC of the 10% buffer struck at 150 dollars: 10 SOL.
    fn position(cap_bps: u16) -> Position {
        Position {
            series_id: 1,
            state: POSITION_OPEN,
            buffer_bps: 1_000,
            cap_bps,
            notional: 1_500_000_000,
            strike: 150_000_000,
            expiry: MONTH,
            ..Position::EMPTY
        }
    }

    fn at(price: u64) -> AssetMark {
        AssetMark { price, ..SOL }
    }

    #[test]
    fn a_position_hedges_with_its_delta_in_units_of_the_asset() {
        let p = position(1_120);
        // At the strike with a month left the delta is the pricing crate's,
        // on ten units.
        let delta = mark::delta(1.0, 0.10, 0.112, 0.8, 0.0, 30.0 / 365.0);
        let units = position_units(&p, &SOL, 0);
        assert!((units - 10.0 * delta).abs() < 1e-12, "{units}");
        assert!(units > 0.0 && units < 10.0);
        // The pool's exposure is the slope of what it owes: bump the price.
        let value =
            |price: f64| 1_500.0 * mark::mark(price / 150.0, 0.10, 0.112, 0.8, 0.0, 30.0 / 365.0);
        let slope = (value(150.01) - value(149.99)) / 0.02;
        assert!((units - slope).abs() < 1e-6, "{units} vs {slope}");
    }

    #[test]
    fn nothing_to_hedge_without_a_position_a_price_or_time() {
        let p = position(1_120);
        assert_eq!(position_units(&Position::EMPTY, &SOL, 0), 0.0);
        assert_eq!(position_units(&p, &at(0), 0), 0.0);
        // At and after expiry the fixing decides.
        assert_eq!(position_units(&p, &SOL, MONTH), 0.0);
        assert_eq!(position_units(&p, &SOL, MONTH + 5), 0.0);
        let unstruck = Position { strike: 0, ..p };
        assert_eq!(position_units(&unstruck, &SOL, 0), 0.0);
    }

    #[test]
    fn the_target_sums_the_book_and_follows_the_price() {
        let book = [position(1_120), position(2_000), Position::EMPTY];
        let target = target_units(&book, &SOL, 0);
        let each: f64 = book.iter().map(|p| position_units(p, &SOL, 0)).sum();
        assert_eq!(target, each);
        assert!(target > 0.0 && target < 20.0);
        // Far above the caps the holders gain nothing more: little to hedge.
        // Far below the buffers they hold the asset again: nearly all of it.
        let high = target_units(&book, &at(300_000_000), 0);
        let low = target_units(&book, &at(60_000_000), 0);
        assert!(high < 0.5, "{high}");
        assert!(low > 19.0 && low <= 20.0, "{low}");
        // Inside the buffer, close to expiry, the payout is flat.
        let flat = target_units(&book, &at(142_000_000), MONTH - 3_600);
        assert!(flat.abs() < 0.5, "{flat}");
        assert_eq!(target_units([], &SOL, 0), 0.0);
    }

    #[test]
    fn the_band_trades_only_gaps_that_matter() {
        let band = Band::DEFAULT;
        // Target 100 units at 150 dollars: 5% of it is 750 dollars, 5 units.
        assert_eq!(band.trade(100.0, 100.0, 150.0), None);
        assert_eq!(band.trade(96.0, 100.0, 150.0), None);
        assert_eq!(band.trade(94.0, 100.0, 150.0), Some(6.0));
        assert_eq!(band.trade(107.0, 100.0, 150.0), Some(-7.0));
        // A small book: the 25 dollar floor is what holds.
        assert_eq!(band.trade(0.0, 0.1, 150.0), None);
        assert_eq!(band.trade(0.0, 0.2, 150.0), Some(0.2));
        // The book is gone: close whatever is held, however little.
        assert_eq!(band.trade(0.01, 0.0, 150.0), Some(-0.01));
        assert_eq!(band.trade(0.0, 0.0, 150.0), None);
        // No price, no trade.
        assert_eq!(band.trade(0.0, 50.0, 0.0), None);
        assert_eq!(band.trade(0.0, 50.0, f64::NAN), None);
    }

    #[test]
    fn the_paper_venue_keeps_a_perp_account() {
        let mut venue = PaperVenue::new(2, 0.0005);
        assert_eq!(
            (venue.position(0), venue.equity(&[150.0, 90_000.0])),
            (0.0, 0.0)
        );
        // Buy 10 at 150: pays 5 bps over the mark.
        let fill = venue.trade(0, 10.0, 150.0).unwrap();
        assert_eq!(fill.units, 10.0);
        assert!((fill.price - 150.075).abs() < 1e-9);
        assert_eq!(venue.position(0), 10.0);
        // Marked where it traded, the account is down the cost.
        assert!((venue.equity(&[150.0, 0.0]) + 0.75).abs() < 1e-9);
        // The price rises 10 dollars: ten units gain 100.
        assert!((venue.equity(&[160.0, 0.0]) - 99.25).abs() < 1e-9);
        // Sell 4 at 160: receives 5 bps under the mark.
        let fill = venue.trade(0, -4.0, 160.0).unwrap();
        assert!((fill.price - 159.92).abs() < 1e-9);
        assert_eq!(venue.position(0), 6.0);
        assert!((venue.equity(&[160.0, 0.0]) - (99.25 - 0.32)).abs() < 1e-9);
        assert_eq!(venue.trades, 2);
        assert!((venue.traded_usd - 2_140.0).abs() < 1e-9);
        // The other asset is untouched; an unknown one is refused.
        assert_eq!(venue.position(1), 0.0);
        assert!(venue.trade(2, 1.0, 10.0).is_err());
        assert!(venue.trade(0, f64::NAN, 10.0).is_err());
        assert!(venue.trade(0, 1.0, 0.0).is_err());
        assert_eq!(venue.position(0), 6.0, "a refused trade changes nothing");
    }

    #[test]
    fn funding_is_paid_by_longs_and_received_by_shorts() {
        let mut venue = PaperVenue::new(1, 0.0);
        venue.trade(0, 10.0, 100.0).unwrap();
        // 10% a year on 1,000 dollars for a tenth of a year: 10 dollars.
        venue.accrue_funding(0, 0.10, 100.0, SECONDS_PER_YEAR / 10.0);
        assert!((venue.equity(&[100.0]) + 10.0).abs() < 1e-9);
        assert!((venue.funding_paid_usd - 10.0).abs() < 1e-9);
        venue.trade(0, -20.0, 100.0).unwrap();
        venue.accrue_funding(0, 0.10, 100.0, SECONDS_PER_YEAR / 10.0);
        assert!(venue.equity(&[100.0]).abs() < 1e-9, "the short got it back");
        venue.accrue_funding(7, 0.10, 100.0, 1.0);
    }

    #[test]
    fn rebalancing_walks_the_venue_to_the_target_and_then_rests() {
        let mut venue = PaperVenue::new(1, 0.0005);
        let band = Band::DEFAULT;
        let book = [position(1_120)];
        let target = target_units(&book, &SOL, 0);
        let fill = rebalance(&mut venue, &band, 0, target, 150.0)
            .unwrap()
            .expect("an unhedged book trades");
        assert_eq!(fill.units, target);
        assert_eq!(venue.position(0), target);
        assert_eq!(
            rebalance(&mut venue, &band, 0, target, 150.0).unwrap(),
            None
        );
        // A 1% move changes the delta by less than the band: no trade.
        let nudged = target_units(&book, &at(151_500_000), 0);
        assert_ne!(nudged, target);
        assert_eq!(
            rebalance(&mut venue, &band, 0, nudged, 151.5).unwrap(),
            None
        );
        // A 20% fall does.
        let fallen = target_units(&book, &at(120_000_000), 0);
        let fill = rebalance(&mut venue, &band, 0, fallen, 120.0)
            .unwrap()
            .expect("outside the band");
        assert!((venue.position(0) - fallen).abs() < 1e-12);
        assert_eq!(fill.units, fallen - target);
        // The book expires: the hedge is closed.
        let fill = rebalance(&mut venue, &band, 0, 0.0, 120.0)
            .unwrap()
            .unwrap();
        assert!((fill.units + fallen).abs() < 1e-12);
        assert_eq!(venue.position(0), 0.0);
    }

    /// The reason the hedge exists. A rally beyond the cap costs the pool
    /// the whole cap; a hedge rebalanced daily along the way earns about
    /// half of it back. (A straight line is the hedge's worst rally: the
    /// price never moves back, so the hedge is always a step behind.)
    #[test]
    fn a_hedged_rally_costs_the_pool_about_half_of_an_unhedged_one() {
        let p = position(1_120);
        let mut venue = PaperVenue::new(1, 0.0005);
        let band = Band::DEFAULT;
        let days = 30;
        // 150 to 172.5 (15% up, beyond the 11.2% cap) in equal daily steps.
        for day in 0..=days {
            let price = 150.0 + 22.5 * f64::from(day) / f64::from(days);
            let now = i64::from(day) * 86_400;
            let board = at((price * 1e6) as u64);
            let target = target_units([&p], &board, now);
            rebalance(&mut venue, &band, 0, target, price).unwrap();
        }
        assert_eq!(venue.position(0), 0.0, "closed at expiry");
        // Unhedged the pool pays out the whole cap: 11.2% of 1,500.
        let unhedged = -1_500.0 * 0.112;
        let earned = venue.equity(&[172.5]);
        assert!((80.0..95.0).contains(&earned), "{earned}");
        let hedged = unhedged + earned;
        assert!(
            hedged < 0.0 && hedged.abs() < unhedged.abs() * 0.55,
            "{hedged}"
        );
    }

    /// And the other side: a crash through the buffer is the pool's
    /// windfall unhedged (the holder takes the loss beyond the buffer). The
    /// hedge gives all of it up and a little more: hedged, the pool does
    /// not bet on the direction, and a one-way month costs it a few percent
    /// of notional either way. That is the tail the size limits are for.
    #[test]
    fn a_hedged_crash_gives_up_the_pools_windfall() {
        let p = position(1_120);
        let mut venue = PaperVenue::new(1, 0.0005);
        let days = 30;
        // 150 to 105 (30% down, 20% beyond the buffer).
        for day in 0..=days {
            let price = 150.0 - 45.0 * f64::from(day) / f64::from(days);
            let board = at((price * 1e6) as u64);
            let target = target_units([&p], &board, i64::from(day) * 86_400);
            rebalance(&mut venue, &Band::DEFAULT, 0, target, price).unwrap();
        }
        assert_eq!(venue.position(0), 0.0);
        // The holder gets 80% back: unhedged the pool keeps 20% of 1,500.
        let unhedged = 1_500.0 * 0.20;
        let hedged = unhedged + venue.equity(&[105.0]);
        assert!((-45.0..0.0).contains(&hedged), "{hedged}");
    }

    #[test]
    fn the_pool_is_owed_gains_beyond_what_it_already_got() {
        let mut ledger = Ledger::default();
        // Under five dollars waits; a loss owes nothing.
        assert_eq!(ledger.owed(4.99), None);
        assert_eq!(ledger.owed(-250.0), None);
        assert_eq!(ledger.owed(f64::NAN), None);
        assert_eq!(ledger.owed(12.345_678_9), Some(12_345_678));
        ledger.record(12_345_678);
        assert_eq!(ledger.owed(12.345_678_9), None);
        assert_eq!(ledger.owed(20.0), Some(7_654_322));
        // The hedge then loses: nothing is owed until equity is back above
        // everything donated, and only the part beyond it.
        assert_eq!(ledger.owed(-30.0), None);
        assert_eq!(ledger.owed(15.0), None);
        assert_eq!(ledger.owed(17.4), Some(5_054_322));
        ledger.record(5_054_322);
        assert_eq!(ledger.donated, 17_400_000);
    }
}
