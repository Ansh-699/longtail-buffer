//! What the keeper does next, as pure functions of what is on chain. The
//! loop in `main` reads the accounts, asks [`plan`] and sends each action
//! as its own transaction; nothing here talks to a network.
//!
//! * **Listing.** Once a day, five minutes after 16:00 UTC, one series per
//!   product expiring at 16:00 UTC a term later, open to buy for a day. A
//!   series the quoter could not quote, or that the pool has no room for,
//!   is not listed.
//! * **The fixing.** The keeper samples every series inside its fixing
//!   window itself, one `Sample` each `SAMPLE_SPACING` ([`samples`], from
//!   its own loop, which [`sample_wake`] paces), and finalises at expiry.
//!   It never schedules the on-chain sample crank: that one counts its runs
//!   for 25 to 50 ms slots and would spend them in about 12 minutes on a
//!   rollup with 10 ms slots.
//! * **Settlement.** Every position of a settled or fallen-back series.
//! * **Checkpoints.** Every `CHECKPOINT_EVERY_S` while accounts changed,
//!   `CHECKPOINT_SOONEST_S` after the last at the soonest when someone is
//!   waiting for a payout the last checkpoint does not cover, and to the
//!   end when one was left open. None is begun that the fee payer could not
//!   pay to its end ([`payer_short`]).
//! * **Payouts.** `PayWithdrawal` for anyone mainnet still owes: the
//!   post-commit action is not atomic with its commit and may be dropped.
//!   Each try for an owner waits longer than the last ([`Backoff`]).
//! * **The fee payer.** The checkpoint account pays every commit out of its
//!   rollup balance, and a payer down to its rent cannot commit at all
//!   (`InsufficientFundsForRent`, seen with rollup-kit's counter on a local
//!   rollup). [`top_up`]
//!   decides when the keeper sends it lamports from mainnet.

use std::collections::HashMap;

use buffer::{custody::payable, state::*};
use feed_kit::solana::Pubkey;

use crate::risk::Product;

pub const DAY: i64 = 86_400;
/// Series expire at 16:00 UTC.
pub const EXPIRY_SECOND_OF_DAY: i64 = 16 * 3_600;
/// Listing starts this long after the hour.
pub const LIST_AFTER: i64 = 300;
/// A series is open to buy for this long.
pub const BUY_WINDOW: i64 = DAY;
/// The sampling loop wakes at least this often while a series is inside
/// its fixing window.
pub const SAMPLE_WAKE_MOST: i64 = 5;
/// It looks again this soon after a sample it sent, to see that it landed:
/// one refused (a clock a second ahead of the rollup's makes it too soon)
/// is sent again then, not a whole wake later.
pub const SAMPLE_RECHECK: i64 = 2;
/// It wakes this often while no window is open or about to.
pub const SAMPLE_IDLE: i64 = 30;
/// What the fee payer is charged for each account it commits.
pub const COMMIT_LAMPORTS: u64 = 1_000_000;
/// Accounts `FinishCheckpoint` commits beside the users': the series table,
/// the pool and the checkpoint account.
pub const FINISH_COMMITS: u64 = 3;

/// What the operator sets (`service::run` reads the environment); the
/// defaults are the values the service ran with before they were settings.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Limits {
    /// `CHECKPOINT_EVERY_S`: a checkpoint at least this often while
    /// accounts changed.
    pub checkpoint_every: i64,
    /// `CHECKPOINT_SOONEST_S`: a checkpoint brought forward for a waiting
    /// payout comes no sooner than this after the last one finished. Users
    /// decide when a payout waits (a second withdrawal request in a
    /// checkpoint period, free without a withdrawal fee), and each
    /// checkpoint has the fee payer commit the series table, the pool, the
    /// checkpoint account and every changed account: so this bounds what
    /// they can make it spend.
    pub checkpoint_soonest: i64,
    /// `PAYER_MIN_LAMPORTS`: what the checkpoint account keeps in the
    /// rollup beyond the cost of the next checkpoint.
    pub payer_min: u64,
    /// `PAYER_TOPUP_LAMPORTS`: what one top-up sends.
    pub payer_top_up: u64,
    /// `KEEPER_RESERVE_LAMPORTS`: what the keeper keeps on mainnet for its
    /// own fees when it tops the checkpoint account up.
    pub keeper_reserve: u64,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            checkpoint_every: 3_600,
            checkpoint_soonest: 300,
            payer_min: 50_000_000,
            payer_top_up: 250_000_000,
            keeper_reserve: 100_000_000,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum Action {
    List {
        slot: u8,
        asset: u8,
        expiry: i64,
        buy_until: i64,
        max_cap_bps: u16,
        max_notional: u64,
    },
    Sample {
        slot: u8,
    },
    Finalize {
        slot: u8,
    },
    Settle {
        owner: Pubkey,
        index: u8,
    },
    BeginCheckpoint,
    CheckpointUser {
        owner: Pubkey,
    },
    FinishCheckpoint,
    /// Mainnet.
    Pay {
        owner: Pubkey,
    },
}

/// One wallet's accounts: the rollup's user account, mainnet's receipt and
/// ticket, and mainnet's copy of the user account (its last commit).
#[derive(Clone, Copy)]
pub struct UserState {
    pub user: User,
    pub receipt: Receipt,
    pub ticket: Ticket,
    pub committed: Option<User>,
    /// The owner's USDC token account, the only one `PayWithdrawal` pays
    /// to, can take a payout: it exists and is not frozen.
    pub receivable: bool,
}

/// Whether the bytes of a USDC token account (SPL Token, 165 bytes, its
/// state at byte 108) can take a transfer: initialised and not frozen.
pub fn receivable(token_account: Option<&[u8]>) -> bool {
    token_account.is_some_and(|data| data.len() >= 165 && data[108] == 1)
}

/// The 16:00 UTC at or before `now`.
pub fn last_expiry_hour(now: i64) -> i64 {
    (now - EXPIRY_SECOND_OF_DAY).div_euclid(DAY) * DAY + EXPIRY_SECOND_OF_DAY
}

/// A free slot, or one whose series nobody holds and that is finalised or
/// past its buying window: what `ListSeries` accepts.
pub fn free_slot(table: &SeriesTable, now: i64, taken: &[u8]) -> Option<u8> {
    let usable = |series: &Series| {
        series.state == SERIES_FREE
            || (series.positions == 0
                && (matches!(series.state, SERIES_SETTLED | SERIES_FALLBACK)
                    || now >= series.buy_until))
    };
    // Empty slots first, so a finished series stays readable while it can.
    let free = |want_empty: bool| {
        table.series.iter().enumerate().position(|(slot, series)| {
            !taken.contains(&(slot as u8))
                && usable(series)
                && (series.state == SERIES_FREE) == want_empty
        })
    };
    free(true).or_else(|| free(false)).map(|slot| slot as u8)
}

/// Notional open on `asset` across every series.
pub fn open_on_asset(table: &SeriesTable, asset: u8) -> u64 {
    table
        .series
        .iter()
        .filter(|series| series.state != SERIES_FREE && series.asset == asset)
        .map(|series| series.open_notional)
        .sum()
}

/// The series to list now. `caps(product, seconds_left, max_cap_bps)` is
/// the quoter's answer for a series that would be listed (all zero: it
/// cannot be quoted, so it is not listed); `nav` is the pool's net asset
/// value in atoms.
pub fn listings(
    now: i64,
    config: &Config,
    table: &SeriesTable,
    products: &[Product],
    nav: u64,
    caps: impl Fn(&Product, i64, u16) -> [u16; 3],
) -> Vec<Action> {
    let hour = last_expiry_hour(now);
    if now < hour + LIST_AFTER {
        return vec![];
    }
    let mut actions = vec![];
    let mut taken = vec![];
    for product in products {
        let expiry = hour + i64::from(product.term_days) * DAY;
        let limits = &config.assets[product.asset as usize];
        let listed = table.series.iter().any(|series| {
            series.state != SERIES_FREE && series.asset == product.asset && series.expiry == expiry
        });
        if limits.enabled == 0 || listed {
            continue;
        }
        let buy_until = (hour + BUY_WINDOW).min(expiry - FIXING_WINDOW);
        if buy_until <= now {
            continue;
        }
        // A series nobody could buy is not listed.
        if caps(product, expiry - now, limits.max_cap_bps) == [0; 3] {
            continue;
        }
        let open = open_on_asset(table, product.asset);
        let Some(max_notional) = product.series_room(nav, open, limits.max_series_notional) else {
            continue;
        };
        let Some(slot) = free_slot(table, now, &taken) else {
            break;
        };
        taken.push(slot);
        actions.push(Action::List {
            slot,
            asset: product.asset,
            expiry,
            buy_until,
            max_cap_bps: limits.max_cap_bps,
            max_notional,
        });
    }
    actions
}

