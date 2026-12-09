#![cfg(feature = "runtime-tests")]
//! The checkpoint and what it means for payouts: mainnet pays out of a
//! user's last committed record only, a record ahead of the last complete
//! checkpoint is refused, and a rollup reset can neither pay twice nor pay
//! out a gain it reverted.
//!
//! Mainnet copies of delegated accounts are simulated by handing the
//! accounts to the delegation program; a reset by writing back the bytes
//! mainnet held.

mod common;
use common::*;

const CAPS: [u16; 3] = [2_100, 1_120, 640];
const N: u64 = 100 * USDC;
const PX: i64 = 150 * USDC as i64;
const POOL: u64 = 10_000 * USDC;
const LOCK: u64 = 11_200_000;
const FEE: u64 = 100_000;
const DEPOSITED: u64 = 1_000 * USDC;

fn setup() -> (World, Keypair, Keypair) {
    let mut world = World::new();
    let lp = world.provider(21, POOL);
    let alice = world.user(11, DEPOSITED);
    world.list(0, SOL, 7);
    world.refresh();
    world.quote(0, CAPS).unwrap();
    (world, lp, alice)
}

#[test]
fn begin_opens_a_checkpoint_with_a_fresh_id() {
    let (mut world, _lp, alice) = setup();
    world.buy(&alice, 0, B10, N, 0).unwrap();
    let stranger = world.env.funded(Keypair::new());
    let reporter = world.reporter.insecure_clone();
    for signer in [&stranger, &reporter, &alice] {
        assert_err(world.begin_as(signer), Error::Unauthorized);
    }
    world.begin().unwrap();
    let state = world.checkpoint_state();
    assert_eq!((state.in_progress, state.complete_id), (1, 0));
    // The id carries the clock, so one never repeats after a reset.
    assert_eq!(state.pending_id, (world.env.now as u64) << 16);
    assert_eq!((state.dirty_users, state.dirty_remaining), (2, 2));
    assert_eq!(state.users_written, 0);
    assert_err(world.begin(), Error::CheckpointInProgress);
    let admin = world.env.payer.insecure_clone();
    assert_err(world.begin_as(&admin), Error::CheckpointInProgress);
}

#[test]
fn each_changed_account_is_written_once_by_anyone() {
    let (mut world, lp, alice) = setup();
    let key = alice.pubkey();
    world.buy(&alice, 0, B10, N, 0).unwrap();
    assert_err(world.checkpoint_user(&key), Error::CheckpointNotInProgress);
    world.begin().unwrap();
    let id = world.checkpoint_state().pending_id;

    // A stranger writes alice's record.
    let stranger = world.env.funded(Keypair::new());
    let ix = world.env.ix(
        vec![CHECKPOINT_USER],
        vec![
            w(checkpoint()),
            r(config()),
            w(user(&key)),
            r(receipt(&key)),
            r(ticket(&key)),
        ],
    );
    world.env.send(ix, &[&stranger]).expect("CheckpointUser");
    let account = world.account(&key);
    assert_eq!(account.flags, 0);
    assert_eq!(
        (account.ckpt_id, account.ckpt_limit, account.ckpt_deposits),
        (id, DEPOSITED - N, DEPOSITED)
    );
    let state = world.checkpoint_state();
    assert_eq!(
        (
            state.dirty_users,
            state.dirty_remaining,
            state.users_written
        ),
        (1, 1, 1)
    );
    assert_err(world.checkpoint_user(&key), Error::NothingToCheckpoint);

    // An account nothing happened to is not written.
    let bob = world.user(12, DEPOSITED);
    assert_err(
        world.checkpoint_user(&bob.pubkey()),
        Error::NothingToCheckpoint,
    );
    // Another account's receipt or ticket is refused.
    let mut ix = world.env.ix(
        vec![CHECKPOINT_USER],
        vec![
            w(checkpoint()),
            r(config()),
            w(user(&lp.pubkey())),
            r(receipt(&key)),
            r(ticket(&lp.pubkey())),
        ],
    );
    assert_err(world.env.send_payer(ix.clone()), KitError::InvalidAccount);
    ix.accounts[3] = r(receipt(&lp.pubkey()));
    ix.accounts[4] = r(ticket(&key));
    assert_err(world.env.send_payer(ix), KitError::InvalidAccount);
    world.checkpoint_user(&lp.pubkey()).unwrap();
    assert_eq!(world.checkpoint_state().dirty_remaining, 0);
}

