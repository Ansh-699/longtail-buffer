#![cfg(feature = "runtime-tests")]
//! The board, series, buying, the fixing and settlement, in local mode.

mod common;
use common::*;
use core::mem::offset_of;

const CAPS: [u16; 3] = [2_100, 1_120, 640];
const N: u64 = 100 * USDC;
const PX: i64 = 150 * USDC as i64;
const POOL: u64 = 10_000 * USDC;
/// What `N` locks at the 10% tier's cap, and the protocol fee on it.
const LOCK: u64 = 11_200_000;
const FEE: u64 = 100_000;

/// A pool of 10,000 USDC, a SOL series in slot 0 expiring in 7 days and
/// quoted at `CAPS`, and alice with 1,000 USDC deposited.
fn setup() -> (World, Keypair, i64) {
    let mut world = World::new();
    world.provider(21, POOL);
    let alice = world.user(11, 1_000 * USDC);
    let expiry = world.list(0, SOL, 7);
    world.refresh();
    world.quote(0, CAPS).unwrap();
    (world, alice, expiry)
}

// ---- the board

#[test]
fn the_board_is_created_once_by_the_keeper() {
    let mut world = World::bare();
    world.init_config(LOCAL).unwrap();
    world.set_roles().unwrap();
    world.init_singletons().unwrap();
    let stranger = world.env.funded(Keypair::new());
    assert_err(world.init_board_as(&stranger), Error::Unauthorized);
    let reporter = world.reporter.insecure_clone();
    assert_err(world.init_board_as(&reporter), Error::Unauthorized);

    // Some other address as the board, the board of another nonce, no
    // nonce, or one of all zeros (what the checkpoint keeps for "none").
    let keeper = world.keeper.insecure_clone();
    for (board, data) in [
        (Address::new_from_array([50; 32]), BOARD_NONCE.to_vec()),
        (board_at(b"board-02"), BOARD_NONCE.to_vec()),
        (board(), vec![]),
        (board_at(&[0; 8]), vec![0; 8]),
    ] {
        let wrong = world.env.ix(
            [&[INIT_BOARD][..], &data].concat(),
            vec![
                ws(keeper.pubkey()),
                r(config()),
                w(checkpoint()),
                w(board),
                r(SYSTEM),
                w(MAGIC_VAULT),
                r(MAGIC_PROGRAM),
            ],
        );
        let refused = world.env.send(wrong, &[&keeper]).unwrap_err();
        assert!(
            [
                code(KitError::InvalidAccount),
                code(KitError::InvalidInstruction),
                code(KitError::InvalidValue)
            ]
            .iter()
            .any(|c| refused.contains(c)),
            "{refused}"
        );
    }
    assert_eq!(world.stored_board_nonce(), [0; 8]);

    // The board is `["board", nonce]` and the checkpoint account keeps the
    // nonce: every other instruction finds the board through it.
    world.init_board().unwrap();
    let data = world.env.data(&board());
    assert_eq!(
        (&data[..8], data[8], data.len()),
        (&b"BUFBOARD"[..], 1, size_of::<Board>())
    );
    assert_eq!(world.env.owner(&board()), Some(ID));
    assert_eq!(world.stored_board_nonce(), BOARD_NONCE);

    // Sending it again changes nothing, whatever nonce it carries: the
    // keeper does so at every start, and a board that exists is never
    // replaced. It must name the board the checkpoint account keeps.
    world.set_asset(SOL, 1, 5_000, POOL).unwrap();
    world.post_price(SOL, PX);
    let before = world.env.data(&board());
    world.init_board().unwrap();
    let admin = world.env.payer.insecure_clone();
    world.init_board_as(&admin).unwrap();
    world.init_board_at(&keeper, b"board-02").unwrap();
    assert!(!world.env.exists(&board_at(b"board-02")));
    assert_eq!(world.env.data(&board()), before);
    assert_eq!(world.stored_board_nonce(), BOARD_NONCE);
    let mut without = world.init_board_ix(&keeper.pubkey(), b"board-02");
    without.accounts.pop();
    assert_err(
        world.env.send(without.clone(), &[&keeper]),
        ProgramError::NotEnoughAccountKeys,
    );
    without.accounts.push(r(board_at(b"board-02")));
    assert_err(
        world.env.send(without, &[&keeper]),
        KitError::InvalidAccount,
    );
}

/// Every instruction that reads the board finds it through the nonce the
/// checkpoint account keeps, whatever that is (the other tests all use
/// `BOARD_NONCE`): posts, quotes, the mark, listing, buying, the pool's
/// value, an exit, the fixing and settlement.
#[test]
fn every_reader_finds_the_board_through_the_checkpoints_nonce() {
    let mut world = World::bare();
    world.board_nonce = *b"board-77";
    world.setup(LOCAL);
    assert_eq!(world.stored_board_nonce(), *b"board-77");
    assert!(!world.env.exists(&board()));
    world.post_price(SOL, PX);
    world.provider(21, POOL);
    let alice = world.user(11, 1_000 * USDC);
    let key = alice.pubkey();
    world.list(0, SOL, 7);
    world.refresh();
    world.quote(0, CAPS).unwrap();
    world.buy(&alice, 0, B10, N, 0).unwrap();
    world.buy(&alice, 0, B10, N, 0).unwrap();
    world.post_mark(world.pool_state().min_liability).unwrap();
    world.lp_deposit(&alice, 10 * USDC).unwrap();
    world.request_exit(&alice, 1, 1).unwrap();
    world.fill_exit(&key, 1, N).unwrap();
    world.fix(0);
    world.settle(&key, 0).unwrap();
    assert_eq!(world.account(&key).positions[0].state, POSITION_EMPTY);
    // The board of another nonce is no board, even a real one.
    world.board_nonce = BOARD_NONCE;
    assert_err(world.post_now(SOL, PX), KitError::InvalidAccount);
}

#[test]
fn a_price_post_carries_volatility_and_drift() {
    let mut world = World::new();
    let reporter = world.reporter.insecure_clone();
    world.tick(1);
    let now = world.env.now;
    world
        .post_price_as(&reporter, SOL, PX + 500_000, 300_000, now, 7_250, -1_200)
        .unwrap();
    let asset = world.board_state().assets[SOL as usize];
    assert_eq!(
        asset.slot,
        Slot {
            value: PX + 500_000,
            confidence: 300_000,
            publish_time: now,
            sequence: 2
        }
    );
    assert_eq!((asset.vol_bps, asset.fwd_bps), (7_250, -1_200));
    // The other asset is untouched.
    assert_eq!(
        world.board_state().assets[BTC as usize].slot.value,
        90_000 * USDC as i64
    );
}

