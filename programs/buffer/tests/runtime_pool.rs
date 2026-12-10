#![cfg(feature = "runtime-tests")]
//! The pool: shares at net asset value, the liability mark and its bounds,
//! delayed redemption, fees and donations.

mod common;
use common::*;

const CAPS: [u16; 3] = [2_100, 1_120, 640];
const N: u64 = 100 * USDC;
const PX: i64 = 150 * USDC as i64;
const POOL: u64 = 10_000 * USDC;
const LOCK: u64 = 11_200_000;
const FEE: u64 = 100_000;
const HOUR: i64 = 3_600;

/// A provider with 10,000 USDC in the pool, a quoted SOL series in slot 0
/// and alice with 1,000 USDC deposited.
fn setup() -> (World, Keypair, Keypair) {
    let mut world = World::new();
    let lp = world.provider(21, POOL);
    let alice = world.user(11, 1_000 * USDC);
    world.list(0, SOL, 7);
    world.refresh();
    world.quote(0, CAPS).unwrap();
    (world, lp, alice)
}

#[test]
fn the_first_deposit_sets_one_share_per_atom_and_keeps_some_back() {
    let mut world = World::new();
    let lp = world.user(21, POOL);
    let key = lp.pubkey();
    // Nothing to mint at or under the shares kept back.
    assert_err(
        world.lp_deposit(&lp, DEAD_SHARES),
        Error::InvalidInstruction,
    );
    assert_err(world.lp_deposit(&lp, 0), Error::InvalidInstruction);
    assert_err(world.lp_deposit(&lp, POOL + 1), Error::InsufficientCash);

    world.lp_deposit(&lp, POOL).unwrap();
    let account = world.account(&key);
    assert_eq!((account.cash, account.lp_shares), (0, POOL - DEAD_SHARES));
    assert_eq!(account.flags, USER_DIRTY);
    let pool = world.pool_state();
    assert_eq!((pool.cash, pool.shares), (POOL as i64, POOL));
    assert_eq!((pool.locked, pool.escrow, pool.fees_owed), (0, 0, 0));
    assert_eq!(world.vault_tokens(), POOL, "no token moved");
}

#[test]
fn later_deposits_buy_shares_at_net_asset_value() {
    let (mut world, lp, alice) = setup();
    let bob = world.user(12, 1_000 * USDC);
    // No position is open: NAV is the pool's cash, one atom a share.
    world.lp_deposit(&bob, 500 * USDC).unwrap();
    assert_eq!(world.account(&bob.pubkey()).lp_shares, 500 * USDC);
    assert_eq!(world.pool_state().shares, POOL + 500 * USDC);

    // A donation of 1,050 USDC makes every share worth 1.1.
    world.donate(&alice, 1_000 * USDC).unwrap();
    world.donate(&bob, 50 * USDC).unwrap();
    assert_eq!(world.pool_state().cash, 11_550 * USDC as i64);
    assert_eq!(world.pool_state().shares, 10_500 * USDC);
    world.lp_deposit(&bob, 110 * USDC).unwrap();
    assert_eq!(world.account(&bob.pubkey()).lp_shares, 600 * USDC);
    // An amount that buys a fraction of a share rounds down, against the
    // depositor; one that buys none is refused.
    world.lp_deposit(&bob, 1_000_001).unwrap();
    assert_eq!(world.account(&bob.pubkey()).lp_shares, 600 * USDC + 909_091);
    assert_err(world.lp_deposit(&bob, 1), Error::InvalidInstruction);
    assert_eq!(world.account(&lp.pubkey()).lp_shares, POOL - DEAD_SHARES);
}

