#![cfg(feature = "runtime-tests")]
//! Seeded random walk over deposits, buys, exits, fixings, fallbacks, pool
//! moves, fees, checkpoints, withdrawals, payouts and rollup resets, with a
//! reporter and a keeper that also try what they must not be able to do.
//! After every step:
//!
//! 1. `locked`, `escrow` and `min_liability` are exactly the sums over open
//!    positions, each series counts exactly its own positions, and no
//!    position was ever paid more than its notional plus its lock;
//! 2. the pool's free cash is not negative;
//! 3. the vault holds exactly every user's claim plus the pool's cash, its
//!    locked capital, its escrow and the fees it owes, where a claim is cash
//!    plus deposits not yet credited plus withdrawals asked for and not yet
//!    paid. No claim is negative and nobody was paid more than they asked;
//! 4. what the reporter and the keeper posted moved no money, and what they
//!    may move (an exit fill, the price of a pool share) stayed inside the
//!    program's bounds;
//! 5. a series that fell back paid every position its notional exactly.
//!
//! Payouts read mainnet's copies: each user's bytes from its last
//! checkpoint record, each ticket's from its last commit (a user's first
//! withdrawal request of a checkpoint period, or the checkpoint after later
//! ones), and the checkpoint from the last finish. A reset writes those
//! copies back, with or without the board.

mod common;
use buffer::{custody::payable, position::exit_ceiling};
use common::*;

const STEPS: usize = 300;
const BASE: [i64; 2] = [150 * USDC as i64, 90_000 * USDC as i64];
/// The series slots the walk uses, with their assets.
const SLOTS: [(u8, u8); 3] = [(0, SOL), (1, BTC), (2, SOL)];
const MAX_CAP: u16 = 3_000;
const SERIES_ROOM: u64 = 6_000 * USDC;
const WITHDRAW_FEE: u64 = 50_000;
const REDEEM_DELAY: u32 = 20;
/// A quarter of the pool, so the walk runs into the limit.
const UTIL_MAX_BPS: u16 = 2_500;
const HOUR: i64 = 3_600;

struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        // SplitMix64.
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
    fn one_in(&mut self, n: u64) -> bool {
        self.below(n) == 0
    }
}

/// What the walk got done, so a run that refused everything cannot pass.
#[derive(Debug, Default)]
struct Done {
    buys: u32,
    refused_buys: u32,
    /// Buys refused because the pool had locked all it may.
    at_the_limit: u32,
    /// Payouts that paid less than was asked: the rest waits for a
    /// checkpoint to vouch for it.
    held_back: u32,
    fills: u32,
    refused_posts: u32,
    settled: u32,
    principal_returned: u32,
    fixings: u32,
    fallbacks: u32,
    redeems: u32,
    requests: u32,
    /// Requests after the first of a checkpoint period: no commit of their
    /// own, carried by the next checkpoint.
    deferred: u32,
    payouts: u32,
    checkpoints: u32,
    resets: u32,
}

/// True on success, false on one of `allowed`; anything else fails the run.
#[track_caller]
fn outcome(result: Sent, allowed: &[Error]) -> bool {
    match result {
        Ok(_) => true,
        Err(text) => {
            let failure = text.split(" | ").next().unwrap_or_default();
            assert!(
                allowed.iter().any(|e| failure.contains(&code(*e))),
                "unexpected refusal: {text}"
            );
            false
        }
    }
}

struct Walk {
    world: World,
    rng: Rng,
    owners: Vec<Keypair>,
    /// Mainnet's bytes of each user account: its last checkpoint record.
    l1_users: Vec<Vec<u8>>,
    /// Mainnet's bytes of each ticket: as of its last commit.
    l1_tickets: Vec<Vec<u8>>,
    /// Mainnet's bytes of the pool, the series table and the checkpoint: as
    /// of the last finish.
    l1_shared: [Vec<u8>; 3],
    /// The caps on the board per walk slot, as last posted.
    caps: [[u16; 3]; 3],
    minted: u64,
    done: Done,
}

impl Walk {
    fn new(seed: u64) -> Self {
        let mut world = World::bare();
        world.settings.withdraw_fee = WITHDRAW_FEE;
        world.settings.redeem_delay_s = REDEEM_DELAY;
        world.settings.util_max_bps = UTIL_MAX_BPS;
        world.setup(LOCAL);
        world.post_price(SOL, BASE[0]);
        world.post_price(BTC, BASE[1]);
        let mut owners: Vec<Keypair> = (11..15).map(|s| world.user(s, 3_000 * USDC)).collect();
        owners.push(world.user(21, 4_000 * USDC));
        // The treasury's account, which `CollectFees` pays into.
        owners.push(world.wallet(6, 0));
        assert_eq!(owners[5].pubkey(), world.treasury.pubkey());
        let l1_users = owners
            .iter()
            .map(|o| world.env.data(&user(&o.pubkey())))
            .collect();
        let l1_tickets = owners
            .iter()
            .map(|o| world.env.data(&ticket(&o.pubkey())))
            .collect();
        let l1_shared = [pool(), series(), checkpoint()].map(|a| world.env.data(&a));
        let mut walk = Self {
            world,
            rng: Rng(seed),
            owners,
            l1_users,
            l1_tickets,
            l1_shared,
            caps: [[0; 3]; 3],
            minted: 16_000 * USDC,
            done: Done::default(),
        };
        let provider = walk.owners[4].insecure_clone();
        walk.world.lp_deposit(&provider, 1_200 * USDC).unwrap();
        for (slot, _) in SLOTS {
            walk.list(slot);
        }
        walk.checkpoint();
        walk.check();
        walk
    }