#[test]
fn only_a_reporter_posts_and_only_inside_the_caps() {
    let mut world = World::new();
    let reporter = world.reporter.insecure_clone();
    let keeper = world.keeper.insecure_clone();
    let admin = world.env.payer.insecure_clone();
    world.tick(1);
    let now = world.env.now;
    for signer in [&keeper, &admin] {
        assert_err(
            world.post_price_as(signer, SOL, PX, 0, now, 8_000, 0),
            Error::Unauthorized,
        );
    }
    // The reporter named but not signing.
    let mut data = vec![POST_PRICE, SOL];
    data.extend_from_slice(&PX.to_le_bytes());
    data.extend_from_slice(&[0; 8]);
    data.extend_from_slice(&now.to_le_bytes());
    data.extend_from_slice(&[0; 8]);
    let unsigned = world.env.ix(
        data,
        vec![
            r(reporter.pubkey()),
            r(config()),
            r(checkpoint()),
            w(board()),
        ],
    );
    assert_err(world.env.send(unsigned, &[&keeper]), Error::Unauthorized);

    let post = |world: &mut World, asset, price, confidence, time, fwd| {
        world.post_price_as(&reporter, asset, price, confidence, time, 8_000, fwd)
    };
    assert_err(
        post(&mut world, 16, PX, 0, now, 0),
        Error::InvalidInstruction,
    );
    assert_err(post(&mut world, 2, PX, 0, now, 0), Error::AssetDisabled);
    for fwd in [MAX_FWD_BPS + 1, -MAX_FWD_BPS - 1, i32::MIN] {
        assert_err(
            post(&mut world, SOL, PX, 0, now, fwd),
            Error::InvalidInstruction,
        );
    }
    // rollup-kit's post checks. SOL was last posted two seconds ago, so it
    // may move 0.5% plus 0.1% a second: 0.7%.
    assert_eq!(
        world.board_state().assets[SOL as usize].slot.publish_time,
        now - 2
    );
    assert_err(post(&mut world, SOL, 0, 0, now, 0), KitError::InvalidValue);
    assert_err(
        post(&mut world, SOL, -PX, 0, now, 0),
        KitError::InvalidValue,
    );
    assert_err(
        post(&mut world, SOL, PX * 1_007 / 1_000 + 1, 0, now, 0),
        KitError::MoveTooLarge,
    );
    assert_err(
        post(&mut world, SOL, PX * 993 / 1_000 - 1, 0, now, 0),
        KitError::MoveTooLarge,
    );
    assert_err(
        post(&mut world, SOL, PX, PX as u64 / 100 + 1, now, 0),
        KitError::ConfidenceTooWide,
    );
    // Not newer than the last post, or more than two seconds ahead.
    assert_err(
        post(&mut world, SOL, PX, 0, now - 2, 0),
        KitError::StalePost,
    );
    assert_err(
        post(&mut world, SOL, PX, 0, now + 3, 0),
        KitError::StalePost,
    );
    assert_eq!(world.board_state().assets[SOL as usize].slot.sequence, 1);
    post(
        &mut world,
        SOL,
        PX * 1_007 / 1_000,
        PX as u64 / 100,
        now,
        MAX_FWD_BPS,
    )
    .unwrap();
    post(&mut world, SOL, PX, 0, now + 2, -MAX_FWD_BPS).unwrap();

    // The second reporter key works too; an unset one (all zeros) never does.
    let second = world.env.funded(Keypair::new());
    assert_err(
        world.post_price_as(&second, BTC, 90_000 * USDC as i64, 0, now, 0, 0),
        Error::Unauthorized,
    );
    let mut data = vec![SET_ROLES];
    data.extend_from_slice(&[0; 64]);
    data.extend_from_slice(reporter.pubkey().as_ref());
    data.extend_from_slice(second.pubkey().as_ref());
    data.extend_from_slice(&[0; 64]);
    data.extend_from_slice(&[10, 0, 50, 0, 0x40, 0x1f]);
    data.extend_from_slice(&[0; 12]);
    let roles = world.env.ix(data, vec![rs(admin.pubkey()), w(config())]);
    world.env.send_payer(roles).unwrap();
    world
        .post_price_as(&second, BTC, 90_000 * USDC as i64, 0, now, 0, 0)
        .unwrap();
}

#[test]
fn quotes_are_posted_per_series_within_its_cap_limit() {
    let (mut world, _alice, _expiry) = setup();
    let reporter = world.reporter.insecure_clone();
    let keeper = world.keeper.insecure_clone();
    world.list(5, BTC, 30);
    world.tick(3);
    let now = world.env.now;
    world
        .quotes_as(&reporter, &[(0, [1, 2, 3]), (5, [3_000, 0, 250])])
        .unwrap();
    let quote = world.quote_at(0);
    assert_eq!((quote.cap_bps, quote.quote_time), ([1, 2, 3], now));
    let quote = world.quote_at(5);
    assert_eq!((quote.cap_bps, quote.quote_time), ([3_000, 0, 250], now));
    assert_eq!(world.quote_at(1), Quote::EMPTY);

    assert_err(world.quotes_as(&keeper, &[(0, CAPS)]), Error::Unauthorized);
    // No quote, too many, a slot beyond the table, a free slot, a cap over
    // the series' limit of 30%.
    assert_err(world.quotes_as(&reporter, &[]), Error::InvalidInstruction);
    let many: Vec<_> = (0..=MAX_QUOTES_PER_POST).map(|_| (0u8, CAPS)).collect();
    assert_err(world.quotes_as(&reporter, &many), Error::InvalidInstruction);
    assert_err(
        world.quotes_as(&reporter, &[(128, CAPS)]),
        Error::InvalidInstruction,
    );
    assert_err(
        world.quotes_as(&reporter, &[(1, CAPS)]),
        Error::SeriesClosed,
    );
    for caps in [[3_001, 0, 0], [0, 3_001, 0], [0, 0, u16::MAX]] {
        assert_err(
            world.quotes_as(&reporter, &[(0, caps)]),
            Error::CapAboveLimit,
        );
    }
    // One bad quote refuses the whole post.
    assert_err(
        world.quotes_as(&reporter, &[(0, CAPS), (5, [3_001, 0, 0])]),
        Error::CapAboveLimit,
    );
    assert_eq!(world.quote_at(0).cap_bps, [1, 2, 3]);
    // Bytes after the last quote, or a count larger than the data.
    let accounts = vec![
        rs(reporter.pubkey()),
        r(config()),
        r(series()),
        r(checkpoint()),
        w(board()),
    ];
    for data in [
        vec![POST_QUOTES, 1, 0, 1, 0, 2, 0, 3, 0, 9],
        vec![POST_QUOTES, 2, 0, 1, 0, 2, 0, 3, 0],
    ] {
        let ix = world.env.ix(data, accounts.clone());
        assert_err(
            world.env.send(ix, &[&reporter]),
            KitError::InvalidInstruction,
        );
    }
    // A full post of 32 quotes fits one transaction.
    let full: Vec<_> = (0..MAX_QUOTES_PER_POST).map(|_| (0u8, CAPS)).collect();
    world.quotes_as(&reporter, &full).unwrap();
    assert_eq!(world.quote_at(0).cap_bps, CAPS);
}

// ---- series

#[test]
fn listing_sets_the_terms_and_clears_the_board_slot() {
    let (mut world, _alice, expiry) = setup();
    let listed = world.series_at(0);
    assert_eq!(
        listed,
        Series {
            id: 1,
            asset: SOL,
            state: SERIES_OPEN,
            max_cap_bps: 3_000,
            expiry,
            buy_until: expiry - FIXING_WINDOW,
            open_notional: 0,
            max_notional: 100_000 * USDC,
            positions: 0,
            _pad: [0; 4],
            crank_nonce: [0; 8],
            _reserved: [0; 8],
        }
    );
    assert_eq!(world.series_at(1).state, SERIES_FREE);
    // The admin may list too; ids count up across slots.
    let admin = world.env.payer.insecure_clone();
    let now = world.env.now;
    world
        .list_as(&admin, 127, BTC, now + 30 * DAY, now + DAY, 5_000, USDC)
        .unwrap();
    let listed = world.series_at(127);
    assert_eq!(
        (listed.id, listed.asset, listed.max_cap_bps),
        (2, BTC, 5_000)
    );
    assert_eq!((listed.buy_until, listed.max_notional), (now + DAY, USDC));
}

