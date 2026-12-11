//! The board: everything the reporter posts. It is derived from market
//! data, so in the rollup it lives in an ephemeral account that can never
//! be committed to mainnet.
//!
//! The reporter is trusted for what it posts only inside the bounds checked
//! here and where the values are used: a price may move only so far per
//! second, a cap may not exceed the series' limit, and the pool mark must
//! lie between the least and the most the pool can owe.

use pinocchio::{cpi::Signer, error::ProgramError, AccountView, Address, ProgramResult};
use rollup_kit::{
    account::{bytes_mut, create_pda, init_header, now, Layout},
    magicblock::{self, read_nonce},
    reference::Caps,
    seeds, Error as KitError, Reader,
};

use crate::{checkpoint::load_checkpoint_mut, error::Error, state::*};

/// Quotes one `PostQuotes` may carry.
pub const MAX_QUOTES_PER_POST: usize = 32;

fn reporter_config<'a>(
    reporter: &AccountView,
    config: &'a AccountView,
    program_id: &Address,
) -> Result<&'a Config, ProgramError> {
    let state = load_config(config, program_id)?;
    if !reporter.is_signer() || !state.is_reporter(reporter.address()) {
        return Err(Error::Unauthorized.into());
    }
    Ok(state)
}

/// 6 `InitBoard` (rollup; keeper): `[keeper (s,w), config, checkpoint (w),
/// board (w), system_program, magic_vault (w), magic_program]`, then, once
/// the checkpoint account names a board, that board; data `nonce [8]`
/// (random, not all zeros).
///
/// Makes the board at `["board", nonce]` and has the checkpoint account
/// keep the nonce, so the board's address cannot be known before this
/// transaction runs: at a fixed address anyone could block it for good by
/// funding it on Solana first. An address that holds lamports is refused
/// (`AddressTaken`): send again with a fresh nonce. Does nothing while the
/// board the checkpoint names exists, so the keeper can send it at every
/// start; a board gone with a rollup restart is made again at the new
/// nonce (the old one is public).
///
/// In rollup mode the board is a MagicBlock ephemeral account sponsored by
/// the checkpoint account. In local mode it is an ordinary program account
/// paid by the keeper.
pub fn init_board(
    program_id: &Address,
    accounts: &[AccountView],
    data: &mut Reader,
) -> ProgramResult {
    let [keeper, config, checkpoint, board, _system, magic_vault, magic_program, rest @ ..] =
        accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let nonce = read_nonce(data)?;
    let state = load_config(config, program_id)?;
    if !keeper.is_signer() || !state.is_keeper(keeper.address()) {
        return Err(Error::Unauthorized.into());
    }
    let ckpt = load_checkpoint_mut(checkpoint, program_id)?;
    if ckpt.board_nonce != [0; 8] {
        let current = rest.first().ok_or(ProgramError::NotEnoughAccountKeys)?;
        let (address, _) =
            Address::find_program_address(&[BOARD_SEED, &ckpt.board_nonce], program_id);
        if *current.address() != address {
            return Err(KitError::InvalidAccount.into());
        }
        if current.owned_by(program_id) {
            return load_board(current, &ckpt.board_nonce, program_id).map(|_| ());
        }
    }
    let (address, bump) = Address::find_program_address(&[BOARD_SEED, &nonce], program_id);
    if *board.address() != address {
        return Err(KitError::InvalidAccount.into());
    }
    let b = [bump];
    let board_seeds = seeds!(BOARD_SEED, &nonce, &b);
    let board_signer = Signer::from(&board_seeds);
    if state.rollup() {
        let cb = [ckpt.bump];
        let sponsor = seeds!(CHECKPOINT_SEED, &cb);
        magicblock::create_ephemeral(
            checkpoint,
            board,
            magic_vault,
            magic_program,
            Board::LEN as u32,
            &[Signer::from(&sponsor), board_signer],
        )?;
    } else {
        create_pda(keeper, board, Board::LEN, program_id, &[board_signer])?;
    }
    init_header::<Board>(bytes_mut(board), bump)?;
    ckpt.board_nonce = nonce;
    Ok(())
}