#[test]
fn finish_needs_every_changed_account_and_the_keeper() {
    let (mut world, lp, alice) = setup();
    world.buy(&alice, 0, B10, N, 0).unwrap();
    assert_err(world.finish(), Error::CheckpointNotInProgress);
    world.begin().unwrap();
    let id = world.checkpoint_state().pending_id;
    assert_err(world.finish(), Error::CheckpointIncomplete);
    world.checkpoint_user(&alice.pubkey()).unwrap();
    assert_err(world.finish(), Error::CheckpointIncomplete);
    world.checkpoint_user(&lp.pubkey()).unwrap();
    let stranger = world.env.funded(Keypair::new());
    let reporter = world.reporter.insecure_clone();
    for signer in [&stranger, &reporter] {
        assert_err(world.finish_as(signer), Error::Unauthorized);
    }
    world.tick(3);
    world.finish().unwrap();
    let state = world.checkpoint_state();
    assert_eq!(
        (state.in_progress, state.complete_id, state.pending_id),
        (0, id, id)
    );
    assert_eq!((state.finished_at, state.users_written), (world.env.now, 2));
    assert_eq!((state.dirty_users, state.dirty_remaining), (0, 0));
    assert_err(world.finish(), Error::CheckpointNotInProgress);

    // The next checkpoint has a higher id even within the same second,
    // and with nothing changed it finishes at once.
    world.begin().unwrap();
    let second = world.checkpoint_state().pending_id;
    assert_eq!(second, (world.env.now as u64) << 16);
    assert!(second > id);
    world.finish().unwrap();
    world.begin().unwrap();
    assert_eq!(world.checkpoint_state().pending_id, second + 1);
    // Wrong singletons in the finish.
    let keeper = world.keeper.insecure_clone();
    let swapped = world.env.ix(
        vec![FINISH_CHECKPOINT],
        vec![
            rs(keeper.pubkey()),
            r(config()),
            w(checkpoint()),
            w(series()),
            w(pool()),
        ],
    );
    assert_err(
        world.env.send(swapped, &[&keeper]),
        KitError::InvalidAccount,
    );
}

#[test]
fn nothing_moves_cash_while_a_checkpoint_is_open() {
    let (mut world, lp, alice) = setup();
    let key = alice.pubkey();
    world.buy(&alice, 0, B10, N, 0).unwrap();
    world.buy(&alice, 0, B10, N, 0).unwrap();
    world.request_exit(&alice, 0, 1).unwrap();
    world.lp_request_redeem(&lp, USDC).unwrap();
    world.tick(3_600);
    world.refresh();
    world.quote(0, CAPS).unwrap();
    world.post_mark(2 * N).unwrap();
    world.begin().unwrap();
    let snapshot = (
        world.env.data(&pool()),
        world.env.data(&user(&key)),
        world.env.data(&user(&lp.pubkey())),
    );

    assert_err(world.buy(&alice, 0, B10, N, 0), Error::CheckpointInProgress);
    assert_err(world.fill_exit(&key, 0, N), Error::CheckpointInProgress);
    assert_err(world.lp_deposit(&alice, N), Error::CheckpointInProgress);
    assert_err(world.lp_redeem(&lp), Error::CheckpointInProgress);
    assert_err(world.donate(&alice, N), Error::CheckpointInProgress);
    assert_err(
        world.request_withdrawal(&alice, N),
        Error::CheckpointInProgress,
    );
    assert_err(world.release(&alice), Error::CheckpointInProgress);
    assert_eq!(
        snapshot,
        (
            world.env.data(&pool()),
            world.env.data(&user(&key)),
            world.env.data(&user(&lp.pubkey())),
        )
    );
    // What moves no cash still works: prices, quotes, exit requests.
    world.refresh();
    world.quote(0, CAPS).unwrap();
    world.cancel_exit(&alice, 0).unwrap();
    world.request_exit(&alice, 1, N).unwrap();
    world.lp_request_redeem(&lp, 2 * USDC).unwrap();

    for owner in [key, lp.pubkey()] {
        world.checkpoint_user(&owner).unwrap();
    }
    world.finish().unwrap();
    world.buy(&alice, 0, B10, N, 0).unwrap();
}

