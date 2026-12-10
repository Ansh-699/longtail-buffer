//! Custody, adapted from Equinox v2: accounts, deposits, the deposit credit
//! and withdrawal-ticket reconciliation every rollup touch runs, the
//! withdrawal pair, and the close path.
//!
//! The only code that moves USDC is `deposit` (into the vault) and
//! `pay_withdrawal` and `close_account` (out of it). Everything else moves
//! numbers in the rollup.

use pinocchio::{cpi::Signer, error::ProgramError, AccountView, Address, ProgramResult};
use pinocchio_token::instructions::Transfer;
use rollup_kit::{
    account::{bytes, bytes_mut, cast, create_pda, init_header, load, load_mut, Layout},
    magicblock::{self, Commit, DelegationTail},
    seeds, Error as KitError, Reader,
};

use crate::{
    checkpoint::{load_checkpoint_mut, mark_user_dirty},
    error::Error,
    state::*,
};

/// `ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL`.
pub const ASSOCIATED_TOKEN_PROGRAM_ID: Address = Address::new_from_array([
    140, 151, 37, 143, 78, 36, 137, 241, 187, 61, 16, 41, 20, 142, 13, 131, 11, 90, 19, 153, 218,
    255, 16, 132, 4, 142, 123, 216, 219, 233, 248, 89,
]);

fn to_i64(value: i128) -> Result<i64, KitError> {
    i64::try_from(value).map_err(|_| KitError::ArithmeticOverflow)
}

/// Adds `amount` (which may be negative) to a cash balance.
pub fn add_cash(cash: &mut i64, amount: i128) -> Result<(), KitError> {
    *cash = to_i64(i128::from(*cash) + amount)?;
    Ok(())
}

/// 4 `OpenAccount` (mainnet): `[payer (s,w), owner (s), config, receipt
/// (w), user (w), ticket (w), system_program]`, then in rollup mode
/// delegation tails for the user account and the ticket. The payer (a
/// relayer, or the owner) pays the rent and gets it back at `CloseAccount`;
/// the receipt stays on mainnet.
pub fn open_account(program_id: &Address, accounts: &[AccountView]) -> ProgramResult {
    let [payer, owner, config, receipt, user, ticket, system, tails @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if !payer.is_signer() || !owner.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let state = load_config(config, program_id)?;
    let owner_key = owner.address().to_bytes();
    let key = &owner_key[..];
    let (receipt_address, receipt_bump) =
        Address::find_program_address(&[RECEIPT_SEED, key], program_id);
    let (user_address, user_bump) = Address::find_program_address(&[USER_SEED, key], program_id);
    let (ticket_address, ticket_bump) =
        Address::find_program_address(&[TICKET_SEED, key], program_id);
    if *receipt.address() != receipt_address
        || *user.address() != user_address
        || *ticket.address() != ticket_address
    {
        return Err(KitError::InvalidAccount.into());
    }
    let rb = [receipt_bump];
    create_pda(
        payer,
        receipt,
        Receipt::LEN,
        program_id,
        &[Signer::from(&seeds!(RECEIPT_SEED, key, &rb))],
    )?;
    let receipt_state = init_header::<Receipt>(bytes_mut(receipt), receipt_bump)?;
    receipt_state.owner = owner_key;
    receipt_state.payer = payer.address().to_bytes();

    let ub = [user_bump];
    let user_seeds = seeds!(USER_SEED, key, &ub);
    let user_signer = Signer::from(&user_seeds);
    create_pda(
        payer,
        user,
        User::LEN,
        program_id,
        core::slice::from_ref(&user_signer),
    )?;
    init_header::<User>(bytes_mut(user), user_bump)?.owner = owner_key;

    let tb = [ticket_bump];
    let ticket_seeds = seeds!(TICKET_SEED, key, &tb);
    let ticket_signer = Signer::from(&ticket_seeds);
    create_pda(
        payer,
        ticket,
        Ticket::LEN,
        program_id,
        core::slice::from_ref(&ticket_signer),
    )?;
    init_header::<Ticket>(bytes_mut(ticket), ticket_bump)?.owner = owner_key;

    if state.rollup() {
        let validator = Address::new_from_array(state.validator);
        let first = DelegationTail::parse(tails)?;
        let second = DelegationTail::parse(tails.get(DelegationTail::LEN..).unwrap_or(&[]))?;
        magicblock::delegate(
            program_id,
            user,
            &[USER_SEED, key],
            &user_signer,
            payer,
            system,
            &first,
            &validator,
        )?;
        magicblock::delegate(
            program_id,
            ticket,
            &[TICKET_SEED, key],
            &ticket_signer,
            payer,
            system,
            &second,
            &validator,
        )?;
    }
    Ok(())
}

pub fn load_receipt<'a>(
    view: &'a AccountView,
    owner: &[u8; 32],
    program_id: &Address,
) -> Result<&'a Receipt, ProgramError> {
    let receipt = load::<Receipt, 2>(view, &[RECEIPT_SEED, owner], program_id, false)?;
    if receipt.owner != *owner {
        return Err(KitError::InvalidAccount.into());
    }
    Ok(receipt)
}

