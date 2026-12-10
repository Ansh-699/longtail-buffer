#![cfg(feature = "runtime-tests")]
//! Early exit: the owner asks with a floor, the reporter fills inside the
//! program's bounds.

mod common;
use common::*;

const CAPS: [u16; 3] = [2_100, 1_120, 640];
const N: u64 = 100 * USDC;
const PX: i64 = 150 * USDC as i64;
const POOL: u64 = 10_000 * USDC;
const LOCK: u64 = 11_200_000;
const FEE: u64 = 100_000;
const PROVIDER: [u8; 32] = [21; 32];

/// A pool, a 30 day SOL series in slot 0, and alice holding 100 USDC of
/// the 10% tier struck at 150 dollars, everything checkpointed.
fn setup() -> (World, Keypair, i64) {
    let mut world = World::new();
    world.provider(21, POOL);
    let alice = world.user(11, 1_000 * USDC);
    let expiry = world.list(0, SOL, 30);
    world.refresh();
    world.quote(0, CAPS).unwrap();
    world.buy(&alice, 0, B10, N, 0).unwrap();
    world.checkpoint(&[alice.pubkey(), Keypair::new_from_array(PROVIDER).pubkey()]);
    (world, alice, expiry)
}

#[test]
fn the_owner_asks_to_exit_with_a_floor_and_may_change_or_withdraw_it() {
    let (mut world, alice, _expiry) = setup();
    let key = alice.pubkey();
    world.request_exit(&alice, 0, 98 * USDC).unwrap();
    let position = world.account(&key).positions[0];
    assert_eq!(
        (position.state, position.min_out),
        (POSITION_EXIT_REQUESTED, 98 * USDC)
    );
    // Nothing else about the position, the pool or the checkpoint changed.
    assert_eq!((position.notional, position.cap_bps), (N, 1_120));
    assert_eq!(world.account(&key).flags, 0);
    assert_eq!(world.pool_state().escrow, N);

    world.request_exit(&alice, 0, 99 * USDC).unwrap();
    assert_eq!(world.account(&key).positions[0].min_out, 99 * USDC);
    world.cancel_exit(&alice, 0).unwrap();
    let position = world.account(&key).positions[0];
    assert_eq!((position.state, position.min_out), (POSITION_OPEN, 0));
    assert_err(world.cancel_exit(&alice, 0), Error::NoExitRequested);
    // A withdrawn request cannot be filled.
    assert_err(world.fill_exit(&key, 0, 99 * USDC), Error::NoExitRequested);
}

#[test]
fn exit_request_refusals() {
    let (mut world, alice, expiry) = setup();
    let key = alice.pubkey();
    let bob = world.user(12, 0);
    assert_err(world.request_exit(&alice, 1, N), Error::NoPosition);
    assert_err(world.request_exit(&alice, 8, N), Error::InvalidInstruction);
    assert_err(world.request_exit(&alice, 0, 0), Error::InvalidInstruction);
    assert_err(world.cancel_exit(&alice, 1), Error::NoPosition);
    assert_err(world.cancel_exit(&alice, 8), Error::InvalidInstruction);

    // Only the owner: bob has no claim on alice's account, signed or not.
    let mut data = vec![REQUEST_EXIT, 0];
    data.extend_from_slice(&1u64.to_le_bytes());
    let forged = world
        .env
        .ix(data.clone(), vec![rs(bob.pubkey()), w(user(&key))]);
    assert_err(world.env.send(forged, &[&bob]), KitError::InvalidAccount);
    let unsigned = world.env.ix(data, vec![r(key), w(user(&key))]);
    assert_err(
        world.env.send(unsigned, &[&bob]),
        ProgramError::MissingRequiredSignature,
    );
    let forged = world
        .env
        .ix(vec![CANCEL_EXIT, 0], vec![rs(bob.pubkey()), w(user(&key))]);
    assert_err(world.env.send(forged, &[&bob]), KitError::InvalidAccount);
    assert_eq!(world.account(&key).positions[0].state, POSITION_OPEN);

    // Exits end when the fixing window opens.
    world.env.set_time(expiry - FIXING_WINDOW - 1);
    world.request_exit(&alice, 0, N).unwrap();
    world.tick(1);
    assert_err(world.request_exit(&alice, 0, N), Error::SeriesClosed);
    // Cancelling is still possible.
    world.cancel_exit(&alice, 0).unwrap();
}