#[test]
fn a_gain_is_paid_only_after_a_checkpoint_has_recorded_it() {
    let (mut world, lp, alice) = setup();
    let key = alice.pubkey();
    let owners = [key, lp.pubkey()];
    world.buy(&alice, 0, B10, N, 0).unwrap();
    world.checkpoint(&owners);
    let limit = world.account(&key).ckpt_limit;
    assert_eq!(limit, DEPOSITED - N);

    // The price ends 30% up: alice is paid the cap and asks for everything.
    world.walk_price(SOL, PX * 130 / 100);
    world.fix(0);
    world.settle(&key, 0).unwrap();
    let all = world.cash(&key) as u64;
    assert_eq!(all, DEPOSITED + LOCK);
    world.request_withdrawal(&alice, all).unwrap();

    world.as_mainnet_copies(&key);
    world.pay(&key).unwrap();
    assert_eq!(
        world.wallet_tokens(&key),
        limit,
        "only what the last checkpoint vouched for"
    );
    world.as_rollup_copies(&key);

    world.checkpoint(&owners);
    world.as_mainnet_copies(&key);
    world.pay(&key).unwrap();
    assert_eq!(world.wallet_tokens(&key), all);
    // The pool's share of the vault is what is left.
    let pool = world.pool_state();
    assert_eq!(world.vault_tokens(), pool.cash as u64 + pool.fees_owed);
    assert_eq!(pool.cash, (POOL - FEE - LOCK) as i64);
}

#[test]
fn a_later_deposit_is_withdrawable_without_a_new_checkpoint() {
    let (mut world, lp, alice) = setup();
    let key = alice.pubkey();
    world.buy(&alice, 0, B10, 900 * USDC, 0).unwrap();
    world.checkpoint(&[key, lp.pubkey()]);
    assert_eq!(world.account(&key).ckpt_limit, 100 * USDC);
    world.env.mint_to(&MINT, &key, 500 * USDC);
    world.deposit(&alice, 500 * USDC).unwrap();
    world.request_withdrawal(&alice, 600 * USDC).unwrap();
    world.as_mainnet_copies(&key);
    world.pay(&key).unwrap();
    assert_eq!(world.wallet_tokens(&key), 600 * USDC);
}

#[test]
fn a_record_ahead_of_the_complete_checkpoint_is_refused() {
    let (mut world, lp, alice) = setup();
    let key = alice.pubkey();
    world.buy(&alice, 0, B10, N, 0).unwrap();
    world.request_withdrawal(&alice, 1_000).unwrap();
    world.begin().unwrap();
    world.checkpoint_user(&key).unwrap();
    // Alice's record landed on mainnet; the checkpoint that vouches for it
    // has not.
    world.as_mainnet_copies(&key);
    assert_err(world.pay(&key), Error::CheckpointAhead);
    assert_eq!(world.wallet_tokens(&key), 0);
    world.as_rollup_copies(&key);
    world.checkpoint_user(&lp.pubkey()).unwrap();
    world.finish().unwrap();
    world.as_mainnet_copies(&key);
    world.pay(&key).unwrap();
    assert_eq!(world.wallet_tokens(&key), 1_000);
}