/// 5 `Deposit` (mainnet, one transaction): `[owner (s), config, receipt
/// (w), owner_token (w), vault (w), token_program]`, data `amount u64`.
pub fn deposit(program_id: &Address, accounts: &[AccountView], data: &mut Reader) -> ProgramResult {
    let [owner, config, receipt, source, vault, token_program, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let amount = data.u64()?;
    let state = load_config(config, program_id)?;
    if !owner.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if state.pause & PAUSE_DEPOSITS != 0 {
        return Err(Error::Paused.into());
    }
    if amount == 0 {
        return Err(Error::InvalidInstruction.into());
    }
    if vault.address().to_bytes() != state.vault || *token_program.address() != pinocchio_token::ID
    {
        return Err(KitError::InvalidAccount.into());
    }
    let key = owner.address().to_bytes();
    let receipt = load_mut::<Receipt, 2>(receipt, &[RECEIPT_SEED, &key], program_id)?;
    if receipt.owner != key {
        return Err(KitError::InvalidAccount.into());
    }
    receipt.deposited_total = receipt
        .deposited_total
        .checked_add(amount)
        .ok_or(KitError::ArithmeticOverflow)?;
    // The token program rejects a source of another mint than the vault's.
    Transfer::<&AccountView>::new(source, vault, owner, amount).invoke()
}

/// Brings a user account up to date with its mainnet receipt and ticket:
/// credits deposits made since the last touch, and re-debits withdrawals
/// the ticket records but the account does not (after a rollup reset
/// restored the account from an older checkpoint). Runs before every other
/// change.
pub fn touch(user: &mut User, receipt: &Receipt, ticket: &Ticket) -> Result<(), KitError> {
    if receipt.deposited_total > user.credited_deposits {
        let credit = receipt.deposited_total - user.credited_deposits;
        add_cash(&mut user.cash, i128::from(credit))?;
        user.credited_deposits = receipt.deposited_total;
    }
    if ticket.requested_total > user.withdraw_debited_total {
        let debit = ticket.requested_total - user.withdraw_debited_total;
        add_cash(&mut user.cash, -i128::from(debit))?;
        user.withdraw_debited_total = ticket.requested_total;
    }
    Ok(())
}

/// Loads `[user (w), receipt, ticket]` of `owner` and runs [`touch`].
pub fn load_user<'a>(
    program_id: &Address,
    owner: &[u8; 32],
    user: &'a AccountView,
    receipt: &AccountView,
    ticket: &AccountView,
) -> Result<&'a mut User, ProgramError> {
    let account = load_mut::<User, 2>(user, &[USER_SEED, owner], program_id)?;
    let ticket = load::<Ticket, 2>(ticket, &[TICKET_SEED, owner], program_id, false)?;
    let receipt = load_receipt(receipt, owner, program_id)?;
    if account.owner != *owner || ticket.owner != *owner {
        return Err(KitError::InvalidAccount.into());
    }
    touch(account, receipt, ticket)?;
    Ok(account)
}

