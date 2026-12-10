//! What the quoter posts: the cap of each open series per buffer tier, the
//! value it fills an early exit at, and the pool's liability mark.
//!
//! The program holds each of them inside bounds (a cap under the series'
//! limit, a fill between the owner's floor and the program's ceiling, a
//! mark between the least and the most the pool can owe), and the fill
//! ceiling here is the program's own function, so nothing the quoter sends
//! can be refused for being out of bounds.

use buffer::{
    position::exit_ceiling,
    state::{Pool, Position, BUFFER_TIERS, FIXING_WINDOW, POSITION_EMPTY, POSITION_EXIT_REQUESTED},
};
use pricing::{cap, mark};

use crate::hedger::{AssetMark, SECONDS_PER_YEAR};
use crate::risk::Product;

/// Share of the pool's capital that is locked, 0 to 1.
pub fn utilisation(pool: &Pool) -> f64 {
    let capital = pool.cash as f64 + pool.locked as f64;
    if capital <= 0.0 {
        return if pool.locked > 0 { 1.0 } else { 0.0 };
    }
    (pool.locked as f64 / capital).clamp(0.0, 1.0)
}

/// What a quote is priced from.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct QuoteInputs {
    /// Annualised volatility (0.8 = 80%), from `pricing::vol::sigma`.
    pub sigma: f64,
    /// Annual forward drift from perp funding, `pricing::cap::drift`.
    pub drift: f64,
    pub protocol_fee_bps: u16,
    /// The pool's own edge in bps of notional (`QUOTE_EDGE_BPS`): the one
    /// parameter that sets how much of the fair cap is offered.
    pub edge_bps: u16,
    pub utilisation: f64,
}

/// The caps to post for a series of `product` with `seconds_left` to its
/// expiry: per tier, the cap at which the position is worth its notional
/// less the pool's edge, floored to 10 bps and held to the series' limit.
/// Zero (not on offer) for a tier the backtest does not support and for a
/// cap under 2%.
pub fn caps(
    product: &Product,
    inputs: &QuoteInputs,
    seconds_left: i64,
    max_cap_bps: u16,
) -> [u16; 3] {
    let t = seconds_left as f64 / SECONDS_PER_YEAR;
    let edge = cap::edge(inputs.protocol_fee_bps, inputs.edge_bps, inputs.utilisation);
    per_tier(product, inputs, seconds_left, |buffer| {
        cap::quote_bps(inputs.sigma, t, buffer, inputs.drift, edge, max_cap_bps)
    })
}

/// The fair caps beside [`caps`]: per tier on offer, the cap at which the
/// position is worth exactly its notional at the volatility estimate, with
/// no edge and no margin. The gap between the two is what the pool keeps.
pub fn fair_caps(
    product: &Product,
    inputs: &QuoteInputs,
    seconds_left: i64,
    max_cap_bps: u16,
) -> [u16; 3] {
    let t = seconds_left as f64 / SECONDS_PER_YEAR;
    per_tier(product, inputs, seconds_left, |buffer| {
        cap::fair_bps(inputs.sigma, t, buffer, inputs.drift, max_cap_bps)
    })
}

/// `price(buffer)` for each tier on offer, zero for the others and for
/// inputs nothing can be priced from.
fn per_tier(
    product: &Product,
    inputs: &QuoteInputs,
    seconds_left: i64,
    price: impl Fn(f64) -> u16,
) -> [u16; 3] {
    let mut out = [0u16; 3];
    let t = seconds_left as f64 / SECONDS_PER_YEAR;
    if !(t > 0.0 && inputs.sigma.is_finite() && inputs.sigma > 0.0 && inputs.drift.is_finite()) {
        return out;
    }
    for (tier, cap_bps) in out.iter_mut().enumerate() {
        if product.offered(tier) {
            *cap_bps = price(f64::from(BUFFER_TIERS[tier]) / 1e4);
        }
    }
    out
}

