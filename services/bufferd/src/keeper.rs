//! What the keeper does next, as pure functions of what is on chain. The
//! loop in `main` reads the accounts, asks [`plan`] and sends each action
//! as its own transaction; nothing here talks to a network.
//!
//! * **Listing.** Once a day, five minutes after 16:00 UTC, one series per
//!   product expiring at 16:00 UTC a term later, open to buy for a day. A
//!   series the quoter could not quote, or that the pool has no room for,
//!   is not listed.
//! * **The fixing.** A crank is scheduled a minute before each window; the
//!   keeper samples itself when the crank is not, and finalises at expiry.
//! * **Settlement.** Every position of a settled or fallen-back series.
//! * **Checkpoints.** Hourly while accounts changed, five minutes after the
//!   last at the soonest when someone is waiting for a payout the last
//!   checkpoint does not cover, and to the end when one was left open.
//! * **Payouts.** `PayWithdrawal` for anyone mainnet still owes: the
//!   post-commit action is not atomic with its commit and may be dropped.
//! * **The fee payer.** The checkpoint account pays every commit out of its
//!   rollup balance, and a payer down to its rent cannot commit at all
//!   (`InsufficientFundsForRent`, seen with rollup-kit's counter on a local
//!   rollup). [`top_up`]
//!   decides when the keeper sends it lamports from mainnet.

use buffer::{custody::payable, series::SCHEDULE_LEAD, state::*};
use feed_kit::solana::Pubkey;

use crate::risk::Product;