#[test]
fn a_reset_re_debits_withdrawals_so_nothing_is_paid_twice() {
    let (mut world, lp, alice) = setup();
    let key = alice.pubkey();
    world.buy(&alice, 0, B10, N, 0).unwrap();
    world.checkpoint(&[key, lp.pubkey()]);
    let mainnet_user = world.env.data(&user(&key));
    let cash = world.cash(&key);
    assert_eq!(cash, (DEPOSITED - N) as i64);

    world.request_withdrawal(&alice, 500 * USDC).unwrap();
    world.as_mainnet_copies(&key);
    world.pay(&key).unwrap();
    world.as_rollup_copies(&key);

    // Reset: alice's account comes back from mainnet without the debit;
    // the ticket (committed with the request) keeps it.
    world.env.set_data(user(&key), mainnet_user);
    assert_eq!(world.cash(&key), cash);
    assert_eq!(world.ticket_of(&key).requested_total, 500 * USDC);
    let left = cash as u64 - 500 * USDC;
    assert_err(
        world.request_withdrawal(&alice, left + 1),
        Error::InsufficientCash,
    );
    world.request_withdrawal(&alice, left).unwrap();
    let account = world.account(&key);
    assert_eq!(
        (account.cash, account.withdraw_debited_total),
        (0, cash as u64)
    );
    world.as_mainnet_copies(&key);
    world.pay(&key).unwrap();
    assert_eq!(world.wallet_tokens(&key), cash as u64);
    // The position survived the reset and its notional is still in the vault.
    assert_eq!(world.vault_tokens(), POOL + N);
}

#[test]
fn a_reset_cannot_pay_out_a_gain_it_reverted() {
    let (mut world, lp, alice) = setup();
    let key = alice.pubkey();
    let owners = [key, lp.pubkey()];
    world.buy(&alice, 0, B10, N, 0).unwrap();
    world.checkpoint(&owners);
    let mainnet = mainnet_copies(&world, &owners);
    let entitled = world.account(&key).ckpt_limit;

    // After the checkpoint the position settles at the cap and alice asks
    // for all of it.
    world.walk_price(SOL, PX * 130 / 100);
    world.fix(0);
    world.settle(&key, 0).unwrap();
    let all = world.cash(&key) as u64;
    assert_eq!(all, entitled + N + LOCK);
    world.request_withdrawal(&alice, all).unwrap();
    world.as_mainnet_copies(&key);
    world.pay(&key).unwrap();
    assert_eq!(world.wallet_tokens(&key), entitled);
    world.as_rollup_copies(&key);

    // The rollup resets to the checkpoint: the settlement never happened.
    // The board, which is not on mainnet, is gone with it.
    reset(&mut world, mainnet, true);
    let account = world.account(&key);
    assert_eq!(account.positions[0].state, POSITION_OPEN);
    assert_eq!(world.series_at(0).state, SERIES_OPEN);
    // A checkpoint completes; alice's record is the one from before.
    world.begin().unwrap();
    world.finish().unwrap();
    world.as_mainnet_copies(&key);
    world.pay(&key).unwrap();
    assert_eq!(
        world.wallet_tokens(&key),
        entitled,
        "never more than the checkpoint vouched for"
    );
    world.as_rollup_copies(&key);

    // The series is fixed again, this time 20% down: 90 back.
    world.prices[SOL as usize] = PX * 80 / 100;
    world.take_samples(0, SOL, MIN_SAMPLES);
    world.finalize(0).unwrap();
    world.settle(&key, 0).unwrap();
    let account = world.account(&key);
    // The ticket re-debited everything she asked for: 900 + 90 of cash
    // against 1,011.2 requested leaves her 21.2 short.
    assert_eq!(account.cash, (entitled + 90 * USDC) as i64 - all as i64);
    assert_eq!(account.withdraw_debited_total, all);
    world.checkpoint(&owners);
    // The limit is what she is really owed in total: 990.
    assert_eq!(world.account(&key).ckpt_limit, entitled + 90 * USDC);
    world.as_mainnet_copies(&key);
    world.pay(&key).unwrap();
    assert_eq!(world.wallet_tokens(&key), entitled + 90 * USDC);
    let pool = world.pool_state();
    assert_eq!(world.vault_tokens(), pool.cash as u64 + pool.fees_owed);
    assert_eq!(pool.cash, (POOL - FEE + 10 * USDC) as i64);
}