    fn key(&self, who: usize) -> Address {
        self.owners[who].pubkey()
    }

    fn now(&self) -> i64 {
        self.world.env.now
    }

    fn board_price(&self, asset: u8) -> u64 {
        self.world.board_state().assets[asset as usize].slot.value as u64
    }

    /// The user's cash once the next instruction has credited its deposits
    /// and re-debited the withdrawals its ticket records.
    fn cash_due(&self, key: &Address) -> i128 {
        let account = self.world.account(key);
        let receipt = self.world.receipt_of(key);
        let ticket = self.world.ticket_of(key);
        i128::from(account.cash) + i128::from(receipt.deposited_total)
            - i128::from(account.credited_deposits)
            - i128::from(ticket.requested_total - account.withdraw_debited_total)
    }

    /// What the vault owes a user: cash, deposits not yet credited, and
    /// withdrawals debited and not yet paid.
    fn claim(&self, key: &Address) -> i128 {
        let account = self.world.account(key);
        let receipt = self.world.receipt_of(key);
        i128::from(account.cash) + i128::from(receipt.deposited_total)
            - i128::from(account.credited_deposits)
            + i128::from(account.withdraw_debited_total)
            - i128::from(receipt.paid_total)
    }

    // ---- the reporter and the keeper

    /// A price post at the current time, as the reporter builds it.
    fn price_ix(&self, asset: u8, price: i64) -> Instruction {
        let reporter = self.world.reporter.pubkey();
        self.world
            .post_price_ix(&reporter, asset, price, 0, self.now(), 8_000, 0)
    }

    /// Lists a new series in `slot`, expiring 2 to 24 hours from now.
    fn list(&mut self, slot: u8) {
        let asset = SLOTS.iter().find(|s| s.0 == slot).unwrap().1;
        let expiry = self.now() + 2 * HOUR + self.rng.below(22 * HOUR as u64) as i64;
        let keeper = self.world.keeper.insecure_clone();
        self.world
            .list_as(
                &keeper,
                slot,
                asset,
                expiry,
                expiry - FIXING_WINDOW,
                MAX_CAP,
                SERIES_ROOM,
            )
            .expect("ListSeries");
    }

    /// Time passes, prices move, the keeper lists a new series wherever
    /// one closed with nobody in it, and the reporter posts prices, caps
    /// and the pool mark in one transaction, after trying what it must not
    /// be able to post. None of it may move money.
    fn tick(&mut self) {
        let before = self.money();
        let seconds = 1 + self.rng.below(4) as i64;
        self.world.tick(seconds);
        let reporter = self.world.reporter.insecure_clone();
        let mut posts = vec![];
        for asset in [SOL, BTC] {
            let last = self.world.prices[asset as usize];
            // A board that came back empty after a reset takes any price.
            if self.rng.one_in(12) && self.board_price(asset) > 0 {
                // More than the move cap allows after any wait.
                assert_err(
                    self.world.post_now(asset, last + last * 12 / 100),
                    KitError::MoveTooLarge,
                );
                self.done.refused_posts += 1;
            }
            // At most 0.4% either way.
            let next = last + last * (self.rng.below(81) as i64 - 40) / 10_000;
            posts.push(self.price_ix(asset, next));
            self.world.prices[asset as usize] = next;
        }
        let mut quotes = vec![];
        for (w, (slot, _)) in SLOTS.into_iter().enumerate() {
            let mut listed = self.world.series_at(slot);
            if listed.positions == 0 && self.now() >= listed.buy_until {
                self.list(slot);
                listed = self.world.series_at(slot);
            }
            if listed.state != SERIES_OPEN {
                self.caps[w] = [0; 3];
                if self.rng.one_in(6) {
                    assert_err(self.world.quote(slot, [500; 3]), Error::SeriesClosed);
                }
                continue;
            }
            if self.rng.one_in(10) {
                let mut over = [300; 3];
                over[self.rng.below(3) as usize] = MAX_CAP + 1 + self.rng.below(500) as u16;
                assert_err(self.world.quote(slot, over), Error::CapAboveLimit);
                self.done.refused_posts += 1;
            }
            let mut caps = [0u16; 3];
            for cap in &mut caps {
                if !self.rng.one_in(8) {
                    *cap = 200 + self.rng.below(u64::from(MAX_CAP) - 199) as u16;
                }
            }
            quotes.push((slot, caps));
            self.caps[w] = caps;
        }
        if !quotes.is_empty() {
            posts.push(self.world.quotes_ix(&reporter.pubkey(), &quotes));
        }
        let pool = self.world.pool_state();
        let most = pool.locked + pool.escrow;
        if self.rng.one_in(8) {
            assert_err(
                self.world.post_mark(most + 1 + self.rng.below(USDC)),
                Error::MarkOutOfBounds,
            );
            if pool.min_liability > 0 {
                assert_err(
                    self.world.post_mark(pool.min_liability - 1),
                    Error::MarkOutOfBounds,
                );
            }
            self.done.refused_posts += 1;
        }
        let mark = pool.min_liability + self.rng.below(most - pool.min_liability + 1);
        posts.push(self.world.post_mark_ix(&reporter.pubkey(), mark));
        self.world
            .env
            .send_all(&posts, &[&reporter])
            .expect("the reporter's posts");
        assert_eq!(self.money(), before, "a post moved money");
    }