#[test]
fn a_fill_pays_the_owner_and_releases_the_position() {
    let (mut world, alice, _expiry) = setup();
    let key = alice.pubkey();
    world.request_exit(&alice, 0, 98 * USDC).unwrap();
    world.refresh();
    world.fill_exit(&key, 0, 99_500_000).unwrap();

    let account = world.account(&key);
    assert_eq!(account.cash, (900 * USDC + 99_500_000) as i64);
    assert_eq!(account.positions[0], Position::EMPTY);
    assert_eq!(account.flags, USER_DIRTY);
    let pool = world.pool_state();
    assert_eq!((pool.locked, pool.escrow, pool.min_liability), (0, 0, 0));
    // The pool got its lock back and kept what the owner gave up.
    assert_eq!(pool.cash, (POOL - FEE + 500_000) as i64);
    let listed = world.series_at(0);
    assert_eq!(
        (listed.open_notional, listed.positions, listed.state),
        (0, 0, SERIES_OPEN)
    );
    assert_err(world.fill_exit(&key, 0, 99_500_000), Error::NoExitRequested);
    assert_err(world.settle(&key, 0), Error::NoPosition);
}

/// Moves the clock past the exit ramp, so the ceiling allows the whole
/// half lock of time value.
fn age_fully(world: &mut World) {
    world.tick(EXIT_RAMP);
    world.refresh();
}

#[test]
fn right_after_buying_an_exit_pays_no_more_than_the_payoff() {
    let (mut world, alice, _expiry) = setup();
    let key = alice.pubkey();
    let position = world.account(&key).positions[0];
    let bought = position.expiry - i64::from(position.life);
    let ceiling_at =
        |world: &World| N + (LOCK / 2) * (world.env.now - bought) as u64 / EXIT_RAMP as u64;
    // A reporter working with the buyer cannot turn a buy and an exit into
    // half a lock: at an unchanged price the ceiling is the notional, plus
    // the few atoms of allowance the seconds since the purchase earned.
    world.request_exit(&alice, 0, 1).unwrap();
    world.refresh();
    let ceiling = ceiling_at(&world);
    assert!(ceiling < N + 100, "{ceiling}");
    assert_err(
        world.fill_exit(&key, 0, N + LOCK / 2),
        Error::ExitOutOfBounds,
    );
    assert_err(
        world.fill_exit(&key, 0, ceiling + 1),
        Error::ExitOutOfBounds,
    );
    assert_eq!(world.pool_state().escrow, N, "nothing was paid");
    // Halfway through the ramp, a quarter of the lock.
    world.env.set_time(bought + EXIT_RAMP / 2);
    world.refresh();
    let ceiling = ceiling_at(&world);
    assert!(
        ceiling > N + LOCK / 4 && ceiling < N + LOCK / 4 + 100,
        "{ceiling}"
    );
    assert_err(
        world.fill_exit(&key, 0, ceiling + 1),
        Error::ExitOutOfBounds,
    );
    world
        .fill_exit(&key, 0, ceiling)
        .expect("the ceiling itself");
    assert_eq!(world.cash(&key), (900 * USDC + ceiling) as i64);
}

#[test]
fn a_fill_stays_between_the_owners_floor_and_the_programs_ceiling() {
    let (mut world, alice, _expiry) = setup();
    let key = alice.pubkey();
    world.request_exit(&alice, 0, 98 * USDC).unwrap();
    age_fully(&mut world);
    // At the strike the position would settle for its notional; past the
    // ramp the ceiling adds half the lock for time value: 105.6.
    let ceiling = N + LOCK / 2;
    assert_err(
        world.fill_exit(&key, 0, 98 * USDC - 1),
        Error::ExitOutOfBounds,
    );
    assert_err(
        world.fill_exit(&key, 0, ceiling + 1),
        Error::ExitOutOfBounds,
    );
    assert_err(world.fill_exit(&key, 0, N + LOCK), Error::ExitOutOfBounds);
    assert_err(world.fill_exit(&key, 0, u64::MAX), Error::ExitOutOfBounds);
    assert_err(world.fill_exit(&key, 0, 0), Error::ExitOutOfBounds);
    assert_eq!(world.pool_state().escrow, N, "nothing was paid");
    world
        .fill_exit(&key, 0, ceiling)
        .expect("the ceiling itself");
    assert_eq!(world.cash(&key), (900 * USDC + ceiling) as i64);
    assert_eq!(
        world.pool_state().cash,
        (POOL - FEE) as i64 - (LOCK / 2) as i64
    );
}