#[test]
fn listing_refusals() {
    let (mut world, _alice, _expiry) = setup();
    let keeper = world.keeper.insecure_clone();
    let reporter = world.reporter.insecure_clone();
    let stranger = world.env.funded(Keypair::new());
    let now = world.env.now;
    let (expiry, until) = (now + 7 * DAY, now + 6 * DAY);
    for signer in [&reporter, &stranger] {
        assert_err(
            world.list_as(signer, 1, SOL, expiry, until, 3_000, N),
            Error::Unauthorized,
        );
    }
    let list = |world: &mut World, slot, asset, expiry, until, cap, notional| {
        world.list_as(&keeper, slot, asset, expiry, until, cap, notional)
    };
    assert_err(
        list(&mut world, 128, SOL, expiry, until, 3_000, N),
        Error::InvalidInstruction,
    );
    assert_err(
        list(&mut world, 1, 16, expiry, until, 3_000, N),
        Error::InvalidInstruction,
    );
    assert_err(
        list(&mut world, 1, 2, expiry, until, 3_000, N),
        Error::AssetDisabled,
    );
    // Buying must end in the future and before the fixing window opens.
    assert_err(
        list(&mut world, 1, SOL, expiry, now, 3_000, N),
        Error::InvalidInstruction,
    );
    assert_err(
        list(
            &mut world,
            1,
            SOL,
            expiry,
            expiry - FIXING_WINDOW + 1,
            3_000,
            N,
        ),
        Error::InvalidInstruction,
    );
    assert_err(
        list(&mut world, 1, SOL, now + FIXING_WINDOW, now + 1, 3_000, N),
        Error::InvalidInstruction,
    );
    assert_err(
        list(&mut world, 1, SOL, expiry, until, 3_000, 0),
        Error::InvalidInstruction,
    );
    // The asset's limits: caps to 50%, 1,000,000 USDC a series.
    assert_err(
        list(&mut world, 1, SOL, expiry, until, 0, N),
        Error::CapAboveLimit,
    );
    assert_err(
        list(&mut world, 1, SOL, expiry, until, 5_001, N),
        Error::CapAboveLimit,
    );
    assert_err(
        list(
            &mut world,
            1,
            SOL,
            expiry,
            until,
            3_000,
            1_000_000 * USDC + 1,
        ),
        Error::SeriesFull,
    );
    // Slot 0 holds a series that can still be bought.
    assert_err(
        list(&mut world, 0, SOL, expiry, until, 3_000, N),
        Error::SlotBusy,
    );
    assert_eq!(world.series_at(1).state, SERIES_FREE);
    assert_eq!(world.series_at(0).id, 1);

    list(
        &mut world,
        1,
        SOL,
        now + FIXING_WINDOW + 1,
        now + 1,
        5_000,
        1_000_000 * USDC,
    )
    .expect("the limits themselves are allowed");
    // A disabled asset gets no new series.
    world.set_asset(SOL, 0, 5_000, POOL).unwrap();
    assert_err(
        list(&mut world, 2, SOL, expiry, until, 3_000, N),
        Error::AssetDisabled,
    );
}

#[test]
fn a_slot_is_reused_only_when_nobody_holds_a_position_in_it() {
    let (mut world, alice, expiry) = setup();
    let key = alice.pubkey();
    world.buy(&alice, 0, B10, N, 0).unwrap();
    let keeper = world.keeper.insecure_clone();
    let relist = |world: &mut World| {
        let now = world.env.now;
        world.list_as(&keeper, 0, BTC, now + 30 * DAY, now + DAY, 2_000, N)
    };
    assert_err(relist(&mut world), Error::SlotBusy);
    // Past the end of buying, and settled: still held.
    world.fix(0);
    assert_eq!(world.series_at(0).state, SERIES_SETTLED);
    assert_err(relist(&mut world), Error::SlotBusy);
    world.settle(&key, 0).unwrap();
    assert_eq!(world.series_at(0).positions, 0);
    assert_ne!(world.quote_at(0), Quote::EMPTY);

    relist(&mut world).expect("ListSeries into a settled, empty slot");
    let listed = world.series_at(0);
    assert_eq!(
        (listed.id, listed.asset, listed.state),
        (2, BTC, SERIES_OPEN)
    );
    assert_eq!((listed.open_notional, listed.positions), (0, 0));
    assert!(listed.expiry > expiry);
    assert_eq!(
        world.quote_at(0),
        Quote::empty(2),
        "old caps and fixing are gone"
    );

    // A series nobody bought can be replaced once its buying has ended.
    let unsold = world.list(3, SOL, 7);
    assert_err(
        world.list_as(&keeper, 3, SOL, unsold + DAY, unsold, 3_000, N),
        Error::SlotBusy,
    );
    world.env.set_time(unsold - FIXING_WINDOW);
    let now = world.env.now;
    world
        .list_as(&keeper, 3, SOL, now + 7 * DAY, now + DAY, 3_000, N)
        .unwrap();
    assert_eq!(world.series_at(3).id, 4);
}

// ---- buying

#[test]
fn buying_moves_the_notional_into_escrow_and_locks_the_cap() {
    let (mut world, alice, expiry) = setup();
    let key = alice.pubkey();
    assert_eq!(world.cash(&key), 0, "the deposit is not credited yet");
    let pool_before = world.pool_state();
    assert_eq!(pool_before.cash, POOL as i64);
    let bought_at = world.env.now;
    world.buy(&alice, 0, B10, N, 1_120).unwrap();

    let account = world.account(&key);
    assert_eq!(
        account.cash,
        (1_000 * USDC - N) as i64,
        "credited, then spent"
    );
    assert_eq!(account.credited_deposits, 1_000 * USDC);
    assert_eq!(account.flags, USER_DIRTY);
    assert_eq!(
        account.positions[0],
        Position {
            series_id: 1,
            slot: 0,
            state: POSITION_OPEN,
            buffer_bps: 1_000,
            cap_bps: 1_120,
            _pad: [0; 2],
            life: (expiry - bought_at) as u32,
            notional: N,
            strike: PX as u64,
            expiry,
            min_out: 0,
        }
    );
    assert!(account.positions[1..].iter().all(|p| *p == Position::EMPTY));

    let pool = world.pool_state();
    assert_eq!(pool.cash, (POOL - LOCK - FEE) as i64);
    assert_eq!((pool.locked, pool.escrow), (LOCK, N));
    assert_eq!((pool.fees_owed, pool.min_liability), (FEE, N / 10));
    assert_eq!(pool.shares, pool_before.shares);
    let listed = world.series_at(0);
    assert_eq!((listed.open_notional, listed.positions), (N, 1));
    // The provider and the buyer both moved cash against the pool.
    assert_eq!(world.checkpoint_state().dirty_users, 2);
    // No token moved: buying is bookkeeping in the rollup.
    assert_eq!(world.vault_tokens(), POOL + 1_000 * USDC);
}