/// The board's entry for a series, if it belongs to that listing.
fn quote_of<'a>(board: &'a Board, slot: usize, series: &Series) -> Option<&'a Quote> {
    let quote = &board.quotes[slot];
    (quote.series_id == series.id).then_some(quote)
}

/// Whether a series has a fixing positions can settle at.
fn fixed(board: &Board, slot: usize, series: &Series) -> bool {
    series.state == SERIES_SETTLED
        && quote_of(board, slot, series).is_some_and(|quote| quote.settle_price != 0)
}

/// One series' fixing as the program's `Sample` and `Finalize` see it.
struct Fixing {
    /// The fixing window opens here.
    opens: i64,
    /// Samples taken, and when the last one was.
    taken: u32,
    last: i64,
    /// `Sample` is accepted for what concerns the clock and the series:
    /// inside the window; after expiry only while the fixing is short; and
    /// for a series never fixed, not once it may fall back.
    sampling: bool,
    /// The previous sample is far enough back (or there is none).
    due: bool,
    /// The asset's board price is fresh enough to sample.
    price_fresh: bool,
}

/// `None` for a series whose fixing is made, fell back or was never
/// listed: nothing is left to do for it.
fn fixing(now: i64, slot: usize, series: &Series, board: &Board) -> Option<Fixing> {
    // Open, sampling, or settled by a table whose board lost the fixing
    // (a rollup restart): all three still need their samples.
    let unfixed = matches!(series.state, SERIES_OPEN | SERIES_SAMPLING)
        || (series.state == SERIES_SETTLED && !fixed(board, slot, series));
    if !unfixed {
        return None;
    }
    let opens = series.expiry - FIXING_WINDOW;
    let (taken, last) =
        quote_of(board, slot, series).map_or((0, 0), |quote| (quote.fix_n, quote.last_sample));
    let late =
        series.state != SERIES_SETTLED && now >= series.expiry.saturating_add(FALLBACK_AFTER);
    Some(Fixing {
        opens,
        taken,
        last,
        sampling: now >= opens && (now < series.expiry || taken < MIN_SAMPLES) && !late,
        due: taken == 0 || now - last >= SAMPLE_SPACING,
        price_fresh: board
            .assets
            .get(series.asset as usize)
            .is_some_and(|asset| asset.slot.is_fresh(now, MAX_PRICE_AGE)),
    })
}

/// The samples to send now: one for every series inside its fixing window
/// (or short of its samples after it) whose last sample is at least
/// `SAMPLE_SPACING` old. Each is one the program accepts as the keeper sees
/// the chain: `Sample`'s refusals (`SeriesClosed`, `OutsideWindow`,
/// `StalePrice`, `SampleTooSoon`) are all checked here first.
pub fn samples(now: i64, table: &SeriesTable, board: &Board) -> Vec<Action> {
    let mut actions = vec![];
    for (slot, series) in table.series.iter().enumerate() {
        let Some(fixing) = fixing(now, slot, series, board) else {
            continue;
        };
        if fixing.sampling && fixing.due && fixing.price_fresh {
            actions.push(Action::Sample { slot: slot as u8 });
        }
    }
    actions
}

/// Seconds the sampling loop sleeps before it looks again: never more than
/// [`SAMPLE_WAKE_MOST`] while a series is being sampled, on the second its
/// next sample is due when that is sooner, and on the second a window
/// opens. `board` is `None` while there is none: nothing can be sampled.
pub fn sample_wake(now: i64, table: &SeriesTable, board: Option<&Board>) -> i64 {
    let Some(board) = board else {
        return SAMPLE_WAKE_MOST;
    };
    let mut wake = SAMPLE_IDLE;
    for (slot, series) in table.series.iter().enumerate() {
        let Some(fixing) = fixing(now, slot, series, board) else {
            continue;
        };
        let wait = if !fixing.sampling {
            // Not yet open; one past sampling waits for `Finalize`.
            if now >= fixing.opens {
                continue;
            }
            fixing.opens - now
        } else if !fixing.due {
            (fixing.last + SAMPLE_SPACING - now).min(SAMPLE_WAKE_MOST)
        } else if fixing.price_fresh {
            // One was just sent.
            SAMPLE_RECHECK
        } else {
            // Waiting for the reporter.
            SAMPLE_WAKE_MOST
        };
        wake = wake.min(wait.max(1));
    }
    wake
}

/// Series to finalise: at expiry with enough samples, and a series never
/// fixed that is still short a day later (it falls back).
pub fn finalizations(now: i64, table: &SeriesTable, board: &Board) -> Vec<Action> {
    let mut actions = vec![];
    for (slot, series) in table.series.iter().enumerate() {
        let Some(fixing) = fixing(now, slot, series, board) else {
            continue;
        };
        if now < series.expiry {
            continue;
        }
        let fall_back = series.state != SERIES_SETTLED && now >= series.expiry + FALLBACK_AFTER;
        if fixing.taken >= MIN_SAMPLES || fall_back {
            actions.push(Action::Finalize { slot: slot as u8 });
        }
    }
    actions
}

/// Every position that can be paid now.
pub fn settlements(table: &SeriesTable, board: &Board, users: &[UserState]) -> Vec<Action> {
    let mut actions = vec![];
    for state in users {
        for (index, position) in state.user.positions.iter().enumerate() {
            if position.state == POSITION_EMPTY {
                continue;
            }
            let slot = position.slot as usize;
            let series = &table.series[slot];
            if series.id != position.series_id {
                continue;
            }
            if series.state == SERIES_FALLBACK || fixed(board, slot, series) {
                actions.push(Action::Settle {
                    owner: state.user.owner,
                    index: index as u8,
                });
            }
        }
    }
    actions
}

/// Whether mainnet owes `state` more than its committed record lets it pay:
/// a payout that waits for the next checkpoint. Requests after the first of
/// a checkpoint period (`USER_TICKET_AHEAD`) always do: they raised only the
/// rollup's ticket, which `state.ticket` is, and mainnet pays from its own.
pub fn waits_for_checkpoint(state: &UserState) -> bool {
    let unpaid = state
        .ticket
        .requested_total
        .saturating_sub(state.receipt.paid_total);
    let payable_now = state
        .committed
        .as_ref()
        .map_or(0, |record| payable(record, &state.ticket, &state.receipt));
    (unpaid > payable_now || state.user.flags & USER_TICKET_AHEAD != 0)
        && state.user.flags & USER_DIRTY != 0
}

/// Lamports the fee payer is short of what beginning a checkpoint of
/// `dirty_users` accounts asks for: one commit each, [`FINISH_COMMITS`] at
/// the finish, and `min` left over. Zero when it holds enough.
///
/// `BeginCheckpoint` stops every buy, exit and withdrawal until
/// `FinishCheckpoint` (`mark_user_dirty`, `request_withdrawal`), and the
/// finish commits: a checkpoint begun by a payer that cannot pay for its
/// commits stays open, and the product stays frozen until someone funds it.
/// Not begun, trading goes on and only payouts beyond the last checkpoint
/// wait.
pub fn payer_short(payer: u64, dirty_users: u64, min: u64) -> u64 {
    dirty_users
        .saturating_add(FINISH_COMMITS)
        .saturating_mul(COMMIT_LAMPORTS)
        .saturating_add(min)
        .saturating_sub(payer)
}