#[test]
fn the_mark_is_posted_by_a_reporter_inside_its_bounds() {
    let (mut world, _lp, alice) = setup();
    let keeper = world.keeper.insecure_clone();
    // With nothing open the only mark is zero.
    assert_err(world.post_mark(1), Error::MarkOutOfBounds);
    world.post_mark(0).unwrap();

    world.buy(&alice, 0, B10, N, 0).unwrap();
    let pool = world.pool_state();
    assert_eq!(
        (pool.min_liability, pool.locked + pool.escrow),
        (N / 10, N + LOCK)
    );
    // Never less than the floor the pool must pay, never more than it holds.
    assert_err(world.post_mark(N / 10 - 1), Error::MarkOutOfBounds);
    assert_err(world.post_mark(N + LOCK + 1), Error::MarkOutOfBounds);
    assert_err(world.post_mark(0), Error::MarkOutOfBounds);
    assert_err(world.post_mark(u64::MAX), Error::MarkOutOfBounds);
    assert_err(world.post_mark_as(&keeper, N), Error::Unauthorized);
    assert_err(world.post_mark_as(&alice, N), Error::Unauthorized);
    world.tick(5);
    for mark in [N / 10, N + LOCK, 99_600_000] {
        world.post_mark(mark).unwrap();
    }
    let board = world.board_state();
    assert_eq!(
        (board.liability_mark, board.mark_time),
        (99_600_000, world.env.now)
    );
}

#[test]
fn shares_are_priced_with_the_liability_mark_while_positions_are_open() {
    let (mut world, _lp, alice) = setup();
    let bob = world.user(12, 1_000 * USDC);
    world.buy(&alice, 0, B10, N, 0).unwrap();
    // No mark yet.
    assert_err(world.lp_deposit(&bob, N), Error::MarkStale);
    // Marked at 104: NAV = 9,988.7 + 11.2 + 100 - 104 = 9,995.9.
    world.post_mark(104 * USDC).unwrap();
    world.lp_deposit(&bob, N).unwrap();
    let nav = POOL - FEE + N - 104 * USDC;
    assert_eq!(nav, 9_995_900_000);
    let minted = (N as u128 * POOL as u128 / nav as u128) as u64;
    assert_eq!(minted, 100_041_016);
    assert_eq!(world.account(&bob.pubkey()).lp_shares, minted);

    // A mark is good for 120 seconds.
    world.tick(MAX_MARK_AGE);
    world.lp_deposit(&bob, N).unwrap();
    world.tick(1);
    assert_err(world.lp_deposit(&bob, N), Error::MarkStale);
    world.post_mark(104 * USDC).unwrap();
    world.lp_deposit(&bob, N).unwrap();
}

#[test]
fn a_mark_outside_bounds_that_moved_is_held_to_them() {
    let (mut world, lp, alice) = setup();
    let bob = world.user(12, 1_000 * USDC);
    world.buy(&alice, 0, B10, N, 0).unwrap();
    world.buy(&alice, 0, B10, N, 0).unwrap();
    // Marked at everything the pool holds for both positions.
    world.post_mark(2 * (N + LOCK)).unwrap();
    // One position leaves at its payoff (all a fresh position may exit
    // at): the mark is now above the most the pool can owe, and counts as
    // that most.
    world.request_exit(&alice, 0, 1).unwrap();
    world.fill_exit(&alice.pubkey(), 0, N).unwrap();
    let pool = world.pool_state();
    assert!(world.board_state().liability_mark > pool.locked + pool.escrow);
    // NAV = cash + (locked + escrow) - (locked + escrow) = cash.
    world.lp_deposit(&bob, N).unwrap();
    let minted = (N as u128 * POOL as u128 / pool.cash as u128) as u64;
    assert_eq!(world.account(&bob.pubkey()).lp_shares, minted);

    // And the other way: a mark at the floor of one position, then a second
    // position opens and the floor is above the mark.
    world.post_mark(pool.min_liability).unwrap();
    world.buy(&alice, 0, B10, N, 0).unwrap();
    let pool = world.pool_state();
    assert!(world.board_state().liability_mark < pool.min_liability);
    let before = world.account(&bob.pubkey()).lp_shares;
    world.lp_deposit(&bob, N).unwrap();
    let nav = pool.cash as u64 + pool.locked + pool.escrow - pool.min_liability;
    let minted = (N as u128 * pool.shares as u128 / nav as u128) as u64;
    assert_eq!(world.account(&bob.pubkey()).lp_shares - before, minted);
    assert_eq!(world.account(&lp.pubkey()).lp_shares, POOL - DEAD_SHARES);
}