#[test]
fn the_ceiling_follows_the_price() {
    // 20% down: the position would settle for 90, so at most 95.6.
    let (mut world, alice, _expiry) = setup();
    let key = alice.pubkey();
    world.request_exit(&alice, 0, 1).unwrap();
    age_fully(&mut world);
    world.walk_price(SOL, PX * 80 / 100);
    assert_err(world.fill_exit(&key, 0, 95_600_001), Error::ExitOutOfBounds);
    world.fill_exit(&key, 0, 95_600_000).unwrap();

    // 30% up: capped at 111.2, which is everything the pool holds for it,
    // at any age.
    let (mut world, alice, _expiry) = setup();
    let key = alice.pubkey();
    world.request_exit(&alice, 0, 1).unwrap();
    world.walk_price(SOL, PX * 130 / 100);
    assert_err(
        world.fill_exit(&key, 0, N + LOCK + 1),
        Error::ExitOutOfBounds,
    );
    world.fill_exit(&key, 0, N + LOCK).unwrap();
    assert_eq!(world.pool_state().cash, (POOL - FEE - LOCK) as i64);

    // A floor above the ceiling can never be filled.
    let (mut world, alice, _expiry) = setup();
    let key = alice.pubkey();
    world.request_exit(&alice, 0, N + LOCK / 2 + 1).unwrap();
    age_fully(&mut world);
    for value in [N + LOCK / 2, N + LOCK / 2 + 1, N + LOCK] {
        assert_err(world.fill_exit(&key, 0, value), Error::ExitOutOfBounds);
    }
    // Exactly the ceiling as the floor leaves one value.
    world.request_exit(&alice, 0, N + LOCK / 2).unwrap();
    world.fill_exit(&key, 0, N + LOCK / 2).unwrap();
}

#[test]
fn fill_refusals() {
    let (mut world, alice, expiry) = setup();
    let key = alice.pubkey();
    let keeper = world.keeper.insecure_clone();
    let admin = world.env.payer.insecure_clone();
    // The reporter cannot close a position whose owner did not ask.
    world.refresh();
    assert_err(world.fill_exit(&key, 0, N), Error::NoExitRequested);
    assert_err(world.fill_exit(&key, 1, N), Error::NoExitRequested);
    assert_err(world.fill_exit(&key, 8, N), Error::InvalidInstruction);

    world.request_exit(&alice, 0, 98 * USDC).unwrap();
    // Not the keeper, not the admin, not the owner herself.
    for signer in [&keeper, &admin, &alice] {
        assert_err(world.fill_exit_as(signer, &key, 0, N), Error::Unauthorized);
    }
    // A price 10 seconds old is good; 11 is stale.
    world.tick(MAX_PRICE_AGE + 1);
    assert_err(world.fill_exit(&key, 0, N), Error::StalePrice);
    world.refresh();

    // Not while a checkpoint is being written.
    world.begin().unwrap();
    assert_err(world.fill_exit(&key, 0, N), Error::CheckpointInProgress);
    world.finish().unwrap();

    // Another wallet's receipt in place of the owner's.
    let bob = world.wallet(12, 0);
    let reporter = world.reporter.insecure_clone();
    let mut data = vec![FILL_EXIT, 0];
    data.extend_from_slice(&N.to_le_bytes());
    let ix = world.env.ix(
        data,
        vec![
            rs(reporter.pubkey()),
            r(config()),
            w(user(&key)),
            r(receipt(&bob.pubkey())),
            r(ticket(&key)),
            w(pool()),
            w(series()),
            r(board()),
            w(checkpoint()),
        ],
    );
    assert_err(world.env.send(ix, &[&reporter]), KitError::InvalidAccount);

    // Not once the fixing window has opened.
    world.env.set_time(expiry - FIXING_WINDOW);
    world.post_now(SOL, PX).unwrap();
    assert_err(world.fill_exit(&key, 0, N), Error::SeriesClosed);
    assert_eq!(
        world.account(&key).positions[0].state,
        POSITION_EXIT_REQUESTED
    );
}