    /// Every balance the reporter and the keeper must not be able to move.
    fn money(&self) -> Vec<i128> {
        let pool = self.world.pool_state();
        let mut all = vec![
            i128::from(pool.cash),
            i128::from(pool.locked),
            i128::from(pool.escrow),
            i128::from(pool.min_liability),
            i128::from(pool.shares),
            i128::from(pool.fees_owed),
            i128::from(self.world.vault_tokens()),
        ];
        for owner in &self.owners {
            let key = owner.pubkey();
            let account = self.world.account(&key);
            all.push(i128::from(account.cash));
            all.push(i128::from(account.lp_shares));
            all.push(i128::from(self.world.wallet_tokens(&key)));
        }
        all
    }

    // ---- users

    fn deposit(&mut self, who: usize) {
        let owner = self.owners[who].insecure_clone();
        let amount = 1 + self.rng.below(800 * USDC);
        self.world.env.mint_to(&MINT, &owner.pubkey(), amount);
        self.minted += amount;
        let before = self.cash_due(&owner.pubkey());
        self.world.deposit(&owner, amount).expect("Deposit");
        assert_eq!(self.cash_due(&owner.pubkey()), before + i128::from(amount));
    }

    fn buy(&mut self, who: usize) {
        let owner = self.owners[who].insecure_clone();
        let key = owner.pubkey();
        let w = self.rng.below(3) as usize;
        let (slot, asset) = SLOTS[w];
        let tier = self.rng.below(3) as usize;
        let notional = if self.rng.one_in(12) {
            MIN_NOTIONAL - 1 - self.rng.below(1_000)
        } else {
            MIN_NOTIONAL + self.rng.below(600 * USDC)
        };
        let cap = self.caps[w][tier];
        let min_cap = if self.rng.one_in(8) { cap + 1 } else { 0 };
        let cash = self.cash_due(&key);
        let before = self.world.pool_state();
        let free = self
            .world
            .account(&key)
            .positions
            .iter()
            .position(|p| p.state == POSITION_EMPTY);
        let sent = self.world.buy(&owner, slot, tier as u8, notional, min_cap);
        let allowed = [
            Error::SeriesClosed,
            Error::CapBelowMin,
            Error::NotionalTooSmall,
            Error::SeriesFull,
            Error::TooManyPositions,
            Error::InsufficientCash,
            Error::PoolCash,
            Error::PoolUtilisation,
        ];
        if let Err(text) = &sent {
            let limit = code(Error::PoolUtilisation);
            self.done.at_the_limit += u32::from(text.split(" | ").next().unwrap().contains(&limit));
        }
        if !outcome(sent, &allowed) {
            self.done.refused_buys += 1;
            return;
        }
        self.done.buys += 1;
        assert!(cap > 0 && min_cap <= cap && notional >= MIN_NOTIONAL);
        let buffer_bps = BUFFER_TIERS[tier];
        let position = self.world.account(&key).positions[free.unwrap()];
        let listed = self.world.series_at(slot);
        assert_eq!(
            position,
            Position {
                series_id: listed.id,
                slot,
                state: POSITION_OPEN,
                buffer_bps,
                cap_bps: cap,
                life: (listed.expiry - self.now()) as u32,
                notional,
                strike: self.board_price(asset),
                expiry: listed.expiry,
                ..Position::EMPTY
            }
        );
        let lock = (u128::from(notional) * u128::from(cap)).div_ceil(10_000) as u64;
        let fee = notional / 1_000;
        let pool = self.world.pool_state();
        assert_eq!(self.cash_due(&key), cash - i128::from(notional));
        assert_eq!(pool.cash, before.cash - (lock + fee) as i64);
        assert_eq!(
            (pool.locked, pool.escrow, pool.fees_owed, pool.min_liability),
            (
                before.locked + lock,
                before.escrow + notional,
                before.fees_owed + fee,
                before.min_liability
                    + (u128::from(notional) * u128::from(buffer_bps) / 10_000) as u64
            )
        );
        assert!(
            u128::from(pool.locked) * 10_000
                <= u128::from(UTIL_MAX_BPS) * (pool.cash as u128 + u128::from(pool.locked)),
            "over the utilisation limit"
        );
    }

    /// One of the user's positions, or now and then any index.
    fn pick(&mut self, who: usize) -> u8 {
        let account = self.world.account(&self.key(who));
        let held: Vec<u8> = (0..MAX_POSITIONS as u8)
            .filter(|i| account.positions[*i as usize].state != POSITION_EMPTY)
            .collect();
        if held.is_empty() || self.rng.one_in(10) {
            self.rng.below(MAX_POSITIONS as u64) as u8
        } else {
            held[self.rng.below(held.len() as u64) as usize]
        }
    }

    fn request_exit(&mut self, who: usize) {
        let owner = self.owners[who].insecure_clone();
        let index = self.pick(who);
        let position = self.world.account(&owner.pubkey()).positions[index as usize];
        let held = position.notional + payoff::lock(position.notional, position.cap_bps).unwrap();
        let min_out = 1 + self.rng.below(held + held / 10 + 1);
        let sent = self.world.request_exit(&owner, index, min_out);
        if position.state == POSITION_EMPTY {
            assert_err(sent, Error::NoPosition);
        } else if self.now() >= position.expiry - FIXING_WINDOW {
            assert_err(sent, Error::SeriesClosed);
        } else {
            sent.expect("RequestExit");
        }
    }

    fn cancel_exit(&mut self, who: usize) {
        let owner = self.owners[who].insecure_clone();
        let index = self.pick(who);
        let state = self.world.account(&owner.pubkey()).positions[index as usize].state;
        let sent = self.world.cancel_exit(&owner, index);
        match state {
            POSITION_EMPTY => assert_err(sent, Error::NoPosition),
            POSITION_OPEN => assert_err(sent, Error::NoExitRequested),
            _ => drop(sent.expect("CancelExit")),
        }
    }