pub const DAY: i64 = 86_400;
/// Series expire at 16:00 UTC.
pub const EXPIRY_SECOND_OF_DAY: i64 = 16 * 3_600;
/// Listing starts this long after the hour.
pub const LIST_AFTER: i64 = 300;
/// A series is open to buy for this long.
pub const BUY_WINDOW: i64 = DAY;
/// A checkpoint at least this often while accounts changed.
pub const CHECKPOINT_EVERY: i64 = 3_600;
/// A checkpoint brought forward for a waiting payout comes no sooner than
/// this after the last one. Users decide when a payout waits (a second
/// withdrawal request in a checkpoint period, free without a withdrawal
/// fee), and each checkpoint has the fee payer commit the series table, the
/// pool, the checkpoint account and every changed account: so at most 12 an
/// hour brought forward, not one every pass.
pub const CHECKPOINT_SOONEST: i64 = 300;
/// The keeper samples when the crank has not for this long.
pub const SAMPLE_OVERDUE: i64 = 2 * SAMPLE_SPACING;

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
    ScheduleSample {
        slot: u8,
        series_id: u32,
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

/// Cranks to schedule, samples to take and series to finalise. A listing
/// whose series keeps a crank nonce has its crank: one a listing, and the
/// table says so whoever made it.
pub fn fixings(now: i64, table: &SeriesTable, board: &Board) -> Vec<Action> {
    let mut actions = vec![];
    for (slot, series) in table.series.iter().enumerate() {
        // Open, sampling, or settled by a table whose board lost the fixing
        // (a rollup restart): all three still need their samples.
        let unfixed = matches!(series.state, SERIES_OPEN | SERIES_SAMPLING)
            || (series.state == SERIES_SETTLED && !fixed(board, slot, series));
        if !unfixed {
            continue;
        }
        let slot = slot as u8;
        let window = series.expiry - FIXING_WINDOW;
        let (taken, last) = quote_of(board, slot as usize, series)
            .map_or((0, 0), |quote| (quote.fix_n, quote.last_sample));
        if series.state != SERIES_SETTLED
            && now >= window - SCHEDULE_LEAD
            && now < series.expiry
            && series.crank_nonce == [0; 8]
        {
            actions.push(Action::ScheduleSample {
                slot,
                series_id: series.id,
            });
        }
        let price_fresh = board
            .assets
            .get(series.asset as usize)
            .is_some_and(|asset| asset.slot.is_fresh(now, MAX_PRICE_AGE));
        let short = taken < MIN_SAMPLES;
        let wanted = now >= window && (now < series.expiry || short);
        let overdue = taken == 0 || now - last >= SAMPLE_OVERDUE;
        if wanted && overdue && price_fresh {
            actions.push(Action::Sample { slot });
        }
        if now >= series.expiry {
            let fall_back = series.state != SERIES_SETTLED && now >= series.expiry + FALLBACK_AFTER;
            if !short || fall_back {
                actions.push(Action::Finalize { slot });
            }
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

/// The checkpoint to run now, start to finish, if any.
pub fn checkpoint(now: i64, ckpt: &Checkpoint, users: &[UserState]) -> Vec<Action> {
    let dirty: Vec<Action> = users
        .iter()
        .filter(|state| state.user.flags & USER_DIRTY != 0)
        .map(|state| Action::CheckpointUser {
            owner: state.user.owner,
        })
        .collect();
    let mut actions = vec![];
    if ckpt.in_progress == 0 {
        let due = now - ckpt.finished_at >= CHECKPOINT_EVERY;
        let waiting =
            now - ckpt.finished_at >= CHECKPOINT_SOONEST && users.iter().any(waits_for_checkpoint);
        if ckpt.dirty_users == 0 || !(due || waiting) {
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

/// Top up the checkpoint account when its rollup balance is under this:
/// 0.05 SOL (`PAYER_MIN_LAMPORTS`).
pub const PAYER_MIN_LAMPORTS: u64 = 50_000_000;
/// What one top-up sends: 0.25 SOL (`PAYER_TOPUP_LAMPORTS`).
pub const PAYER_TOPUP_LAMPORTS: u64 = 250_000_000;
/// What the keeper keeps on mainnet for its own fees.
pub const KEEPER_RESERVE_LAMPORTS: u64 = 100_000_000;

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
/// payer back to `min` if that is more.
pub fn top_up(payer: u64, keeper: u64, min: u64, amount: u64) -> TopUp {
    if payer >= min {
        return TopUp::Enough;
    }
    let send = amount.max(min - payer);
    let needs = send.saturating_add(KEEPER_RESERVE_LAMPORTS);
    if keeper < needs {
        return TopUp::KeeperShort { needs, has: keeper };
    }
    TopUp::Send(send)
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
        // Fresh from InitSingletons it holds only what it was created with.
        let fresh = 867_200;
        assert_eq!(
            top_up(fresh, 2 * sol, PAYER_MIN_LAMPORTS, PAYER_TOPUP_LAMPORTS),
            TopUp::Send(PAYER_TOPUP_LAMPORTS)
        );
        // At or above the floor nothing is sent.
        assert_eq!(
            top_up(
                PAYER_MIN_LAMPORTS,
                2 * sol,
                PAYER_MIN_LAMPORTS,
                PAYER_TOPUP_LAMPORTS
            ),
            TopUp::Enough
        );
        assert_eq!(
            top_up(u64::MAX, 0, PAYER_MIN_LAMPORTS, PAYER_TOPUP_LAMPORTS),
            TopUp::Enough
        );
        // A small configured amount still brings the payer back to the floor.
        assert_eq!(top_up(10, 2 * sol, 1_000, 5), TopUp::Send(990));
        // The keeper keeps its reserve: short by one lamport, nothing is sent.
        let needs = PAYER_TOPUP_LAMPORTS + KEEPER_RESERVE_LAMPORTS;
        assert_eq!(
            top_up(0, needs, PAYER_MIN_LAMPORTS, PAYER_TOPUP_LAMPORTS),
            TopUp::Send(PAYER_TOPUP_LAMPORTS)
        );
        assert_eq!(
            top_up(0, needs - 1, PAYER_MIN_LAMPORTS, PAYER_TOPUP_LAMPORTS),
            TopUp::KeeperShort {
                needs,
                has: needs - 1
            }
        );
        assert!(matches!(
            top_up(0, u64::MAX, u64::MAX, u64::MAX),
            TopUp::Send(u64::MAX)
        ));
        assert!(matches!(
            top_up(0, 0, u64::MAX, u64::MAX),
            TopUp::KeeperShort { .. }
        ));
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

    #[test]
    fn the_crank_is_scheduled_once_from_a_minute_before_the_window() {
        let expiry = HOUR;
        let window = expiry - FIXING_WINDOW;
        let table = one_series(SERIES_OPEN, expiry);
        let early = window - SCHEDULE_LEAD - 1;
        assert_eq!(fixings(early, &table, &board(early, 0, 0)), vec![]);
        let at = window - SCHEDULE_LEAD;
        assert_eq!(
            fixings(at, &table, &board(at, 0, 0)),
            vec![Action::ScheduleSample {
                slot: 0,
                series_id: 1
            }]
        );
        // The series keeps its crank's nonce: not again, whoever made it.
        let mut cranked = table;
        cranked.series[0].crank_nonce = [7; 8];
        assert_eq!(fixings(at, &cranked, &board(at, 0, 0)), vec![]);
        // From expiry on there is nothing left to schedule.
        let actions = fixings(expiry, &table, &board(expiry, 0, 0));
        assert!(!actions
            .iter()
            .any(|a| matches!(a, Action::ScheduleSample { .. })));
    }

    #[test]
    fn the_keeper_samples_when_the_crank_does_not() {
        let expiry = HOUR;
        let window = expiry - FIXING_WINDOW;
        // The crank exists: the keeper samples only when it does not.
        let mut table = one_series(SERIES_SAMPLING, expiry);
        table.series[0].crank_nonce = [7; 8];
        let sample = vec![Action::Sample { slot: 0 }];
        // The window opens with no sample yet.
        assert_eq!(fixings(window, &table, &board(window, 0, 0)), sample);
        // The crank sampled ten seconds ago: leave it to the crank.
        let now = window + 100;
        assert_eq!(fixings(now, &table, &board(now, 9, now - 10)), vec![]);
        // Twenty seconds without one: the keeper steps in.
        assert_eq!(fixings(now, &table, &board(now, 9, now - 20)), sample);
        // Without a fresh price a sample would be refused: wait for the reporter.
        let stale = board(now - 11, 9, now - 20);
        assert_eq!(fixings(now, &table, &stale), vec![]);
        // A board entry of another listing counts as no samples.
        let mut other = board(now, 50, now);
        other.quotes[0].series_id = 2;
        assert_eq!(fixings(now, &table, &other), sample);
        // Before the window: nothing.
        let before = window - 1;
        assert_eq!(fixings(before, &table, &board(before, 0, 0)), vec![]);
    }

    #[test]
    fn a_series_is_finalised_at_expiry_completed_late_or_left_to_fall_back() {
        let expiry = HOUR;
        let mut table = one_series(SERIES_SAMPLING, expiry);
        table.series[0].crank_nonce = [7; 8];
        let finalize = vec![Action::Finalize { slot: 0 }];
        // Enough samples and a crank still sampling: finalise at expiry,
        // not a second before.
        let full = |now: i64| board(now, MIN_SAMPLES, now - 5);
        assert_eq!(fixings(expiry - 1, &table, &full(expiry - 1)), vec![]);
        assert_eq!(fixings(expiry, &table, &full(expiry)), finalize);
        // Short at expiry: keep sampling, do not finalise.
        let now = expiry + 500;
        let short = board(now, MIN_SAMPLES - 1, now - 30);
        assert_eq!(
            fixings(now, &table, &short),
            vec![Action::Sample { slot: 0 }]
        );
        // Still short a day later with no price to sample: fall back.
        let later = expiry + FALLBACK_AFTER;
        let dead = board(later - 3_600, 40, expiry - 10);
        assert_eq!(fixings(later - 1, &table, &dead), vec![]);
        assert_eq!(fixings(later, &table, &dead), finalize);
        // Finished series need nothing.
        for state in [SERIES_FALLBACK, SERIES_FREE] {
            let table = one_series(state, expiry);
            assert_eq!(fixings(later, &table, &full(later)), vec![]);
        }
        let mut fixed_board = full(later);
        fixed_board.quotes[0].settle_price = 150_000_000;
        let settled = one_series(SERIES_SETTLED, expiry);
        assert_eq!(fixings(later, &settled, &fixed_board), vec![]);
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
            fixings(now, &settled, &empty),
            vec![Action::Sample { slot: 0 }]
        );
        // With its samples back it is finalised again.
        let refilled = board(now, MIN_SAMPLES, now - 10);
        assert_eq!(
            fixings(now, &settled, &refilled),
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

    #[test]
    fn a_checkpoint_runs_hourly_while_accounts_changed() {
        let mut ckpt = zeroed::<Checkpoint>();
        ckpt.finished_at = HOUR;
        let users = [dirty(1), user(2), dirty(3)];
        ckpt.dirty_users = 2;
        // Under an hour and nobody waiting: nothing.
        assert_eq!(checkpoint(HOUR + 3_599, &ckpt, &users), vec![]);
        let whole = vec![
            Action::BeginCheckpoint,
            Action::CheckpointUser { owner: [1; 32] },
            Action::CheckpointUser { owner: [3; 32] },
            Action::FinishCheckpoint,
        ];
        assert_eq!(checkpoint(HOUR + 3_600, &ckpt, &users), whole);
        // Nothing changed: no checkpoint, however long it has been.
        ckpt.dirty_users = 0;
        assert_eq!(checkpoint(HOUR + 9 * DAY, &ckpt, &[user(1)]), vec![]);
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
        let actions = checkpoint(HOUR + CHECKPOINT_SOONEST, &ckpt, &[state]);
        assert_eq!(actions.first(), Some(&Action::BeginCheckpoint));
        assert_eq!(actions.last(), Some(&Action::FinishCheckpoint));
        // Fully payable from the record, or nothing asked: no hurry.
        state.ticket.requested_total = 100;
        assert!(!waits_for_checkpoint(&state));
        assert_eq!(
            checkpoint(HOUR + CHECKPOINT_SOONEST, &ckpt, &[state]),
            vec![]
        );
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
            checkpoint(HOUR + CHECKPOINT_SOONEST, &ckpt, &[state]),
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
            assert_eq!(checkpoint(HOUR + after, &ckpt, &[state]), vec![]);
        }
        assert_eq!(
            checkpoint(HOUR + CHECKPOINT_SOONEST, &ckpt, &[state]),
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
            checkpoint(HOUR, &ckpt, &[user(1), dirty(2)]),
            vec![
                Action::CheckpointUser { owner: [2; 32] },
                Action::FinishCheckpoint
            ]
        );
        // All written: only the finish is left.
        ckpt.dirty_users = 0;
        ckpt.dirty_remaining = 0;
        assert_eq!(
            checkpoint(HOUR, &ckpt, &[user(1), user(2)]),
            vec![Action::FinishCheckpoint]
        );
        // An account the keeper does not know is still flagged: write what
        // it knows and look again, since the finish would be refused.
        ckpt.dirty_remaining = 2;
        assert_eq!(
            checkpoint(HOUR, &ckpt, &[dirty(2)]),
            vec![Action::CheckpointUser { owner: [2; 32] }]
        );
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