/// Takes `amount` out of a user's cash, which must cover it.
pub fn spend(user: &mut User, amount: u64) -> Result<(), ProgramError> {
    if i128::from(user.cash) < i128::from(amount) {
        return Err(Error::InsufficientCash.into());
    }
    add_cash(&mut user.cash, -i128::from(amount))?;
    Ok(())
}

/// 24 `RequestWithdrawal` (rollup; the owner): `[owner (s), config, user
/// (w), receipt, ticket (w), pool (w), checkpoint (w), owner_token]`, then
/// in rollup mode `[magic_context (w), fee_vault (w), magic_program]`. Data
/// `amount u64`.
///
/// Debits the amount and the withdrawal fee, raises the ticket, and commits
/// the ticket with a post-commit action that calls `PayWithdrawal` on
/// mainnet. `owner_token` is only named in that action; mainnet checks it
/// is the owner's canonical USDC account.
///
/// The checkpoint account pays for that commit and its action, so it does
/// so for one request per user per checkpoint period. Later requests in the
/// period are debited the same way but wait for the next checkpoint, which
/// commits the ticket with the account's record; anyone's `PayWithdrawal`
/// then pays them. The commit tail is still required, so clients send the
/// same accounts either way.
pub fn request_withdrawal(
    program_id: &Address,
    accounts: &[AccountView],
    data: &mut Reader,
) -> ProgramResult {
    let [owner, config, user, receipt, ticket, pool, checkpoint, owner_token, rest @ ..] = accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let amount = data.u64()?;
    if !owner.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let state = load_config(config, program_id)?;
    if state.pause & PAUSE_WITHDRAWALS != 0 {
        return Err(Error::Paused.into());
    }
    let ckpt = load_checkpoint_mut(checkpoint, program_id)?;
    if ckpt.in_progress != 0 {
        return Err(Error::CheckpointInProgress.into());
    }
    let key = owner.address().to_bytes();
    let account = load_user(program_id, &key, user, receipt, ticket)?;
    let pool = load_pool(pool, program_id)?;
    let fee = state.withdraw_fee;
    let total = amount
        .checked_add(fee)
        .ok_or(KitError::ArithmeticOverflow)?;
    if amount == 0 {
        return Err(Error::InvalidInstruction.into());
    }
    spend(account, total)?;
    account.withdraw_debited_total = account
        .withdraw_debited_total
        .checked_add(amount)
        .ok_or(KitError::ArithmeticOverflow)?;
    let ticket_state = load_mut::<Ticket, 2>(ticket, &[TICKET_SEED, &key], program_id)?;
    ticket_state.requested_total = account.withdraw_debited_total;
    let period = ckpt
        .complete_id
        .checked_add(1)
        .ok_or(KitError::ArithmeticOverflow)?;
    let paid_commit = ticket_state.paid_period != period;
    if paid_commit {
        ticket_state.paid_period = period;
    } else {
        account.flags |= USER_TICKET_AHEAD;
        mark_user_dirty(account, ckpt)?;
    }
    if fee > 0 {
        // The fee moved to the pool's books: both sides go into the next
        // checkpoint together.
        pool.fees_owed = pool
            .fees_owed
            .checked_add(fee)
            .ok_or(KitError::ArithmeticOverflow)?;
        mark_user_dirty(account, ckpt)?;
    }

    if state.rollup() {
        let commit = Commit::parse(rest, checkpoint, &state.validator)?;
        if !paid_commit {
            return Ok(());
        }
        let bump = [ckpt.bump];
        let payer = seeds!(CHECKPOINT_SEED, &bump);
        let vault = Address::new_from_array(state.vault);
        let vault_authority = Address::derive_address(
            &[VAULT_AUTHORITY_SEED],
            Some(state.vault_authority_bump),
            program_id,
        );
        commit.commit_with_action(
            ticket,
            &Signer::from(&payer),
            program_id,
            &[crate::opcode::PAY_WITHDRAWAL],
            &[
                (config.address(), false),
                (receipt.address(), true),
                (user.address(), false),
                (ticket.address(), false),
                (checkpoint.address(), false),
                (&vault, true),
                (&vault_authority, false),
                (owner_token.address(), true),
                (&pinocchio_token::ID, false),
            ],
        )?;
    }
    Ok(())
}