#[test]
fn a_reset_that_kept_the_board_settles_again_at_the_same_fixing() {
    let (mut world, lp, alice) = setup();
    let key = alice.pubkey();
    let owners = [key, lp.pubkey()];
    world.buy(&alice, 0, B10, N, 0).unwrap();
    world.checkpoint(&owners);
    let mainnet = mainnet_copies(&world, &owners);
    world.walk_price(SOL, PX * 130 / 100);
    world.fix(0);
    world.settle(&key, 0).unwrap();
    world.request_withdrawal(&alice, DEPOSITED + LOCK).unwrap();
    world.as_mainnet_copies(&key);
    world.pay(&key).unwrap();
    world.as_rollup_copies(&key);

    reset(&mut world, mainnet, false);
    assert_eq!(world.series_at(0).state, SERIES_OPEN);
    // The fixing has its samples: no more are taken, and anyone finalises.
    assert_err(world.sample(0), Error::OutsideWindow);
    world.finalize(0).unwrap();
    assert_eq!(world.quote_at(0).settle_price, (PX * 130 / 100) as u64);
    world.settle(&key, 0).unwrap();
    assert_eq!(world.cash(&key), 0, "re-debited, then paid the same cap");
    world.checkpoint(&owners);
    world.as_mainnet_copies(&key);
    world.pay(&key).unwrap();
    assert_eq!(world.wallet_tokens(&key), DEPOSITED + LOCK);
}

/// What mainnet holds of the delegated accounts right now.
fn mainnet_copies(world: &World, owners: &[Address]) -> Vec<(Address, Vec<u8>)> {
    owners
        .iter()
        .map(user)
        .chain([pool(), series(), checkpoint()])
        .map(|address| (address, world.env.data(&address)))
        .collect()
}

/// A rollup reset: every delegated account is back at its mainnet copy.
/// Tickets are committed with each request, so they are already current.
/// `board_lost`: the ephemeral board did not survive and is created empty.
fn reset(world: &mut World, mainnet: Vec<(Address, Vec<u8>)>, board_lost: bool) {
    for (address, data) in mainnet {
        world.env.set_data(address, data);
    }
    if board_lost {
        let mut data = world.env.data(&board());
        data[16..].fill(0);
        world.env.set_data(board(), data);
    }
}

#[test]
fn checkpoint_ids_do_not_repeat_after_a_reset_dropped_one() {
    let (mut world, lp, alice) = setup();
    world.buy(&alice, 0, B10, N, 0).unwrap();
    world.checkpoint(&[alice.pubkey(), lp.pubkey()]);
    let mainnet_checkpoint = world.env.data(&checkpoint());
    let complete = world.checkpoint_state().complete_id;
    world.tick(5);
    world.begin().unwrap();
    let dropped = world.checkpoint_state().pending_id;
    assert!(dropped > complete);
    // Reset before the finish: the checkpoint account is back at the last
    // complete one, with none in progress.
    world.env.set_data(checkpoint(), mainnet_checkpoint);
    assert_eq!(world.checkpoint_state().in_progress, 0);
    world.tick(1);
    world.begin().unwrap();
    assert!(world.checkpoint_state().pending_id > dropped);
}