    /// The reporter fills an exit: never below the owner's floor, never
    /// above the program's ceiling.
    fn fill_exit(&mut self) {
        let mut asked = vec![];
        for who in 0..self.owners.len() {
            let account = self.world.account(&self.key(who));
            for (index, position) in account.positions.iter().enumerate() {
                if position.state == POSITION_EXIT_REQUESTED {
                    asked.push((who, index as u8));
                }
            }
        }
        let (who, index) = if asked.is_empty() || self.rng.one_in(10) {
            (
                self.rng.below(self.owners.len() as u64) as usize,
                self.rng.below(MAX_POSITIONS as u64) as u8,
            )
        } else {
            asked[self.rng.below(asked.len() as u64) as usize]
        };
        let key = self.key(who);
        let position = self.world.account(&key).positions[index as usize];
        if position.state != POSITION_EXIT_REQUESTED {
            assert_err(self.world.fill_exit(&key, index, 1), Error::NoExitRequested);
            return;
        }
        if self.now() >= position.expiry - FIXING_WINDOW {
            let value = position.min_out;
            assert_err(
                self.world.fill_exit(&key, index, value),
                Error::SeriesClosed,
            );
            return;
        }
        let asset = self.world.series_at(position.slot).asset;
        let ceiling = exit_ceiling(&position, self.board_price(asset), self.now()).unwrap();
        let held = position.notional + payoff::lock(position.notional, position.cap_bps).unwrap();
        assert!(ceiling <= held);
        let over = ceiling + 1 + self.rng.below(USDC);
        assert_err(
            self.world.fill_exit(&key, index, over),
            Error::ExitOutOfBounds,
        );
        let under = position.min_out - 1;
        assert_err(
            self.world.fill_exit(&key, index, under),
            Error::ExitOutOfBounds,
        );
        self.done.refused_posts += 1;
        if position.min_out > ceiling {
            return;
        }
        let value = position.min_out + self.rng.below(ceiling - position.min_out + 1);
        let cash = self.cash_due(&key);
        self.world
            .fill_exit(&key, index, value)
            .expect("FillExit inside its bounds");
        assert_eq!(self.cash_due(&key), cash + i128::from(value));
        self.done.fills += 1;
    }

    /// The least and the most the pool's net asset value can be, whatever
    /// mark the reporter posted.
    fn nav_bounds(pool: &Pool) -> (u128, u128) {
        let cash = pool.cash as u128;
        (
            cash,
            cash + u128::from(pool.locked + pool.escrow - pool.min_liability),
        )
    }

    fn lp_deposit(&mut self, who: usize) {
        let owner = self.owners[who].insecure_clone();
        let key = owner.pubkey();
        let amount = 1 + self.rng.below(300 * USDC);
        let cash = self.cash_due(&key);
        let before = self.world.pool_state();
        let held = self.world.account(&key).lp_shares;
        let sent = self.world.lp_deposit(&owner, amount);
        let allowed = [
            Error::InsufficientCash,
            Error::InvalidInstruction,
            Error::PoolCash,
        ];
        if !outcome(sent, &allowed) {
            return;
        }
        let pool = self.world.pool_state();
        let minted = self.world.account(&key).lp_shares - held;
        assert_eq!(self.cash_due(&key), cash - i128::from(amount));
        assert_eq!(pool.cash, before.cash + amount as i64);
        assert_eq!(pool.shares, before.shares + minted);
        let (least, most) = Self::nav_bounds(&before);
        let fair = |nav: u128| u128::from(amount) * u128::from(before.shares) / nav;
        assert!(u128::from(minted) >= fair(most), "too few shares");
        assert!(least == 0 || u128::from(minted) <= fair(least), "too many");
    }

    fn lp_request_redeem(&mut self, who: usize) {
        let owner = self.owners[who].insecure_clone();
        let held = self.world.account(&owner.pubkey()).lp_shares;
        let shares = self.rng.below(held + 2);
        let sent = self.world.lp_request_redeem(&owner, shares);
        if shares == 0 || shares > held {
            assert_err(sent, Error::InvalidInstruction);
        } else {
            sent.expect("LpRequestRedeem");
            // The delay starts now: redeeming at once is refused.
            assert_err(self.world.lp_redeem(&owner), Error::RedeemLocked);
        }
    }

    fn lp_redeem(&mut self, who: usize) {
        let owner = self.owners[who].insecure_clone();
        let key = owner.pubkey();
        let account = self.world.account(&key);
        let shares = account.lp_redeem_shares.min(account.lp_shares);
        let cash = self.cash_due(&key);
        let before = self.world.pool_state();
        let sent = self.world.lp_redeem(&owner);
        if shares == 0 {
            return assert_err(sent, Error::InvalidInstruction);
        }
        let ready = account.lp_redeem_at + i64::from(REDEEM_DELAY);
        if self.now() < ready {
            return assert_err(sent, Error::RedeemLocked);
        }
        if self.now() >= ready + REDEEM_WINDOW {
            return assert_err(sent, Error::RedeemExpired);
        }
        if !outcome(sent, &[Error::PoolCash, Error::PoolUtilisation]) {
            return;
        }
        self.done.redeems += 1;
        let value = u128::try_from(self.cash_due(&key) - cash).unwrap();
        let pool = self.world.pool_state();
        let after = self.world.account(&key);
        assert_eq!(pool.cash as u128, before.cash as u128 - value);
        assert_eq!(pool.shares, before.shares - shares);
        assert_eq!(
            (after.lp_shares, after.lp_redeem_shares),
            (account.lp_shares - shares, 0)
        );
        let (least, most) = Self::nav_bounds(&before);
        let worth = |nav: u128| u128::from(shares) * nav / u128::from(before.shares);
        assert!(value >= worth(least) && value <= worth(most), "{value}");
    }

