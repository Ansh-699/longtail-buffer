//! Buffer: buy an asset's upside to a cap with the first 5, 10 or 20% of
//! loss absorbed, cash-settled in USDC against a pool that locks every
//! position's largest payout when it opens.
//!
//! | Account | Seeds | Where | Holds |
//! | --- | --- | --- | --- |
//! | `Config` | `"config"` | mainnet only, read in the rollup | roles, fees, limits, per-asset limits |
//! | vault | `"vault"` | mainnet | the USDC, authority `"vault-authority"` |
//! | `Receipt` | `"receipt", owner` | mainnet only | deposits and payouts |
//! | `User` | `"user", owner` | delegated | cash, checkpoint record, pool shares, 8 positions |
//! | `Ticket` | `"ticket", owner` | delegated, committed on every request | withdrawals asked for |
//! | `Checkpoint` | `"checkpoint"` | delegated | checkpoint state; fee payer and sponsor |
//! | `Pool` | `"pool"` | delegated | cash, locked, escrow, shares, fees owed |
//! | `SeriesTable` | `"series"` | delegated | 128 series |
//! | `Board` | `"board", nonce` | rollup only (ephemeral) | prices, caps, fixing, pool mark; the nonce kept by `Checkpoint` |
//!
//! **Modes.** `Config.validator` picks the mode at `InitConfig`. All zeros
//! is local mode: nothing is delegated, the board is an ordinary program
//! account and nothing is committed, so LiteSVM runs every instruction.
//! Anything else is rollup mode. Every check runs in both.
//!
//! **Money.** Only `Deposit` moves USDC into the vault and only
//! `PayWithdrawal` and `CloseAccount` move it out. Everything else moves
//! numbers between a user and the pool, and flags the user for the next
//! checkpoint.
#![no_std]

pinocchio::nostd_panic_handler!();

pub mod admin;
pub mod board;
pub mod checkpoint;
pub mod custody;
pub mod error;
pub mod payoff;
pub mod pool;
pub mod position;
pub mod series;
pub mod state;

use pinocchio::{error::ProgramError, AccountView, Address, ProgramResult};
use rollup_kit::{magicblock, Reader};

pub use error::Error;

include!(concat!(env!("OUT_DIR"), "/program_id.rs"));

/// First data byte. Opcodes stay below 196: the undelegate callback's
/// discriminator starts with that byte and is routed before dispatch.
pub mod opcode {
    pub const INIT_CONFIG: u8 = 0;
    pub const SET_ROLES: u8 = 1;
    pub const SET_PAUSE: u8 = 2;
    pub const INIT_SINGLETONS: u8 = 3;
    pub const OPEN_ACCOUNT: u8 = 4;
    pub const DEPOSIT: u8 = 5;
    pub const INIT_BOARD: u8 = 6;
    pub const LIST_SERIES: u8 = 7;
    pub const POST_PRICE: u8 = 8;
    pub const POST_QUOTES: u8 = 9;
    pub const BUY: u8 = 10;
    pub const REQUEST_EXIT: u8 = 11;
    pub const CANCEL_EXIT: u8 = 12;
    pub const FILL_EXIT: u8 = 13;
    pub const SAMPLE: u8 = 14;
    pub const FINALIZE: u8 = 15;
    pub const SETTLE_POSITION: u8 = 16;
    pub const POST_POOL_MARK: u8 = 17;
    pub const LP_DEPOSIT: u8 = 18;
    pub const LP_REQUEST_REDEEM: u8 = 19;
    pub const LP_REDEEM: u8 = 20;
    pub const BEGIN_CHECKPOINT: u8 = 21;
    pub const CHECKPOINT_USER: u8 = 22;
    pub const FINISH_CHECKPOINT: u8 = 23;
    pub const REQUEST_WITHDRAWAL: u8 = 24;
    pub const PAY_WITHDRAWAL: u8 = 25;
    pub const SCHEDULE_SAMPLE: u8 = 26;
    pub const COLLECT_FEES: u8 = 27;
    pub const DONATE: u8 = 28;
    pub const RELEASE_ACCOUNT: u8 = 29;
    pub const CLOSE_ACCOUNT: u8 = 30;
    pub const SET_ASSET: u8 = 31;
}