/// What an open position is worth now, in USDC atoms.
pub fn position_mark(position: &Position, board: &AssetMark, now: i64) -> f64 {
    if position.state == POSITION_EMPTY || position.strike == 0 || board.price == 0 {
        return 0.0;
    }
    let left = (position.expiry - now) as f64 / SECONDS_PER_YEAR;
    position.notional as f64
        * mark::mark(
            board.price as f64 / position.strike as f64,
            f64::from(position.buffer_bps) / 1e4,
            f64::from(position.cap_bps) / 1e4,
            f64::from(board.vol_bps) / 1e4,
            f64::from(board.fwd_bps) / 1e4,
            left,
        )
}

/// The mark to post for the pool: the sum of `marks` (one per open
/// position, in atoms), held inside the bounds the program enforces.
pub fn pool_mark(pool: &Pool, marks: impl IntoIterator<Item = f64>) -> u64 {
    let most = pool.locked.saturating_add(pool.escrow);
    let sum: f64 = marks.into_iter().filter(|mark| mark.is_finite()).sum();
    (sum.max(0.0) as u64).clamp(pool.min_liability, most.max(pool.min_liability))
}

/// The value to fill an early exit at, or `None` to leave the request
/// open: the position's mark less the exit spread, never more than the
/// program's ceiling, and only if that still meets the owner's floor and
/// the fixing window has not opened.
pub fn exit_fill(
    position: &Position,
    board: &AssetMark,
    now: i64,
    exit_spread_bps: u16,
) -> Option<u64> {
    if position.state != POSITION_EXIT_REQUESTED
        || board.price == 0
        || now >= position.expiry - FIXING_WINDOW
    {
        return None;
    }
    let offered = position_mark(position, board, now) * (1.0 - f64::from(exit_spread_bps) / 1e4);
    let ceiling = exit_ceiling(position, board.price, now).ok()?;
    let value = (offered.max(0.0) as u64).min(ceiling);
    (value >= position.min_out).then_some(value)
}

#[cfg(test)]
mod tests {
    use buffer::state::POSITION_OPEN;

    use super::*;
    use crate::risk::PRODUCTS;

    const DAY: i64 = 86_400;
    const SOL: AssetMark = AssetMark {
        price: 150_000_000,
        vol_bps: 8_000,
        fwd_bps: 0,
    };
    const INPUTS: QuoteInputs = QuoteInputs {
        sigma: 0.8,
        drift: 0.0,
        protocol_fee_bps: 10,
        edge_bps: cap::DEFAULT_EDGE_BPS,
        utilisation: 0.0,
    };

    fn pool(cash: i64, locked: u64, escrow: u64, min_liability: u64) -> Pool {
        // SAFETY: the layout is plain integers and byte arrays.
        let mut pool: Pool = unsafe { core::mem::zeroed() };
        pool.cash = cash;
        pool.locked = locked;
        pool.escrow = escrow;
        pool.min_liability = min_liability;
        pool
    }

    /// Bought at time 0, 30 days before expiry.
    fn position(state: u8, min_out: u64) -> Position {
        Position {
            series_id: 1,
            state,
            buffer_bps: 1_000,
            cap_bps: 1_120,
            life: 30 * DAY as u32,
            notional: 100_000_000,
            strike: 150_000_000,
            expiry: 30 * DAY,
            min_out,
            ..Position::EMPTY
        }
    }

    #[test]
    fn only_offered_tiers_are_quoted() {
        let [sol, btc] = PRODUCTS;
        // SOL at 80% for 30 days: the 10% buffer and nothing else. The
        // fair cap is near 13%; the edge and the worst of three
        // volatilities bring the quote to 7.6%.
        let quoted = caps(&sol, &INPUTS, 30 * DAY, 5_000);
        assert_eq!(quoted, [0, 760, 0]);
        // It is exactly what the pricing crate quotes with the pool's edge.
        let t = 30.0 / 365.0;
        assert_eq!(
            quoted[1],
            cap::quote_bps(0.8, t, 0.10, 0.0, cap::edge(10, 35, 0.0), 5_000)
        );
        // The fair cap beside it: no edge, no margin.
        let fair = fair_caps(&sol, &INPUTS, 30 * DAY, 5_000);
        assert_eq!(fair, [0, cap::fair_bps(0.8, t, 0.10, 0.0, 5_000), 0]);
        assert!(fair[1] > 1_200 && fair[1] > quoted[1], "{fair:?}");
        // Bitcoin at 45%: the 5% buffer only.
        let calm = QuoteInputs {
            sigma: 0.45,
            ..INPUTS
        };
        let quoted = caps(&btc, &calm, 30 * DAY, 5_000);
        assert!(
            quoted[0] >= 200 && quoted[1] == 0 && quoted[2] == 0,
            "{quoted:?}"
        );
    }

