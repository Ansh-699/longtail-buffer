//! The pool: liquidity providers move cash in for shares at the pool's net
//! asset value and back out after a delay.
//!
//! ```text
//! NAV = cash + locked + escrow - liability
//! ```
//!
//! where `liability` is the reporter's mark of what open positions are
//! worth, held between the least (`min_liability`) and the most (`locked +
//! escrow`) the pool can owe them. So whatever the reporter posts, NAV lies
//! between `cash` and `cash + locked + escrow - min_liability`.

use pinocchio::{error::ProgramError, AccountView, Address, ProgramResult};
use rollup_kit::{
    account::{bytes, cast, load_mut, now},
    magicblock::Nonce,
    Error as KitError, Reader,
};

use crate::{
    checkpoint::{load_checkpoint_mut, mark_user_dirty},
    custody::{self, add_cash},
    error::Error,
    position::within_utilisation,
    state::*,
};

/// Shares the first deposit leaves with nobody, so the share price cannot
/// be inflated against the next depositor.
pub const DEAD_SHARES: u64 = 1_000_000;

/// What open positions are worth, from the board's mark. With no position
/// open it is zero and the board is not read; otherwise the mark must be at
/// most `MAX_MARK_AGE` old and is held inside its bounds, which may have
/// moved since it was posted.
pub fn liability(
    pool: &Pool,
    board: &AccountView,
    board_nonce: &Nonce,
    program_id: &Address,
    now: i64,
) -> Result<u64, ProgramError> {
    let most = pool
        .locked
        .checked_add(pool.escrow)
        .ok_or(KitError::ArithmeticOverflow)?;
    if most == 0 {
        return Ok(0);
    }
    let board = load_board(board, board_nonce, program_id)?;
    if now.saturating_sub(board.mark_time) > MAX_MARK_AGE {
        return Err(Error::MarkStale.into());
    }
    Ok(board.liability_mark.clamp(pool.min_liability, most))
}

/// Net asset value. Never below the pool's free cash.
pub fn nav(pool: &Pool, liability: u64) -> Result<u128, KitError> {
    let assets = i128::from(pool.cash) + i128::from(pool.locked) + i128::from(pool.escrow);
    u128::try_from(assets - i128::from(liability)).map_err(|_| KitError::ArithmeticOverflow)
}

/// Shares minted for `amount` when `issued` shares share `nav`, rounded
/// down, with the shares added to the total. The first deposit sets one
/// share per atom and keeps [`DEAD_SHARES`] back.
pub fn shares_for(amount: u64, nav: u128, issued: u64) -> Result<(u64, u64), ProgramError> {
    if issued == 0 {
        let minted = amount
            .checked_sub(DEAD_SHARES)
            .filter(|minted| *minted > 0)
            .ok_or(Error::InvalidInstruction)?;
        return Ok((minted, amount));
    }
    if nav == 0 {
        // Shares exist but are worth nothing: no price to mint at.
        return Err(Error::PoolCash.into());
    }
    let minted = u64::try_from(u128::from(amount) * u128::from(issued) / nav)
        .map_err(|_| KitError::ArithmeticOverflow)?;
    if minted == 0 {
        return Err(Error::InvalidInstruction.into());
    }
    Ok((minted, minted))
}

/// Value of `shares` of `issued` at `nav`, rounded down.
pub fn value_of(shares: u64, nav: u128, issued: u64) -> Result<u64, KitError> {
    if issued == 0 {
        return Err(KitError::ArithmeticOverflow);
    }
    u64::try_from(u128::from(shares) * nav / u128::from(issued))
        .map_err(|_| KitError::ArithmeticOverflow)
}