#[test]
fn redemption_waits_for_the_delay_and_pays_net_asset_value() {
    let (mut world, lp, _alice) = setup();
    let key = lp.pubkey();
    let shares = POOL - DEAD_SHARES;
    assert_err(world.lp_redeem(&lp), Error::InvalidInstruction);
    assert_err(world.lp_request_redeem(&lp, 0), Error::InvalidInstruction);
    assert_err(
        world.lp_request_redeem(&lp, shares + 1),
        Error::InvalidInstruction,
    );

    world.lp_request_redeem(&lp, 4_000 * USDC).unwrap();
    let account = world.account(&key);
    assert_eq!(
        (account.lp_redeem_shares, account.lp_redeem_at),
        (4_000 * USDC, world.env.now)
    );
    world.tick(HOUR - 1);
    assert_err(world.lp_redeem(&lp), Error::RedeemLocked);
    // A new request replaces the old one and starts the delay again.
    world.lp_request_redeem(&lp, 3_000 * USDC).unwrap();
    world.tick(HOUR - 1);
    assert_err(world.lp_redeem(&lp), Error::RedeemLocked);
    world.tick(1);
    world.lp_redeem(&lp).unwrap();

    let account = world.account(&key);
    assert_eq!(account.cash, 3_000 * USDC as i64);
    assert_eq!(
        (account.lp_shares, account.lp_redeem_shares),
        (shares - 3_000 * USDC, 0)
    );
    let pool = world.pool_state();
    assert_eq!(
        (pool.cash, pool.shares),
        (7_000 * USDC as i64, 7_000 * USDC)
    );
    // The request is spent.
    assert_err(world.lp_redeem(&lp), Error::InvalidInstruction);
    // The cash can leave the vault after the next checkpoint.
    world.checkpoint(&[key]);
    world.request_withdrawal(&lp, 3_000 * USDC).unwrap();
    world.pay(&key).unwrap();
    assert_eq!(world.wallet_tokens(&key), 3_000 * USDC);
}

#[test]
fn only_the_owner_requests_and_redeems() {
    let (mut world, lp, alice) = setup();
    let key = lp.pubkey();
    let mut data = vec![LP_REQUEST_REDEEM];
    data.extend_from_slice(&USDC.to_le_bytes());
    let forged = world
        .env
        .ix(data.clone(), vec![rs(alice.pubkey()), w(user(&key))]);
    assert_err(world.env.send(forged, &[&alice]), KitError::InvalidAccount);
    let unsigned = world.env.ix(data, vec![r(key), w(user(&key))]);
    assert_err(
        world.env.send(unsigned, &[&alice]),
        ProgramError::MissingRequiredSignature,
    );
    world.lp_request_redeem(&lp, USDC).unwrap();
    world.tick(HOUR);
    let accounts = |signer: AccountMeta| {
        vec![
            signer,
            r(config()),
            w(user(&key)),
            r(receipt(&key)),
            r(ticket(&key)),
            w(pool()),
            r(board()),
            w(checkpoint()),
        ]
    };
    let forged = world.env.ix(vec![LP_REDEEM], accounts(rs(alice.pubkey())));
    assert_err(world.env.send(forged, &[&alice]), KitError::InvalidAccount);
    let unsigned = world.env.ix(vec![LP_REDEEM], accounts(r(key)));
    assert_err(
        world.env.send(unsigned, &[&alice]),
        ProgramError::MissingRequiredSignature,
    );
    assert_eq!(world.account(&key).lp_redeem_shares, USDC);
    // Alice holds no shares and cannot conjure a request.
    assert_err(
        world.lp_request_redeem(&alice, 1),
        Error::InvalidInstruction,
    );
    assert_err(world.lp_redeem(&alice), Error::InvalidInstruction);
}