/// 8 `PostPrice` (rollup; reporter): `[reporter (s), config, checkpoint,
/// board (w)]`, data `asset u8, price i64, confidence u64, publish_time
/// i64, vol_bps u32, fwd_bps i32`. The price passes rollup-kit's
/// `check_post`: positive, confidence at most 1%, newer than the last post,
/// at most 2 s ahead of the clock, and moved at most 0.5% plus 0.1% a
/// second (10% at most).
pub fn post_price(
    program_id: &Address,
    accounts: &[AccountView],
    data: &mut Reader,
) -> ProgramResult {
    let [reporter, config, checkpoint, board, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let asset = data.u8()? as usize;
    let price = data.i64()?;
    let confidence = data.u64()?;
    let publish_time = data.i64()?;
    let vol_bps = data.u32()?;
    let fwd_bps = i32::from_le_bytes(data.array()?);
    let state = reporter_config(reporter, config, program_id)?;
    if asset >= MAX_ASSETS || !(-MAX_FWD_BPS..=MAX_FWD_BPS).contains(&fwd_bps) {
        return Err(Error::InvalidInstruction.into());
    }
    if state.assets[asset].enabled == 0 {
        return Err(Error::AssetDisabled.into());
    }
    let nonce = board_nonce(checkpoint, program_id)?;
    let entry = &mut load_board_mut(board, &nonce, program_id)?.assets[asset];
    entry
        .slot
        .post(price, confidence, publish_time, now()?, &Caps::DEFAULT)?;
    entry.vol_bps = vol_bps;
    entry.fwd_bps = fwd_bps;
    Ok(())
}

/// 9 `PostQuotes` (rollup; reporter): `[reporter (s), config, series,
/// checkpoint, board (w)]`, data `count u8` (1 to 32), then per quote `slot
/// u8, cap_bps u16 x 3` (one per buffer tier; 0 = not on offer). Each
/// series must be open and each cap at most the series' limit.
pub fn post_quotes(
    program_id: &Address,
    accounts: &[AccountView],
    data: &mut Reader,
) -> ProgramResult {
    let [reporter, config, series, checkpoint, board, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    reporter_config(reporter, config, program_id)?;
    let count = data.u8()? as usize;
    if count == 0 || count > MAX_QUOTES_PER_POST {
        return Err(Error::InvalidInstruction.into());
    }
    let table =
        rollup_kit::account::load::<SeriesTable, 1>(series, &[SERIES_SEED], program_id, false)?;
    let board = load_board_mut(board, &board_nonce(checkpoint, program_id)?, program_id)?;
    let now = now()?;
    for _ in 0..count {
        let slot = data.u8()? as usize;
        let caps = [data.u16()?, data.u16()?, data.u16()?];
        let listed = table.series.get(slot).ok_or(Error::InvalidInstruction)?;
        if listed.state != SERIES_OPEN {
            return Err(Error::SeriesClosed.into());
        }
        if caps.iter().any(|cap| *cap > listed.max_cap_bps) {
            return Err(Error::CapAboveLimit.into());
        }
        let quote = board.quotes[slot].of(listed.id);
        quote.cap_bps = caps;
        quote.quote_time = now;
    }
    data.end()
}

/// 17 `PostPoolMark` (rollup; reporter): `[reporter (s), config, pool,
/// checkpoint, board (w)]`, data `mark u64`: what open positions are worth
/// now. It must lie between the least the pool can owe them
/// (`min_liability`) and the most (`locked + escrow`).
pub fn post_pool_mark(
    program_id: &Address,
    accounts: &[AccountView],
    data: &mut Reader,
) -> ProgramResult {
    let [reporter, config, pool, checkpoint, board, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let mark = data.u64()?;
    reporter_config(reporter, config, program_id)?;
    let pool = rollup_kit::account::load::<Pool, 1>(pool, &[POOL_SEED], program_id, false)?;
    let most = pool
        .locked
        .checked_add(pool.escrow)
        .ok_or(KitError::ArithmeticOverflow)?;
    if mark < pool.min_liability || mark > most {
        return Err(Error::MarkOutOfBounds.into());
    }
    let board = load_board_mut(board, &board_nonce(checkpoint, program_id)?, program_id)?;
    board.liability_mark = mark;
    board.mark_time = now()?;
    Ok(())
}
