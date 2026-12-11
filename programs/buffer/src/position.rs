//! Positions: buying, early exit and settlement.
//!
//! Opening a position moves its notional from the user into the pool's
//! escrow and its largest possible gain out of the pool's free cash into
//! `locked`, so the pool can always pay it. Closing one, at expiry or
//! early, releases both and pays the user out of them.

use pinocchio::{error::ProgramError, AccountView, Address, ProgramResult};
use rollup_kit::{
    account::{bytes, cast, load_mut, now},
    Error as KitError, Reader,
};

use crate::{
    checkpoint::{load_checkpoint_mut, mark_user_dirty},
    custody::{self, add_cash},
    error::Error,
    payoff,
    state::*,
};

fn sub(a: u64, b: u64) -> Result<u64, KitError> {
    a.checked_sub(b).ok_or(KitError::ArithmeticOverflow)
}

fn add(a: u64, b: u64) -> Result<u64, KitError> {
    a.checked_add(b).ok_or(KitError::ArithmeticOverflow)
}

/// Whether locked capital is within `util_max_bps` of all pool capital.
pub fn within_utilisation(pool: &Pool, util_max_bps: u16) -> bool {
    let capital = i128::from(pool.cash) + i128::from(pool.locked);
    i128::from(pool.locked) * 10_000 <= i128::from(util_max_bps) * capital
}

/// 10 `Buy` (rollup; the owner): `[owner (s), config, user (w), receipt,
/// ticket, pool (w), series (w), board, checkpoint (w)]`, data `slot u8,
/// tier u8, notional u64, min_cap_bps u16`.
///
/// Opens a position in series `slot` with buffer `BUFFER_TIERS[tier]` at
/// the cap on the board, struck at the board price. Needs an open series
/// before its `buy_until`, a price at most 10 s old, a quote at most 30 s
/// old and at least `min_cap_bps`, a notional of at least 20 USDC that fits
/// the series, and a pool that can lock the cap and pay the protocol fee
/// while staying inside its utilisation limit.
pub fn buy(program_id: &Address, accounts: &[AccountView], data: &mut Reader) -> ProgramResult {
    let [owner, config, user, receipt, ticket, pool, series, board, checkpoint, ..] = accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let slot = data.u8()?;
    let tier = data.u8()? as usize;
    let notional = data.u64()?;
    let min_cap_bps = data.u16()?;
    if !owner.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let state = load_config(config, program_id)?;
    if state.pause & PAUSE_TRADING != 0 {
        return Err(Error::Paused.into());
    }
    let buffer_bps = *BUFFER_TIERS.get(tier).ok_or(Error::InvalidInstruction)?;
    let ckpt = load_checkpoint_mut(checkpoint, program_id)?;
    let account = custody::load_user(
        program_id,
        &owner.address().to_bytes(),
        user,
        receipt,
        ticket,
    )?;
    let pool = load_pool(pool, program_id)?;
    let table = load_series(series, program_id)?;
    let board = load_board(board, &ckpt.board_nonce, program_id)?;
    let listed = table
        .series
        .get_mut(slot as usize)
        .ok_or(Error::InvalidInstruction)?;
    let now = now()?;
    if listed.state != SERIES_OPEN || now >= listed.buy_until {
        return Err(Error::SeriesClosed.into());
    }
    let price = board
        .assets
        .get(listed.asset as usize)
        .ok_or(KitError::InvalidAccount)?
        .slot;
    if !price.is_fresh(now, MAX_PRICE_AGE) {
        return Err(Error::StalePrice.into());
    }
    let quote = &board.quotes[slot as usize];
    // A quote of another listing in this slot is no quote for this one.
    if quote.series_id != listed.id || now.saturating_sub(quote.quote_time) > MAX_QUOTE_AGE {
        return Err(Error::QuoteStale.into());
    }
    let cap_bps = quote.cap_bps[tier];
    if cap_bps == 0 || cap_bps < min_cap_bps {
        return Err(Error::CapBelowMin.into());
    }
    if cap_bps > listed.max_cap_bps {
        return Err(Error::CapAboveLimit.into());
    }
    if notional < MIN_NOTIONAL {
        return Err(Error::NotionalTooSmall.into());
    }
    let open_notional = add(listed.open_notional, notional)?;
    if open_notional > listed.max_notional {
        return Err(Error::SeriesFull.into());
    }
    let free = account
        .positions
        .iter()
        .position(|p| p.state == POSITION_EMPTY)
        .ok_or(Error::TooManyPositions)?;

    // The user pays the notional into escrow.
    custody::spend(account, notional)?;
    pool.escrow = add(pool.escrow, notional)?;
    // The pool sets aside the most the position can gain and pays the fee.
    let lock = payoff::lock(notional, cap_bps)?;
    let fee = payoff::share(notional, state.protocol_fee_bps)?;
    let outlay = add(lock, fee)?;
    if i128::from(pool.cash) < i128::from(outlay) {
        return Err(Error::PoolCash.into());
    }
    add_cash(&mut pool.cash, -i128::from(outlay))?;
    pool.locked = add(pool.locked, lock)?;
    pool.fees_owed = add(pool.fees_owed, fee)?;
    pool.min_liability = add(pool.min_liability, payoff::floor(notional, buffer_bps)?)?;
    if !within_utilisation(pool, state.util_max_bps) {
        return Err(Error::PoolUtilisation.into());
    }

    account.positions[free] = Position {
        series_id: listed.id,
        slot,
        state: POSITION_OPEN,
        buffer_bps,
        cap_bps,
        _pad: [0; 2],
        // Positive: buying ends at least a fixing window before expiry.
        life: u32::try_from(listed.expiry - now).unwrap_or(u32::MAX),
        notional,
        strike: price.value as u64,
        expiry: listed.expiry,
        min_out: 0,
    };
    listed.open_notional = open_notional;
    listed.positions += 1;
    mark_user_dirty(account, ckpt)
}