#[test]
fn redemption_is_paid_from_free_cash_and_keeps_the_pool_inside_its_limit() {
    // A pool of 100 USDC backing 600 USDC of positions: 67.2 locked.
    let mut world = World::new();
    let lp = world.provider(21, 100 * USDC);
    let alice = world.user(11, 1_000 * USDC);
    world.list(0, SOL, 7);
    world.refresh();
    world.quote(0, CAPS).unwrap();
    world.buy(&alice, 0, B10, 600 * USDC, 0).unwrap();
    let pool = world.pool_state();
    assert_eq!(pool.locked, 67_200_000);
    assert_eq!(pool.cash, (100 * USDC - 67_200_000 - 600_000) as i64);

    // Marked at the floor, the shares are worth far more than the free cash.
    world.lp_request_redeem(&lp, 99 * USDC).unwrap();
    world.tick(HOUR);
    world.refresh();
    world.post_mark(pool.min_liability).unwrap();
    assert_err(world.lp_redeem(&lp), Error::PoolCash);

    // 20 shares at a mark of 600 are worth 19.88: the cash is there, but
    // 67.2 locked of the 79.52 left would be 84.5%, over the 80% limit.
    world.lp_request_redeem(&lp, 20 * USDC).unwrap();
    world.tick(HOUR);
    world.refresh();
    world.post_mark(600 * USDC).unwrap();
    assert_err(world.lp_redeem(&lp), Error::PoolUtilisation);

    // 15 shares are worth 14.91: 67.2 of 84.49 is 79.5%.
    world.lp_request_redeem(&lp, 15 * USDC).unwrap();
    world.tick(HOUR);
    world.refresh();
    world.post_mark(600 * USDC).unwrap();
    world.lp_redeem(&lp).unwrap();
    assert_eq!(world.cash(&lp.pubkey()), 14_910_000);
    let pool = world.pool_state();
    assert_eq!(
        pool.cash,
        (100 * USDC - 67_200_000 - 600_000 - 14_910_000) as i64
    );
    assert_eq!(pool.shares, 85 * USDC);
}

#[test]
fn pool_moves_stop_when_paused_or_while_a_checkpoint_runs() {
    let (mut world, lp, alice) = setup();
    world.lp_request_redeem(&lp, USDC).unwrap();
    world.tick(HOUR);
    world.pause(PAUSE_TRADING);
    assert_err(world.lp_deposit(&alice, N), Error::Paused);
    assert_err(world.lp_redeem(&lp), Error::Paused);
    world.pause(0);
    world.begin().unwrap();
    assert_err(world.lp_deposit(&alice, N), Error::CheckpointInProgress);
    assert_err(world.lp_redeem(&lp), Error::CheckpointInProgress);
    assert_err(world.donate(&alice, N), Error::CheckpointInProgress);
    let admin = world.env.payer.insecure_clone();
    world.wallet(6, 0);
    assert_err(
        world.collect_fees_as(&admin, &world.treasury.pubkey()),
        Error::CheckpointInProgress,
    );
    world.checkpoint_user(&lp.pubkey()).unwrap();
    world.finish().unwrap();
    world.lp_deposit(&alice, N).unwrap();
    world.lp_redeem(&lp).unwrap();
}