/// When checkpoints run, for `/status`. All of it follows from the
/// checkpoint account's `finished_at`: nothing is counted or remembered by
/// the service, so a restart changes nothing.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Schedule {
    pub finished_at: i64,
    /// The next routine checkpoint, if accounts changed by then.
    pub next_routine_at: i64,
    /// The soonest one brought forward for a waiting payout can start.
    pub next_earliest_at: i64,
    /// Someone waits for a payout the last checkpoint does not cover.
    pub waiting: bool,
}

pub fn schedule(ckpt: &Checkpoint, users: &[UserState], limits: &Limits) -> Schedule {
    Schedule {
        finished_at: ckpt.finished_at,
        next_routine_at: ckpt.finished_at.saturating_add(limits.checkpoint_every),
        next_earliest_at: ckpt.finished_at.saturating_add(limits.checkpoint_soonest),
        waiting: users.iter().any(waits_for_checkpoint),
    }
}

/// The checkpoint to run now, start to finish, if any. `payer` is the
/// checkpoint account's balance in the rollup (0 when it could not be
/// read): a new checkpoint is begun only when it covers it
/// ([`payer_short`]). One already open is brought to its end whatever the
/// payer holds: it froze the product when it began, and only its finish
/// ends that.
pub fn checkpoint(
    now: i64,
    ckpt: &Checkpoint,
    users: &[UserState],
    limits: &Limits,
    payer: u64,
) -> Vec<Action> {
    let dirty: Vec<Action> = users
        .iter()
        .filter(|state| state.user.flags & USER_DIRTY != 0)
        .map(|state| Action::CheckpointUser {
            owner: state.user.owner,
        })
        .collect();
    let mut actions = vec![];
    if ckpt.in_progress == 0 {
        let plan = schedule(ckpt, users, limits);
        let due = now >= plan.next_routine_at;
        let waiting = plan.waiting && now >= plan.next_earliest_at;
        if ckpt.dirty_users == 0 || !(due || waiting) {
            return actions;
        }
        if payer_short(payer, ckpt.dirty_users, limits.payer_min) != 0 {
            return actions;
        }
        actions.push(Action::BeginCheckpoint);
    }
    // One left open (a restart mid-way) is brought to its end. `Finish` is
    // refused until every flagged account is written, so if the keeper does
    // not know them all it stops short of it and looks again.
    let known = dirty.len() as u64;
    let flagged = if ckpt.in_progress == 0 {
        ckpt.dirty_users
    } else {
        ckpt.dirty_remaining
    };
    actions.extend(dirty);
    if known >= flagged {
        actions.push(Action::FinishCheckpoint);
    }
    actions
}

/// What to do about the fee payer's rollup balance.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TopUp {
    /// At or above the floor.
    Enough,
    /// Send this many lamports from the keeper on mainnet.
    Send(u64),
    /// Low, and the keeper cannot pay for it and keep its reserve: a person
    /// must fund the keeper.
    KeeperShort { needs: u64, has: u64 },
}

/// The top-up for a payer holding `payer` lamports in the rollup, from a
/// keeper holding `keeper` on mainnet: `amount`, or whatever brings the
/// payer back to `floor` if that is more. The keeper keeps `reserve`.
pub fn top_up(payer: u64, keeper: u64, floor: u64, amount: u64, reserve: u64) -> TopUp {
    if payer >= floor {
        return TopUp::Enough;
    }
    let send = amount.max(floor - payer);
    let needs = send.saturating_add(reserve);
    if keeper < needs {
        return TopUp::KeeperShort { needs, has: keeper };
    }
    TopUp::Send(send)
}

/// A transaction the keeper pays a mainnet fee for.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Paid {
    /// `PayWithdrawal` to an owner.
    Pay,
    /// A top-up of the fee payer.
    TopUp,
}

/// Spaces the tries of each mainnet action for each account: the second no
/// sooner than 15 s after the first, then 30 s, doubling to 15 minutes. A
/// try is anything sent or refused; the count starts again once the action
/// is no longer wanted (the payout landed, the payer is funded). Without it
/// a payout mainnet keeps owing was sent again every pass, a fee each time
/// it landed and failed.
#[derive(Debug, Default)]
pub struct Backoff {
    /// Tries so far, and the second the next may go.
    tries: HashMap<(Paid, Pubkey), (u32, i64)>,
}

impl Backoff {
    pub const FIRST: i64 = 15;
    pub const LONGEST: i64 = 900;

    /// Whether `action` for `account` may be tried at `now`.
    pub fn ready(&self, action: Paid, account: &Pubkey, now: i64) -> bool {
        self.tries
            .get(&(action, *account))
            .is_none_or(|(_, next)| now >= *next)
    }

    /// Counts a try at `now`; answers the seconds until the next may go.
    pub fn tried(&mut self, action: Paid, account: &Pubkey, now: i64) -> i64 {
        let entry = self.tries.entry((action, *account)).or_insert((0, 0));
        let wait = Self::FIRST
            .saturating_mul(1i64 << entry.0.min(16))
            .min(Self::LONGEST);
        *entry = (entry.0.saturating_add(1), now.saturating_add(wait));
        wait
    }

    /// Forgets the tries of `action` for every account not in `wanted`:
    /// what is no longer planned went through.
    pub fn keep(&mut self, action: Paid, wanted: &[Pubkey]) {
        self.tries
            .retain(|(kind, account), _| *kind != action || wanted.contains(account));
    }
}