    fn donate(&mut self, who: usize) {
        let owner = self.owners[who].insecure_clone();
        let amount = 1 + self.rng.below(50 * USDC);
        let before = self.world.pool_state();
        if outcome(
            self.world.donate(&owner, amount),
            &[Error::InsufficientCash],
        ) {
            let pool = self.world.pool_state();
            assert_eq!(
                (pool.cash, pool.shares),
                (before.cash + amount as i64, before.shares)
            );
        }
    }

    fn collect_fees(&mut self) {
        let admin = self.world.env.payer.insecure_clone();
        let treasury = self.world.treasury.pubkey();
        let owed = self.world.pool_state().fees_owed;
        let cash = self.cash_due(&treasury);
        self.world
            .collect_fees_as(&admin, &treasury)
            .expect("CollectFees");
        assert_eq!(self.cash_due(&treasury), cash + i128::from(owed));
        assert_eq!(self.world.pool_state().fees_owed, 0);
    }

    fn request_withdrawal(&mut self, who: usize) {
        let owner = self.owners[who].insecure_clone();
        let key = owner.pubkey();
        let cash = self.cash_due(&key);
        let room = cash - i128::from(WITHDRAW_FEE);
        let amount = if room < 1 || self.rng.one_in(6) {
            room.max(0) as u64 + 1
        } else {
            1 + self.rng.below(room as u64)
        };
        let requested = self.world.ticket_of(&key).requested_total;
        let fees = self.world.pool_state().fees_owed;
        let sent = self.withdraw(who, amount);
        if i128::from(amount) > room {
            return assert_err(sent, Error::InsufficientCash);
        }
        sent.expect("RequestWithdrawal");
        self.done.requests += 1;
        assert_eq!(
            self.world.ticket_of(&key).requested_total,
            requested + amount
        );
        assert_eq!(self.world.pool_state().fees_owed, fees + WITHDRAW_FEE);
        assert_eq!(
            self.cash_due(&key),
            cash - i128::from(amount + WITHDRAW_FEE)
        );
    }

    /// `RequestWithdrawal`, keeping mainnet's copy of the ticket. The
    /// checkpoint account pays for one withdrawal commit per user and
    /// checkpoint period; later requests wait for the next checkpoint.
    fn withdraw(&mut self, who: usize, amount: u64) -> Sent {
        let owner = self.owners[who].insecure_clone();
        let key = owner.pubkey();
        let period = self.world.checkpoint_state().complete_id + 1;
        let commits = self.world.ticket_of(&key).paid_period != period;
        let sent = self.world.request_withdrawal(&owner, amount);
        if sent.is_ok() {
            if commits {
                self.l1_tickets[who] = self.world.env.data(&ticket(&key));
            } else {
                self.done.deferred += 1;
                assert_eq!(
                    self.world.account(&key).flags & (USER_DIRTY | USER_TICKET_AHEAD),
                    USER_DIRTY | USER_TICKET_AHEAD,
                    "a request that waits must be carried by the next checkpoint"
                );
            }
            assert_eq!(self.world.ticket_of(&key).paid_period, period);
        }
        sent
    }

    fn checkpoint(&mut self) {
        let before = self.money();
        self.world.begin().expect("BeginCheckpoint");
        for who in 0..self.owners.len() {
            let key = self.key(who);
            let flags = self.world.account(&key).flags;
            if flags & USER_DIRTY != 0 {
                self.world.checkpoint_user(&key).expect("CheckpointUser");
                self.l1_users[who] = self.world.env.data(&user(&key));
                if flags & USER_TICKET_AHEAD != 0 {
                    self.l1_tickets[who] = self.world.env.data(&ticket(&key));
                }
                assert_eq!(self.world.account(&key).flags & USER_TICKET_AHEAD, 0);
            } else {
                assert_err(self.world.checkpoint_user(&key), Error::NothingToCheckpoint);
            }
        }
        self.world.finish().expect("FinishCheckpoint");
        self.l1_shared = [pool(), series(), checkpoint()].map(|a| self.world.env.data(&a));
        self.done.checkpoints += 1;
        // `CheckpointUser` credits pending deposits; nothing else moves.
        let after = self.money();
        assert_eq!(after[..7], before[..7], "a checkpoint moved pool money");
    }

    /// `PayWithdrawal` as mainnet runs it: against the committed copies.
    fn pay(&mut self, who: usize) {
        let key = self.key(who);
        let live = [user(&key), ticket(&key), checkpoint()].map(|a| (a, self.world.env.data(&a)));
        self.world
            .env
            .set_data(user(&key), self.l1_users[who].clone());
        self.world
            .env
            .set_data(ticket(&key), self.l1_tickets[who].clone());
        self.world
            .env
            .set_data(checkpoint(), self.l1_shared[2].clone());
        self.world.as_mainnet_copies(&key);
        let record = self.world.account(&key);
        let tokens = self.world.wallet_tokens(&key);
        let paid = self.world.receipt_of(&key).paid_total;
        self.world.pay(&key).expect("PayWithdrawal");
        let receipt = self.world.receipt_of(&key);
        let amount = receipt.paid_total - paid;
        assert_eq!(self.world.wallet_tokens(&key), tokens + amount);
        assert!(receipt.paid_total <= self.world.ticket_of(&key).requested_total);
        assert!(
            receipt.paid_total
                <= record.ckpt_limit + (receipt.deposited_total - record.ckpt_deposits),
            "paid beyond what the checkpoint vouched for"
        );
        self.done.held_back +=
            u32::from(receipt.paid_total < self.world.ticket_of(&key).requested_total);
        if amount > 0 {
            self.done.payouts += 1;
            // A second run pays nothing.
            self.world.pay(&key).expect("PayWithdrawal again");
            assert_eq!(self.world.receipt_of(&key).paid_total, paid + amount);
        }
        self.world.as_rollup_copies(&key);
        for (address, data) in live {
            self.world.env.set_data(address, data);
        }
    }

