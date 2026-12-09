//! What a position pays, in integers. All of it rounds toward the pool.
//!
//! With `q = settle / strike`, `b` the buffer and `c` the cap:
//!
//! ```text
//! q >= 1 + c      notional * (1 + c)      capped
//! 1 <= q          notional * q            the asset's gain
//! 1 - b <= q      notional                the buffer absorbs the loss
//! otherwise       notional * (q + b)      the loss beyond the buffer
//! ```

use rollup_kit::Error as KitError;

/// Fixed point one.
pub const ONE: u128 = 1_000_000_000;
/// One basis point in fixed point.
pub const BPS: u128 = ONE / 10_000;

fn to_u64(value: u128) -> Result<u64, KitError> {
    u64::try_from(value).map_err(|_| KitError::ArithmeticOverflow)
}

/// The most a position can pay beyond its notional, rounded up: what the
/// pool sets aside when the position opens.
pub fn lock(notional: u64, cap_bps: u16) -> Result<u64, KitError> {
    to_u64((u128::from(notional) * u128::from(cap_bps)).div_ceil(10_000))
}

/// The least a position can pay (at a settlement price of zero).
pub fn floor(notional: u64, buffer_bps: u16) -> Result<u64, KitError> {
    share(notional, buffer_bps)
}

/// `bps` of `amount`, rounded down.
pub fn share(amount: u64, bps: u16) -> Result<u64, KitError> {
    to_u64(u128::from(amount) * u128::from(bps) / 10_000)
}

/// The payout at `settle` of a position struck at `strike`. Never more
/// than `notional + lock(notional, cap_bps)`.
pub fn payoff(
    settle: u64,
    strike: u64,
    notional: u64,
    buffer_bps: u16,
    cap_bps: u16,
) -> Result<u64, KitError> {
    if strike == 0 {
        return Err(KitError::InvalidValue);
    }
    let q = u128::from(settle) * ONE / u128::from(strike);
    let (b, c) = (u128::from(buffer_bps) * BPS, u128::from(cap_bps) * BPS);
    let n = u128::from(notional);
    to_u64(if q >= ONE + c {
        n * (ONE + c) / ONE
    } else if q >= ONE {
        n * q / ONE
    } else if q + b >= ONE {
        n
    } else {
        n * (q + b) / ONE
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const N: u64 = 100_000_000; // 100 USDC
    const K: u64 = 150_000_000; // 150 dollars

    fn pay(settle: u64) -> u64 {
        payoff(settle, K, N, 1_000, 1_120).unwrap()
    }

    #[test]
    fn the_four_segments() {
        // Worthless asset: the buffer's share of the notional is left.
        assert_eq!(pay(0), 10_000_000);
        assert_eq!(floor(N, 1_000), Ok(10_000_000));
        // Down 40%: lose 30%.
        assert_eq!(pay(90_000_000), 70_000_000);
        // Just beyond the buffer: one atom of price costs under one atom of cash.
        assert_eq!(pay(134_999_999), 99_999_999);
        // Inside the buffer, edges included.
        assert_eq!(pay(135_000_000), N);
        assert_eq!(pay(149_999_999), N);
        assert_eq!(pay(K), N);
        // Up 5%: gain 5%.
        assert_eq!(pay(157_500_000), 105_000_000);
        // At and beyond the cap of 11.2%.
        assert_eq!(pay(166_800_000), 111_200_000);
        assert_eq!(pay(166_799_999), 111_199_999);
        assert_eq!(pay(1_000_000_000), 111_200_000);
        assert_eq!(pay(u64::MAX), 111_200_000);
    }

    #[test]
    fn rounds_toward_the_pool_and_never_exceeds_the_lock() {
        // 20.000001 USDC at a cap of 3.33%: the lock rounds up, payouts down.
        let n = 20_000_001;
        assert_eq!(lock(n, 333), Ok(666_001)); // 666_000.0333 rounded up
        assert_eq!(payoff(2 * K, K, n, 500, 333), Ok(n + 666_001 - 1));
        assert_eq!(floor(n, 500), Ok(1_000_000));
        assert_eq!(payoff(0, K, n, 500, 333), floor(n, 500));
        assert_eq!(lock(N, 0), Ok(0));
        assert_eq!(lock(1, 1), Ok(1));
        assert_eq!(share(999_999, 10), Ok(999));
        assert_eq!(share(u64::MAX, 10_000), Ok(u64::MAX));
        // Nothing wraps: a lock that does not fit is refused.
        assert_eq!(lock(u64::MAX, 20_000), Err(KitError::ArithmeticOverflow));
    }

    #[test]
    fn payoff_is_monotonic_and_bounded_for_any_inputs() {
        // SplitMix64, so the vectors are the same on every run.
        let mut state = 7u64;
        let mut next = move || {
            state = state.wrapping_add(0x9E37_79B9_7F4A_7C15);
            let mut z = state;
            z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
            z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
            z ^ (z >> 31)
        };
        for _ in 0..20_000 {
            let strike = 1 + next() % 200_000_000_000;
            let notional = 1 + next() % 1_000_000_000_000;
            let buffer = [500u16, 1_000, 2_000][(next() % 3) as usize];
            let cap = (next() % 5_001) as u16;
            let low = next() % (3 * strike);
            let high = low + next() % strike;
            let (a, b) = (
                payoff(low, strike, notional, buffer, cap).unwrap(),
                payoff(high, strike, notional, buffer, cap).unwrap(),
            );
            assert!(a <= b, "not monotonic: {low} {high} {strike}");
            assert!(b <= notional + lock(notional, cap).unwrap());
            assert!(a >= floor(notional, buffer).unwrap());
            // The float twin used off chain agrees to rounding.
            let q = low as f64 / strike as f64;
            let float = pricing::mark::payoff(q, f64::from(buffer) / 1e4, f64::from(cap) / 1e4)
                * notional as f64;
            // One atom of rounding, plus `q` being cut to nine decimals.
            let slack = 2.0 + notional as f64 * 2e-9;
            assert!((a as f64 - float).abs() <= slack, "{a} vs {float}");
        }
    }

    #[test]
    fn a_zero_strike_or_an_unpayable_amount_is_refused() {
        assert_eq!(payoff(1, 0, N, 1_000, 1_000), Err(KitError::InvalidValue));
        assert_eq!(
            payoff(u64::MAX, 1, u64::MAX, 1_000, 5_000),
            Err(KitError::ArithmeticOverflow)
        );
        // The largest inputs still compute without wrapping.
        assert_eq!(payoff(1, 1, u64::MAX, 2_000, 0).unwrap(), u64::MAX);
    }
}