/// Payouts mainnet can make now. `committed_checkpoint` is mainnet's copy
/// of the checkpoint account. Nothing while withdrawals are paused, and
/// nothing to an owner whose token account cannot take it: such a payout
/// can never land, and one sent anyway lands as a failed transaction whose
/// fee the keeper pays, every pass (the round-4 review). The owner gets it
/// on the pass after they open their token account again.
pub fn payouts(
    config: &Config,
    committed_checkpoint: &Checkpoint,
    users: &[UserState],
) -> Vec<Action> {
    if config.pause & PAUSE_WITHDRAWALS != 0 {
        return vec![];
    }
    users
        .iter()
        .filter(|state| {
            state.receivable
                && state.committed.as_ref().is_some_and(|record| {
                    record.ckpt_id <= committed_checkpoint.complete_id
                        && payable(record, &state.ticket, &state.receipt) > 0
                })
        })
        .map(|state| Action::Pay {
            owner: state.user.owner,
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::risk::PRODUCTS;

    const USDC: u64 = 1_000_000;
    /// 2026-12-09 16:00:00 UTC.
    const HOUR: i64 = 1_796_832_000;

    fn zeroed<T: rollup_kit::account::Layout>() -> T {
        // SAFETY: layouts are plain integers and byte arrays.
        unsafe { core::mem::zeroed() }
    }

    fn config() -> Config {
        let mut config = zeroed::<Config>();
        for asset in &mut config.assets[..2] {
            *asset = AssetConfig {
                enabled: 1,
                settle_source: 0,
                max_cap_bps: 3_000,
                _pad: [0; 4],
                max_series_notional: 1_000_000 * USDC,
            };
        }
        config
    }

    fn series(id: u32, asset: u8, state: u8, expiry: i64) -> Series {
        Series {
            id,
            asset,
            state,
            max_cap_bps: 3_000,
            expiry,
            buy_until: expiry - 29 * DAY,
            open_notional: 0,
            max_notional: 1_000 * USDC,
            positions: 0,
            _pad: [0; 4],
            crank_nonce: [0; 8],
            _reserved: [0; 8],
        }
    }

    fn quotable(_: &Product, _: i64, _: u16) -> [u16; 3] {
        [0, 1_100, 0]
    }

    const NAV: u64 = 100_000 * USDC;

    #[test]
    fn the_fee_payer_is_topped_up_before_it_runs_down_to_its_rent() {
        let sol = 1_000_000_000;
        let Limits {
            payer_min: min,
            payer_top_up: amount,
            keeper_reserve: reserve,
            ..
        } = Limits::default();
        assert_eq!((min, amount, reserve), (sol / 20, sol / 4, sol / 10));
        // Fresh from InitSingletons it holds only what it was created with.
        let fresh = 867_200;
        assert_eq!(
            top_up(fresh, 2 * sol, min, amount, reserve),
            TopUp::Send(amount)
        );
        // At or above the floor nothing is sent.
        assert_eq!(top_up(min, 2 * sol, min, amount, reserve), TopUp::Enough);
        assert_eq!(top_up(u64::MAX, 0, min, amount, reserve), TopUp::Enough);
        // A small configured amount still brings the payer back to the floor.
        assert_eq!(top_up(10, 2 * sol, 1_000, 5, reserve), TopUp::Send(990));
        // The keeper keeps its reserve: short by one lamport, nothing is sent.
        let needs = amount + reserve;
        assert_eq!(top_up(0, needs, min, amount, reserve), TopUp::Send(amount));
        assert_eq!(
            top_up(0, needs - 1, min, amount, reserve),
            TopUp::KeeperShort {
                needs,
                has: needs - 1
            }
        );
        assert!(matches!(
            top_up(0, u64::MAX, u64::MAX, u64::MAX, 0),
            TopUp::Send(u64::MAX)
        ));
        assert!(matches!(
            top_up(0, 0, u64::MAX, u64::MAX, reserve),
            TopUp::KeeperShort { .. }
        ));
    }

    /// The hosted keeper holds 0.065 SOL: under the 0.1 SOL it kept back
    /// before the reserve was a setting, so it could never top up.
    #[test]
    fn the_keeper_reserve_is_the_operators_setting() {
        let (keeper, min, amount) = (65_000_000, 20_000_000, 50_000_000);
        assert_eq!(
            top_up(0, keeper, min, amount, Limits::default().keeper_reserve),
            TopUp::KeeperShort {
                needs: 150_000_000,
                has: keeper
            }
        );
        assert_eq!(
            top_up(0, keeper, min, amount, 10_000_000),
            TopUp::Send(amount)
        );
        // The reserve is kept to the lamport.
        assert_eq!(
            top_up(0, keeper, min, amount, 15_000_000),
            TopUp::Send(amount)
        );
        assert_eq!(
            top_up(0, keeper, min, amount, 15_000_001),
            TopUp::KeeperShort {
                needs: 65_000_001,
                has: keeper
            }
        );
        // The floor is what the next checkpoint costs on top of the least
        // the payer keeps: a payer between the two is topped up to it.
        let floor = min + payer_short(0, 40, 0);
        assert_eq!(floor, 63_000_000);
        assert_eq!(top_up(min, sol(), floor, 5, 0), TopUp::Send(43_000_000));
    }

    fn sol() -> u64 {
        1_000_000_000
    }

    #[test]
    fn the_expiry_hour_is_sixteen_utc() {
        assert_eq!(HOUR % DAY, EXPIRY_SECOND_OF_DAY);
        assert_eq!(last_expiry_hour(HOUR), HOUR);
        assert_eq!(last_expiry_hour(HOUR - 1), HOUR - DAY);
        assert_eq!(last_expiry_hour(HOUR + DAY - 1), HOUR);
        assert_eq!(last_expiry_hour(0), EXPIRY_SECOND_OF_DAY - DAY);
    }

    #[test]
    fn one_series_per_product_is_listed_after_the_hour() {
        let table = zeroed::<SeriesTable>();
        // Not before 16:05.
        assert_eq!(
            listings(HOUR + 299, &config(), &table, &PRODUCTS, NAV, quotable),
            vec![]
        );
        let actions = listings(HOUR + 300, &config(), &table, &PRODUCTS, NAV, quotable);
        let expiry = HOUR + 30 * DAY;
        assert_eq!(
            actions,
            vec![
                Action::List {
                    slot: 0,
                    asset: 0,
                    expiry,
                    buy_until: HOUR + DAY,
                    max_cap_bps: 3_000,
                    max_notional: PRODUCTS[0].series_room(NAV, 0, u64::MAX).unwrap(),
                },
                Action::List {
                    slot: 1,
                    asset: 1,
                    expiry,
                    buy_until: HOUR + DAY,
                    max_cap_bps: 3_000,
                    max_notional: PRODUCTS[1].series_room(NAV, 0, u64::MAX).unwrap(),
                },
            ]
        );
        // The program would accept each: buying ends before the fixing
        // window and after now.
        for action in &actions {
            let Action::List {
                expiry, buy_until, ..
            } = action
            else {
                unreachable!()
            };
            assert!(*buy_until > HOUR + 300 && *buy_until <= expiry - FIXING_WINDOW);
        }
        // Still the same series late in the day, and none once listed.
        let late = listings(HOUR + DAY - 1, &config(), &table, &PRODUCTS, NAV, quotable);
        assert_eq!(late.len(), 2);
        let mut listed = table;
        listed.series[0] = series(1, 0, SERIES_OPEN, expiry);
        listed.series[1] = series(2, 1, SERIES_OPEN, expiry);
        assert_eq!(
            listings(HOUR + 300, &config(), &listed, &PRODUCTS, NAV, quotable),
            vec![]
        );
        // The next day lists the next expiry, in the next free slots.
        let next = listings(
            HOUR + DAY + 300,
            &config(),
            &listed,
            &PRODUCTS,
            NAV,
            quotable,
        );
        assert!(matches!(
            next[0],
            Action::List { slot: 2, asset: 0, expiry: e, .. } if e == expiry + DAY
        ));
        assert!(matches!(
            next[1],
            Action::List {
                slot: 3,
                asset: 1,
                ..
            }
        ));
    }

    #[test]
    fn a_series_that_cannot_be_quoted_or_backed_is_not_listed() {
        let table = zeroed::<SeriesTable>();
        let now = HOUR + 300;
        // The quoter has no cap for SOL today: only bitcoin lists.
        let only_btc = |product: &Product, _: i64, _: u16| {
            if product.asset == 1 {
                [900, 0, 0]
            } else {
                [0; 3]
            }
        };
        let actions = listings(now, &config(), &table, &PRODUCTS, NAV, only_btc);
        assert!(matches!(
            actions[..],
            [Action::List {
                asset: 1,
                slot: 0,
                ..
            }]
        ));
        // The quoter is asked about the series as it would be listed.
        let asked = std::cell::RefCell::new(vec![]);
        listings(now, &config(), &table, &PRODUCTS, NAV, |p, left, cap| {
            asked.borrow_mut().push((p.asset, left, cap));
            [0; 3]
        });
        assert_eq!(
            *asked.borrow(),
            [(0, 30 * DAY - 300, 3_000), (1, 30 * DAY - 300, 3_000)]
        );
        // A pool too small to back a series, or an asset the admin disabled.
        assert_eq!(
            listings(now, &config(), &table, &PRODUCTS, 1_000 * USDC, quotable),
            vec![]
        );
        let mut disabled = config();
        disabled.assets[0].enabled = 0;
        let actions = listings(now, &disabled, &table, &PRODUCTS, NAV, quotable);
        assert!(matches!(actions[..], [Action::List { asset: 1, .. }]));
        // The asset's book is full: SOL's limit is 31,250 at this size.
        let mut full = table;
        full.series[5] = series(9, 0, SERIES_OPEN, HOUR + 12 * DAY);
        full.series[5].open_notional = 31_200 * USDC;
        full.series[5].positions = 3;
        let actions = listings(now, &config(), &full, &PRODUCTS, NAV, quotable);
        assert!(matches!(actions[..], [Action::List { asset: 1, .. }]));
        assert_eq!(open_on_asset(&full, 0), 31_200 * USDC);
        // The admin's limit on chain caps the series.
        let mut capped = config();
        capped.assets[0].max_series_notional = 250 * USDC;
        let actions = listings(now, &capped, &table, &PRODUCTS, NAV, quotable);
        assert!(matches!(
            actions[0],
            Action::List { asset: 0, max_notional, .. } if max_notional == 250 * USDC
        ));
    }

    #[test]
    fn slots_are_reused_only_when_the_program_allows_it() {
        let mut table = zeroed::<SeriesTable>();
        let now = HOUR;
        for (slot, entry) in table.series.iter_mut().enumerate() {
            *entry = series(slot as u32 + 1, 0, SERIES_OPEN, now + 10 * DAY);
            entry.buy_until = now + DAY;
        }
        assert_eq!(free_slot(&table, now, &[]), None);
        // Held: never. Settled or fallen back with nobody in it: yes.
        table.series[7].state = SERIES_SETTLED;
        table.series[7].positions = 1;
        assert_eq!(free_slot(&table, now, &[]), None);
        table.series[7].positions = 0;
        assert_eq!(free_slot(&table, now, &[]), Some(7));
        table.series[4].state = SERIES_FALLBACK;
        assert_eq!(free_slot(&table, now, &[]), Some(4));
        assert_eq!(free_slot(&table, now, &[4]), Some(7));
        // Open with nobody in it, once buying is over.
        table.series[2].buy_until = now;
        assert_eq!(free_slot(&table, now, &[]), Some(2));
        // An empty slot goes first.
        table.series[100] = zeroed::<SeriesTable>().series[0];
        assert_eq!(free_slot(&table, now, &[]), Some(100));
    }

    /// A board with a fresh SOL price at `now` and `fix_n` samples of
    /// series 1 in slot 0, the last at `last_sample`.
    fn board(now: i64, fix_n: u32, last_sample: i64) -> Board {
        let mut board = zeroed::<Board>();
        board.assets[0].slot.value = 150_000_000;
        board.assets[0].slot.publish_time = now;
        board.quotes[0] = Quote {
            fix_n,
            last_sample,
            ..Quote::empty(1)
        };
        board
    }

    fn one_series(state: u8, expiry: i64) -> SeriesTable {
        let mut table = zeroed::<SeriesTable>();
        table.series[0] = series(1, 0, state, expiry);
        table
    }

    /// The on-chain sample crank counts its runs for 25 to 50 ms slots and
    /// would spend them in about 12 minutes of a rollup's 10 ms slots: the
    /// keeper never schedules one, whatever the series and whenever it looks.
    #[test]
    fn no_crank_is_ever_scheduled() {
        let expiry = HOUR;
        let opens = expiry - FIXING_WINDOW;
        // From before the minute a crank used to be scheduled in to after
        // the fallback deadline.
        let lead = buffer::series::SCHEDULE_LEAD;
        let times = (opens - 2 * lead..expiry + 60)
            .step_by(7)
            .chain((expiry + 60..expiry + FALLBACK_AFTER + 120).step_by(601));
        let mut seen = 0;
        for now in times {
            for state in [SERIES_OPEN, SERIES_SAMPLING, SERIES_SETTLED] {
                for nonce in [[0; 8], [7; 8]] {
                    for taken in [0, 50, MIN_SAMPLES] {
                        let mut table = one_series(state, expiry);
                        table.series[0].crank_nonce = nonce;
                        let board = board(now, taken, now - 60);
                        let mut actions = samples(now, &table, &board);
                        actions.extend(finalizations(now, &table, &board));
                        for action in actions {
                            seen += 1;
                            match action {
                                Action::Sample { slot: 0 } | Action::Finalize { slot: 0 } => {}
                                other => panic!("{other:?} at {now}"),
                            }
                        }
                    }
                }
            }
        }
        assert!(seen > 1_000);
        // In the minute before the window, where the crank was scheduled:
        // nothing at all.
        let table = one_series(SERIES_OPEN, expiry);
        for now in opens - lead..opens {
            let board = board(now, 0, 0);
            assert_eq!(samples(now, &table, &board), vec![]);
            assert_eq!(finalizations(now, &table, &board), vec![]);
        }
    }

    #[test]
    fn the_keeper_samples_a_series_in_its_window_every_spacing() {
        let expiry = HOUR;
        let opens = expiry - FIXING_WINDOW;
        let table = one_series(SERIES_OPEN, expiry);
        let sample = vec![Action::Sample { slot: 0 }];
        // The window opens with no sample yet.
        assert_eq!(samples(opens, &table, &board(opens, 0, 0)), sample);
        // Nine seconds after the last the program would refuse one
        // (`SampleTooSoon`); at ten it is due.
        let now = opens + 100;
        assert_eq!(samples(now, &table, &board(now, 9, now - 9)), vec![]);
        assert_eq!(samples(now, &table, &board(now, 9, now - 10)), sample);
        // A crank's nonce on the series changes nothing: the keeper samples.
        let mut cranked = one_series(SERIES_SAMPLING, expiry);
        cranked.series[0].crank_nonce = [7; 8];
        assert_eq!(samples(now, &cranked, &board(now, 9, now - 10)), sample);
        // Without a fresh price a sample would be refused (`StalePrice`):
        // wait for the reporter.
        let stale = board(now - 11, 9, now - 20);
        assert_eq!(samples(now, &table, &stale), vec![]);
        assert_eq!(sample_wake(now, &table, Some(&stale)), SAMPLE_WAKE_MOST);
        // A board entry of another listing counts as no samples.
        let mut other = board(now, 50, now);
        other.quotes[0].series_id = 2;
        assert_eq!(samples(now, &table, &other), sample);
        // The last second of the window is sampled.
        let last = expiry - 1;
        assert_eq!(samples(last, &table, &board(last, 9, last - 10)), sample);
    }

    /// The sampling loop as `service::run` drives it, against `Sample` as
    /// the program runs it on the rollup's clock, `skew` seconds behind the
    /// keeper's: the samples a whole window ends with.
    fn sampled_in_a_window(skew: i64) -> u32 {
        let expiry = HOUR;
        let opens = expiry - FIXING_WINDOW;
        let table = one_series(SERIES_OPEN, expiry);
        let (mut taken, mut last) = (0, 0);
        let mut chain_now = opens - 100;
        while chain_now < expiry {
            let now = chain_now + skew;
            let board = board(now, taken, last);
            for action in samples(now, &table, &board) {
                assert_eq!(action, Action::Sample { slot: 0 });
                let in_window = chain_now >= opens && chain_now < expiry;
                if in_window && (taken == 0 || chain_now - last >= SAMPLE_SPACING) {
                    taken += 1;
                    last = chain_now;
                }
            }
            let wake = sample_wake(now, &table, Some(&board));
            assert!(wake >= 1, "{wake} at {now}");
            if now >= opens && now < expiry {
                assert!(wake <= SAMPLE_WAKE_MOST, "{wake} at {now}");
            }
            chain_now += wake;
        }
        taken
    }

    /// A pass every 10 s with a 20 s fallback took at most 90 samples of
    /// the 108 a fixing needs. Waking when the next sample is due takes all
    /// 180 the window has room for, and stays well above 108 on a clock a
    /// few seconds off the rollup's.
    #[test]
    fn the_sampling_loop_fills_the_window() {
        assert_eq!(FIXING_WINDOW / SAMPLE_SPACING, 180);
        assert_eq!(sampled_in_a_window(0), 180);
        for skew in [-3, -2, -1, 1, 2, 3] {
            let taken = sampled_in_a_window(skew);
            assert!(taken >= 135 && taken > MIN_SAMPLES, "{taken} at {skew}");
        }
        // The loop sleeps to the second a window opens and to the second
        // the next sample is due, and looks soon after one it sent.
        let expiry = HOUR;
        let opens = expiry - FIXING_WINDOW;
        let table = one_series(SERIES_OPEN, expiry);
        let wake = |now: i64, taken, last| sample_wake(now, &table, Some(&board(now, taken, last)));
        assert_eq!(wake(opens - 3_600, 0, 0), SAMPLE_IDLE);
        assert_eq!(wake(opens - 12, 0, 0), 12);
        assert_eq!(wake(opens - 1, 0, 0), 1);
        assert_eq!(wake(opens, 0, 0), SAMPLE_RECHECK);
        assert_eq!(wake(opens + 2, 1, opens), SAMPLE_WAKE_MOST);
        assert_eq!(wake(opens + 7, 1, opens), 3);
        assert_eq!(wake(opens + 10, 1, opens), SAMPLE_RECHECK);
        // No board yet: look again soon. Nothing listed: idle.
        assert_eq!(sample_wake(opens, &table, None), SAMPLE_WAKE_MOST);
        let empty = zeroed::<SeriesTable>();
        assert_eq!(
            sample_wake(opens, &empty, Some(&board(opens, 0, 0))),
            SAMPLE_IDLE
        );
    }

    #[test]
    fn a_series_outside_its_window_is_left_alone() {
        let expiry = HOUR;
        let opens = expiry - FIXING_WINDOW;
        let table = one_series(SERIES_OPEN, expiry);
        // Before the window (`OutsideWindow`), to the second.
        for now in [opens - 30 * DAY, opens - 60, opens - 1] {
            assert_eq!(samples(now, &table, &board(now, 0, 0)), vec![]);
        }
        // After expiry with enough samples (`OutsideWindow`): only the
        // finalisation is left.
        let full = board(expiry, MIN_SAMPLES, expiry - 10);
        assert_eq!(samples(expiry, &table, &full), vec![]);
        assert_eq!(sample_wake(expiry, &table, Some(&full)), SAMPLE_IDLE);
        // Never fixed and still short when it may fall back: no sample may
        // turn that into a late fixing, and the program refuses one.
        let late = expiry + FALLBACK_AFTER;
        let short = board(late, 40, expiry - 10);
        assert_eq!(
            samples(late - 1, &table, &board(late - 1, 40, expiry - 10)).len(),
            1
        );
        assert_eq!(samples(late, &table, &short), vec![]);
        assert_eq!(
            finalizations(late, &table, &short),
            vec![Action::Finalize { slot: 0 }]
        );
        // Free, fallen back, or settled with its fixing (`SeriesClosed`).
        let mut fixed_board = board(opens + 100, 20, opens);
        for state in [SERIES_FREE, SERIES_FALLBACK] {
            let table = one_series(state, expiry);
            assert_eq!(samples(opens + 100, &table, &fixed_board), vec![]);
            assert_eq!(
                sample_wake(opens + 100, &table, Some(&fixed_board)),
                SAMPLE_IDLE
            );
        }
        fixed_board.quotes[0].settle_price = 150_000_000;
        let settled = one_series(SERIES_SETTLED, expiry);
        assert_eq!(samples(opens + 100, &settled, &fixed_board), vec![]);
        // Of two series only the one in its window is sampled.
        let now = opens + 100;
        let mut two = one_series(SERIES_OPEN, expiry + DAY);
        two.series[3] = series(2, 0, SERIES_OPEN, expiry);
        let mut board = board(now, 0, 0);
        board.quotes[3] = Quote::empty(2);
        assert_eq!(samples(now, &two, &board), vec![Action::Sample { slot: 3 }]);
    }

    #[test]
    fn a_series_is_finalised_at_expiry_completed_late_or_left_to_fall_back() {
        let expiry = HOUR;
        let table = one_series(SERIES_SAMPLING, expiry);
        let finalize = vec![Action::Finalize { slot: 0 }];
        // Enough samples: finalise at expiry, not a second before.
        let full = |now: i64| board(now, MIN_SAMPLES, now - 5);
        assert_eq!(finalizations(expiry - 1, &table, &full(expiry - 1)), vec![]);
        assert_eq!(finalizations(expiry, &table, &full(expiry)), finalize);
        // Short at expiry: keep sampling, do not finalise.
        let now = expiry + 500;
        let short = board(now, MIN_SAMPLES - 1, now - 30);
        assert_eq!(finalizations(now, &table, &short), vec![]);
        assert_eq!(
            samples(now, &table, &short),
            vec![Action::Sample { slot: 0 }]
        );
        // Still short a day later with no price to sample: fall back.
        let later = expiry + FALLBACK_AFTER;
        let dead = board(later - 3_600, 40, expiry - 10);
        assert_eq!(finalizations(later - 1, &table, &dead), vec![]);
        assert_eq!(samples(later - 1, &table, &dead), vec![]);
        assert_eq!(finalizations(later, &table, &dead), finalize);
        // Finished series need nothing.
        for state in [SERIES_FALLBACK, SERIES_FREE] {
            let table = one_series(state, expiry);
            assert_eq!(finalizations(later, &table, &full(later)), vec![]);
        }
        let mut fixed_board = full(later);
        fixed_board.quotes[0].settle_price = 150_000_000;
        let settled = one_series(SERIES_SETTLED, expiry);
        assert_eq!(finalizations(later, &settled, &fixed_board), vec![]);
    }

    #[test]
    fn a_fixing_lost_with_the_board_is_made_again_and_never_falls_back() {
        // The table says settled; the board was recreated empty.
        let expiry = HOUR;
        let settled = one_series(SERIES_SETTLED, expiry);
        let now = expiry + 2 * DAY;
        let mut empty = board(now, 0, 0);
        empty.quotes[0] = Quote::EMPTY;
        assert_eq!(
            samples(now, &settled, &empty),
            vec![Action::Sample { slot: 0 }]
        );
        assert_eq!(finalizations(now, &settled, &empty), vec![]);
        assert!(sample_wake(now, &settled, Some(&empty)) <= SAMPLE_WAKE_MOST);
        // With its samples back it is finalised again.
        let refilled = board(now, MIN_SAMPLES, now - 10);
        assert_eq!(samples(now, &settled, &refilled), vec![]);
        assert_eq!(
            finalizations(now, &settled, &refilled),
            vec![Action::Finalize { slot: 0 }]
        );
    }

    fn user(owner: u8) -> UserState {
        let mut user = zeroed::<User>();
        user.owner = [owner; 32];
        UserState {
            user,
            receipt: zeroed(),
            ticket: zeroed(),
            committed: Some(user),
            receivable: true,
        }
    }

    fn holding(owner: u8, index: usize, slot: u8, series_id: u32) -> UserState {
        let mut state = user(owner);
        state.user.positions[index] = Position {
            series_id,
            slot,
            state: POSITION_OPEN,
            buffer_bps: 1_000,
            cap_bps: 1_100,
            notional: 100 * USDC,
            strike: 150_000_000,
            expiry: HOUR,
            ..Position::EMPTY
        };
        state
    }

    #[test]
    fn positions_settle_once_their_series_has_a_fixing_or_fell_back() {
        let mut table = one_series(SERIES_SETTLED, HOUR);
        table.series[1] = series(2, 1, SERIES_FALLBACK, HOUR);
        table.series[2] = series(3, 0, SERIES_SAMPLING, HOUR);
        let mut board = board(HOUR, MIN_SAMPLES, HOUR - 700);
        board.quotes[0].settle_price = 150_000_000;
        let users = [
            holding(1, 0, 0, 1),
            holding(2, 5, 1, 2),
            holding(3, 0, 2, 3),
            user(4),
        ];
        assert_eq!(
            settlements(&table, &board, &users),
            vec![
                Action::Settle {
                    owner: [1; 32],
                    index: 0
                },
                Action::Settle {
                    owner: [2; 32],
                    index: 5
                },
            ]
        );
        // Settled, but the board has no fixing for this listing: wait.
        board.quotes[0].settle_price = 0;
        assert_eq!(settlements(&table, &board, &users).len(), 1);
        board.quotes[0].settle_price = 150_000_000;
        board.quotes[0].series_id = 9;
        assert_eq!(settlements(&table, &board, &users).len(), 1);
        // A position of an older listing in the slot is left alone.
        let stale = [holding(1, 0, 1, 77)];
        assert_eq!(settlements(&table, &board, &stale), vec![]);
    }

    fn dirty(owner: u8) -> UserState {
        let mut state = user(owner);
        state.user.flags = USER_DIRTY;
        state
    }

    /// A fee payer that covers any checkpoint of these tests.
    const FUNDED: u64 = 1_000_000_000;
    const LIMITS: Limits = Limits {
        checkpoint_every: 3_600,
        checkpoint_soonest: 300,
        payer_min: 50_000_000,
        payer_top_up: 250_000_000,
        keeper_reserve: 100_000_000,
    };
    const CHECKPOINT_SOONEST: i64 = LIMITS.checkpoint_soonest;

    /// The checkpoint planned under the default settings by a funded payer.
    fn planned(now: i64, ckpt: &Checkpoint, users: &[UserState]) -> Vec<Action> {
        checkpoint(now, ckpt, users, &LIMITS, FUNDED)
    }

    #[test]
    fn a_checkpoint_runs_hourly_while_accounts_changed() {
        assert_eq!(LIMITS, Limits::default());
        let mut ckpt = zeroed::<Checkpoint>();
        ckpt.finished_at = HOUR;
        let users = [dirty(1), user(2), dirty(3)];
        ckpt.dirty_users = 2;
        // Under an hour and nobody waiting: nothing.
        assert_eq!(planned(HOUR + 3_599, &ckpt, &users), vec![]);
        let whole = vec![
            Action::BeginCheckpoint,
            Action::CheckpointUser { owner: [1; 32] },
            Action::CheckpointUser { owner: [3; 32] },
            Action::FinishCheckpoint,
        ];
        assert_eq!(planned(HOUR + 3_600, &ckpt, &users), whole);
        // Nothing changed: no checkpoint, however long it has been.
        ckpt.dirty_users = 0;
        assert_eq!(planned(HOUR + 9 * DAY, &ckpt, &[user(1)]), vec![]);
    }

    #[test]
    fn a_waiting_payout_brings_the_checkpoint_forward() {
        let mut ckpt = zeroed::<Checkpoint>();
        ckpt.finished_at = HOUR;
        ckpt.dirty_users = 1;
        // The user gained 50 since the record (limit 100) and asked for 150.
        let mut state = dirty(1);
        let mut record = state.user;
        record.flags = 0;
        record.ckpt_limit = 100;
        state.committed = Some(record);
        state.ticket.requested_total = 150;
        state.receipt.paid_total = 100;
        assert!(waits_for_checkpoint(&state));
        let actions = planned(HOUR + CHECKPOINT_SOONEST, &ckpt, &[state]);
        assert_eq!(actions.first(), Some(&Action::BeginCheckpoint));
        assert_eq!(actions.last(), Some(&Action::FinishCheckpoint));
        // Fully payable from the record, or nothing asked: no hurry.
        state.ticket.requested_total = 100;
        assert!(!waits_for_checkpoint(&state));
        assert_eq!(planned(HOUR + CHECKPOINT_SOONEST, &ckpt, &[state]), vec![]);
        // Unpaid, but the account did not change since its record: a
        // checkpoint would not help.
        let mut clean = state;
        clean.ticket.requested_total = 150;
        clean.user.flags = 0;
        assert!(!waits_for_checkpoint(&clean));
    }

    /// Only a user's first withdrawal request of a checkpoint period commits
    /// the ticket; later ones raise the rollup's ticket and flag the account
    /// `USER_TICKET_AHEAD`, and mainnet, whose ticket still shows the first,
    /// pays them once a checkpoint commits it. Here all of it is cash mainnet
    /// vouches for (a deposit since the record), so the record's limit is no
    /// shortfall: the keeper read the rollup's ticket as mainnet's and left
    /// them waiting for the hourly checkpoint.
    #[test]
    fn requests_waiting_for_their_ticket_bring_the_checkpoint_forward() {
        let mut ckpt = zeroed::<Checkpoint>();
        ckpt.finished_at = HOUR;
        ckpt.dirty_users = 1;
        let mut state = dirty(1);
        state.user.flags |= USER_TICKET_AHEAD;
        state.receipt.deposited_total = 300;
        // The first request (100), paid by its action; 200 more asked since.
        state.receipt.paid_total = 100;
        state.ticket.requested_total = 300;
        assert!(waits_for_checkpoint(&state));
        assert_eq!(
            planned(HOUR + CHECKPOINT_SOONEST, &ckpt, &[state]),
            vec![
                Action::BeginCheckpoint,
                Action::CheckpointUser { owner: [1; 32] },
                Action::FinishCheckpoint
            ]
        );
    }

    /// Users decide when a payout waits: a second withdrawal request in a
    /// checkpoint period is enough, one atom will do, and it costs nothing
    /// without a withdrawal fee (`scripts/init.mjs` sets none). Brought
    /// forward on every 10 s pass, one user's requests had the fee payer
    /// commit the series table, the pool, the checkpoint account and every
    /// changed account (and the user's own paid request) each pass: the
    /// one-paid-commit-a-period bound, with a period as short as the pass.
    #[test]
    fn a_waiting_payout_brings_the_checkpoint_forward_no_sooner_than_five_minutes() {
        let mut ckpt = zeroed::<Checkpoint>();
        ckpt.finished_at = HOUR;
        ckpt.dirty_users = 1;
        let mut state = dirty(1);
        state.user.flags |= USER_TICKET_AHEAD;
        state.ticket.requested_total = 2;
        state.receipt.paid_total = 1;
        assert!(waits_for_checkpoint(&state));
        // The next pass and every one for five minutes: nothing.
        for after in [10, 20, 60, CHECKPOINT_SOONEST - 1] {
            assert_eq!(planned(HOUR + after, &ckpt, &[state]), vec![]);
        }
        assert_eq!(
            planned(HOUR + CHECKPOINT_SOONEST, &ckpt, &[state]),
            vec![
                Action::BeginCheckpoint,
                Action::CheckpointUser { owner: [1; 32] },
                Action::FinishCheckpoint
            ]
        );
    }

    #[test]
    fn a_checkpoint_left_open_is_finished() {
        let mut ckpt = zeroed::<Checkpoint>();
        ckpt.in_progress = 1;
        ckpt.dirty_users = 1;
        ckpt.dirty_remaining = 1;
        // One of two was written before the restart.
        assert_eq!(
            planned(HOUR, &ckpt, &[user(1), dirty(2)]),
            vec![
                Action::CheckpointUser { owner: [2; 32] },
                Action::FinishCheckpoint
            ]
        );
        // All written: only the finish is left.
        ckpt.dirty_users = 0;
        ckpt.dirty_remaining = 0;
        assert_eq!(
            planned(HOUR, &ckpt, &[user(1), user(2)]),
            vec![Action::FinishCheckpoint]
        );
        // An account the keeper does not know is still flagged: write what
        // it knows and look again, since the finish would be refused.
        ckpt.dirty_remaining = 2;
        assert_eq!(
            planned(HOUR, &ckpt, &[dirty(2)]),
            vec![Action::CheckpointUser { owner: [2; 32] }]
        );
    }

    /// `BeginCheckpoint` refuses every buy, exit and withdrawal until
    /// `FinishCheckpoint`, and each step between commits at the fee payer's
    /// cost. Begun by a payer that could not pay for them, a checkpoint
    /// stayed open and the product frozen until someone funded it.
    #[test]
    fn a_checkpoint_is_not_begun_that_the_fee_payer_cannot_pay_for() {
        let mut ckpt = zeroed::<Checkpoint>();
        ckpt.finished_at = HOUR;
        ckpt.dirty_users = 2;
        let users = [dirty(1), dirty(2)];
        let due = HOUR + LIMITS.checkpoint_every;
        // Two users and the three accounts of the finish at 0.001 SOL each,
        // and the least the payer keeps.
        let needs = 5 * COMMIT_LAMPORTS + LIMITS.payer_min;
        assert_eq!(payer_short(needs, 2, LIMITS.payer_min), 0);
        assert_eq!(payer_short(needs - 1, 2, LIMITS.payer_min), 1);
        assert_eq!(payer_short(0, 2, LIMITS.payer_min), needs);
        assert_eq!(payer_short(0, 0, 0), 3 * COMMIT_LAMPORTS);
        assert_eq!(payer_short(u64::MAX, u64::MAX, u64::MAX), 0);
        assert_eq!(payer_short(0, u64::MAX, u64::MAX), u64::MAX);
        let begins = |payer: u64| checkpoint(due, &ckpt, &users, &LIMITS, payer);
        assert_eq!(begins(needs).first(), Some(&Action::BeginCheckpoint));
        assert_eq!(begins(needs).len(), 4);
        // One lamport short, dry, or unread (0): nothing at all is sent, so
        // nothing is frozen.
        for payer in [needs - 1, LIMITS.payer_min, 867_200, 0] {
            assert_eq!(begins(payer), vec![]);
        }
        // Neither for a waiting payout, nor however overdue it is.
        let mut waiting = dirty(1);
        waiting.user.flags |= USER_TICKET_AHEAD;
        waiting.ticket.requested_total = 2;
        assert!(waits_for_checkpoint(&waiting));
        assert_eq!(
            checkpoint(due + 30 * DAY, &ckpt, &[waiting, dirty(2)], &LIMITS, 0),
            vec![]
        );
        // The floor is the operator's.
        let lean = Limits {
            payer_min: 0,
            ..LIMITS
        };
        assert_eq!(
            checkpoint(due, &ckpt, &users, &lean, 5 * COMMIT_LAMPORTS).len(),
            4
        );
        // One already open froze the product when it began: it is finished
        // whatever the payer holds, since only its finish ends that.
        ckpt.in_progress = 1;
        ckpt.dirty_remaining = 2;
        assert_eq!(
            checkpoint(due, &ckpt, &users, &LIMITS, 0),
            vec![
                Action::CheckpointUser { owner: [1; 32] },
                Action::CheckpointUser { owner: [2; 32] },
                Action::FinishCheckpoint
            ]
        );
    }

    /// The hosted settings: every 6 hours, 2 hours at the soonest. The rule
    /// reads the checkpoint account's finish time and nothing else, so the
    /// same answer comes after a restart, and no count of the day's
    /// checkpoints is kept.
    #[test]
    fn checkpoint_spacing_follows_the_settings_and_the_last_finish() {
        let limits = Limits {
            checkpoint_every: 21_600,
            checkpoint_soonest: 7_200,
            ..LIMITS
        };
        let mut ckpt = zeroed::<Checkpoint>();
        ckpt.finished_at = HOUR;
        ckpt.dirty_users = 1;
        let quiet = [dirty(1)];
        let mut waiting = dirty(1);
        waiting.user.flags |= USER_TICKET_AHEAD;
        waiting.ticket.requested_total = 2;
        let waiting = [waiting];
        let runs = |ckpt: &Checkpoint, after: i64, users: &[UserState]| {
            !checkpoint(HOUR + after, ckpt, users, &limits, FUNDED).is_empty()
        };
        // Routine: not at the default hour, at six.
        assert!(
            !runs(&ckpt, 3_600, &quiet)
                && !runs(&ckpt, 21_599, &quiet)
                && runs(&ckpt, 21_600, &quiet)
        );
        // Brought forward: not at the default five minutes, at two hours.
        assert!(
            !runs(&ckpt, 300, &waiting)
                && !runs(&ckpt, 7_199, &waiting)
                && runs(&ckpt, 7_200, &waiting)
        );
        assert_eq!(
            schedule(&ckpt, &waiting, &limits),
            Schedule {
                finished_at: HOUR,
                next_routine_at: HOUR + 21_600,
                next_earliest_at: HOUR + 7_200,
                waiting: true,
            }
        );
        assert!(!schedule(&ckpt, &quiet, &limits).waiting);
        // Each finish moves both: a user asking again every minute gets one
        // brought-forward checkpoint per two hours, 12 a day, not 288.
        ckpt.finished_at = HOUR + 7_200;
        assert!(!runs(&ckpt, 7_200 + 7_199, &waiting) && runs(&ckpt, 2 * 7_200, &waiting));
        // A soonest longer than the routine interval cannot hold the
        // routine back.
        let odd = Limits {
            checkpoint_every: 600,
            checkpoint_soonest: 7_200,
            ..LIMITS
        };
        assert!(!checkpoint(HOUR + 7_200 + 600, &ckpt, &waiting, &odd, FUNDED).is_empty());
        // Never finished one (a fresh deployment): due at once.
        ckpt.finished_at = 0;
        assert!(runs(&ckpt, 0, &quiet));
    }

    #[test]
    fn tries_of_a_mainnet_action_are_spaced_doubling_from_15_s_to_15_min() {
        let mut backoff = Backoff::default();
        let (a, b) = ([1; 32], [2; 32]);
        let mut now = HOUR;
        assert!(backoff.ready(Paid::Pay, &a, now));
        let mut waits = vec![];
        for _ in 0..9 {
            let wait = backoff.tried(Paid::Pay, &a, now);
            // Not a second before, whatever the pass.
            assert!(!backoff.ready(Paid::Pay, &a, now));
            assert!(!backoff.ready(Paid::Pay, &a, now + wait - 1));
            assert!(backoff.ready(Paid::Pay, &a, now + wait));
            now += wait;
            waits.push(wait);
        }
        assert_eq!(waits, [15, 30, 60, 120, 240, 480, 900, 900, 900]);
        // Per action and per account.
        assert!(backoff.ready(Paid::Pay, &b, HOUR) && backoff.ready(Paid::TopUp, &a, HOUR));
        assert_eq!(backoff.tried(Paid::TopUp, &a, now), Backoff::FIRST);
        assert_eq!(backoff.tried(Paid::Pay, &b, now), Backoff::FIRST);
        // The payout to `a` landed (it is no longer planned): its count
        // starts again; `b`'s and the top-up's stand.
        backoff.keep(Paid::Pay, &[b]);
        assert!(backoff.ready(Paid::Pay, &a, now));
        assert_eq!(backoff.tried(Paid::Pay, &a, now), Backoff::FIRST);
        assert_eq!(backoff.tried(Paid::Pay, &b, now), 30);
        assert_eq!(backoff.tried(Paid::TopUp, &a, now), 30);
        backoff.keep(Paid::TopUp, &[]);
        assert_eq!(backoff.tried(Paid::TopUp, &a, now), Backoff::FIRST);
        // Thousands of tries later it still answers.
        for _ in 0..100 {
            assert!(backoff.tried(Paid::Pay, &b, i64::MAX) <= Backoff::LONGEST);
        }
    }

    #[test]
    fn mainnet_pays_what_a_complete_checkpoint_vouches_for() {
        let mut ckpt = zeroed::<Checkpoint>();
        ckpt.complete_id = 10;
        let mut owed = user(1);
        owed.ticket.requested_total = 300;
        let mut record = owed.user;
        record.ckpt_id = 10;
        record.ckpt_limit = 300;
        owed.committed = Some(record);
        let pay = vec![Action::Pay { owner: [1; 32] }];
        assert_eq!(payouts(&config(), &ckpt, &[owed, user(2)]), pay);
        // Paid in full: nothing to send.
        let mut paid = owed;
        paid.receipt.paid_total = 300;
        assert_eq!(payouts(&config(), &ckpt, &[paid]), vec![]);
        // The record is ahead of the last complete checkpoint: mainnet
        // would refuse, so the keeper waits.
        let mut ahead = owed;
        ahead.committed.as_mut().unwrap().ckpt_id = 11;
        assert_eq!(payouts(&config(), &ckpt, &[ahead]), vec![]);
        // No committed copy read: nothing to go on.
        let mut unknown = owed;
        unknown.committed = None;
        assert_eq!(payouts(&config(), &ckpt, &[unknown]), vec![]);
        // A deposit made after the record is payable without a checkpoint.
        let mut fresh = user(3);
        fresh.receipt.deposited_total = 80;
        fresh.ticket.requested_total = 80;
        assert_eq!(
            payouts(&config(), &ckpt, &[fresh]),
            vec![Action::Pay { owner: [3; 32] }]
        );
        // Not one that cannot land: no token account to pay to (or a frozen
        // one), or withdrawals paused.
        let mut closed = owed;
        closed.receivable = false;
        assert_eq!(payouts(&config(), &ckpt, &[closed]), vec![]);
        let mut paused = config();
        paused.pause = PAUSE_WITHDRAWALS;
        assert_eq!(payouts(&paused, &ckpt, &[owed]), vec![]);
        let mut token = [0u8; 165];
        assert!(!receivable(None) && !receivable(Some(&[])) && !receivable(Some(&token)));
        token[108] = 1;
        assert!(receivable(Some(&token)));
        token[108] = 2;
        assert!(!receivable(Some(&token)), "frozen");
    }
}