    // ---- series

    /// Samples the fixing of `slot` to completion while the price drifts
    /// toward somewhere between 55% and 160% of where it started, then
    /// finalises the series.
    fn fix(&mut self, slot: u8) {
        let listed = self.world.series_at(slot);
        let asset = listed.asset;
        if self.now() < listed.expiry - FIXING_WINDOW {
            assert_err(self.world.sample(slot), Error::OutsideWindow);
            self.world.env.set_time(listed.expiry - FIXING_WINDOW);
        }
        let target = BASE[asset as usize] * (55 + self.rng.below(106) as i64) / 100;
        let quote = self.world.quote_at(slot);
        // Samples a board that survived a reset already holds still count.
        let taken = if quote.series_id == listed.id {
            quote.fix_n
        } else {
            0
        };
        let reporter = self.world.reporter.insecure_clone();
        for _ in taken..MIN_SAMPLES {
            self.world.tick(SAMPLE_SPACING);
            // Up to 1.2% toward the target and 0.2% of noise: inside the
            // 1.5% a post may move after ten seconds.
            let last = self.world.prices[asset as usize];
            let step = (target - last).clamp(-last * 12 / 1_000, last * 12 / 1_000);
            let next = last + step + last * (self.rng.below(41) as i64 - 20) / 10_000;
            let both = [self.price_ix(asset, next), self.world.sample_ix(slot)];
            self.world
                .env
                .send_all(&both, &[&reporter])
                .expect("PostPrice and Sample");
            self.world.prices[asset as usize] = next;
        }
        assert_eq!(self.world.quote_at(slot).fix_n, MIN_SAMPLES);
        if self.now() < listed.expiry {
            assert_err(self.world.finalize(slot), Error::NotExpired);
            self.world.env.set_time(listed.expiry);
        }
        self.world.finalize(slot).expect("Finalize");
        assert_eq!(self.world.series_at(slot).state, SERIES_SETTLED);
        let quote = self.world.quote_at(slot);
        assert_eq!(quote.settle_price, quote.fix_sum / u64::from(quote.fix_n));
        self.done.fixings += 1;
    }

    /// Nobody samples: a day after expiry the series falls back, unless its
    /// fixing already has its samples.
    fn fall_back(&mut self, slot: u8) {
        let listed = self.world.series_at(slot);
        let short = {
            let quote = self.world.quote_at(slot);
            quote.series_id != listed.id || quote.fix_n < MIN_SAMPLES
        };
        let deadline = listed.expiry + FALLBACK_AFTER;
        if self.now() < deadline {
            self.world.env.set_time(deadline - 1);
            if short {
                assert_err(self.world.finalize(slot), Error::FixingIncomplete);
            }
            self.world.env.set_time(deadline);
        }
        // From the deadline nothing turns a fallback into a late fixing.
        assert_err(self.world.sample(slot), Error::OutsideWindow);
        self.world.finalize(slot).expect("Finalize");
        let state = self.world.series_at(slot).state;
        if short {
            assert_eq!(state, SERIES_FALLBACK);
            self.done.fallbacks += 1;
        } else {
            assert_eq!(state, SERIES_SETTLED);
        }
    }

    fn expire(&mut self) {
        let slot = if self.rng.one_in(4) {
            SLOTS[self.rng.below(3) as usize].0
        } else {
            // The one that expires first, so the others stay open.
            let mut slots = SLOTS.map(|s| s.0);
            slots.sort_by_key(|s| self.world.series_at(*s).expiry);
            slots[0]
        };
        self.end_series(slot);
    }