/// The owner's associated token account for the vault's mint.
fn owner_token_address(owner: &[u8; 32], state: &Config) -> Address {
    Address::find_program_address(
        &[owner, pinocchio_token::ID.as_ref(), &state.mint],
        &ASSOCIATED_TOKEN_PROGRAM_ID,
    )
    .0
}

/// Checks the vault, its authority and the token program, and pays
/// `amount` from the vault to `destination`.
fn pay_from_vault(
    program_id: &Address,
    state: &Config,
    vault: &AccountView,
    vault_authority: &AccountView,
    destination: &AccountView,
    token_program: &AccountView,
    amount: u64,
) -> ProgramResult {
    if vault.address().to_bytes() != state.vault
        || *vault_authority.address()
            != Address::derive_address(
                &[VAULT_AUTHORITY_SEED],
                Some(state.vault_authority_bump),
                program_id,
            )
        || *token_program.address() != pinocchio_token::ID
    {
        return Err(KitError::InvalidAccount.into());
    }
    let bump = [state.vault_authority_bump];
    let authority = seeds!(VAULT_AUTHORITY_SEED, &bump);
    Transfer::<&AccountView>::new(vault, destination, vault_authority, amount)
        .invoke_signed(&[Signer::from(&authority)])
}

/// 25 `PayWithdrawal` (mainnet; anyone; also the post-commit action of
/// `RequestWithdrawal`): `[config, receipt (w), user, ticket, checkpoint,
/// vault (w), vault_authority, owner_token (w), token_program]`; trailing
/// accounts the delegation program appends to an action are ignored.
///
/// Pays `min(ticket.requested_total, cap) - receipt.paid_total`, where
/// `cap = user.ckpt_limit + (receipt.deposited_total - user.ckpt_deposits)`
/// read from the user's last committed checkpoint record, and only into the
/// owner's associated token account. Refuses while that record is ahead of
/// the last complete checkpoint. Reads only committed state and is
/// idempotent, so anyone can send it again when the action was dropped.
pub fn pay_withdrawal(program_id: &Address, accounts: &[AccountView]) -> ProgramResult {
    let [config, receipt, user, ticket, checkpoint, vault, vault_authority, owner_token, token_program, ..] =
        accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let state = load_config(config, program_id)?;
    if state.pause & PAUSE_WITHDRAWALS != 0 {
        return Err(Error::Paused.into());
    }
    let owner = cast::<Receipt>(bytes(receipt))?.owner;
    let receipt = load_mut::<Receipt, 2>(receipt, &[RECEIPT_SEED, &owner], program_id)?;
    // `true`: while delegated, the mainnet copies belong to the delegation
    // program and hold the last commit.
    let account = load::<User, 2>(user, &[USER_SEED, &owner], program_id, true)?;
    let ticket = load::<Ticket, 2>(ticket, &[TICKET_SEED, &owner], program_id, true)?;
    let ckpt = load::<Checkpoint, 1>(checkpoint, &[CHECKPOINT_SEED], program_id, true)?;
    if account.owner != owner || ticket.owner != owner || receipt.owner != owner {
        return Err(KitError::InvalidAccount.into());
    }
    if *owner_token.address() != owner_token_address(&owner, state) {
        return Err(KitError::InvalidAccount.into());
    }
    if account.ckpt_id > ckpt.complete_id {
        return Err(Error::CheckpointAhead.into());
    }
    let amount = payable(account, ticket, receipt);
    if amount == 0 {
        return Ok(());
    }
    receipt.paid_total += amount;
    pay_from_vault(
        program_id,
        state,
        vault,
        vault_authority,
        owner_token,
        token_program,
        amount,
    )
}