#[test]
fn each_tier_buys_its_own_buffer_and_cap_and_positions_fill_the_first_free_slot() {
    let (mut world, alice, _expiry) = setup();
    let key = alice.pubkey();
    for tier in [B5, B10, B20] {
        world.buy(&alice, 0, tier, 20 * USDC, 0).unwrap();
    }
    let positions = world.account(&key).positions;
    let terms: Vec<_> = positions[..3]
        .iter()
        .map(|p| (p.buffer_bps, p.cap_bps))
        .collect();
    assert_eq!(terms, [(500, 2_100), (1_000, 1_120), (2_000, 640)]);
    let pool = world.pool_state();
    // Locks of 21%, 11.2% and 6.4%; floors of 5%, 10% and 20% of 20 USDC.
    assert_eq!(pool.locked, 4_200_000 + 2_240_000 + 1_280_000);
    assert_eq!(pool.min_liability, 1_000_000 + 2_000_000 + 4_000_000);
    assert_eq!(pool.escrow, 60 * USDC);

    // Eight positions at most.
    for _ in 3..MAX_POSITIONS {
        world.buy(&alice, 0, B10, 20 * USDC, 0).unwrap();
    }
    assert_err(
        world.buy(&alice, 0, B10, 20 * USDC, 0),
        Error::TooManyPositions,
    );
    assert_eq!(world.series_at(0).positions, 8);
    assert_eq!(world.cash(&key), (1_000 * USDC - 160 * USDC) as i64);
}

#[test]
fn a_lock_that_is_not_whole_rounds_up_against_the_pool_and_the_fee_down() {
    let (mut world, alice, _expiry) = setup();
    world.quote(0, [333, 333, 333]).unwrap();
    let notional = 20 * USDC + 1;
    world.buy(&alice, 0, B5, notional, 0).unwrap();
    let pool = world.pool_state();
    // 3.33% of 20.000001 is 666,000.0333 atoms; 0.1% is 20,000.001.
    assert_eq!((pool.locked, pool.fees_owed), (666_001, 20_000));
    assert_eq!(pool.cash, (POOL - 666_001 - 20_000) as i64);
    assert_eq!(pool.min_liability, 1_000_000);
}

#[test]
fn buy_refusals() {
    let (mut world, alice, _expiry) = setup();
    let key = alice.pubkey();
    let bob = world.user(12, 1_000 * USDC);

    assert_err(world.buy(&alice, 0, 3, N, 0), Error::InvalidInstruction);
    assert_err(world.buy(&alice, 128, B10, N, 0), Error::InvalidInstruction);
    assert_err(world.buy(&alice, 1, B10, N, 0), Error::SeriesClosed);
    assert_err(
        world.buy(&alice, 0, B10, MIN_NOTIONAL - 1, 0),
        Error::NotionalTooSmall,
    );
    assert_err(
        world.buy(&alice, 0, B10, 1_000 * USDC + 1, 0),
        Error::InsufficientCash,
    );
    // The cap on the board is under what the buyer asked for.
    assert_err(world.buy(&alice, 0, B10, N, 1_121), Error::CapBelowMin);

    world.pause(PAUSE_TRADING);
    assert_err(world.buy(&alice, 0, B10, N, 0), Error::Paused);
    world.pause(0);
    world.begin().unwrap();
    assert_err(world.buy(&alice, 0, B10, N, 0), Error::CheckpointInProgress);
    world
        .checkpoint_user(&pda_owner_of_pool_provider())
        .unwrap();
    world.finish().unwrap();

    // Bob signing for alice's account, and alice named without signing.
    let mut data = vec![BUY, 0, B10];
    data.extend_from_slice(&N.to_le_bytes());
    data.extend_from_slice(&0u16.to_le_bytes());
    let accounts = |signer: AccountMeta| {
        vec![
            signer,
            r(config()),
            w(user(&key)),
            r(receipt(&key)),
            r(ticket(&key)),
            w(pool()),
            w(series()),
            r(board()),
            w(checkpoint()),
        ]
    };
    let forged = world.env.ix(data.clone(), accounts(rs(bob.pubkey())));
    assert_err(world.env.send(forged, &[&bob]), KitError::InvalidAccount);
    let unsigned = world.env.ix(data, accounts(r(key)));
    assert_err(
        world.env.send(unsigned, &[&bob]),
        ProgramError::MissingRequiredSignature,
    );

    // Nothing above left a trace.
    let account = world.account(&key);
    assert!(account.positions.iter().all(|p| *p == Position::EMPTY));
    assert_eq!(world.pool_state().escrow, 0);
    world.buy(&alice, 0, B10, MIN_NOTIONAL, 1_120).unwrap();
}

/// The owner key of the provider `setup` creates.
fn pda_owner_of_pool_provider() -> Address {
    Keypair::new_from_array([21; 32]).pubkey()
}

#[test]
fn a_tier_that_is_not_quoted_cannot_be_bought() {
    let (mut world, alice, _expiry) = setup();
    world.quote(0, [0, 1_120, 640]).unwrap();
    assert_err(world.buy(&alice, 0, B5, N, 0), Error::CapBelowMin);
    world.buy(&alice, 0, B10, N, 0).unwrap();
    // A series that was never quoted has no caps and no quote time.
    world.list(1, SOL, 7);
    assert_err(world.buy(&alice, 1, B10, N, 0), Error::QuoteStale);
}

#[test]
fn buying_needs_a_fresh_price_and_a_fresh_quote() {
    let (mut world, alice, _expiry) = setup();
    // The quote is 30 seconds old: still good. One more second: stale.
    world.tick(29);
    world.refresh();
    world.buy(&alice, 0, B10, N, 0).unwrap();
    world.refresh();
    assert_err(world.buy(&alice, 0, B10, N, 0), Error::QuoteStale);

    // A fresh quote, a price exactly 10 seconds old: good. 11: stale.
    world.quote(0, CAPS).unwrap();
    world.tick(MAX_PRICE_AGE);
    world.buy(&alice, 0, B10, N, 0).unwrap();
    world.tick(1);
    assert_err(world.buy(&alice, 0, B10, N, 0), Error::StalePrice);
    // Only the series' own asset has to be fresh.
    world.post_now(SOL, PX).unwrap();
    world.buy(&alice, 0, B10, N, 0).unwrap();
    assert_eq!(world.series_at(0).positions, 3);
}

#[test]
fn buying_ends_when_the_series_says_so() {
    let (mut world, alice, expiry) = setup();
    world.env.set_time(expiry - FIXING_WINDOW - 1);
    world.post_now(SOL, PX).unwrap();
    world.quote(0, CAPS).unwrap();
    world.buy(&alice, 0, B10, N, 0).unwrap();
    world.tick(1);
    world.post_now(SOL, PX).unwrap();
    world.quote(0, CAPS).unwrap();
    assert_err(world.buy(&alice, 0, B10, N, 0), Error::SeriesClosed);
}

#[test]
fn a_series_takes_no_more_than_its_notional_limit() {
    let (mut world, alice, _expiry) = setup();
    let keeper = world.keeper.insecure_clone();
    let now = world.env.now;
    world
        .list_as(
            &keeper,
            1,
            SOL,
            now + 7 * DAY,
            now + 6 * DAY,
            3_000,
            150 * USDC,
        )
        .unwrap();
    world.quote(1, CAPS).unwrap();
    world.buy(&alice, 1, B10, N, 0).unwrap();
    assert_err(
        world.buy(&alice, 1, B10, 50 * USDC + 1, 0),
        Error::SeriesFull,
    );
    world.buy(&alice, 1, B10, 50 * USDC, 0).unwrap();
    assert_eq!(world.series_at(1).open_notional, 150 * USDC);
    assert_err(
        world.buy(&alice, 1, B10, MIN_NOTIONAL, 0),
        Error::SeriesFull,
    );
}