    /// Brings the series in `slot` to its end, pays everyone in it and
    /// lists the next one there.
    fn end_series(&mut self, slot: u8) {
        let listed = self.world.series_at(slot);
        let quote = self.world.quote_at(slot);
        let fixed = listed.state == SERIES_SETTLED
            && quote.series_id == listed.id
            && quote.settle_price != 0;
        match listed.state {
            SERIES_FREE | SERIES_FALLBACK => {}
            _ if fixed => {}
            // A series that was fixed once never falls back.
            SERIES_SETTLED => self.fix(slot),
            // One never fixed that nobody samples, or whose deadline comes
            // before a whole fixing could be sampled, falls back.
            _ if self.rng.one_in(5)
                || self.now() + SAMPLE_SPACING * i64::from(MIN_SAMPLES)
                    >= listed.expiry + FALLBACK_AFTER =>
            {
                self.fall_back(slot)
            }
            _ => self.fix(slot),
        }
        let listed = self.world.series_at(slot);
        let quote = self.world.quote_at(slot);
        if listed.positions > 0 {
            // The keeper cannot list over a series people still hold.
            let keeper = self.world.keeper.insecure_clone();
            let expiry = self.now() + 3 * HOUR;
            let sent = self.world.list_as(
                &keeper,
                slot,
                listed.asset,
                expiry,
                expiry - FIXING_WINDOW,
                MAX_CAP,
                SERIES_ROOM,
            );
            assert_err(sent, Error::SlotBusy);
        }
        for who in 0..self.owners.len() {
            let key = self.key(who);
            let account = self.world.account(&key);
            for (index, position) in account.positions.iter().enumerate() {
                if position.state == POSITION_EMPTY || position.slot != slot {
                    continue;
                }
                let (n, strike) = (position.notional, position.strike);
                let lock = payoff::lock(n, position.cap_bps).unwrap();
                let expected = if listed.state == SERIES_FALLBACK {
                    self.done.principal_returned += 1;
                    n
                } else {
                    self.done.settled += 1;
                    let paid = payoff::payoff(
                        quote.settle_price,
                        strike,
                        n,
                        position.buffer_bps,
                        position.cap_bps,
                    )
                    .unwrap();
                    // The float twin the service and the app use agrees.
                    let float = pricing::mark::payoff(
                        quote.settle_price as f64 / strike as f64,
                        f64::from(position.buffer_bps) / 1e4,
                        f64::from(position.cap_bps) / 1e4,
                    ) * n as f64;
                    assert!((paid as f64 - float).abs() <= 2.0 + n as f64 * 2e-9);
                    paid
                };
                assert!(expected <= n + lock, "paid more than was set aside");
                assert!(expected >= payoff::floor(n, position.buffer_bps).unwrap());
                let cash = self.cash_due(&key);
                self.world
                    .settle(&key, index as u8)
                    .expect("SettlePosition");
                assert_eq!(self.cash_due(&key), cash + i128::from(expected));
                assert_err(self.world.settle(&key, index as u8), Error::NoPosition);
            }
        }
        assert_eq!(self.world.series_at(slot).positions, 0);
        self.list(slot);
    }

    /// A rollup reset: every delegated account is back at what mainnet
    /// holds, so withdrawals waiting for a checkpoint are undone. Receipts
    /// never leave mainnet. Half the time the ephemeral board is lost too.
    fn reset(&mut self) {
        for who in 0..self.owners.len() {
            let key = self.key(who);
            self.world
                .env
                .set_data(user(&key), self.l1_users[who].clone());
            self.world
                .env
                .set_data(ticket(&key), self.l1_tickets[who].clone());
        }
        for (address, data) in [pool(), series(), checkpoint()]
            .into_iter()
            .zip(self.l1_shared.clone())
        {
            self.world.env.set_data(address, data);
        }
        if self.rng.one_in(2) {
            let mut data = self.world.env.data(&board());
            data[16..].fill(0);
            self.world.env.set_data(board(), data);
        }
        self.done.resets += 1;
    }

    // ---- the invariants

    fn check(&self) {
        let pool = self.world.pool_state();
        let table = self.world.env.get::<SeriesTable>(&series());
        let ckpt = self.world.checkpoint_state();
        assert!(pool.cash >= 0, "the pool's free cash went negative");
        let (mut locked, mut escrow, mut floors) = (0u64, 0u64, 0u64);
        let mut per_slot = [(0u64, 0u32); MAX_SERIES];
        let (mut claims, mut wallets, mut shares) = (0i128, 0u64, 0u64);
        let (mut dirty, mut payable_now) = (0u64, 0u128);
        for (who, owner) in self.owners.iter().enumerate() {
            let key = owner.pubkey();
            let account = self.world.account(&key);
            let receipt = self.world.receipt_of(&key);
            let ticket = self.world.ticket_of(&key);
            for position in &account.positions {
                if position.state == POSITION_EMPTY {
                    assert_eq!(*position, Position::EMPTY);
                    continue;
                }
                let listed = table.series[position.slot as usize];
                assert_eq!(
                    listed.id, position.series_id,
                    "a position without its series"
                );
                assert_eq!(listed.expiry, position.expiry);
                assert!(position.cap_bps <= listed.max_cap_bps && position.strike > 0);
                locked += payoff::lock(position.notional, position.cap_bps).unwrap();
                escrow += position.notional;
                floors += payoff::floor(position.notional, position.buffer_bps).unwrap();
                per_slot[position.slot as usize].0 += position.notional;
                per_slot[position.slot as usize].1 += 1;
            }
            assert!(
                receipt.paid_total <= ticket.requested_total,
                "paid more than asked"
            );
            assert!(account.withdraw_debited_total <= ticket.requested_total);
            assert!(account.credited_deposits <= receipt.deposited_total);
            let claim = self.claim(&key);
            assert!(claim >= 0, "user {who} was paid what others own: {claim}");
            claims += claim;
            wallets += self.world.wallet_tokens(&key);
            shares += account.lp_shares;
            dirty += u64::from(account.flags & USER_DIRTY != 0);
            let record = read::<User>(&self.l1_users[who]);
            let committed = read::<Ticket>(&self.l1_tickets[who]);
            assert!(committed.requested_total <= ticket.requested_total);
            payable_now += u128::from(payable(&record, &committed, &receipt));
        }
        // 1. The pool's totals are the sums over open positions.
        assert_eq!(
            (pool.locked, pool.escrow, pool.min_liability),
            (locked, escrow, floors)
        );
        for (slot, listed) in table.series.iter().enumerate() {
            assert_eq!((listed.open_notional, listed.positions), per_slot[slot]);
            assert!(listed.open_notional <= listed.max_notional);
        }
        // 3. The vault holds exactly what is owed.
        let vault = self.world.vault_tokens();
        let owed = claims
            + i128::from(pool.cash)
            + i128::from(locked)
            + i128::from(escrow)
            + i128::from(pool.fees_owed);
        assert_eq!(i128::from(vault), owed, "the vault and the books disagree");
        assert_eq!(vault + wallets, self.minted, "tokens appeared or vanished");
        // Mainnet could pay every committed record at once.
        assert!(payable_now <= u128::from(vault));
        assert_eq!(pool.shares, shares + DEAD_SHARES);
        assert_eq!((ckpt.in_progress, ckpt.dirty_users), (0, dirty));
    }