/// The signer's own user account and its position `index`.
fn own_position<'a>(
    program_id: &Address,
    owner: &AccountView,
    user: &'a AccountView,
    index: usize,
) -> Result<&'a mut Position, ProgramError> {
    if !owner.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    // The account of the signer: only the owner passes.
    let key = owner.address().to_bytes();
    let account = load_mut::<User, 2>(user, &[USER_SEED, &key], program_id)?;
    let position = account
        .positions
        .get_mut(index)
        .ok_or(Error::InvalidInstruction)?;
    if position.state == POSITION_EMPTY {
        return Err(Error::NoPosition.into());
    }
    Ok(position)
}

/// 11 `RequestExit` (rollup; the owner): `[owner (s), user (w)]`, data
/// `index u8, min_out u64`. Asks the quoter to close position `index` early
/// for at least `min_out`. Until the fixing window opens; a new request
/// replaces the old one.
pub fn request_exit(
    program_id: &Address,
    accounts: &[AccountView],
    data: &mut Reader,
) -> ProgramResult {
    let [owner, user, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let index = data.u8()? as usize;
    let min_out = data.u64()?;
    let position = own_position(program_id, owner, user, index)?;
    if min_out == 0 {
        return Err(Error::InvalidInstruction.into());
    }
    if now()? >= position.expiry - FIXING_WINDOW {
        return Err(Error::SeriesClosed.into());
    }
    position.state = POSITION_EXIT_REQUESTED;
    position.min_out = min_out;
    Ok(())
}

/// 12 `CancelExit` (rollup; the owner): `[owner (s), user (w)]`, data
/// `index u8`.
pub fn cancel_exit(
    program_id: &Address,
    accounts: &[AccountView],
    data: &mut Reader,
) -> ProgramResult {
    let [owner, user, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let index = data.u8()? as usize;
    let position = own_position(program_id, owner, user, index)?;
    if position.state != POSITION_EXIT_REQUESTED {
        return Err(Error::NoExitRequested.into());
    }
    position.state = POSITION_OPEN;
    position.min_out = 0;
    Ok(())
}

/// Closes position `index` of `account` for `payout`: the user is paid out
/// of the position's escrow and lock, and the pool keeps the rest.
fn close_position(
    account: &mut User,
    pool: &mut Pool,
    table: &mut SeriesTable,
    index: usize,
    payout: u64,
) -> Result<(), ProgramError> {
    let position = account.positions[index];
    let listed = &mut table.series[position.slot as usize];
    if listed.id != position.series_id {
        return Err(KitError::InvalidAccount.into());
    }
    let lock = payoff::lock(position.notional, position.cap_bps)?;
    let held = add(position.notional, lock)?;
    // What the pool set aside for this position is all it can pay.
    let kept = sub(held, payout)?;
    add_cash(&mut account.cash, i128::from(payout))?;
    add_cash(&mut pool.cash, i128::from(kept))?;
    pool.escrow = sub(pool.escrow, position.notional)?;
    pool.locked = sub(pool.locked, lock)?;
    pool.min_liability = sub(
        pool.min_liability,
        payoff::floor(position.notional, position.buffer_bps)?,
    )?;
    listed.open_notional = sub(listed.open_notional, position.notional)?;
    listed.positions = listed
        .positions
        .checked_sub(1)
        .ok_or(KitError::ArithmeticOverflow)?;
    account.positions[index] = Position::EMPTY;
    Ok(())
}

/// The most a reporter may pay for an early exit at `now`: what the
/// position would pay if it settled at `price`, plus a time-value allowance
/// that grows from nothing at purchase to half its lock after
/// [`EXIT_RAMP`], and never more than the pool holds for it.
pub fn exit_ceiling(position: &Position, price: u64, now: i64) -> Result<u64, KitError> {
    let lock = payoff::lock(position.notional, position.cap_bps)?;
    let intrinsic = payoff::payoff(
        price,
        position.strike,
        position.notional,
        position.buffer_bps,
        position.cap_bps,
    )?;
    let age = i64::from(position.life)
        .saturating_sub(position.expiry.saturating_sub(now))
        .clamp(0, EXIT_RAMP);
    // Rounded down; at most half the lock.
    let allowance = (u128::from(lock / 2) * age as u128 / EXIT_RAMP as u128) as u64;
    Ok(add(intrinsic, allowance)?.min(add(position.notional, lock)?))
}

/// 13 `FillExit` (rollup; reporter): `[reporter (s), config, user (w),
/// receipt, ticket, pool (w), series (w), board, checkpoint (w)]`, data
/// `index u8, value u64`. Closes a position whose owner asked to exit, for
/// `value`: at least the owner's `min_out` and at most [`exit_ceiling`] at
/// a price at most 10 s old and the position's age. Until the fixing
/// window opens.
pub fn fill_exit(
    program_id: &Address,
    accounts: &[AccountView],
    data: &mut Reader,
) -> ProgramResult {
    let [reporter, config, user, receipt, ticket, pool, series, board, checkpoint, ..] = accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let index = data.u8()? as usize;
    let value = data.u64()?;
    let state = load_config(config, program_id)?;
    if !reporter.is_signer() || !state.is_reporter(reporter.address()) {
        return Err(Error::Unauthorized.into());
    }
    let ckpt = load_checkpoint_mut(checkpoint, program_id)?;
    let owner = cast::<User>(bytes(user))?.owner;
    let account = custody::load_user(program_id, &owner, user, receipt, ticket)?;
    let pool = load_pool(pool, program_id)?;
    let table = load_series(series, program_id)?;
    let board = load_board(board, &ckpt.board_nonce, program_id)?;
    let position = *account
        .positions
        .get(index)
        .ok_or(Error::InvalidInstruction)?;
    if position.state != POSITION_EXIT_REQUESTED {
        return Err(Error::NoExitRequested.into());
    }
    let now = now()?;
    if now >= position.expiry - FIXING_WINDOW {
        return Err(Error::SeriesClosed.into());
    }
    let asset = table.series[position.slot as usize].asset as usize;
    let price = board
        .assets
        .get(asset)
        .ok_or(KitError::InvalidAccount)?
        .slot;
    if !price.is_fresh(now, MAX_PRICE_AGE) {
        return Err(Error::StalePrice.into());
    }
    if value < position.min_out || value > exit_ceiling(&position, price.value as u64, now)? {
        return Err(Error::ExitOutOfBounds.into());
    }
    close_position(account, pool, table, index, value)?;
    mark_user_dirty(account, ckpt)
}

/// 16 `SettlePosition` (rollup; anyone): `[user (w), receipt, ticket, pool
/// (w), series (w), board, checkpoint (w)]`, data `index u8`. Pays a
/// position of a settled series its payoff at the fixing, or of a series
/// that fell back its notional.
pub fn settle_position(
    program_id: &Address,
    accounts: &[AccountView],
    data: &mut Reader,
) -> ProgramResult {
    let [user, receipt, ticket, pool, series, board, checkpoint, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let index = data.u8()? as usize;
    let ckpt = load_checkpoint_mut(checkpoint, program_id)?;
    let owner = cast::<User>(bytes(user))?.owner;
    let account = custody::load_user(program_id, &owner, user, receipt, ticket)?;
    let pool = load_pool(pool, program_id)?;
    let table = load_series(series, program_id)?;
    let position = *account
        .positions
        .get(index)
        .ok_or(Error::InvalidInstruction)?;
    if position.state == POSITION_EMPTY {
        return Err(Error::NoPosition.into());
    }
    let listed = &table.series[position.slot as usize];
    let payout = match listed.state {
        SERIES_FALLBACK => position.notional,
        SERIES_SETTLED => {
            let quote =
                &load_board(board, &ckpt.board_nonce, program_id)?.quotes[position.slot as usize];
            // A board recreated after a rollup restart has no fixing, and
            // one out of step with the table has another listing's: the
            // series must be sampled and finalised again first.
            if quote.series_id != listed.id || quote.settle_price == 0 {
                return Err(Error::FixingIncomplete.into());
            }
            payoff::payoff(
                quote.settle_price,
                position.strike,
                position.notional,
                position.buffer_bps,
                position.cap_bps,
            )?
        }
        _ => return Err(Error::NotExpired.into()),
    };
    close_position(account, pool, table, index, payout)?;
    mark_user_dirty(account, ckpt)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn zeroed<T: rollup_kit::account::Layout>() -> T {
        // SAFETY: layouts are plain integers and byte arrays.
        unsafe { core::mem::zeroed() }
    }

    fn position() -> Position {
        Position {
            series_id: 9,
            slot: 2,
            state: POSITION_OPEN,
            buffer_bps: 1_000,
            cap_bps: 1_200,
            notional: 100_000_000,
            strike: 150_000_000,
            expiry: 0,
            ..Position::EMPTY
        }
    }

    #[test]
    fn closing_returns_exactly_what_opening_set_aside() {
        let mut user = zeroed::<User>();
        user.positions[3] = position();
        let mut pool = zeroed::<Pool>();
        pool.cash = 50;
        pool.escrow = 100_000_000;
        pool.locked = 12_000_000;
        pool.min_liability = 10_000_000;
        let mut table = zeroed::<SeriesTable>();
        table.series[2].id = 9;
        table.series[2].open_notional = 100_000_000;
        table.series[2].positions = 1;

        // More than the notional plus the lock cannot be paid.
        let mut copies = (user, pool, table);
        assert!(
            close_position(&mut copies.0, &mut copies.1, &mut copies.2, 3, 112_000_001).is_err()
        );
        // A position of another listing in the same slot is refused.
        let mut other = table;
        other.series[2].id = 10;
        assert!(close_position(&mut user, &mut pool, &mut other, 3, 1).is_err());

        close_position(&mut user, &mut pool, &mut table, 3, 105_000_000).unwrap();
        assert_eq!(user.cash, 105_000_000);
        assert_eq!(pool.cash, 50 + 7_000_000);
        assert_eq!((pool.escrow, pool.locked, pool.min_liability), (0, 0, 0));
        assert_eq!(
            (table.series[2].open_notional, table.series[2].positions),
            (0, 0)
        );
        assert_eq!(user.positions[3], Position::EMPTY);
    }

    #[test]
    fn the_exit_ceiling_is_intrinsic_plus_half_the_lock_once_the_position_is_old_enough() {
        // Bought 30 days before expiry; `now` is EXIT_RAMP later.
        let p = Position {
            life: 30 * 86_400,
            expiry: 30 * 86_400,
            ..position()
        };
        let old = EXIT_RAMP;
        // At the strike the position would pay its notional; the lock is 12.
        assert_eq!(exit_ceiling(&p, 150_000_000, old), Ok(106_000_000));
        // Deep under the buffer: 0.6 + 0.1 of the notional, plus 6.
        assert_eq!(exit_ceiling(&p, 90_000_000, old), Ok(76_000_000));
        // Near the cap the ceiling is everything held, never more.
        assert_eq!(exit_ceiling(&p, 165_000_000, old), Ok(112_000_000));
        assert_eq!(exit_ceiling(&p, u64::MAX, old), Ok(112_000_000));
        // Older still: no more than half the lock.
        assert_eq!(exit_ceiling(&p, 150_000_000, old + 86_400), Ok(106_000_000));
    }

    #[test]
    fn a_fresh_position_exits_at_no_more_than_its_payoff() {
        let p = Position {
            life: 30 * 86_400,
            expiry: 30 * 86_400,
            ..position()
        };
        // At purchase: the payoff at the board price and nothing on top, so
        // a buy and an immediate exit at an unchanged price returns the
        // notional and no more.
        assert_eq!(exit_ceiling(&p, 150_000_000, 0), Ok(100_000_000));
        assert_eq!(exit_ceiling(&p, 90_000_000, 0), Ok(70_000_000));
        // The allowance grows in a straight line: a third of the ramp, a
        // third of the half lock (6 USDC), rounded down.
        assert_eq!(
            exit_ceiling(&p, 150_000_000, EXIT_RAMP / 3),
            Ok(102_000_000)
        );
        assert_eq!(
            exit_ceiling(&p, 150_000_000, EXIT_RAMP / 2),
            Ok(103_000_000)
        );
        assert_eq!(exit_ceiling(&p, 150_000_000, 1), Ok(100_000_004));
        // A clock before the purchase (or a record of no life) allows nothing.
        assert_eq!(exit_ceiling(&p, 150_000_000, -5), Ok(100_000_000));
        let unrecorded = Position { life: 0, ..p };
        assert_eq!(
            exit_ceiling(&unrecorded, 150_000_000, EXIT_RAMP),
            Ok(100_000_000)
        );
        // Above the cap nothing is added at any age: it pays what is held.
        assert_eq!(exit_ceiling(&p, 200_000_000, 0), Ok(112_000_000));
    }

    #[test]
    fn utilisation_counts_locked_against_all_pool_capital() {
        let mut pool = zeroed::<Pool>();
        assert!(
            within_utilisation(&pool, 0),
            "an empty pool has nothing locked"
        );
        pool.cash = 200;
        pool.locked = 800;
        assert!(within_utilisation(&pool, 8_000));
        assert!(!within_utilisation(&pool, 7_999));
        pool.cash = 0;
        assert!(within_utilisation(&pool, 10_000));
        assert!(!within_utilisation(&pool, 9_999));
    }
}