#[test]
fn the_pool_must_hold_the_lock_and_stay_inside_its_utilisation_limit() {
    // A pool of 10 USDC cannot lock 11.2 and pay the fee.
    let mut world = World::new();
    world.provider(21, 10 * USDC);
    let alice = world.user(11, 1_000 * USDC);
    world.list(0, SOL, 7);
    world.refresh();
    world.quote(0, CAPS).unwrap();
    assert_err(world.buy(&alice, 0, B10, N, 0), Error::PoolCash);
    // 88.4 USDC buys a lock of 9.9008 and a fee of 0.0884: 9.9892 fits,
    // but would leave 99% of the pool locked.
    assert_err(
        world.buy(&alice, 0, B10, 88_400_000, 0),
        Error::PoolUtilisation,
    );

    // A pool of 100 USDC with at most 80% locked.
    let mut world = World::new();
    world.provider(21, 100 * USDC);
    let alice = world.user(11, 1_000 * USDC);
    world.list(0, SOL, 7);
    world.refresh();
    world.quote(0, CAPS).unwrap();
    // 720 USDC: lock 80.64 of capital 99.28 is 81.2%.
    assert_err(
        world.buy(&alice, 0, B10, 720 * USDC, 0),
        Error::PoolUtilisation,
    );
    // 700 USDC: lock 78.4 of capital 99.3 is 78.95%.
    world.buy(&alice, 0, B10, 700 * USDC, 0).unwrap();
    let pool = world.pool_state();
    assert_eq!(pool.cash, (100 * USDC - 78_400_000 - 700_000) as i64);
    // What is left cannot back another 20 USDC position.
    assert_err(
        world.buy(&alice, 0, B10, MIN_NOTIONAL, 0),
        Error::PoolUtilisation,
    );
    // With no pool at all nothing can be bought.
    let mut world = World::new();
    let alice = world.user(11, 1_000 * USDC);
    world.list(0, SOL, 7);
    world.refresh();
    world.quote(0, CAPS).unwrap();
    assert_err(world.buy(&alice, 0, B10, N, 0), Error::PoolCash);
}

#[test]
fn a_cap_over_the_series_limit_is_refused_even_if_the_board_holds_one() {
    // `PostQuotes` cannot write such a cap; the check in `Buy` does not
    // rely on that. Forge the board the way no instruction can.
    let (mut world, alice, _expiry) = setup();
    let mut data = world.env.data(&board());
    let at = offset_of!(Board, quotes) + offset_of!(Quote, cap_bps) + 2 * B10 as usize;
    data[at..at + 2].copy_from_slice(&3_001u16.to_le_bytes());
    world.env.set_data(board(), data);
    assert_eq!(world.quote_at(0).cap_bps[1], 3_001);
    assert_err(world.buy(&alice, 0, B10, N, 0), Error::CapAboveLimit);
    world.buy(&alice, 0, B5, N, 0).unwrap();
}

#[test]
fn a_quote_of_another_listing_cannot_be_bought() {
    // A rollup reset can leave the board holding a later listing's entry.
    // No instruction produces that for a series still on sale, so forge it.
    let (mut world, alice, _expiry) = setup();
    let mut data = world.env.data(&board());
    let at = offset_of!(Board, quotes) + offset_of!(Quote, series_id);
    data[at..at + 4].copy_from_slice(&2u32.to_le_bytes());
    world.env.set_data(board(), data);
    assert_eq!(world.quote_at(0).cap_bps, CAPS, "fresh caps, wrong listing");
    assert_err(world.buy(&alice, 0, B10, N, 0), Error::QuoteStale);
    // The reporter's next post empties the entry for the listing in the
    // table and writes its caps.
    world.quote(0, [0, 900, 0]).unwrap();
    let entry = world.quote_at(0);
    assert_eq!((entry.series_id, entry.cap_bps), (1, [0, 900, 0]));
    world.buy(&alice, 0, B10, N, 900).unwrap();
}

// ---- the fixing

#[test]
fn samples_are_taken_in_the_window_ten_seconds_apart_at_a_fresh_price() {
    let (mut world, _alice, expiry) = setup();
    let open = expiry - FIXING_WINDOW;
    world.env.set_time(open - 1);
    world.post_now(SOL, PX).unwrap();
    assert_err(world.sample(0), Error::OutsideWindow);
    assert_err(world.sample(1), Error::SeriesClosed);
    assert_err(world.sample(128), Error::InvalidInstruction);

    world.env.set_time(open);
    // Anyone can sample.
    let stranger = world.env.funded(Keypair::new());
    let ix = world.sample_ix(0);
    world.env.send(ix, &[&stranger]).expect("Sample");
    let quote = world.quote_at(0);
    assert_eq!(
        (quote.fix_n, quote.fix_sum, quote.last_sample),
        (1, PX as u64, open)
    );
    assert_eq!(world.series_at(0).state, SERIES_SAMPLING);

    world.tick(SAMPLE_SPACING - 1);
    world.post_now(SOL, PX + 300_000).unwrap();
    assert_err(world.sample(0), Error::SampleTooSoon);
    world.tick(1);
    world.sample(0).unwrap();
    let quote = world.quote_at(0);
    assert_eq!((quote.fix_n, quote.fix_sum), (2, 2 * PX as u64 + 300_000));

    // A price exactly 10 seconds old is sampled; 11 seconds old is not.
    world.tick(SAMPLE_SPACING);
    world.post_now(SOL, PX).unwrap();
    world.tick(MAX_PRICE_AGE);
    world.sample(0).unwrap();
    world.post_now(SOL, PX).unwrap();
    world.tick(MAX_PRICE_AGE + 1);
    assert_err(world.sample(0), Error::StalePrice);
    assert_eq!(world.quote_at(0).fix_n, 3);
    // Quotes stop once the fixing has begun.
    assert_err(world.quote(0, CAPS), Error::SeriesClosed);
}

/// Hydra runs the sample crank every `SAMPLE_INTERVAL_SLOTS` rollup slots,
/// `SAMPLE_RUNS` times, the first one interval after the keeper schedules
/// it a minute before the window. A slot is 50 ms only nominally (Hydra
/// measured 44 ms on the local rollup, 11 Dec 2026), and `Sample` counts
/// whole seconds of the clock since the last sample. At any slot time from
/// 25 to 100 ms the crank alone must fix the series by expiry. The reporter
/// keeps the price fresh and nobody else samples.
#[test]
fn the_crank_alone_fixes_the_series_by_expiry_at_any_slot_time() {
    let mut short = vec![];
    for slot_ms in [25, 40, 44, 45, 48, 50, 55, 60, 75, 100] {
        let (mut world, _alice, expiry) = setup();
        let scheduled_ms = (expiry - FIXING_WINDOW - SCHEDULE_LEAD) * 1_000;
        let mut posted = 0;
        for run in 1..=SAMPLE_RUNS as i64 {
            let now = (scheduled_ms + run * SAMPLE_INTERVAL_SLOTS as i64 * slot_ms) / 1_000;
            if now >= expiry {
                break;
            }
            world.env.set_time(now);
            // A post every 4 s, as the reporter.
            if now - posted >= 4 {
                world.post_now(SOL, PX).unwrap();
                posted = now;
            }
            let ix = world.env.ix(
                vec![SAMPLE, 0, SAMPLE_QUIET],
                vec![w(series()), r(checkpoint()), w(board())],
            );
            world
                .env
                .send_payer(ix)
                .expect("the crank's Sample never fails");
        }
        let taken = world.quote_at(0).fix_n;
        if taken < MIN_SAMPLES {
            short.push(format!("{slot_ms} ms slots: {taken} samples by expiry"));
        }
    }
    assert!(short.is_empty(), "{short:#?}");
}

