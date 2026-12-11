//! Series: listing, the fixing and its crank.
//!
//! A series is one asset and one expiry. Its settlement price (the fixing)
//! is the average of at least 108 samples of the board price taken at least
//! 10 s apart during the 30 minutes before expiry. Samples and the fixing
//! live on the board; the table records only the state.

use pinocchio::{cpi::Signer, error::ProgramError, AccountView, Address, ProgramResult};
use rollup_kit::{
    account::now, magicblock::read_nonce, per::crank, seeds, Error as KitError, Reader,
};

use crate::{checkpoint::load_checkpoint_mut, error::Error, opcode, state::*};

/// Rollup slots between two runs of the sample crank: 5 s of 50 ms slots,
/// half the spacing `Sample` asks for. At an interval equal to the spacing
/// (200 slots until round 5) a run that came a little early, on slots
/// faster than 50 ms (Hydra measured 44 ms on the local rollup), was
/// skipped and only the next one sampled, so the crank sampled every other
/// run; on slower slots the spacing stretched with them. Either way a
/// window could end short of its 108 samples (85 to 105 at 25 to 48 ms
/// and 90 at 100 ms, `runtime_buy_settle`). At half the spacing a sample
/// comes within one run of being due.
pub const SAMPLE_INTERVAL_SLOTS: u64 = 100;
/// A crank may be scheduled this long before its fixing window opens.
pub const SCHEDULE_LEAD: i64 = 60;
/// The shortest slot the crank's runs are counted for, in ms: half the
/// nominal 50 ms.
const FASTEST_SLOT_MS: u64 = 25;
/// Runs a sample crank is created with: enough to reach expiry from a
/// minute before the window opens even on slots twice as fast as 50 ms.
/// Runs left after the fixing skip quietly.
pub const SAMPLE_RUNS: u64 =
    (SCHEDULE_LEAD + FIXING_WINDOW) as u64 * 1_000 / (SAMPLE_INTERVAL_SLOTS * FASTEST_SLOT_MS);

fn keeper_config<'a>(
    keeper: &AccountView,
    config: &'a AccountView,
    program_id: &Address,
) -> Result<&'a Config, ProgramError> {
    let state = load_config(config, program_id)?;
    if !keeper.is_signer() || !state.is_keeper(keeper.address()) {
        return Err(Error::Unauthorized.into());
    }
    Ok(state)
}