#[test]
fn a_round_trip_through_the_pool_never_pays_more_than_went_in() {
    let (mut world, _lp, alice) = setup();
    let key = alice.pubkey();
    // An odd share price: 10,000 shares over 10,000.000007 of cash.
    world.donate(&alice, 7).unwrap();
    for amount in [1_000_003u64, 333_333_333, 999 * USDC + 1] {
        let before = world.cash(&key);
        world.lp_deposit(&alice, amount).unwrap();
        let shares = world.account(&key).lp_shares;
        world.lp_request_redeem(&alice, shares).unwrap();
        world.tick(HOUR);
        world.lp_redeem(&alice).unwrap();
        let after = world.cash(&key);
        assert!(after <= before, "{amount}: {before} -> {after}");
        assert!(
            before - after <= 2,
            "lost more than dust: {}",
            before - after
        );
        assert_eq!(world.account(&key).lp_shares, 0);
    }
}

#[test]
fn providers_gain_what_holders_lose_and_lose_what_holders_gain() {
    // Holders lose: the price ends 40% down.
    let (mut world, lp, alice) = setup();
    world.buy(&alice, 0, B10, N, 0).unwrap();
    world.walk_price(SOL, PX * 60 / 100);
    world.fix(0);
    world.settle(&alice.pubkey(), 0).unwrap();
    let shares = POOL - DEAD_SHARES;
    world.lp_request_redeem(&lp, shares).unwrap();
    world.tick(HOUR);
    world.lp_redeem(&lp).unwrap();
    // The pool took 30 from the holder and paid the 0.1 fee. The provider's
    // shares are all but the one share in ten thousand kept back.
    let nav = POOL - FEE + 30 * USDC;
    let expected = (shares as u128 * nav as u128 / POOL as u128) as u64;
    assert_eq!(world.cash(&lp.pubkey()), expected as i64);
    assert!(expected > POOL + 28 * USDC);
    assert_eq!(world.pool_state().fees_owed, FEE);

    // Holders gain: the price ends 30% up and the pool pays the cap.
    let (mut world, lp, alice) = setup();
    world.buy(&alice, 0, B10, N, 0).unwrap();
    world.walk_price(SOL, PX * 130 / 100);
    world.fix(0);
    world.settle(&alice.pubkey(), 0).unwrap();
    world.lp_request_redeem(&lp, shares).unwrap();
    world.tick(HOUR);
    world.lp_redeem(&lp).unwrap();
    let nav = POOL - FEE - LOCK;
    let expected = (shares as u128 * nav as u128 / POOL as u128) as u64;
    assert_eq!(world.cash(&lp.pubkey()), expected as i64);
    // The pool's cash never went below zero on the way.
    assert_eq!(world.pool_state().cash, (nav - expected) as i64);
}

#[test]
fn fees_are_collected_by_the_admin_into_the_treasury_account() {
    let (mut world, _lp, alice) = setup();
    world.settings.withdraw_fee = 2 * USDC;
    world.set_roles().unwrap();
    world.buy(&alice, 0, B10, N, 0).unwrap();
    world.request_withdrawal(&alice, 50 * USDC).unwrap();
    assert_eq!(world.pool_state().fees_owed, FEE + 2 * USDC);

    // The treasury is an ordinary user account of the configured key.
    let treasury = world.treasury.insecure_clone();
    let t = treasury.pubkey();
    let payer = world.env.payer.insecure_clone();
    world.open_account(&payer, &treasury).unwrap();
    let admin = world.env.payer.insecure_clone();
    let keeper = world.keeper.insecure_clone();
    assert_err(world.collect_fees_as(&keeper, &t), Error::Unauthorized);
    assert_err(world.collect_fees_as(&treasury, &t), Error::Unauthorized);
    // Into the admin's own account, or alice's: refused.
    assert_err(
        world.collect_fees_as(&admin, &alice.pubkey()),
        KitError::InvalidAccount,
    );

    world.collect_fees_as(&admin, &t).unwrap();
    assert_eq!(world.cash(&t), (FEE + 2 * USDC) as i64);
    assert_eq!(world.account(&t).flags, USER_DIRTY);
    assert_eq!(world.pool_state().fees_owed, 0);
    // Nothing more to collect: a second call moves nothing.
    world.collect_fees_as(&admin, &t).unwrap();
    assert_eq!(world.cash(&t), (FEE + 2 * USDC) as i64);

    // The treasury withdraws like anyone, after a checkpoint, paying the fee.
    let owners = [
        t,
        alice.pubkey(),
        Keypair::new_from_array([21; 32]).pubkey(),
    ];
    world.checkpoint(&owners);
    world.request_withdrawal(&treasury, FEE).unwrap();
    world.env.mint_to(&MINT, &t, 0);
    world.pay(&t).unwrap();
    assert_eq!(world.wallet_tokens(&t), FEE);
    assert_eq!(world.pool_state().fees_owed, 2 * USDC);
}

