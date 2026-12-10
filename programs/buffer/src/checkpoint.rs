//! The global checkpoint (solvency rule), adapted from Equinox v2.
//!
//! User and pool state reach mainnet only as one instant. `begin` stops
//! every instruction that moves cash between a user and the pool,
//! `checkpoint_user` records each changed user's withdrawal limit and
//! commits it, and `finish` commits the series table, the pool and then the
//! `Checkpoint` account last. Mainnet trusts a user's record only once a
//! `Checkpoint` with an id at least as high has landed.

use pinocchio::{cpi::Signer, error::ProgramError, AccountView, Address, ProgramResult};
use rollup_kit::{
    account::{bytes, cast, load_mut, now},
    magicblock::Commit,
    seeds, Error as KitError,
};

use crate::{custody, error::Error, state::*};

pub fn load_checkpoint_mut<'a>(
    view: &'a AccountView,
    program_id: &Address,
) -> Result<&'a mut Checkpoint, ProgramError> {
    load_mut::<Checkpoint, 1>(view, &[CHECKPOINT_SEED], program_id)
}

/// Flags an account whose cash moved to or from the pool, so the next
/// checkpoint must write it together with the pool: a reset can then never
/// restore one side of the move without the other. Refused while a
/// checkpoint is open, which is what freezes balances for its duration.
pub fn mark_user_dirty(user: &mut User, ckpt: &mut Checkpoint) -> Result<(), ProgramError> {
    if ckpt.in_progress != 0 {
        return Err(Error::CheckpointInProgress.into());
    }
    if user.flags & USER_DIRTY == 0 {
        user.flags |= USER_DIRTY;
        ckpt.dirty_users = ckpt
            .dirty_users
            .checked_add(1)
            .ok_or(KitError::ArithmeticOverflow)?;
    }
    Ok(())
}