#[test]
fn exits_are_not_paused_with_trading() {
    let (mut world, alice, _expiry) = setup();
    let key = alice.pubkey();
    world.pause(PAUSE_TRADING | PAUSE_DEPOSITS | PAUSE_WITHDRAWALS);
    world.refresh();
    assert_err(world.buy(&alice, 0, B10, N, 0), Error::Paused);
    world.request_exit(&alice, 0, 98 * USDC).unwrap();
    world.fill_exit(&key, 0, 99 * USDC).unwrap();
    assert_eq!(world.cash(&key), (999 * USDC) as i64);
}

#[test]
fn an_unfilled_request_settles_at_expiry_like_any_position() {
    let (mut world, alice, _expiry) = setup();
    let key = alice.pubkey();
    world.request_exit(&alice, 0, 105 * USDC).unwrap();
    world.walk_price(SOL, PX * 80 / 100);
    world.fix(0);
    world.settle(&key, 0).unwrap();
    assert_eq!(world.cash(&key), (900 * USDC + 90 * USDC) as i64);
    assert_eq!(world.account(&key).positions[0], Position::EMPTY);
}

#[test]
fn one_of_several_positions_exits_and_the_rest_stay() {
    let (mut world, alice, _expiry) = setup();
    let key = alice.pubkey();
    world.refresh();
    world.quote(0, CAPS).unwrap();
    world.buy(&alice, 0, B5, 2 * N, 0).unwrap();
    world.buy(&alice, 0, B20, 3 * N, 0).unwrap();
    world.request_exit(&alice, 1, 1).unwrap();
    world.fill_exit(&key, 1, 2 * N).unwrap();

    let account = world.account(&key);
    assert_eq!(account.positions[0].state, POSITION_OPEN);
    assert_eq!(account.positions[1], Position::EMPTY);
    assert_eq!(account.positions[2].notional, 3 * N);
    let pool = world.pool_state();
    // Left: 100 at 11.2% and 300 at 6.4%.
    assert_eq!((pool.escrow, pool.locked), (4 * N, LOCK + 19_200_000));
    assert_eq!(pool.min_liability, 10 * USDC + 60 * USDC);
    assert_eq!(world.series_at(0).positions, 2);
    // The freed slot is the next one used.
    world.buy(&alice, 0, B10, N, 0).unwrap();
    assert_eq!(world.account(&key).positions[1].notional, N);
}

#[test]
fn a_reporter_that_walks_the_price_takes_the_whole_lock_within_a_minute() {
    // What the ramp does not bound: the reporter also posts the price the
    // payoff is taken at. One post a second, each 0.6% up (the most
    // rollup-kit's move cap allows), reaches the 11.2% cap in 18 seconds,
    // and the exit of a buyer working with it then pays everything held.
    let (mut world, alice, _expiry) = setup();
    let key = alice.pubkey();
    let position = world.account(&key).positions[0];
    let bought = position.expiry - i64::from(position.life);
    world.request_exit(&alice, 0, 1).unwrap();
    let target = PX + PX * 1_120 / 10_000;
    let mut posts = 0;
    loop {
        let last = world.prices[SOL as usize];
        let next = (last + last * 60 / 10_000).min(target);
        world.tick(1);
        world.post_now(SOL, next).unwrap();
        posts += 1;
        if next == target {
            break;
        }
    }
    assert_eq!(posts, 18);
    let age = world.env.now - bought;
    assert!(age < 60, "{age}");
    // The ramp's allowance at that age is a few atoms; the fill takes the
    // whole lock, 11.2% of the notional.
    assert!((LOCK / 2) * age as u64 / EXIT_RAMP as u64 <= 1_000);
    world.fill_exit(&key, 0, N + LOCK).expect("the whole lock");
    assert_eq!(world.cash(&key), (900 * USDC + N + LOCK) as i64);
    assert_eq!(world.pool_state().cash, (POOL - FEE) as i64 - LOCK as i64);
}