#[test]
fn a_donation_adds_to_the_pool_for_no_shares() {
    let (mut world, lp, alice) = setup();
    let key = alice.pubkey();
    assert_err(world.donate(&alice, 0), Error::InvalidInstruction);
    assert_err(
        world.donate(&alice, 1_000 * USDC + 1),
        Error::InsufficientCash,
    );
    let mut data = vec![DONATE];
    data.extend_from_slice(&N.to_le_bytes());
    let forged = world.env.ix(
        data,
        vec![
            rs(lp.pubkey()),
            w(user(&key)),
            r(receipt(&key)),
            r(ticket(&key)),
            w(pool()),
            w(checkpoint()),
        ],
    );
    assert_err(world.env.send(forged, &[&lp]), KitError::InvalidAccount);

    world.donate(&alice, N).unwrap();
    let account = world.account(&key);
    assert_eq!((account.cash, account.lp_shares), (900 * USDC as i64, 0));
    assert_eq!(account.flags, USER_DIRTY);
    let pool = world.pool_state();
    assert_eq!((pool.cash, pool.shares), ((POOL + N) as i64, POOL));
}

/// The delay is there so a provider cannot time its exit on what the
/// pool's value does not show yet (a pool mark up to two minutes old, a
/// fixing that is made but not yet paid). A request that never lapsed made
/// it a one-time wait: ask once, then leave at any moment of one's
/// choosing, a month later, ahead of a loss the providers who stay take
/// (before `REDEEM_WINDOW`, a request made 30 days earlier still redeemed).
#[test]
fn a_redeem_request_lapses_a_day_after_it_is_ready() {
    let (mut world, lp, _alice) = setup();
    let key = lp.pubkey();
    let shares = world.account(&key).lp_shares;

    // A month later: refused, and nothing moved.
    world.lp_request_redeem(&lp, USDC).unwrap();
    world.tick(30 * 24 * HOUR);
    assert_err(world.lp_redeem(&lp), Error::RedeemExpired);
    assert_eq!(world.account(&key).lp_shares, shares);
    assert_eq!(world.cash(&key), 0);

    // From the end of the delay for one window: its first second, and its
    // last, redeem; the second after the last does not.
    world.lp_request_redeem(&lp, USDC).unwrap();
    world.tick(HOUR);
    world.lp_redeem(&lp).unwrap();
    world.lp_request_redeem(&lp, USDC).unwrap();
    world.tick(HOUR + REDEEM_WINDOW - 1);
    world.lp_redeem(&lp).unwrap();
    world.lp_request_redeem(&lp, USDC).unwrap();
    world.tick(HOUR + REDEEM_WINDOW);
    assert_err(world.lp_redeem(&lp), Error::RedeemExpired);
    assert_eq!(world.account(&key).lp_shares, shares - 2 * USDC);

    // Asking again starts the delay again.
    world.lp_request_redeem(&lp, USDC).unwrap();
    world.tick(HOUR - 1);
    assert_err(world.lp_redeem(&lp), Error::RedeemLocked);
    world.tick(1);
    world.lp_redeem(&lp).unwrap();
    assert_eq!(world.account(&key).lp_shares, shares - 3 * USDC);
}