/// 7 `ListSeries` (rollup; keeper): `[keeper (s), config, series (w),
/// checkpoint, board (w)]`, data `slot u8, asset u8, expiry i64, buy_until
/// i64, max_cap_bps u16, max_notional u64`.
///
/// The slot must be free, or hold a series nobody holds a position in that
/// is finalised or past its `buy_until`. Buying ends no later than the
/// start of the fixing window. Clears the slot's quotes and samples.
pub fn list_series(
    program_id: &Address,
    accounts: &[AccountView],
    data: &mut Reader,
) -> ProgramResult {
    let [keeper, config, series, checkpoint, board, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let slot = data.u8()? as usize;
    let asset = data.u8()?;
    let expiry = data.i64()?;
    let buy_until = data.i64()?;
    let max_cap_bps = data.u16()?;
    let max_notional = data.u64()?;
    let state = keeper_config(keeper, config, program_id)?;
    let table = load_series(series, program_id)?;
    let board = load_board_mut(board, &board_nonce(checkpoint, program_id)?, program_id)?;
    let now = now()?;
    let limits = state
        .assets
        .get(asset as usize)
        .ok_or(Error::InvalidInstruction)?;
    if limits.enabled == 0 {
        return Err(Error::AssetDisabled.into());
    }
    let current = table.series.get(slot).ok_or(Error::InvalidInstruction)?;
    let idle = current.positions == 0
        && (matches!(current.state, SERIES_SETTLED | SERIES_FALLBACK) || now >= current.buy_until);
    if current.state != SERIES_FREE && !idle {
        return Err(Error::SlotBusy.into());
    }
    if buy_until <= now || buy_until > expiry.saturating_sub(FIXING_WINDOW) || max_notional == 0 {
        return Err(Error::InvalidInstruction.into());
    }
    if max_cap_bps == 0 || max_cap_bps > limits.max_cap_bps {
        return Err(Error::CapAboveLimit.into());
    }
    if max_notional > limits.max_series_notional {
        return Err(Error::SeriesFull.into());
    }
    table.next_id = table
        .next_id
        .checked_add(1)
        .ok_or(KitError::ArithmeticOverflow)?;
    table.series[slot] = Series {
        id: table.next_id,
        asset,
        state: SERIES_OPEN,
        max_cap_bps,
        expiry,
        buy_until,
        open_notional: 0,
        max_notional,
        positions: 0,
        _pad: [0; 4],
        crank_nonce: [0; 8],
        _reserved: [0; 8],
    };
    board.quotes[slot] = Quote::empty(table.next_id);
    Ok(())
}

/// Whether the fixing of `series` is still to be made; `quote` is its own
/// board entry ([`Quote::of`]). A settled series whose entry has no fixing
/// lost it with the board (a rollup restart may drop ephemeral accounts),
/// so it is fixed again. It keeps its settled state meanwhile: a series
/// that was fixed once never falls back.
fn unfixed(series: &Series, quote: &Quote) -> bool {
    matches!(series.state, SERIES_OPEN | SERIES_SAMPLING)
        || (series.state == SERIES_SETTLED && quote.settle_price == 0)
}

/// The byte after the slot in the `Sample` Hydra's crank sends: what is not
/// due is skipped without an error.
pub const SAMPLE_QUIET: u8 = 1;

/// 14 `Sample` (rollup; anyone, and the crank): `[series (w), checkpoint,
/// board (w)]`, data `slot u8`, then `SAMPLE_QUIET` from the crank. Adds
/// the asset's board price to the fixing.
///
/// Allowed from the start of the fixing window; after expiry only while the
/// fixing is short of its samples, and for a series never fixed only until
/// it may fall back. The price must be at most 10 s old and the previous
/// sample at least 10 s back.
///
/// Hydra retries a failed run within the next slots and parks the crank for
/// good after 10 failures in a row (seen on a local rollup: a crank created
/// 30 s before its window was parked before the window opened). So in the
/// crank's form a sample that is not due (outside the window, too soon, a
/// stale price, a closed series) ends without a change instead of failing.
/// Anyone may send either form; neither samples what the other cannot.
pub fn sample(program_id: &Address, accounts: &[AccountView], data: &mut Reader) -> ProgramResult {
    let [series, checkpoint, board, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let slot = data.u8()? as usize;
    let quiet = data.u8().is_ok_and(|flag| flag == SAMPLE_QUIET);
    let not_due = |error: Error| -> ProgramResult {
        if quiet {
            Ok(())
        } else {
            Err(error.into())
        }
    };
    let table = load_series(series, program_id)?;
    let board = load_board_mut(board, &board_nonce(checkpoint, program_id)?, program_id)?;
    let listed = table
        .series
        .get_mut(slot)
        .ok_or(Error::InvalidInstruction)?;
    let price = board
        .assets
        .get(listed.asset as usize)
        .ok_or(KitError::InvalidAccount)?
        .slot;
    let quote = board.quotes[slot].of(listed.id);
    let now = now()?;
    if !unfixed(listed, quote) {
        return not_due(Error::SeriesClosed);
    }
    // A series never fixed and still short at the deadline returns principal
    // (`FALLBACK_AFTER`): no sample may turn that into a late fixing.
    let late =
        listed.state != SERIES_SETTLED && now >= listed.expiry.saturating_add(FALLBACK_AFTER);
    if now < listed.expiry - FIXING_WINDOW
        || (now >= listed.expiry && quote.fix_n >= MIN_SAMPLES)
        || late
    {
        return not_due(Error::OutsideWindow);
    }
    if !price.is_fresh(now, MAX_PRICE_AGE) {
        return not_due(Error::StalePrice);
    }
    if quote.fix_n > 0 && now - quote.last_sample < SAMPLE_SPACING {
        return not_due(Error::SampleTooSoon);
    }
    quote.fix_sum = quote
        .fix_sum
        .checked_add(price.value as u64)
        .ok_or(KitError::ArithmeticOverflow)?;
    quote.fix_n += 1;
    quote.last_sample = now;
    if listed.state == SERIES_OPEN {
        listed.state = SERIES_SAMPLING;
    }
    Ok(())
}

/// 15 `Finalize` (rollup; anyone): `[series (w), checkpoint, board (w)]`,
/// data `slot u8`. At or after expiry: with enough samples the fixing is
/// their average and the series is settled. Still short 24 hours after
/// expiry, a series that was never fixed falls back: its positions get
/// their notional back.
pub fn finalize(
    program_id: &Address,
    accounts: &[AccountView],
    data: &mut Reader,
) -> ProgramResult {
    let [series, checkpoint, board, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let slot = data.u8()? as usize;
    let table = load_series(series, program_id)?;
    let board = load_board_mut(board, &board_nonce(checkpoint, program_id)?, program_id)?;
    let listed = table
        .series
        .get_mut(slot)
        .ok_or(Error::InvalidInstruction)?;
    let quote = board.quotes[slot].of(listed.id);
    let now = now()?;
    if !unfixed(listed, quote) {
        return Err(Error::SeriesClosed.into());
    }
    if now < listed.expiry {
        return Err(Error::NotExpired.into());
    }
    if quote.fix_n >= MIN_SAMPLES {
        // Every sample was a positive price, so the average is positive.
        quote.settle_price = quote.fix_sum / u64::from(quote.fix_n);
        listed.state = SERIES_SETTLED;
    } else if listed.state != SERIES_SETTLED && now >= listed.expiry.saturating_add(FALLBACK_AFTER)
    {
        listed.state = SERIES_FALLBACK;
    } else {
        return Err(Error::FixingIncomplete.into());
    }
    Ok(())
}

/// The seed of the crank that samples series `id` in `slot`, before
/// `ScheduleSample` puts its nonce in the last 8 bytes
/// (`crank::nonce_seed`).
pub fn crank_seed(slot: u8, id: u32) -> [u8; 32] {
    let mut seed = [0u8; 32];
    seed[..13].copy_from_slice(b"buffer-sample");
    seed[13] = slot;
    seed[14..18].copy_from_slice(&id.to_le_bytes());
    seed
}

/// 26 `ScheduleSample` (rollup; keeper): `[keeper (s), config, checkpoint
/// (w), series (w), board, crank (w), magic_vault (w), magic_program,
/// hydra_program]`, data `slot u8, nonce [8]` (random, not all zeros).
///
/// From a minute before the fixing window opens until expiry: creates a
/// Hydra crank, sponsored by the checkpoint account, that sends `Sample`
/// for the slot every `SAMPLE_INTERVAL_SLOTS` (5 s of 50 ms slots),
/// `SAMPLE_RUNS` times, the first one interval after it is made. Nobody
/// cancels it: it stops after its runs. One crank a listing: the series
/// keeps the nonce at the end of its seed, so its address cannot be known
/// before this transaction runs (at a fixed seed anyone could block it for
/// good by funding it on Solana first). An address that holds lamports is
/// refused (`AddressTaken`): send again with a fresh nonce. In local mode
/// the checks run and the nonce is kept; no crank is made.
pub fn schedule_sample(
    program_id: &Address,
    accounts: &[AccountView],
    data: &mut Reader,
) -> ProgramResult {
    let [keeper, config, checkpoint, series, board, crank_view, magic_vault, magic_program, hydra_program, ..] =
        accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let slot = data.u8()?;
    let nonce = read_nonce(data)?;
    let state = keeper_config(keeper, config, program_id)?;
    let ckpt = load_checkpoint_mut(checkpoint, program_id)?;
    let table = load_series(series, program_id)?;
    load_board(board, &ckpt.board_nonce, program_id)?;
    let listed = table
        .series
        .get_mut(slot as usize)
        .ok_or(Error::InvalidInstruction)?;
    if !matches!(listed.state, SERIES_OPEN | SERIES_SAMPLING) {
        return Err(Error::SeriesClosed.into());
    }
    let now = now()?;
    if now < listed.expiry - FIXING_WINDOW - SCHEDULE_LEAD || now >= listed.expiry {
        return Err(Error::OutsideWindow.into());
    }
    if listed.crank_nonce != [0; 8] {
        return Err(KitError::AlreadyInitialized.into());
    }
    listed.crank_nonce = nonce;
    if !state.rollup() {
        return Ok(());
    }
    // Exactly what Hydra will send: `Sample` over the table, the checkpoint
    // account and the board, in its quiet form. No signer, and neither the
    // crank nor the cranker.
    let metas = [
        crank::SchedMeta::writable(series.address().to_bytes()),
        crank::SchedMeta::readonly(checkpoint.address().to_bytes()),
        crank::SchedMeta::writable(board.address().to_bytes()),
    ];
    let bump = [ckpt.bump];
    let sponsor = seeds!(CHECKPOINT_SEED, &bump);
    // The first run one interval from now (the kit checks the crank's
    // address, the vault, and the Magic and Hydra programs). Its authority
    // is the checkpoint account: a wallet cannot take a cancelled crank's
    // refund in the rollup, so only the program could cancel it.
    crank::schedule_runs(
        checkpoint,
        crank_view,
        magic_vault,
        magic_program,
        hydra_program,
        crank::nonce_seed(crank_seed(slot, listed.id), &nonce),
        checkpoint.address().to_bytes(),
        SAMPLE_INTERVAL_SLOTS,
        SAMPLE_RUNS,
        crank::ScheduledIx {
            program_id: program_id.to_bytes(),
            metas: &metas,
            data: &[opcode::SAMPLE, slot, SAMPLE_QUIET],
        },
        &[Signer::from(&sponsor)],
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_fixing_lost_with_the_board_is_made_again() {
        let mut series = Series {
            id: 1,
            asset: 0,
            state: SERIES_OPEN,
            max_cap_bps: 0,
            expiry: 0,
            buy_until: 0,
            open_notional: 0,
            max_notional: 0,
            positions: 0,
            _pad: [0; 4],
            crank_nonce: [0; 8],
            _reserved: [0; 8],
        };
        let mut quote = Quote::EMPTY;
        assert!(unfixed(&series, &quote));
        series.state = SERIES_SAMPLING;
        assert!(unfixed(&series, &quote));
        series.state = SERIES_SETTLED;
        assert!(
            unfixed(&series, &quote),
            "settled, but the board has no fixing"
        );
        quote.settle_price = 5;
        assert!(!unfixed(&series, &quote));
        for state in [SERIES_FREE, SERIES_FALLBACK] {
            series.state = state;
            assert!(!unfixed(&series, &Quote::EMPTY));
        }
    }

    #[test]
    fn a_board_entry_of_another_listing_is_emptied_before_use() {
        let mut quote = Quote {
            cap_bps: [1, 2, 3],
            fix_n: 20,
            quote_time: 5,
            fix_sum: 99,
            last_sample: 7,
            settle_price: 4,
            ..Quote::empty(2)
        };
        let kept = quote;
        assert_eq!(*quote.of(2), kept, "its own listing: untouched");
        assert_eq!(*quote.of(1), Quote::empty(1));
        assert_eq!(quote, Quote::empty(1));
        assert_eq!(Quote::EMPTY, Quote::empty(0));
    }

    #[test]
    fn crank_seeds_differ_per_slot_and_listing() {
        let seed = crank_seed(3, 0x0102_0304);
        assert_eq!(&seed[..13], b"buffer-sample");
        assert_eq!(seed[13..18], [3, 4, 3, 2, 1]);
        assert_eq!(seed[18..], [0; 14]);
        assert_ne!(crank_seed(3, 1), crank_seed(4, 1));
        assert_ne!(crank_seed(3, 1), crank_seed(3, 2));
        assert_eq!((SAMPLE_INTERVAL_SLOTS, SAMPLE_RUNS), (100, 744));
    }
}