/// 18 `LpDeposit` (rollup; the owner): `[owner (s), config, user (w),
/// receipt, ticket, pool (w), board, checkpoint (w)]`, data `amount u64`.
/// Moves cash into the pool for shares at its current NAV.
pub fn lp_deposit(
    program_id: &Address,
    accounts: &[AccountView],
    data: &mut Reader,
) -> ProgramResult {
    let [owner, config, user, receipt, ticket, pool, board, checkpoint, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let amount = data.u64()?;
    if !owner.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let state = load_config(config, program_id)?;
    if state.pause & PAUSE_TRADING != 0 {
        return Err(Error::Paused.into());
    }
    let ckpt = load_checkpoint_mut(checkpoint, program_id)?;
    let account = custody::load_user(
        program_id,
        &owner.address().to_bytes(),
        user,
        receipt,
        ticket,
    )?;
    let pool = load_pool(pool, program_id)?;
    if amount == 0 {
        return Err(Error::InvalidInstruction.into());
    }
    let value = nav(
        pool,
        liability(pool, board, &ckpt.board_nonce, program_id, now()?)?,
    )?;
    let (minted, issued) = shares_for(amount, value, pool.shares)?;
    custody::spend(account, amount)?;
    add_cash(&mut pool.cash, i128::from(amount))?;
    account.lp_shares = account
        .lp_shares
        .checked_add(minted)
        .ok_or(KitError::ArithmeticOverflow)?;
    pool.shares = pool
        .shares
        .checked_add(issued)
        .ok_or(KitError::ArithmeticOverflow)?;
    mark_user_dirty(account, ckpt)
}

/// 19 `LpRequestRedeem` (rollup; the owner): `[owner (s), user (w)]`, data
/// `shares u64`. Starts the redemption delay; a new request replaces the
/// old one and restarts it. It can be completed for `REDEEM_WINDOW` after
/// the delay, then lapses.
pub fn lp_request_redeem(
    program_id: &Address,
    accounts: &[AccountView],
    data: &mut Reader,
) -> ProgramResult {
    let [owner, user, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let shares = data.u64()?;
    if !owner.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let key = owner.address().to_bytes();
    let account = load_mut::<User, 2>(user, &[USER_SEED, &key], program_id)?;
    if shares == 0 || shares > account.lp_shares {
        return Err(Error::InvalidInstruction.into());
    }
    account.lp_redeem_shares = shares;
    account.lp_redeem_at = now()?;
    Ok(())
}

/// 20 `LpRedeem` (rollup; the owner): `[owner (s), config, user (w),
/// receipt, ticket, pool (w), board, checkpoint (w)]`. After the delay and
/// before the request lapses, burns the requested shares for their NAV
/// value, paid from the pool's free cash only and only while what stays
/// locked remains inside the utilisation limit.
pub fn lp_redeem(program_id: &Address, accounts: &[AccountView]) -> ProgramResult {
    let [owner, config, user, receipt, ticket, pool, board, checkpoint, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if !owner.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let state = load_config(config, program_id)?;
    if state.pause & PAUSE_TRADING != 0 {
        return Err(Error::Paused.into());
    }
    let ckpt = load_checkpoint_mut(checkpoint, program_id)?;
    let account = custody::load_user(
        program_id,
        &owner.address().to_bytes(),
        user,
        receipt,
        ticket,
    )?;
    let pool = load_pool(pool, program_id)?;
    let now = now()?;
    let shares = account.lp_redeem_shares.min(account.lp_shares);
    if shares == 0 {
        return Err(Error::InvalidInstruction.into());
    }
    let ready = account
        .lp_redeem_at
        .saturating_add(i64::from(state.redeem_delay_s));
    if now < ready {
        return Err(Error::RedeemLocked.into());
    }
    if now >= ready.saturating_add(REDEEM_WINDOW) {
        return Err(Error::RedeemExpired.into());
    }
    let value = value_of(
        shares,
        nav(
            pool,
            liability(pool, board, &ckpt.board_nonce, program_id, now)?,
        )?,
        pool.shares,
    )?;
    if i128::from(value) > i128::from(pool.cash) {
        return Err(Error::PoolCash.into());
    }
    add_cash(&mut pool.cash, -i128::from(value))?;
    add_cash(&mut account.cash, i128::from(value))?;
    account.lp_shares -= shares;
    account.lp_redeem_shares = 0;
    pool.shares = pool
        .shares
        .checked_sub(shares)
        .ok_or(KitError::ArithmeticOverflow)?;
    if !within_utilisation(pool, state.util_max_bps) {
        return Err(Error::PoolUtilisation.into());
    }
    mark_user_dirty(account, ckpt)
}

/// 27 `CollectFees` (rollup; admin): `[admin (s), config, pool (w), user
/// (w), receipt, ticket, checkpoint (w)]`, where the user account is the
/// treasury's. Moves the fees the pool owes into the treasury's cash.
pub fn collect_fees(program_id: &Address, accounts: &[AccountView]) -> ProgramResult {
    let [admin, config, pool, user, receipt, ticket, checkpoint, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let state = load_config(config, program_id)?;
    if !admin.is_signer() || admin.address().to_bytes() != state.admin {
        return Err(Error::Unauthorized.into());
    }
    let ckpt = load_checkpoint_mut(checkpoint, program_id)?;
    let owner = cast::<User>(bytes(user))?.owner;
    if owner != state.treasury {
        return Err(KitError::InvalidAccount.into());
    }
    let account = custody::load_user(program_id, &owner, user, receipt, ticket)?;
    let pool = load_pool(pool, program_id)?;
    add_cash(&mut account.cash, i128::from(pool.fees_owed))?;
    pool.fees_owed = 0;
    mark_user_dirty(account, ckpt)
}

/// 28 `Donate` (rollup; the owner): `[owner (s), user (w), receipt, ticket,
/// pool (w), checkpoint (w)]`, data `amount u64`. Gives cash to the pool
/// for no shares: every share is worth more.
pub fn donate(program_id: &Address, accounts: &[AccountView], data: &mut Reader) -> ProgramResult {
    let [owner, user, receipt, ticket, pool, checkpoint, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let amount = data.u64()?;
    if !owner.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let ckpt = load_checkpoint_mut(checkpoint, program_id)?;
    let account = custody::load_user(
        program_id,
        &owner.address().to_bytes(),
        user,
        receipt,
        ticket,
    )?;
    let pool = load_pool(pool, program_id)?;
    if amount == 0 {
        return Err(Error::InvalidInstruction.into());
    }
    custody::spend(account, amount)?;
    add_cash(&mut pool.cash, i128::from(amount))?;
    mark_user_dirty(account, ckpt)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pool(cash: i64, locked: u64, escrow: u64) -> Pool {
        // SAFETY: the layout is plain integers and byte arrays.
        let mut pool: Pool = unsafe { core::mem::zeroed() };
        pool.cash = cash;
        pool.locked = locked;
        pool.escrow = escrow;
        pool
    }

    #[test]
    fn nav_is_assets_less_the_liability() {
        let p = pool(1_000, 120, 1_000);
        assert_eq!(nav(&p, 1_050), Ok(1_070));
        // At the most the pool can owe, NAV is its free cash.
        assert_eq!(nav(&p, 1_120), Ok(1_000));
        // A liability beyond the bounds cannot come out of `liability`, but
        // a negative NAV would be refused, not wrapped.
        assert_eq!(nav(&pool(0, 0, 10), 11), Err(KitError::ArithmeticOverflow));
    }

    #[test]
    fn the_first_deposit_keeps_dead_shares_back() {
        assert_eq!(shares_for(5_000_000, 0, 0), Ok((4_000_000, 5_000_000)));
        // At or under the dead shares there is nothing left to mint.
        assert_eq!(
            shares_for(DEAD_SHARES, 0, 0),
            Err(Error::InvalidInstruction.into())
        );
        assert_eq!(shares_for(1, 0, 0), Err(Error::InvalidInstruction.into()));
    }

    #[test]
    fn shares_and_value_round_toward_the_pool() {
        // NAV 3,000 over 2,000 shares: 1,000 buys 666.67 -> 666 shares.
        assert_eq!(shares_for(1_000, 3_000, 2_000), Ok((666, 666)));
        // 666 shares of 2,666 at NAV 4,000 are worth 999.25 -> 999.
        assert_eq!(value_of(666, 4_000, 2_666), Ok(999));
        // Too little to buy one share, or shares worth nothing.
        assert_eq!(
            shares_for(1, 3_000, 2_000),
            Err(Error::InvalidInstruction.into())
        );
        assert_eq!(shares_for(1_000, 0, 10), Err(Error::PoolCash.into()));
        assert_eq!(value_of(10, 0, 10), Ok(0));
        assert_eq!(value_of(1, 1, 0), Err(KitError::ArithmeticOverflow));
    }

    #[test]
    fn a_donation_cannot_price_the_next_depositor_out() {
        // The classic attack: be the first depositor, then donate so one
        // share costs more than the victim deposits. With dead shares the
        // attacker would have to give away a million times the victim's
        // rounding loss.
        let (attacker, issued) = shares_for(DEAD_SHARES + 1, 0, 0).unwrap();
        assert_eq!((attacker, issued), (1, DEAD_SHARES + 1));
        // Donate 1,000 USDC on top of the 1.000001 deposited.
        let nav = u128::from(DEAD_SHARES + 1) + 1_000_000_000;
        // A 50 USDC deposit still gets shares worth all but dust of it.
        let (victim, _) = shares_for(50_000_000, nav, issued).unwrap();
        let worth = value_of(victim, nav + 50_000_000, issued + victim).unwrap();
        assert!(50_000_000 - worth < 1_100, "lost {}", 50_000_000 - worth);
    }
}