    fn step(&mut self) {
        self.tick();
        let who = self.rng.below(self.owners.len() as u64) as usize;
        match self.rng.below(100) {
            0..=7 => self.deposit(who),
            8..=37 => self.buy(who),
            38..=46 => self.request_exit(who),
            47..=48 => self.cancel_exit(who),
            49..=58 => self.fill_exit(),
            59..=62 => self.lp_deposit(who),
            63..=65 => self.lp_request_redeem(who),
            66..=69 => self.lp_redeem(who),
            70 => self.donate(who),
            71..=72 => self.collect_fees(),
            73..=78 => {
                self.request_withdrawal(who);
                // Often the payout action follows at once, before any
                // checkpoint has seen what the account gained.
                if self.rng.one_in(2) {
                    self.pay(who);
                }
            }
            79..=84 => self.checkpoint(),
            85..=89 => self.pay(who),
            90..=94 => self.expire(),
            95..=96 => self.reset(),
            _ => self.buy(who),
        }
        self.check();
    }

    /// Every series ends, everyone asks for all they have, and after one
    /// checkpoint mainnet has paid all of it: what the vault still holds is
    /// the pool's own money and less than a withdrawal fee per user.
    fn wind_down(&mut self) {
        for (slot, _) in SLOTS {
            if self.world.series_at(slot).positions > 0 {
                self.tick();
                self.end_series(slot);
                self.check();
            }
        }
        let pool = self.world.pool_state();
        assert_eq!((pool.locked, pool.escrow, pool.min_liability), (0, 0, 0));
        self.tick();
        for who in 0..self.owners.len() {
            let owner = self.owners[who].insecure_clone();
            let room = self.cash_due(&owner.pubkey()) - i128::from(WITHDRAW_FEE);
            if room > 0 {
                self.withdraw(who, room as u64).expect("RequestWithdrawal");
            }
        }
        self.checkpoint();
        let mut left = 0;
        for who in 0..self.owners.len() {
            self.pay(who);
            let key = self.key(who);
            let claim = self.claim(&key);
            assert!(
                claim <= i128::from(WITHDRAW_FEE),
                "user {who} is owed {claim}"
            );
            // Whoever is not in debt after a reset got all they asked for.
            if self.world.cash(&key) >= 0 {
                let asked = self.world.ticket_of(&key).requested_total;
                assert_eq!(self.world.receipt_of(&key).paid_total, asked);
            }
            left += claim;
        }
        self.check();
        let pool = self.world.pool_state();
        assert_eq!(
            i128::from(self.world.vault_tokens()),
            i128::from(pool.cash) + i128::from(pool.fees_owed) + left
        );
    }
}

fn walk(seed: u64) -> Done {
    let mut walk = Walk::new(seed);
    for _ in 0..STEPS {
        walk.step();
    }
    walk.wind_down();
    eprintln!("seed {seed}: {:?}", walk.done);
    walk.done
}

/// Eleven seeds, each on its own thread. Every walk must have been busy, and
/// between them every rarer path ran too: an exit filled, a series that
/// fell back and returned principal, a provider redeemed, a buy stopped at
/// the utilisation limit, a payout held back until a checkpoint. (Three
/// walks were enough until the exit ramp made exit gains small in the
/// walk's short-lived series; held-back payouts then came up once in three
/// walks, so five more walks run instead of lowering the floor. Once a
/// fixing still short at its deadline had to fall back instead of being
/// sampled late, fewer series settled at a gain and held-back payouts came
/// up twice in eight walks; the first three seeds after 7 whose walks hold
/// a payout back (10, 13 and 14) run as well.)
#[test]
fn money_is_conserved_over_seeded_walks() {
    let seeds = [1u64, 2, 0xB0FFE2, 3, 4, 5, 6, 7, 10, 13, 14];
    let walks: Vec<Done> = std::thread::scope(|scope| {
        let running: Vec<_> = seeds
            .iter()
            .map(|seed| scope.spawn(move || walk(*seed)))
            .collect();
        running
            .into_iter()
            .map(|handle| handle.join().expect("a walk failed"))
            .collect()
    });
    let mut rare = [0u32; 6];
    for done in &walks {
        assert!(done.buys >= 20 && done.refused_buys >= 5, "{done:?}");
        assert!(done.settled >= 10 && done.fixings >= 5, "{done:?}");
        assert!(done.refused_posts >= 30, "{done:?}");
        assert!(done.checkpoints >= 10 && done.resets >= 3, "{done:?}");
        assert!(done.requests >= 5 && done.payouts >= 3, "{done:?}");
        assert!(done.deferred >= 1, "{done:?}");
        let counts = [
            done.fills,
            done.fallbacks,
            done.principal_returned,
            done.redeems,
            done.at_the_limit,
            done.held_back,
        ];
        for (sum, count) in rare.iter_mut().zip(counts) {
            *sum += count;
        }
    }
    assert!(rare.iter().all(|count| *count >= 3), "{rare:?}");
}