/// 21 `BeginCheckpoint` (rollup; keeper): `[keeper (s), config, checkpoint
/// (w)]`.
pub fn begin(program_id: &Address, accounts: &[AccountView]) -> ProgramResult {
    let [keeper, config, checkpoint, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let state = load_config(config, program_id)?;
    if !keeper.is_signer() || !state.is_keeper(keeper.address()) {
        return Err(Error::Unauthorized.into());
    }
    let ckpt = load_checkpoint_mut(checkpoint, program_id)?;
    if ckpt.in_progress != 0 {
        return Err(Error::CheckpointInProgress.into());
    }
    ckpt.in_progress = 1;
    ckpt.dirty_remaining = ckpt.dirty_users;
    // Ids carry the clock in the high bits so one never repeats after a
    // rollup reset that dropped an unfinished checkpoint: a user record
    // committed under the dropped id must not count as already written.
    ckpt.pending_id = (ckpt.complete_id + 1).max((now()? as u64) << 16);
    ckpt.users_written = 0;
    Ok(())
}

/// The cumulative withdrawal limit of an account: everything it ever asked
/// to withdraw plus the cash it could still ask for. Signed on purpose:
/// after a reset re-debits a withdrawal the account can owe more than it
/// holds, and that shortfall comes off the limit instead of being clamped.
pub fn withdraw_limit(user: &User) -> Result<u64, KitError> {
    let limit = (i128::from(user.withdraw_debited_total) + i128::from(user.cash)).max(0);
    u64::try_from(limit).map_err(|_| KitError::ArithmeticOverflow)
}

/// 22 `CheckpointUser` (rollup; anyone, while a checkpoint is open):
/// `[checkpoint (w), config, user (w), receipt, ticket (w)]`, then in
/// rollup mode `[magic_context (w), fee_vault (w), magic_program]`. Writes
/// the account's checkpoint record and commits the account, and the ticket
/// too when it holds withdrawals no commit carried yet (`USER_TICKET_AHEAD`).
pub fn checkpoint_user(program_id: &Address, accounts: &[AccountView]) -> ProgramResult {
    let [checkpoint, config, user, receipt, ticket, rest @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let state = load_config(config, program_id)?;
    let ckpt = load_checkpoint_mut(checkpoint, program_id)?;
    if ckpt.in_progress == 0 {
        return Err(Error::CheckpointNotInProgress.into());
    }
    let owner = cast::<User>(bytes(user))?.owner;
    let account = custody::load_user(program_id, &owner, user, receipt, ticket)?;
    if account.flags & USER_DIRTY == 0 {
        return Err(Error::NothingToCheckpoint.into());
    }
    let ticket_ahead = account.flags & USER_TICKET_AHEAD != 0;
    account.flags &= !(USER_DIRTY | USER_TICKET_AHEAD);
    ckpt.dirty_users = ckpt
        .dirty_users
        .checked_sub(1)
        .ok_or(Error::CheckpointIncomplete)?;
    ckpt.dirty_remaining = ckpt
        .dirty_remaining
        .checked_sub(1)
        .ok_or(Error::CheckpointIncomplete)?;
    account.ckpt_id = ckpt.pending_id;
    account.ckpt_limit = withdraw_limit(account)?;
    account.ckpt_deposits = account.credited_deposits;
    ckpt.users_written += 1;

    if state.rollup() {
        let commit = Commit::parse(rest, checkpoint, &state.validator)?;
        let bump = [ckpt.bump];
        let payer = seeds!(CHECKPOINT_SEED, &bump);
        let signer = Signer::from(&payer);
        if ticket_ahead {
            // One intent for both: one commit fee, not two.
            commit.commit_two(user, ticket, &signer)?;
        } else {
            commit.commit(user, &signer)?;
        }
    }
    Ok(())
}

/// 23 `FinishCheckpoint` (rollup; keeper): `[keeper (s), config, checkpoint
/// (w), pool (w), series (w)]`, then in rollup mode the commit tail.
/// Requires every flagged account to have been written, then commits the
/// series table, the pool, and the checkpoint last.
pub fn finish(program_id: &Address, accounts: &[AccountView]) -> ProgramResult {
    let [keeper, config, checkpoint, pool, series, rest @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let state = load_config(config, program_id)?;
    if !keeper.is_signer() || !state.is_keeper(keeper.address()) {
        return Err(Error::Unauthorized.into());
    }
    load_pool(pool, program_id)?;
    load_series(series, program_id)?;
    let ckpt = load_checkpoint_mut(checkpoint, program_id)?;
    if ckpt.in_progress == 0 {
        return Err(Error::CheckpointNotInProgress.into());
    }
    if ckpt.dirty_remaining != 0 {
        return Err(Error::CheckpointIncomplete.into());
    }
    ckpt.complete_id = ckpt.pending_id;
    ckpt.in_progress = 0;
    ckpt.finished_at = now()?;

    if state.rollup() {
        let commit = Commit::parse(rest, checkpoint, &state.validator)?;
        let bump = [ckpt.bump];
        let payer = seeds!(CHECKPOINT_SEED, &bump);
        let signer = Signer::from(&payer);
        commit.commit(series, &signer)?;
        commit.commit(pool, &signer)?;
        commit.commit_payer(&signer)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn zeroed<T: rollup_kit::account::Layout>() -> T {
        // SAFETY: layouts are plain integers and byte arrays.
        unsafe { core::mem::zeroed() }
    }

    #[test]
    fn dirty_is_counted_once_and_refused_while_a_checkpoint_runs() {
        let mut user = zeroed::<User>();
        let mut ckpt = zeroed::<Checkpoint>();
        mark_user_dirty(&mut user, &mut ckpt).unwrap();
        mark_user_dirty(&mut user, &mut ckpt).unwrap();
        assert_eq!((user.flags, ckpt.dirty_users), (USER_DIRTY, 1));
        ckpt.in_progress = 1;
        let mut other = zeroed::<User>();
        assert_eq!(
            mark_user_dirty(&mut other, &mut ckpt),
            Err(Error::CheckpointInProgress.into())
        );
        // Even an account that is already flagged may not move cash now.
        assert!(mark_user_dirty(&mut user, &mut ckpt).is_err());
        assert_eq!((other.flags, ckpt.dirty_users), (0, 1));
    }

    #[test]
    fn the_limit_is_what_was_asked_plus_what_is_left_and_never_negative() {
        let mut user = zeroed::<User>();
        user.cash = 700;
        user.withdraw_debited_total = 300;
        assert_eq!(withdraw_limit(&user), Ok(1_000));
        // A re-debit after a reset left the account owing 50.
        user.cash = -50;
        assert_eq!(withdraw_limit(&user), Ok(250));
        user.cash = -400;
        assert_eq!(withdraw_limit(&user), Ok(0));
        user.cash = i64::MAX;
        user.withdraw_debited_total = u64::MAX;
        assert_eq!(withdraw_limit(&user), Err(KitError::ArithmeticOverflow));
    }
}