    #[test]
    fn caps_respect_the_limit_the_edge_and_the_time_left() {
        let sol = PRODUCTS[0];
        let full = caps(&sol, &INPUTS, 30 * DAY, 5_000)[1];
        // The series' limit binds.
        assert_eq!(caps(&sol, &INPUTS, 30 * DAY, 500)[1], 500);
        // A busy pool keeps a larger edge: a lower cap.
        let busy = QuoteInputs {
            utilisation: 0.9,
            ..INPUTS
        };
        assert!(caps(&sol, &busy, 30 * DAY, 5_000)[1] < full);
        // The edge is one parameter: more of it, a lower cap; none, a higher one.
        let greedy = QuoteInputs {
            edge_bps: 200,
            ..INPUTS
        };
        let none = QuoteInputs {
            edge_bps: 0,
            ..INPUTS
        };
        let (more, less) = (
            caps(&sol, &greedy, 30 * DAY, 5_000)[1],
            caps(&sol, &none, 30 * DAY, 5_000)[1],
        );
        assert!(more < full && full < less, "{more} {full} {less}");
        // Whatever the edge, nothing is offered above the fair cap.
        assert!(less <= fair_caps(&sol, &none, 30 * DAY, 5_000)[1]);
        // Positive funding makes the upside dearer.
        let carry = QuoteInputs {
            drift: 0.30,
            ..INPUTS
        };
        assert!(caps(&sol, &carry, 30 * DAY, 5_000)[1] < full);
        // A quiet market, a week left or no time left: under 2%, so nothing.
        let quiet = QuoteInputs {
            sigma: 0.25,
            ..INPUTS
        };
        assert_eq!(caps(&sol, &quiet, 30 * DAY, 5_000), [0; 3]);
        assert_eq!(caps(&sol, &INPUTS, 7 * DAY, 5_000), [0; 3]);
        assert_eq!(caps(&sol, &INPUTS, 0, 5_000), [0; 3]);
        assert_eq!(caps(&sol, &INPUTS, -5, 5_000), [0; 3]);
        assert_eq!(fair_caps(&sol, &INPUTS, 0, 5_000), [0; 3]);
        // No volatility estimate, no quote.
        for sigma in [0.0, f64::NAN, f64::INFINITY] {
            let broken = QuoteInputs { sigma, ..INPUTS };
            assert_eq!(caps(&sol, &broken, 30 * DAY, 5_000), [0; 3]);
        }
    }

    #[test]
    fn utilisation_is_locked_over_all_pool_capital() {
        assert_eq!(utilisation(&pool(0, 0, 0, 0)), 0.0);
        assert_eq!(utilisation(&pool(750, 250, 0, 0)), 0.25);
        assert_eq!(utilisation(&pool(0, 10, 0, 0)), 1.0);
        assert_eq!(utilisation(&pool(-20, 10, 0, 0)), 1.0);
    }

    #[test]
    fn the_pool_mark_is_the_sum_of_position_marks_inside_its_bounds() {
        let open = position(POSITION_OPEN, 0);
        let one = position_mark(&open, &SOL, 0);
        // A position bought at the fair cap less the edge is worth a little
        // under its notional.
        assert!(one > 98_000_000.0 && one < 100_000_000.0, "{one}");
        assert_eq!(position_mark(&Position::EMPTY, &SOL, 0), 0.0);
        // Two such positions: escrow 200, locked 22.4, floors 20.
        let p = pool(1_000_000_000, 22_400_000, 200_000_000, 20_000_000);
        assert_eq!(pool_mark(&p, [one, one]), (2.0 * one) as u64);
        // Whatever the marks say, the post stays where the program accepts it.
        assert_eq!(pool_mark(&p, [0.0]), 20_000_000);
        assert_eq!(pool_mark(&p, [f64::NAN, -5.0]), 20_000_000);
        assert_eq!(pool_mark(&p, [1e12]), 222_400_000);
        assert_eq!(pool_mark(&pool(0, 0, 0, 0), [5.0]), 0);
    }