pub fn process_instruction(
    program_id: &Address,
    accounts: &mut [AccountView],
    data: &[u8],
) -> ProgramResult {
    if program_id != &ID {
        return Err(ProgramError::IncorrectProgramId);
    }
    let accounts: &[AccountView] = accounts;
    if data.starts_with(&magicblock::EXTERNAL_UNDELEGATE_DISCRIMINATOR) {
        return magicblock::external_undelegate(program_id, accounts, data);
    }
    let (&tag, rest) = data.split_first().ok_or(Error::InvalidInstruction)?;
    let data = &mut Reader(rest);
    use opcode::*;
    match tag {
        INIT_CONFIG => admin::init_config(program_id, accounts, data),
        SET_ROLES => admin::set_roles(program_id, accounts, data),
        SET_PAUSE => admin::set_pause(program_id, accounts, data),
        SET_ASSET => admin::set_asset(program_id, accounts, data),
        INIT_SINGLETONS => admin::init_singletons(program_id, accounts),
        OPEN_ACCOUNT => custody::open_account(program_id, accounts),
        DEPOSIT => custody::deposit(program_id, accounts, data),
        REQUEST_WITHDRAWAL => custody::request_withdrawal(program_id, accounts, data),
        PAY_WITHDRAWAL => custody::pay_withdrawal(program_id, accounts),
        RELEASE_ACCOUNT => custody::release_account(program_id, accounts),
        CLOSE_ACCOUNT => custody::close_account(program_id, accounts),
        INIT_BOARD => board::init_board(program_id, accounts, data),
        POST_PRICE => board::post_price(program_id, accounts, data),
        POST_QUOTES => board::post_quotes(program_id, accounts, data),
        POST_POOL_MARK => board::post_pool_mark(program_id, accounts, data),
        LIST_SERIES => series::list_series(program_id, accounts, data),
        SAMPLE => series::sample(program_id, accounts, data),
        FINALIZE => series::finalize(program_id, accounts, data),
        SCHEDULE_SAMPLE => series::schedule_sample(program_id, accounts, data),
        BUY => position::buy(program_id, accounts, data),
        REQUEST_EXIT => position::request_exit(program_id, accounts, data),
        CANCEL_EXIT => position::cancel_exit(program_id, accounts, data),
        FILL_EXIT => position::fill_exit(program_id, accounts, data),
        SETTLE_POSITION => position::settle_position(program_id, accounts, data),
        LP_DEPOSIT => pool::lp_deposit(program_id, accounts, data),
        LP_REQUEST_REDEEM => pool::lp_request_redeem(program_id, accounts, data),
        LP_REDEEM => pool::lp_redeem(program_id, accounts),
        COLLECT_FEES => pool::collect_fees(program_id, accounts),
        DONATE => pool::donate(program_id, accounts, data),
        BEGIN_CHECKPOINT => checkpoint::begin(program_id, accounts),
        CHECKPOINT_USER => checkpoint::checkpoint_user(program_id, accounts),
        FINISH_CHECKPOINT => checkpoint::finish(program_id, accounts),
        _ => Err(Error::InvalidInstruction.into()),
    }
}

#[cfg(feature = "bpf-entrypoint")]
mod entrypoint {
    use pinocchio::{no_allocator, program_entrypoint, AccountView, Address, ProgramResult};

    program_entrypoint!(process_instruction);
    // rollup-kit's `per` feature links `alloc`; nothing this program calls
    // allocates, and an allocation would abort the transaction.
    no_allocator!();

    fn process_instruction(
        program_id: &Address,
        accounts: &mut [AccountView],
        data: &[u8],
    ) -> ProgramResult {
        crate::process_instruction(program_id, accounts, data)
    }
}