/// The crank's form of `Sample` (`SAMPLE_QUIET` after the slot): Hydra
/// retries a failed run at once and parks the crank after 10 failures in a
/// row, which on a local rollup ended a crank before its window opened. In
/// this form whatever is not due ends without a change instead of failing;
/// whatever is due is sampled exactly as the plain form samples it.
#[test]
fn the_crank_form_of_sample_skips_quietly_what_is_not_due() {
    let (mut world, _alice, expiry) = setup();
    let open = expiry - FIXING_WINDOW;
    let quiet = |world: &mut World, slot: u8| {
        let ix = world.env.ix(
            vec![SAMPLE, slot, SAMPLE_QUIET],
            vec![w(series()), r(checkpoint()), w(board())],
        );
        world.env.send_payer(ix)
    };
    let unchanged = |world: &World| (world.quote_at(0), world.series_at(0));

    // Before the window: nothing happens, and nothing fails.
    world.env.set_time(open - 1);
    world.post_now(SOL, PX).unwrap();
    let before = unchanged(&world);
    quiet(&mut world, 0).expect("before the window");
    assert_eq!(unchanged(&world), before);
    assert_err(world.sample(0), Error::OutsideWindow);

    // Due: one sample, as the plain form takes it.
    world.env.set_time(open);
    quiet(&mut world, 0).expect("in the window");
    let quote = world.quote_at(0);
    assert_eq!(
        (quote.fix_n, quote.fix_sum, quote.last_sample),
        (1, PX as u64, open)
    );
    assert_eq!(world.series_at(0).state, SERIES_SAMPLING);

    // Too soon, then a stale price: skipped.
    world.tick(SAMPLE_SPACING - 1);
    world.post_now(SOL, PX).unwrap();
    let before = unchanged(&world);
    quiet(&mut world, 0).expect("too soon");
    assert_eq!(unchanged(&world), before);
    assert_err(world.sample(0), Error::SampleTooSoon);
    world.tick(MAX_PRICE_AGE + 2);
    quiet(&mut world, 0).expect("a stale price");
    assert_eq!(unchanged(&world), before);
    assert_err(world.sample(0), Error::StalePrice);
    world.post_now(SOL, PX + 300_000).unwrap();
    quiet(&mut world, 0).unwrap();
    assert_eq!(world.quote_at(0).fix_n, 2);

    // A series that is not sampling: skipped. A slot that does not exist is
    // still an error in either form.
    quiet(&mut world, 1).expect("no series in slot 1");
    assert_err(world.sample(1), Error::SeriesClosed);
    assert_err(quiet(&mut world, 128), Error::InvalidInstruction);
}

#[test]
fn the_fixing_is_the_average_of_its_samples() {
    let (mut world, alice, expiry) = setup();
    let key = alice.pubkey();
    world.buy(&alice, 0, B10, N, 0).unwrap();
    world.env.set_time(expiry - FIXING_WINDOW);
    // 54 samples at 150 dollars, then 54 at 151.2.
    world.take_samples(0, SOL, 54);
    world.prices[SOL as usize] = PX + 1_200_000;
    world.take_samples(0, SOL, 54);
    assert_err(world.finalize(0), Error::NotExpired);
    world.env.set_time(expiry - 1);
    assert_err(world.finalize(0), Error::NotExpired);
    world.env.set_time(expiry);
    // Anyone can finalise.
    world.finalize(0).unwrap();
    assert_eq!(world.quote_at(0).settle_price, PX as u64 + 600_000);
    assert_eq!(world.series_at(0).state, SERIES_SETTLED);
    // Up 0.4%: the holder gets 100.4.
    world.settle(&key, 0).unwrap();
    assert_eq!(world.cash(&key), (900 * USDC + 100_400_000) as i64);

    assert_err(world.finalize(0), Error::SeriesClosed);
    assert_err(world.sample(0), Error::SeriesClosed);
    assert_err(world.finalize(1), Error::SeriesClosed);
    assert_err(world.finalize(128), Error::InvalidInstruction);
}

#[test]
fn a_short_fixing_is_completed_after_expiry() {
    let (mut world, alice, expiry) = setup();
    world.buy(&alice, 0, B10, N, 0).unwrap();
    world.env.set_time(expiry - FIXING_WINDOW);
    world.take_samples(0, SOL, MIN_SAMPLES - 1);
    world.env.set_time(expiry);
    assert_err(world.finalize(0), Error::FixingIncomplete);
    assert_err(world.settle(&alice.pubkey(), 0), Error::NotExpired);
    // Still short: sampling goes on after expiry until there are enough.
    world.post_now(SOL, PX).unwrap();
    world.sample(0).unwrap();
    world.tick(SAMPLE_SPACING);
    world.post_now(SOL, PX).unwrap();
    assert_err(world.sample(0), Error::OutsideWindow);
    world.finalize(0).unwrap();
    let quote = world.quote_at(0);
    assert_eq!((quote.fix_n, quote.settle_price), (MIN_SAMPLES, PX as u64));
}

#[test]
fn a_full_window_holds_one_hundred_and_eighty_samples() {
    let (mut world, _alice, expiry) = setup();
    world.env.set_time(expiry - FIXING_WINDOW);
    world.take_samples(0, SOL, 180);
    assert_eq!(world.env.now, expiry);
    assert_eq!(world.quote_at(0).fix_n, 180);
    world.post_now(SOL, PX).unwrap();
    assert_err(world.sample(0), Error::OutsideWindow);
    world.finalize(0).unwrap();
    assert_eq!(world.quote_at(0).settle_price, PX as u64);
}

#[test]
fn a_fixing_that_never_completes_returns_the_principal() {
    let (mut world, alice, expiry) = setup();
    let key = alice.pubkey();
    world.buy(&alice, 0, B10, N, 0).unwrap();
    // The price falls 40%, then the reporter goes dark with 5 samples in.
    world.walk_price(SOL, PX * 6 / 10);
    world.env.set_time(expiry - FIXING_WINDOW);
    world.take_samples(0, SOL, 5);
    world.env.set_time(expiry + FALLBACK_AFTER - 1);
    assert_err(world.finalize(0), Error::FixingIncomplete);
    assert_err(world.settle(&key, 0), Error::NotExpired);
    world.tick(1);
    world.finalize(0).unwrap();
    assert_eq!(world.series_at(0).state, SERIES_FALLBACK);
    assert_eq!(world.quote_at(0).settle_price, 0);

    world.settle(&key, 0).unwrap();
    // Exactly the notional, although the fixing would have paid 70.
    assert_eq!(world.cash(&key), (1_000 * USDC) as i64);
    let pool = world.pool_state();
    assert_eq!(
        pool.cash,
        (POOL - FEE) as i64,
        "the pool is out only the fee"
    );
    assert_eq!((pool.locked, pool.escrow, pool.min_liability), (0, 0, 0));
    assert_err(world.sample(0), Error::SeriesClosed);
    assert_err(world.finalize(0), Error::SeriesClosed);
}