    #[test]
    fn an_exit_is_filled_at_the_mark_less_the_spread_inside_the_programs_bounds() {
        let asked = position(POSITION_EXIT_REQUESTED, 90_000_000);
        let mark = position_mark(&asked, &SOL, 0);
        let value = exit_fill(&asked, &SOL, 0, 50).expect("the mark meets the floor");
        assert_eq!(value, (mark * 0.995) as u64);
        assert!(value >= asked.min_out && value <= exit_ceiling(&asked, SOL.price, 0).unwrap());
        // The owner wants more than the quoter pays: the request stays open.
        let greedy = position(POSITION_EXIT_REQUESTED, value + 1);
        assert_eq!(exit_fill(&greedy, &SOL, 0, 50), None);
        // Not asked, no price, or inside the fixing window.
        assert_eq!(exit_fill(&position(POSITION_OPEN, 1), &SOL, 0, 50), None);
        let unpriced = AssetMark { price: 0, ..SOL };
        assert_eq!(exit_fill(&asked, &unpriced, 0, 50), None);
        let window = asked.expiry - FIXING_WINDOW;
        assert!(exit_fill(&asked, &SOL, window - 1, 50).is_some());
        assert_eq!(exit_fill(&asked, &SOL, window, 50), None);
    }

    #[test]
    fn a_fill_never_exceeds_the_programs_ceiling() {
        // Deep in the money a day before expiry the mark is the capped
        // payout; a negative spread (a misconfiguration) would pay more
        // than the pool holds. The ceiling is what is paid.
        let asked = position(POSITION_EXIT_REQUESTED, 1);
        let high = AssetMark {
            price: 200_000_000,
            ..SOL
        };
        let ceiling = exit_ceiling(&asked, high.price, 29 * DAY).unwrap();
        assert_eq!(ceiling, 111_200_000);
        let value = exit_fill(&asked, &high, 29 * DAY, 0).unwrap();
        assert!(value <= ceiling && value > 111_000_000, "{value}");
        // Whatever the price and the time, the fill is inside the bounds.
        for price in [
            1u64,
            60_000_000,
            135_000_000,
            150_000_000,
            170_000_000,
            u64::MAX / 2,
        ] {
            for now in [0, 15 * DAY, 29 * DAY] {
                let board = AssetMark { price, ..SOL };
                if let Some(value) = exit_fill(&asked, &board, now, 50) {
                    assert!(value <= exit_ceiling(&asked, price, now).unwrap());
                    assert!(value >= asked.min_out);
                }
            }
        }
    }

    /// Honest marks over a grid: volatility at purchase 60%, 80% and 120%,
    /// both buffers sold, the cap each would have been quoted at, every
    /// price from 30% down to 30% up, and the position's age in days. Each
    /// entry: the age, and by how much (in locks) the honest value exceeds
    /// the ceiling and the payoff at that price.
    fn honest_excess(vol_now_over_vol: f64) -> Vec<(i64, f64, f64)> {
        let mut out = vec![];
        for sigma in [0.6, 0.8, 1.2] {
            for buffer_bps in [500u16, 1_000] {
                let buffer = f64::from(buffer_bps) / 1e4;
                let cap_bps = cap::quote_bps(
                    sigma,
                    30.0 / 365.0,
                    buffer,
                    0.0,
                    cap::edge(10, 35, 0.0),
                    5_000,
                );
                let p = Position {
                    buffer_bps,
                    cap_bps,
                    ..position(POSITION_EXIT_REQUESTED, 1)
                };
                let lock = buffer::payoff::lock(p.notional, cap_bps).unwrap() as f64;
                for age_days in [0, 1, 3, 7, 15, 22, 29] {
                    let now = age_days * DAY;
                    for step in 0..=120 {
                        let price = (p.strike as f64 * (0.7 + 0.005 * f64::from(step))) as u64;
                        let board = AssetMark {
                            price,
                            vol_bps: (sigma * vol_now_over_vol * 1e4) as u32,
                            fwd_bps: 0,
                        };
                        let honest = position_mark(&p, &board, now);
                        let ceiling = exit_ceiling(&p, price, now).unwrap() as f64;
                        let intrinsic = buffer::payoff::payoff(
                            price, p.strike, p.notional, buffer_bps, cap_bps,
                        )
                        .unwrap() as f64;
                        // One atom of rounding is not an excess.
                        out.push((
                            age_days,
                            (honest - ceiling - 1.0) / lock,
                            (honest - intrinsic) / lock,
                        ));
                    }
                }
            }
        }
        out
    }