/// `min(requested, cap) - paid`, floored at zero.
pub fn payable(user: &User, ticket: &Ticket, receipt: &Receipt) -> u64 {
    let deposits_since = receipt.deposited_total.saturating_sub(user.ckpt_deposits);
    let cap = user.ckpt_limit.saturating_add(deposits_since);
    ticket
        .requested_total
        .min(cap)
        .saturating_sub(receipt.paid_total)
}

/// No cash, no pool shares, no positions, and nothing the next checkpoint
/// still has to write.
fn closable(user: &User) -> bool {
    user.cash == 0
        && user.lp_shares == 0
        && user.flags & USER_DIRTY == 0
        && user.positions.iter().all(|p| p.state == POSITION_EMPTY)
}

/// 29 `ReleaseAccount` (rollup; the owner): `[owner (s), config, user (w),
/// receipt, ticket (w), checkpoint (w)]`, then in rollup mode the commit
/// tail. For an account that is empty and already checkpointed clean:
/// commits the user account and the ticket and hands both back to mainnet
/// for `CloseAccount`. Only a check in local mode.
pub fn release_account(program_id: &Address, accounts: &[AccountView]) -> ProgramResult {
    let [owner, config, user, receipt, ticket, checkpoint, rest @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if !owner.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let state = load_config(config, program_id)?;
    let ckpt = load_checkpoint_mut(checkpoint, program_id)?;
    if ckpt.in_progress != 0 {
        return Err(Error::CheckpointInProgress.into());
    }
    let key = owner.address().to_bytes();
    let account = load_user(program_id, &key, user, receipt, ticket)?;
    if !closable(account) {
        return Err(Error::AccountNotEmpty.into());
    }
    load_mut::<Ticket, 2>(ticket, &[TICKET_SEED, &key], program_id)?;
    if state.rollup() {
        let commit = Commit::parse(rest, checkpoint, &state.validator)?;
        let bump = [ckpt.bump];
        let payer = seeds!(CHECKPOINT_SEED, &bump);
        commit.commit_and_undelegate(user, Some(ticket), &Signer::from(&payer))?;
    }
    Ok(())
}

/// 30 `CloseAccount` (mainnet; the owner): `[owner (s), config, receipt
/// (w), user (w), ticket (w), vault (w), vault_authority, owner_token (w),
/// token_program, rent_recipient (w)]`. Needs the user account and ticket
/// back on mainnet, empty, and every requested withdrawal paid. Deposits
/// that never reached the rollup are paid back to the owner's token
/// account; then all three accounts close to whoever paid their rent.
pub fn close_account(program_id: &Address, accounts: &[AccountView]) -> ProgramResult {
    let [owner, config, receipt_view, user_view, ticket_view, vault, vault_authority, owner_token, token_program, rent_recipient, ..] =
        accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if !owner.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let state = load_config(config, program_id)?;
    let key = owner.address().to_bytes();
    let receipt = load_mut::<Receipt, 2>(receipt_view, &[RECEIPT_SEED, &key], program_id)?;
    // Owned by this program again, not the delegation program.
    let user = load_mut::<User, 2>(user_view, &[USER_SEED, &key], program_id)?;
    let ticket = load_mut::<Ticket, 2>(ticket_view, &[TICKET_SEED, &key], program_id)?;
    if rent_recipient.address().to_bytes() != receipt.payer || !rent_recipient.is_writable() {
        return Err(KitError::InvalidAccount.into());
    }
    if !closable(user)
        || ticket.requested_total != user.withdraw_debited_total
        || receipt.paid_total != ticket.requested_total
    {
        return Err(Error::AccountNotEmpty.into());
    }
    let uncredited = receipt
        .deposited_total
        .checked_sub(user.credited_deposits)
        .ok_or(KitError::ArithmeticOverflow)?;
    if uncredited > 0 {
        if state.pause & PAUSE_WITHDRAWALS != 0 {
            return Err(Error::Paused.into());
        }
        if *owner_token.address() != owner_token_address(&key, state) {
            return Err(KitError::InvalidAccount.into());
        }
        receipt.paid_total += uncredited;
        pay_from_vault(
            program_id,
            state,
            vault,
            vault_authority,
            owner_token,
            token_program,
            uncredited,
        )?;
    }
    for view in [receipt_view, user_view, ticket_view] {
        rollup_kit::account::close_account(view, rent_recipient)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn zeroed<T: Layout>() -> T {
        // SAFETY: layouts are plain integers and byte arrays.
        unsafe { core::mem::zeroed() }
    }

    #[test]
    fn touch_credits_deposits_once() {
        let mut user = zeroed::<User>();
        let mut receipt = zeroed::<Receipt>();
        let ticket = zeroed::<Ticket>();
        receipt.deposited_total = 500;
        touch(&mut user, &receipt, &ticket).unwrap();
        touch(&mut user, &receipt, &ticket).unwrap();
        assert_eq!((user.cash, user.credited_deposits), (500, 500));
        receipt.deposited_total = 800;
        touch(&mut user, &receipt, &ticket).unwrap();
        assert_eq!(user.cash, 800);
    }

    #[test]
    fn touch_re_debits_a_ticket_the_account_forgot() {
        // The account was restored from a checkpoint taken before a
        // withdrawal of 300 whose ticket already reached mainnet.
        let mut user = zeroed::<User>();
        user.cash = 1_000;
        user.credited_deposits = 1_000;
        let mut receipt = zeroed::<Receipt>();
        receipt.deposited_total = 1_000;
        let mut ticket = zeroed::<Ticket>();
        ticket.requested_total = 300;
        touch(&mut user, &receipt, &ticket).unwrap();
        assert_eq!((user.cash, user.withdraw_debited_total), (700, 300));
        touch(&mut user, &receipt, &ticket).unwrap();
        assert_eq!(user.cash, 700);
    }

    #[test]
    fn payable_is_capped_by_the_checkpoint_and_never_repays() {
        let mut user = zeroed::<User>();
        user.ckpt_limit = 400;
        user.ckpt_deposits = 1_000;
        let mut receipt = zeroed::<Receipt>();
        receipt.deposited_total = 1_000;
        let mut ticket = zeroed::<Ticket>();
        ticket.requested_total = 600;
        assert_eq!(payable(&user, &ticket, &receipt), 400);
        receipt.paid_total = 400;
        assert_eq!(payable(&user, &ticket, &receipt), 0);
        // A later deposit is withdrawable without a new checkpoint.
        receipt.deposited_total = 1_100;
        assert_eq!(payable(&user, &ticket, &receipt), 100);
    }

    #[test]
    fn spending_needs_the_cash() {
        let mut user = zeroed::<User>();
        user.cash = 100;
        assert_eq!(spend(&mut user, 101), Err(Error::InsufficientCash.into()));
        spend(&mut user, 100).unwrap();
        assert_eq!(user.cash, 0);
        user.cash = -5;
        assert!(
            spend(&mut user, 0).is_err(),
            "an account in debt spends nothing"
        );
    }

    #[test]
    fn only_an_empty_clean_account_is_closable() {
        let empty = zeroed::<User>();
        assert!(closable(&empty));
        let changes: [fn(&mut User); 4] = [
            |u| u.cash = 1,
            |u| u.lp_shares = 1,
            |u| u.flags = USER_DIRTY,
            |u| u.positions[7].state = POSITION_OPEN,
        ];
        for change in changes {
            let mut user = empty;
            change(&mut user);
            assert!(!closable(&user));
        }
        let mut owing = empty;
        owing.cash = -1;
        assert!(!closable(&owing));
    }
}