#[test]
fn a_fixing_still_short_at_the_deadline_takes_no_late_samples() {
    // The crank and the keeper went dark with 5 samples in. A day later the
    // price is down 40%, and the pool's side would rather settle at it than
    // hand back principal: it samples before anyone sends `Finalize`.
    let (mut world, alice, expiry) = setup();
    let key = alice.pubkey();
    world.buy(&alice, 0, B10, N, 0).unwrap();
    world.env.set_time(expiry - FIXING_WINDOW);
    world.take_samples(0, SOL, 5);
    world.env.set_time(expiry + FALLBACK_AFTER - 2 * DAY / 3);
    world.walk_price(SOL, PX * 6 / 10);
    world.env.set_time(expiry + FALLBACK_AFTER);
    world.post_now(SOL, PX * 6 / 10).unwrap();
    // Short at the deadline: the series returns principal, whoever is first.
    assert_err(world.sample(0), Error::OutsideWindow);
    world.finalize(0).unwrap();
    assert_eq!(world.series_at(0).state, SERIES_FALLBACK);
    world.settle(&key, 0).unwrap();
    assert_eq!(world.cash(&key), (1_000 * USDC) as i64);
}

#[test]
fn a_fixing_lost_with_the_board_is_made_again_after_the_deadline() {
    // A series fixed once never falls back: if its board entry was lost, it
    // is sampled again however late, or its positions could never settle.
    let (mut world, alice, expiry) = setup();
    world.buy(&alice, 0, B10, N, 0).unwrap();
    world.fix(0);
    let mut lost = world.env.data(&board());
    lost[16..].fill(0);
    world.env.set_data(board(), lost);
    world.env.set_time(expiry + FALLBACK_AFTER + DAY);
    world.take_samples(0, SOL, MIN_SAMPLES);
    world.finalize(0).unwrap();
    assert_eq!(world.series_at(0).state, SERIES_SETTLED);
    world.settle(&alice.pubkey(), 0).unwrap();
    assert_eq!(world.cash(&alice.pubkey()), (1_000 * USDC) as i64);
}

#[test]
fn the_keeper_schedules_the_sample_crank_around_the_window() {
    // Local mode runs the checks and keeps the nonce; it makes no crank.
    let (mut world, _alice, expiry) = setup();
    let stranger = world.env.funded(Keypair::new());
    let reporter = world.reporter.insecure_clone();
    let crank = sample_crank(0, 1, &CRANK_NONCE);
    world
        .env
        .set_time(expiry - FIXING_WINDOW - SCHEDULE_LEAD - 1);
    assert_err(world.schedule_sample(0), Error::OutsideWindow);
    world.tick(1);
    for signer in [&stranger, &reporter] {
        assert_err(
            world.schedule_sample_as(signer, 0, &CRANK_NONCE, crank),
            Error::Unauthorized,
        );
    }
    // A nonce of all zeros is what the series keeps for "no crank yet".
    let keeper = world.keeper.insecure_clone();
    assert_err(
        world.schedule_sample_as(&keeper, 0, &[0; 8], crank),
        KitError::InvalidValue,
    );
    assert_eq!(world.series_at(0).crank_nonce, [0; 8]);
    let admin = world.env.payer.insecure_clone();
    world
        .schedule_sample_as(&admin, 0, &CRANK_NONCE, crank)
        .unwrap();
    assert_eq!(world.series_at(0).crank_nonce, CRANK_NONCE);
    // One crank a listing, whatever nonce a second one would take.
    assert_err(world.schedule_sample(0), KitError::AlreadyInitialized);
    assert_err(
        world.schedule_sample_as(&keeper, 0, b"crank-02", sample_crank(0, 1, b"crank-02")),
        KitError::AlreadyInitialized,
    );
    assert_err(world.schedule_sample(1), Error::SeriesClosed);
    let mut data = vec![SCHEDULE_SAMPLE, 128];
    data.extend_from_slice(&CRANK_NONCE);
    let beyond = world.env.ix(
        data,
        vec![
            rs(keeper.pubkey()),
            r(config()),
            w(checkpoint()),
            w(series()),
            r(board()),
            w(crank),
            w(MAGIC_VAULT),
            r(MAGIC_PROGRAM),
            r(HYDRA),
        ],
    );
    assert_err(
        world.env.send(beyond, &[&keeper]),
        Error::InvalidInstruction,
    );
    // A listing in its last second may still get its crank; at expiry not.
    let later = world.list(2, SOL, 7);
    world.list(3, SOL, 7);
    world.env.set_time(later - 1);
    world.schedule_sample(2).unwrap();
    world.tick(1);
    assert_err(world.schedule_sample(3), Error::OutsideWindow);
}

// ---- settlement

/// Buys 100 USDC of the 10% tier at 150 dollars, walks the price to
/// `price`, runs the fixing there and settles. Returns the payout.
fn settle_at(price: i64) -> u64 {
    let (mut world, alice, _expiry) = setup();
    let key = alice.pubkey();
    world.buy(&alice, 0, B10, N, 0).unwrap();
    world.checkpoint(&[key, pda_owner_of_pool_provider()]);
    world.walk_price(SOL, price);
    world.fix(0);
    assert_eq!(world.quote_at(0).settle_price, price as u64);
    let before = world.cash(&key);
    world.settle(&key, 0).expect("SettlePosition");
    let payout = (world.cash(&key) - before) as u64;

    // The position is gone and everything it held is released.
    let account = world.account(&key);
    assert_eq!(account.positions[0], Position::EMPTY);
    assert_eq!(account.flags, USER_DIRTY);
    let pool = world.pool_state();
    assert_eq!((pool.locked, pool.escrow, pool.min_liability), (0, 0, 0));
    assert_eq!(pool.fees_owed, FEE);
    // The pool keeps what the holder did not get.
    assert_eq!(pool.cash, (POOL - FEE + N) as i64 - payout as i64);
    let listed = world.series_at(0);
    assert_eq!((listed.open_notional, listed.positions), (0, 0));
    assert_err(world.settle(&key, 0), Error::NoPosition);
    payout
}

#[test]
fn settlement_pays_each_segment_of_the_payoff() {
    // Inside the buffer: the whole notional, edges included.
    assert_eq!(settle_at(PX), N);
    assert_eq!(settle_at(PX * 95 / 100), N);
    assert_eq!(settle_at(PX * 90 / 100), N);
    // Beyond the buffer: the loss beyond the first 10%.
    assert_eq!(settle_at(PX * 80 / 100), 90 * USDC);
    assert_eq!(settle_at(PX * 40 / 100), 50 * USDC);
    // Gains to the cap of 11.2%.
    assert_eq!(settle_at(PX * 105 / 100), 105 * USDC);
    assert_eq!(settle_at(PX * 1_112 / 1_000), 111_200_000);
    assert_eq!(settle_at(PX * 130 / 100), 111_200_000);
}