    #[test]
    fn the_ramped_exit_ceiling_never_caps_an_honest_fill_unless_volatility_fell() {
        // Volatility as at purchase or higher: the honest value is under the
        // ceiling at every price and age, so the quoter can always pay it.
        for ratio in [1.0, 1.5] {
            let worst = honest_excess(ratio)
                .into_iter()
                .map(|(_, x, _)| x)
                .fold(f64::MIN, f64::max);
            assert!(worst <= 0.0, "volatility x{ratio}: {worst}");
        }
        // A quarter less volatility makes a young position worth more than
        // its payoff before the ramp allows it: the fill is capped by at
        // most 6% of the lock, about half a percent of the notional.
        let fell = honest_excess(0.75)
            .into_iter()
            .map(|(_, x, _)| x)
            .fold(f64::MIN, f64::max);
        assert!(fell > 0.0 && fell < 0.06, "{fell}");
        // Half the volatility, at once: capped by at most 30% of the lock in
        // the first days, never after the ramp.
        let halved = honest_excess(0.5);
        let early = halved
            .iter()
            .filter(|(age, ..)| *age < 15)
            .map(|(_, x, _)| *x)
            .fold(f64::MIN, f64::max);
        let late = halved
            .iter()
            .filter(|(age, ..)| *age >= 15)
            .map(|(_, x, _)| *x)
            .fold(f64::MIN, f64::max);
        assert!(early > 0.0 && early < 0.30, "{early}");
        assert!(late <= 0.0, "{late}");
    }

    #[test]
    fn half_a_lock_is_the_least_ceiling_honest_fills_fit_under_once_a_position_is_old() {
        // Past the ramp the allowance is half the lock. The largest honest
        // excess over the payoff seen on the grid, volatility halved or not,
        // is over a quarter of the lock: a ceiling much tighter than half
        // would refuse fair exits late in a position's life.
        let most = [0.5, 0.75, 1.0, 1.5]
            .into_iter()
            .flat_map(honest_excess)
            .filter(|(age, ..)| *age >= 15)
            .map(|(.., over_payoff)| over_payoff)
            .fold(f64::MIN, f64::max);
        assert!(most > 0.25 && most < 0.5, "{most}");
    }

    #[test]
    fn the_pool_mark_bounds_are_reached_by_honest_marks() {
        // The program holds the mark between the floors (`min_liability`)
        // and everything held (`locked + escrow`). Without a volatility it
        // cannot do better: honest marks come within a percent of both ends.
        let p = position(POSITION_OPEN, 0);
        let (n, floor, most) = (p.notional as f64, 0.10 * 1e8, 1.112 * 1e8);
        let at = |q: f64, vol_bps: u32, now: i64| {
            position_mark(
                &p,
                &AssetMark {
                    price: (p.strike as f64 * q) as u64,
                    vol_bps,
                    fwd_bps: 0,
                },
                now,
            )
        };
        // Every honest mark lies inside the bounds.
        for q in [0.01, 0.3, 0.9, 1.0, 1.1, 1.5, 4.0] {
            for vol_bps in [2_000, 8_000, 30_000] {
                for now in [0, 15 * DAY, 30 * DAY - 60] {
                    let mark = at(q, vol_bps, now);
                    assert!(
                        mark >= floor - 1.0 && mark <= most + 1.0,
                        "{q} {vol_bps} {now}: {mark}"
                    );
                }
            }
        }
        // A crash to nothing: the floor. Far above the cap near expiry: all of it.
        assert!(at(0.001, 8_000, 29 * DAY) < floor + 0.01 * n);
        assert!(at(2.0, 8_000, 29 * DAY) > most - 0.01 * n);
    }
}