#[test]
fn settlement_is_open_to_anyone_and_refuses_what_is_not_a_settled_position() {
    let (mut world, alice, _expiry) = setup();
    let key = alice.pubkey();
    world.buy(&alice, 0, B10, N, 0).unwrap();
    assert_err(world.settle(&key, 0), Error::NotExpired);
    assert_err(world.settle(&key, 1), Error::NoPosition);
    assert_err(world.settle(&key, 8), Error::InvalidInstruction);
    world.fix(0);

    // Not while a checkpoint is being written.
    world.begin().unwrap();
    assert_err(world.settle(&key, 0), Error::CheckpointInProgress);
    for owner in [key, pda_owner_of_pool_provider()] {
        world.checkpoint_user(&owner).unwrap();
    }
    world.finish().unwrap();

    // Another account's receipt or ticket in place of the holder's.
    let bob = world.wallet(12, 0);
    for (index, wrong) in [
        (1, r(receipt(&bob.pubkey()))),
        (2, r(ticket(&bob.pubkey()))),
    ] {
        let mut ix = world.settle_ix(&key, 0);
        ix.accounts[index] = wrong;
        assert_err(world.env.send_payer(ix), KitError::InvalidAccount);
    }
    let stranger = world.env.funded(Keypair::new());
    let ix = world.settle_ix(&key, 0);
    world.env.send(ix, &[&stranger]).expect("anyone settles");
    assert_eq!(world.cash(&key), (1_000 * USDC) as i64);
}

#[test]
fn a_fixing_lost_with_the_board_is_sampled_again_before_anyone_is_paid() {
    // A rollup restart may drop the board, which holds the fixing. The
    // series table says "settled"; the board says nothing.
    let (mut world, alice, expiry) = setup();
    let key = alice.pubkey();
    world.buy(&alice, 0, B10, N, 0).unwrap();
    world.fix(0);
    let mut data = world.env.data(&board());
    data[16..].fill(0);
    world.env.set_data(board(), data);
    assert_eq!(world.quote_at(0), Quote::EMPTY);

    assert_err(world.settle(&key, 0), Error::FixingIncomplete);
    assert_err(world.finalize(0), Error::FixingIncomplete);
    // A series that was fixed once never falls back to returning principal,
    // however long ago it expired: it has to be fixed again.
    world.env.set_time(expiry + FALLBACK_AFTER + 1);
    assert_err(world.finalize(0), Error::FixingIncomplete);
    assert_eq!(world.series_at(0).state, SERIES_SETTLED);

    // The reporter posts again (no move cap on a first post) and the
    // fixing is made again.
    world.prices[SOL as usize] = PX * 105 / 100;
    world.take_samples(0, SOL, MIN_SAMPLES - 1);
    assert_eq!(world.series_at(0).state, SERIES_SETTLED);
    assert_err(world.finalize(0), Error::FixingIncomplete);
    assert_err(world.settle(&key, 0), Error::FixingIncomplete);
    world.take_samples(0, SOL, 1);
    world.finalize(0).unwrap();
    world.settle(&key, 0).unwrap();
    assert_eq!(world.cash(&key), (900 * USDC + 105 * USDC) as i64);
}

#[test]
fn a_position_is_never_settled_at_another_listings_fixing() {
    // Mainnet holds a settled SOL series with alice's position unpaid.
    let (mut world, alice, _expiry) = setup();
    let key = alice.pubkey();
    world.buy(&alice, 0, B10, N, 0).unwrap();
    world.fix(0);
    let mainnet: Vec<_> = [series(), pool(), user(&key)]
        .into_iter()
        .map(|address| (address, world.env.data(&address)))
        .collect();

    // In the rollup she is paid, the slot is listed again for bitcoin and
    // that series is fixed at 90,000 dollars.
    world.settle(&key, 0).unwrap();
    let expiry = world.list(0, BTC, 1);
    world.env.set_time(expiry - FIXING_WINDOW);
    world.take_samples(0, BTC, MIN_SAMPLES);
    world.env.set_time(expiry);
    world.finalize(0).unwrap();
    let entry = world.quote_at(0);
    assert_eq!((entry.series_id, entry.settle_price), (2, 90_000 * USDC));

    // The rollup resets: the table, the pool and alice are back as mainnet
    // has them. The board is not on mainnet and still holds the bitcoin fixing.
    for (address, data) in mainnet {
        world.env.set_data(address, data);
    }
    let listed = world.series_at(0);
    assert_eq!(
        (listed.id, listed.asset, listed.state),
        (1, SOL, SERIES_SETTLED)
    );
    assert_eq!(world.quote_at(0).settle_price, 90_000 * USDC);
    // 90,000 against a strike of 150 would pay the cap. It pays nothing.
    assert_err(world.settle(&key, 0), Error::FixingIncomplete);
    assert_err(world.finalize(0), Error::FixingIncomplete);
    assert_eq!(
        world.quote_at(0).settle_price,
        90_000 * USDC,
        "refusals change nothing"
    );

    // The SOL series is fixed again; the first sample starts from nothing.
    world.walk_price(SOL, PX * 80 / 100);
    world.tick(1);
    world.take_samples(0, SOL, 1);
    let entry = world.quote_at(0);
    assert_eq!(
        (entry.series_id, entry.fix_n, entry.fix_sum),
        (1, 1, 120 * USDC)
    );
    world.take_samples(0, SOL, MIN_SAMPLES - 1);
    world.finalize(0).unwrap();
    world.settle(&key, 0).unwrap();
    assert_eq!(world.cash(&key), (900 * USDC + 90 * USDC) as i64);
}

#[test]
fn many_positions_across_series_settle_independently() {
    let (mut world, alice, _expiry) = setup();
    let key = alice.pubkey();
    let bob = world.user(12, 1_000 * USDC);
    world.list(1, BTC, 7);
    world.quote(1, [1_500, 900, 400]).unwrap();
    world.buy(&alice, 0, B10, N, 0).unwrap();
    world.buy(&alice, 1, B20, 2 * N, 0).unwrap();
    world.buy(&bob, 0, B5, 3 * N, 0).unwrap();
    let pool = world.pool_state();
    // Locks: 11.2, 2 x 4 and 3 x 21. Floors: 10, 2 x 20 and 3 x 5.
    assert_eq!(pool.locked, (11_200_000 + 8_000_000 + 63_000_000));
    assert_eq!(pool.escrow, 6 * N);
    assert_eq!(pool.min_liability, 65 * USDC);
    assert_eq!(world.series_at(0).positions, 2);

    // SOL ends 20% down, bitcoin 30% up.
    world.walk_price(SOL, PX * 80 / 100);
    world.walk_price(BTC, 117_000 * USDC as i64);
    world.fix(1);
    world.settle(&key, 1).unwrap();
    // The SOL series is not fixed yet (its window is the same half hour,
    // which `fix` already spent on bitcoin): sample it after expiry.
    assert_err(world.settle(&key, 0), Error::NotExpired);
    world.take_samples(0, SOL, MIN_SAMPLES);
    world.finalize(0).unwrap();
    world.settle(&bob.pubkey(), 0).unwrap();
    world.settle(&key, 0).unwrap();

    // Alice: 200 at the 4% cap, and 100 less the 10% beyond the buffer.
    assert_eq!(
        world.cash(&key),
        (700 * USDC + 208 * USDC + 90 * USDC) as i64
    );
    // Bob: 300 less the 15% beyond his 5% buffer.
    assert_eq!(world.cash(&bob.pubkey()), (700 * USDC + 255 * USDC) as i64);
    let pool = world.pool_state();
    assert_eq!((pool.locked, pool.escrow, pool.min_liability), (0, 0, 0));
    let fees = 6 * FEE;
    assert_eq!(pool.fees_owed, fees);
    assert_eq!(
        pool.cash,
        (POOL - fees - 8 * USDC + 10 * USDC + 45 * USDC) as i64
    );
}
