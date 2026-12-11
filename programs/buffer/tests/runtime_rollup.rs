#![cfg(feature = "runtime-tests")]
//! Rollup mode in LiteSVM: delegation on create, the ephemeral board, the
//! withdrawal commit with its payout action, the checkpoint's commits, the
//! release and undelegate path, and the sample crank.
//!
//! LiteSVM has neither a rollup nor the Magic program, so (as in
//! rollup-kit's counter example):
//!
//! * Delegation runs against the REAL delegation program when its binary is
//!   found (`DLP_SO`, or `target/deploy/dlp.so` here or in rollup-kit);
//!   those tests print a notice and pass when it is not. The same checks
//!   always run against rollup-kit's mock delegation program.
//! * Commits and the ephemeral board go to rollup-kit's mock Magic program,
//!   which records what it was sent. Each recorded call is compared with
//!   the official crate's own serialisation.
//! * Hydra is a recorder: the test reads the `Create` call it received.
//! * The test moves accounts between the rollup's view and mainnet's
//!   (`enter_rollup`, `leave_rollup`) and runs the scheduled action itself.
//!
//! None of this shows what a real rollup does with a scheduled intent, an
//! ephemeral account or a crank.

mod common;
use common::*;
use rollup_kit::magicblock::{
    encode_commit, fee_vault_address, ACTION_COMPUTE_UNITS, ACTION_ESCROW_INDEX,
};
use rollup_kit_test::magic::args::{
    ActionArgs, BaseActionArgs, CommitAndUndelegateArgs, CommitTypeArgs, MagicIntentBundleArgs,
    ShortAccountMeta, UndelegateTypeArgs,
};
use solana_clock::Clock;

const CAPS: [u16; 3] = [2_100, 1_120, 640];
const N: u64 = 100 * USDC;
const PX: i64 = 150 * USDC as i64;
const POOL: u64 = 10_000 * USDC;
const LOCK: u64 = 11_200_000;
const DEPOSITED: u64 = 1_000 * USDC;

#[derive(Clone, Copy, PartialEq)]
enum Dlp {
    Real,
    Mock,
}

/// The program, a delegation program, the mock Magic program and a
/// recorder in Hydra's place; nothing initialised. `None` when the real
/// delegation binary is asked for and missing.
fn world(dlp: Dlp) -> Option<World> {
    let mut world = World::bare();
    match dlp {
        Dlp::Real => {
            if !world.env.load_delegation_program() {
                eprintln!(
                    "skipped: no delegation program binary (set DLP_SO, see rollup-kit README)"
                );
                return None;
            }
        }
        Dlp::Mock => world.env.load_mock_delegation_program(),
    }
    world.env.load_mock_magic_program();
    world.env.load_recorder(HYDRA);
    Some(world)
}

/// Everything set up in rollup mode and shown as the rollup shows it: a
/// pool of 10,000 USDC, a SOL series in slot 0 quoted at `CAPS`, and alice
/// with 1,000 USDC deposited.
fn in_rollup(dlp: Dlp) -> Option<(World, Keypair, Keypair)> {
    let mut world = world(dlp)?;
    world.setup(VALIDATOR);
    world.post_price(SOL, PX);
    let lp = world.provider(21, POOL);
    let alice = world.user(11, DEPOSITED);
    world.list(0, SOL, 7);
    world.refresh();
    world.quote(0, CAPS).unwrap();
    Some((world, lp, alice))
}

fn buffer_of(account: &Address) -> Address {
    pda(&[b"buffer", account.as_ref()])
}

fn pk(address: &Address) -> magic::Pubkey {
    magic::Pubkey::new_from_array(address.to_bytes())
}

fn short(address: Address, is_writable: bool) -> ShortAccountMeta {
    ShortAccountMeta {
        pubkey: pk(&address),
        is_writable,
    }
}

fn schedule(bundle: MagicIntentBundleArgs) -> Vec<u8> {
    bincode::serialize(&MagicBlockInstruction::ScheduleIntentBundle(bundle)).unwrap()
}

fn seen(call: &MagicCall) -> Vec<(Address, bool, bool)> {
    call.accounts
        .iter()
        .map(|a| (a.address, a.is_signer, a.is_writable))
        .collect()
}

/// What the Magic program must see as accounts 0..3 of every commit: the
/// checkpoint account signing and paying, the context, the fee vault.
#[track_caller]
fn assert_commit_accounts(call: &MagicCall) {
    let [payer, context, vault, ..] = &call.accounts[..] else {
        panic!("a commit has at least three accounts");
    };
    assert_eq!(
        (
            payer.address,
            payer.is_signer,
            payer.is_writable,
            payer.owner
        ),
        (checkpoint(), true, true, ID),
        "the checkpoint account signs and pays, as the rollup shows it"
    );
    assert_eq!(
        (context.address, context.is_writable),
        (MAGIC_CONTEXT, true)
    );
    assert_eq!(
        (vault.address, vault.is_writable),
        (fee_vault_address(&VALIDATOR), true)
    );
}

// ---- delegation

fn creation_delegates(dlp: Dlp) {
    let Some(mut world) = world(dlp) else { return };
    world.init_config(VALIDATOR).expect("InitConfig");
    world.set_roles().unwrap();
    assert!(world.config_state().rollup());
    world
        .init_singletons()
        .expect("InitSingletons in rollup mode");
    for account in [checkpoint(), pool(), series()] {
        assert!(world.env.is_delegated(&account), "{account} is delegated");
        assert!(
            !world.env.exists(&buffer_of(&account)),
            "the buffer's lamports went back to the payer"
        );
    }
    assert_eq!(world.env.owner(&config()), Some(ID), "the config stays");
    assert_eq!(world.env.owner(&vault()), Some(TOKEN_PROGRAM));
    // Delegation keeps the bytes, all 8,208 of the series table too.
    let table = world.env.data(&series());
    assert_eq!(
        (&table[..8], table[8], table.len()),
        (&b"BUFSERIE"[..], 1, size_of::<SeriesTable>())
    );
    assert_eq!(world.pool_state().disc, *b"BUFPOOL_");
    assert_eq!(world.checkpoint_state().disc, *b"BUFCKPT_");
    // The checkpoint account took what it sponsors the board and the
    // cranks with into the rollup.
    let rent = world
        .env
        .svm
        .minimum_balance_for_rent_exemption(size_of::<Checkpoint>());
    assert_eq!(world.env.lamports(&checkpoint()), rent + SPONSOR_LAMPORTS);
    assert_err(world.init_singletons(), KitError::AlreadyInitialized);

    // A relayer opens an account for a wallet that holds no SOL.
    let relayer = world.env.funded(Keypair::new_from_array([30; 32]));
    let alice = Keypair::new_from_array([11; 32]);
    let a = alice.pubkey();
    world
        .open_account(&relayer, &alice)
        .expect("OpenAccount in rollup mode");
    for account in [user(&a), ticket(&a)] {
        assert!(world.env.is_delegated(&account));
        assert!(!world.env.exists(&buffer_of(&account)));
    }
    assert_eq!(
        world.env.owner(&receipt(&a)),
        Some(ID),
        "the receipt stays on mainnet"
    );
    assert_eq!(world.account(&a).owner, a.to_bytes());
    assert_eq!(world.ticket_of(&a).owner, a.to_bytes());
    assert_eq!(world.receipt_of(&a).payer, relayer.pubkey().to_bytes());
    assert_eq!(world.env.lamports(&a), 0, "the owner paid nothing");
    // A second open cannot take over delegated accounts.
    assert_err(
        world.open_account(&relayer, &alice),
        KitError::AlreadyInitialized,
    );
}

#[test]
fn creation_delegates_against_the_real_delegation_program() {
    creation_delegates(Dlp::Real);
}

#[test]
fn creation_delegates_against_the_mock_delegation_program() {
    creation_delegates(Dlp::Mock);
}

fn delegation_refusals(dlp: Dlp) {
    let Some(mut world) = world(dlp) else { return };
    world.init_config(VALIDATOR).unwrap();
    world.set_roles().unwrap();

    // The singletons need three tails.
    let admin = world.env.payer.insecure_clone();
    let head = [
        ws(admin.pubkey()),
        r(config()),
        w(checkpoint()),
        w(pool()),
        w(series()),
        r(SYSTEM),
    ];
    let tails: Vec<AccountMeta> = [checkpoint(), pool(), series()]
        .iter()
        .flat_map(|account| world.env.delegation_tail(account))
        .collect();
    let init = |world: &mut World, tails: Vec<AccountMeta>| {
        let accounts = head.iter().cloned().chain(tails).collect();
        world
            .env
            .send(world.env.ix(vec![INIT_SINGLETONS], accounts), &[&admin])
    };
    assert_err(init(&mut world, vec![]), ProgramError::NotEnoughAccountKeys);
    assert_err(
        init(&mut world, tails[..10].to_vec()),
        ProgramError::NotEnoughAccountKeys,
    );
    // The pool's tail with the series table's buffer.
    let mut swapped = tails.clone();
    swapped.swap(5, 10);
    assert_err(
        init(&mut world, swapped),
        KitError::MagicBlockInvalidAccount,
    );
    for account in [checkpoint(), pool(), series()] {
        assert!(!world.env.exists(&account), "nothing was left behind");
    }
    init(&mut world, tails).expect("InitSingletons with the right tails");

    // A user account and its ticket need two.
    let alice = world.env.funded(Keypair::new_from_array([11; 32]));
    let a = alice.pubkey();
    let head = [
        ws(a),
        rs(a),
        r(config()),
        w(receipt(&a)),
        w(user(&a)),
        w(ticket(&a)),
        r(SYSTEM),
    ];
    let first = world.env.delegation_tail(&user(&a));
    let second = world.env.delegation_tail(&ticket(&a));
    let open = |world: &mut World, tails: Vec<AccountMeta>| {
        let accounts = head.iter().cloned().chain(tails).collect();
        world
            .env
            .send(world.env.ix(vec![OPEN_ACCOUNT], accounts), &[&alice])
    };
    assert_err(open(&mut world, vec![]), ProgramError::NotEnoughAccountKeys);
    assert_err(
        open(&mut world, first.clone()),
        ProgramError::NotEnoughAccountKeys,
    );
    // The ticket's tail twice, some other account as the buffer, the
    // delegation program or this program.
    let twice = [second.clone(), second.clone()].concat();
    assert_err(open(&mut world, twice), KitError::MagicBlockInvalidAccount);
    for (index, wrong) in [(0, w(pool())), (3, r(SYSTEM)), (9, r(SYSTEM))] {
        let mut bad = [first.clone(), second.clone()].concat();
        bad[index] = wrong;
        assert_err(open(&mut world, bad), KitError::MagicBlockInvalidAccount);
    }
    for account in [receipt(&a), user(&a), ticket(&a)] {
        assert!(!world.env.exists(&account), "nothing was left behind");
    }
    open(&mut world, [first, second].concat()).expect("OpenAccount with the right tails");
    assert!(world.env.is_delegated(&user(&a)) && world.env.is_delegated(&ticket(&a)));
}

#[test]
fn a_wrong_delegation_tail_is_refused_real() {
    delegation_refusals(Dlp::Real);
}

#[test]
fn a_wrong_delegation_tail_is_refused_mock() {
    delegation_refusals(Dlp::Mock);
}

#[test]
fn mainnet_cannot_write_delegated_accounts() {
    let Some(mut world) = world(Dlp::Mock) else {
        return;
    };
    world.setup(VALIDATOR);
    world.post_price(SOL, PX);
    world.list(0, SOL, 7);
    world.refresh();
    world.quote(0, CAPS).unwrap();
    // Opened and funded on mainnet; the delegation program holds the user
    // account and the ticket.
    let alice = world.env.funded(Keypair::new_from_array([11; 32]));
    let a = alice.pubkey();
    world.env.mint_to(&MINT, &a, DEPOSITED);
    let payer = world.env.payer.insecure_clone();
    world.open_account(&payer, &alice).unwrap();
    world
        .deposit(&alice, DEPOSITED)
        .expect("Deposit is mainnet");
    assert_err(world.buy(&alice, 0, B10, N, 0), KitError::InvalidAccount);
    assert_err(world.lp_deposit(&alice, N), KitError::InvalidAccount);
    assert_err(
        world.request_withdrawal(&alice, N),
        KitError::InvalidAccount,
    );
    assert_err(world.release(&alice), KitError::InvalidAccount);
    assert_err(world.close(&alice), KitError::InvalidAccount);
    // The payout reads the committed copies: nothing asked, nothing paid.
    world.env.leave_rollup(&[checkpoint()]);
    world.pay(&a).unwrap();
    assert_eq!(world.wallet_tokens(&a), 0);
    // And the singletons, seen from mainnet, cannot be written either.
    assert_err(world.begin(), KitError::InvalidAccount);
}

// ---- the board

#[test]
fn the_board_is_an_ephemeral_account_sponsored_by_the_checkpoint() {
    let Some(mut world) = world(Dlp::Mock) else {
        return;
    };
    world.init_config(VALIDATOR).unwrap();
    world.set_roles().unwrap();
    world.set_asset(SOL, 1, 5_000, POOL).unwrap();
    world.init_singletons().unwrap();
    world.env.enter_rollup(&[checkpoint(), pool(), series()]);
    world.env.stage_ephemeral(board(), size_of::<Board>());

    // Some other account as the vault, or no Magic program to call.
    let keeper = world.keeper.insecure_clone();
    let create = |world: &mut World, vault: AccountMeta, magic: AccountMeta| {
        let mut ix = world.init_board_ix(&keeper.pubkey(), &BOARD_NONCE);
        (ix.accounts[5], ix.accounts[6]) = (vault, magic);
        world.env.send(ix, &[&keeper])
    };
    assert_err(
        create(&mut world, w(pool()), r(MAGIC_PROGRAM)),
        KitError::MagicBlockInvalidAccount,
    );
    assert_err(
        create(&mut world, w(MAGIC_VAULT), r(SYSTEM)),
        KitError::MagicBlockInvalidAccount,
    );

    let lamports = world.env.lamports(&keeper.pubkey());
    let meta = world.init_board().expect("InitBoard in rollup mode");
    let calls = magic_calls(&meta);
    assert_eq!(calls.len(), 1);
    assert_eq!(
        calls[0].instruction(),
        MagicBlockInstruction::CreateEphemeralAccount {
            data_len: size_of::<Board>() as u32
        }
    );
    // The checkpoint account sponsors and signs, the board signs for its
    // own address.
    assert_eq!(
        seen(&calls[0]),
        [
            (checkpoint(), true, true),
            (board(), true, true),
            (MAGIC_VAULT, false, true)
        ]
    );
    assert_eq!(world.env.owner(&board()), Some(ID));
    let data = world.env.data(&board());
    assert_eq!(
        (&data[..8], data.len()),
        (&b"BUFBOARD"[..], size_of::<Board>())
    );
    assert_eq!(
        world.env.lamports(&keeper.pubkey()),
        lamports - 5_000,
        "the keeper pays the fee and no rent"
    );

    assert_eq!(world.stored_board_nonce(), BOARD_NONCE);

    // Sent again, as the keeper does at every start, at any nonce: no
    // second account while the board exists.
    let meta = world.init_board().unwrap();
    assert!(magic_calls(&meta).is_empty());
    let meta = world.init_board_at(&keeper, b"board-02").unwrap();
    assert!(magic_calls(&meta).is_empty());
    assert_eq!(world.stored_board_nonce(), BOARD_NONCE);

    // The reference works as in local mode.
    world.post_price(SOL, PX);
    assert_eq!(world.board_state().assets[SOL as usize].slot.value, PX);

    // A rollup restart that drops the board: the checkpoint account still
    // names it, and the keeper makes another at a fresh nonce (the old one
    // is public now).
    world
        .env
        .svm
        .set_account(board(), Default::default())
        .unwrap();
    assert_err(world.post_now(SOL, PX), KitError::InvalidAccount);
    let meta = world.init_board_at(&keeper, b"board-02").unwrap();
    assert_eq!(magic_calls(&meta).len(), 1);
    assert_eq!(world.stored_board_nonce(), *b"board-02");
    assert_eq!(world.board(), board_at(b"board-02"));
    world.post_price(SOL, PX);
    assert_eq!(world.board_state().assets[SOL as usize].slot.value, PX);
}

/// Anyone can fund an address the rollup has not created an account at yet
/// (about 0.001 SOL sent on Solana): the rollup then shows a system account
/// there and the Magic program refuses to create over it (rollup-kit's
/// Spike 4; the kit refuses first, with `AddressTaken`). At the board's old
/// fixed address, `["board"]`, that blocked it for good (0f67dad). Now the
/// keeper picks a nonce for each try: a stranger who funded one address
/// costs it a retry, and funding the address once the board exists
/// changes nothing.
#[test]
fn a_board_address_someone_funded_is_left_for_a_fresh_nonce() {
    let Some(mut world) = world(Dlp::Mock) else {
        return;
    };
    world.init_config(VALIDATOR).unwrap();
    world.set_roles().unwrap();
    world.set_asset(SOL, 1, 5_000, POOL).unwrap();
    world.init_singletons().unwrap();
    world.env.enter_rollup(&[checkpoint(), pool(), series()]);
    // The old fixed address, and the address of the nonce about to be sent.
    world.env.squat(pda(&[BOARD_SEED]));
    world.env.squat(board_at(b"taken-01"));
    let keeper = world.keeper.insecure_clone();
    assert_err(
        world.init_board_at(&keeper, b"taken-01"),
        KitError::AddressTaken,
    );
    assert_eq!(world.stored_board_nonce(), [0; 8], "nothing was made");
    let meta = world.init_board_at(&keeper, &BOARD_NONCE).unwrap();
    assert_eq!(magic_calls(&meta).len(), 1);
    assert_eq!(world.stored_board_nonce(), BOARD_NONCE);
    world.post_price(SOL, PX);
    assert_eq!(world.board_state().assets[SOL as usize].slot.value, PX);
}

/// The same for the sample crank: its old seed was the slot and the
/// listing, both public before the window opened (0f67dad). Now the seed
/// ends with the keeper's nonce, and the series keeps it.
#[test]
fn a_crank_address_someone_funded_is_left_for_a_fresh_nonce() {
    let Some((mut world, _lp, _alice)) = in_rollup(Dlp::Mock) else {
        return;
    };
    let listed = world.series_at(0);
    world
        .env
        .set_time(listed.expiry - FIXING_WINDOW - SCHEDULE_LEAD);
    let old = crank::crank_address(&checkpoint(), &crank_seed(0, listed.id));
    let taken = sample_crank(0, listed.id, b"taken-01");
    world.env.squat(old);
    world.env.squat(taken);
    let keeper = world.keeper.insecure_clone();
    assert_err(
        world.schedule_sample_as(&keeper, 0, b"taken-01", taken),
        KitError::AddressTaken,
    );
    assert_eq!(world.series_at(0).crank_nonce, [0; 8], "nothing was made");
    let meta = world.schedule_sample(0).unwrap();
    assert_eq!(recorded_calls(&meta, &HYDRA).len(), 1);
    assert_eq!(world.series_at(0).crank_nonce, CRANK_NONCE);
}

// ---- withdrawals

fn withdrawal(dlp: Dlp) {
    let Some((mut world, _lp, alice)) = in_rollup(dlp) else {
        return;
    };
    let a = alice.pubkey();
    let token = world.ata(&a);
    let meta = world
        .request_withdrawal(&alice, 400 * USDC)
        .expect("RequestWithdrawal in rollup mode");

    // One commit of the ticket with one action.
    let calls = magic_calls(&meta);
    assert_eq!(calls.len(), 1);
    let call = &calls[0];
    assert_commit_accounts(call);
    assert_eq!(call.accounts.len(), 4);
    let member = &call.accounts[3];
    assert_eq!(
        (member.address, member.is_writable, member.owner),
        (ticket(&a), true, ID)
    );
    let expected = schedule(MagicIntentBundleArgs {
        commit: Some(CommitTypeArgs::WithBaseActions {
            committed_accounts: vec![3],
            base_actions: vec![BaseActionArgs {
                args: ActionArgs {
                    escrow_index: ACTION_ESCROW_INDEX,
                    data: vec![PAY_WITHDRAWAL],
                },
                compute_units: ACTION_COMPUTE_UNITS,
                escrow_authority: 0,
                destination_program: pk(&ID),
                accounts: vec![
                    short(config(), false),
                    short(receipt(&a), true),
                    short(user(&a), false),
                    short(ticket(&a), false),
                    short(checkpoint(), false),
                    short(vault(), true),
                    short(vault_authority(), false),
                    short(token, true),
                    short(TOKEN_PROGRAM, false),
                ],
            }],
        }),
        ..Default::default()
    });
    assert_eq!(call.data, expected, "the bytes the official crate writes");
    assert_eq!(call.committed(), [ticket(&a)]);
    // The scheduled action is the instruction a client would build.
    assert_eq!(call.actions(), [world.pay_ix(&a, token)]);

    // The rollup debited the account; nothing is paid until the action
    // runs on mainnet.
    assert_eq!(world.cash(&a), (DEPOSITED - 400 * USDC) as i64);
    assert_eq!(world.wallet_tokens(&a), 0);
    world
        .env
        .leave_rollup(&[user(&a), ticket(&a), checkpoint()]);
    world.env.run_actions(call).expect("the payout action");
    assert_eq!(world.wallet_tokens(&a), 400 * USDC);
    // The action is not atomic with the commit: a second run, by the
    // validator or by anyone, pays nothing more.
    world.env.run_actions(call).unwrap();
    let stranger = world.env.funded(Keypair::new());
    let again = world.pay_ix(&a, token);
    world.env.send(again, &[&stranger]).unwrap();
    assert_eq!(world.wallet_tokens(&a), 400 * USDC);
    assert_eq!(world.receipt_of(&a).paid_total, 400 * USDC);
    assert_eq!(world.vault_tokens(), POOL + DEPOSITED - 400 * USDC);
}

#[test]
fn a_withdrawal_commits_the_ticket_with_the_payout_as_its_action() {
    withdrawal(Dlp::Mock);
}

#[test]
fn a_withdrawal_with_the_real_delegation_program() {
    withdrawal(Dlp::Real);
}

#[test]
fn a_dropped_payout_action_is_recovered_by_anyone() {
    let Some((mut world, _lp, alice)) = in_rollup(Dlp::Mock) else {
        return;
    };
    let a = alice.pubkey();
    world.request_withdrawal(&alice, 250 * USDC).unwrap();
    // The commit lands on mainnet; the action never runs.
    world
        .env
        .leave_rollup(&[user(&a), ticket(&a), checkpoint()]);
    assert_eq!(world.wallet_tokens(&a), 0);
    let stranger = world.env.funded(Keypair::new());
    let ix = world.pay_ix(&a, world.ata(&a));
    world.env.send(ix, &[&stranger]).unwrap();
    assert_eq!(world.wallet_tokens(&a), 250 * USDC);
}

/// The checkpoint account pays for every commit in the rollup, out of the
/// lamports the keeper tops it up with from mainnet. So a user asking for
/// one atom at a time must not make it pay for a commit (and a payout
/// action) each time: that drains the fee payer, then the keeper. A user's
/// first request of a checkpoint period commits; later ones that period
/// wait for the next checkpoint, which commits the ticket with the user's
/// record, and then anyone's `PayWithdrawal` pays them.
#[test]
fn a_user_has_the_checkpoint_account_pay_for_one_withdrawal_commit_a_period() {
    let Some((mut world, lp, alice)) = in_rollup(Dlp::Mock) else {
        return;
    };
    let (a, l) = (alice.pubkey(), lp.pubkey());
    let commits = |world: &mut World, requests: u64| -> usize {
        (0..requests)
            .map(|_| magic_calls(&world.request_withdrawal(&alice, 1).unwrap()).len())
            .sum()
    };
    let paid_for = commits(&mut world, 20);
    assert_eq!(
        paid_for, 1,
        "20 one-atom requests had the checkpoint account pay for {paid_for} commits"
    );
    assert_eq!(world.ticket_of(&a).requested_total, 20);
    assert_eq!(world.cash(&a), (DEPOSITED - 20) as i64);
    assert_ne!(
        world.account(&a).flags & USER_DIRTY,
        0,
        "the checkpoint carries them"
    );

    // The checkpoint commits alice's record and her ticket with it, in one
    // intent: one commit fee, not two.
    world.begin().unwrap();
    let calls = magic_calls(&world.checkpoint_user(&a).unwrap());
    let committed: Vec<_> = calls.iter().map(|call| call.committed()).collect();
    assert_eq!(committed, [vec![user(&a), ticket(&a)]]);
    calls.iter().for_each(assert_commit_accounts);
    if world.account(&l).flags & USER_DIRTY != 0 {
        world.checkpoint_user(&l).unwrap();
    }
    world.finish().unwrap();

    // On mainnet anyone pays all twenty atoms, once.
    world
        .env
        .leave_rollup(&[user(&a), ticket(&a), checkpoint()]);
    let stranger = world.env.funded(Keypair::new());
    let pay = world.pay_ix(&a, world.ata(&a));
    world.env.send(pay.clone(), &[&stranger]).unwrap();
    world.env.send(pay, &[&stranger]).unwrap();
    assert_eq!(world.wallet_tokens(&a), 20);
    world
        .env
        .enter_rollup(&[user(&a), ticket(&a), checkpoint()]);

    // A new period: the first request commits again, and only it.
    assert_eq!(commits(&mut world, 5), 1);
}

#[test]
fn a_wrong_commit_tail_is_refused() {
    let Some((mut world, _lp, alice)) = in_rollup(Dlp::Mock) else {
        return;
    };
    let a = alice.pubkey();
    let mut data = vec![REQUEST_WITHDRAWAL];
    data.extend_from_slice(&(400 * USDC).to_le_bytes());
    let head = [
        rs(a),
        r(config()),
        w(user(&a)),
        r(receipt(&a)),
        w(ticket(&a)),
        w(pool()),
        w(checkpoint()),
        r(world.ata(&a)),
    ];
    let tail = commit_tail(&VALIDATOR);
    let send = |world: &mut World, tail: Vec<AccountMeta>| {
        let accounts = head.iter().cloned().chain(tail).collect();
        world
            .env
            .send(world.env.ix(data.clone(), accounts), &[&alice])
    };
    assert_err(send(&mut world, vec![]), ProgramError::NotEnoughAccountKeys);
    assert_err(
        send(&mut world, tail[..2].to_vec()),
        ProgramError::NotEnoughAccountKeys,
    );
    let other_vault = commit_tail(&[8; 32])[1].clone();
    for (index, wrong) in [
        (0, w(MAGIC_VAULT)),   // not the magic context
        (0, r(MAGIC_CONTEXT)), // the context, but read-only
        (1, other_vault),      // another validator's fee vault
        (1, r(tail[1].pubkey)),
        (2, r(SYSTEM)), // not the Magic program
    ] {
        let mut bad = tail.clone();
        bad[index] = wrong;
        assert_err(send(&mut world, bad), KitError::MagicBlockInvalidAccount);
    }
    // A refusal changes nothing: not even the deposit was credited.
    assert_eq!(world.account(&a).credited_deposits, 0);
    assert_eq!(world.ticket_of(&a).requested_total, 0);
    send(&mut world, tail).expect("RequestWithdrawal with the right tail");
    assert_eq!(world.cash(&a), (DEPOSITED - 400 * USDC) as i64);
    assert_eq!(world.ticket_of(&a).requested_total, 400 * USDC);
}

// ---- the checkpoint

#[test]
fn a_checkpoint_commits_each_user_then_the_table_the_pool_and_itself_last() {
    let Some((mut world, lp, alice)) = in_rollup(Dlp::Mock) else {
        return;
    };
    let (a, l) = (alice.pubkey(), lp.pubkey());
    // A position bought, fixed 30% up and settled at its cap, all in the
    // rollup: none of it commits anything.
    let meta = world.buy(&alice, 0, B10, N, 0).expect("Buy in rollup mode");
    assert!(magic_calls(&meta).is_empty());
    world.walk_price(SOL, PX * 130 / 100);
    world.fix(0);
    let meta = world.settle(&a, 0).expect("SettlePosition in rollup mode");
    assert!(magic_calls(&meta).is_empty());
    assert_eq!(world.cash(&a), (DEPOSITED + LOCK) as i64);

    let meta = world.begin().unwrap();
    assert!(magic_calls(&meta).is_empty());
    for owner in [a, l] {
        let meta = world.checkpoint_user(&owner).expect("CheckpointUser");
        let calls = magic_calls(&meta);
        assert_eq!(calls.len(), 1);
        assert_commit_accounts(&calls[0]);
        assert_eq!(calls[0].data, encode_commit(3));
        assert_eq!(calls[0].committed(), [user(&owner)]);
        assert!(calls[0].actions().is_empty() && calls[0].undelegated().is_empty());
    }
    let meta = world.finish().expect("FinishCheckpoint in rollup mode");
    let calls = magic_calls(&meta);
    assert_eq!(calls.len(), 3);
    calls.iter().for_each(assert_commit_accounts);
    assert_eq!(calls[0].data, encode_commit(3));
    assert_eq!(calls[0].committed(), [series()]);
    assert_eq!(calls[1].data, encode_commit(3));
    assert_eq!(calls[1].committed(), [pool()]);
    // The checkpoint commits itself last: mainnet trusts a user's record
    // only once this one has landed.
    assert_eq!(calls[2].data, encode_commit(0));
    assert_eq!(
        (calls[2].accounts.len(), calls[2].committed()),
        (3, vec![checkpoint()])
    );

    // With the record committed, the gain is paid.
    let meta = world.request_withdrawal(&alice, DEPOSITED + LOCK).unwrap();
    world
        .env
        .leave_rollup(&[user(&a), ticket(&a), checkpoint()]);
    world.env.run_actions(&magic_calls(&meta)[0]).unwrap();
    assert_eq!(world.wallet_tokens(&a), DEPOSITED + LOCK);
}

// ---- release and close

#[test]
fn an_empty_account_is_released_undelegated_and_closed_on_mainnet() {
    let Some((mut world, _lp, alice)) = in_rollup(Dlp::Mock) else {
        return;
    };
    let a = alice.pubkey();
    // With cash in it the account stays.
    assert_err(world.release(&alice), Error::AccountNotEmpty);
    let meta = world.request_withdrawal(&alice, DEPOSITED).unwrap();
    world
        .env
        .leave_rollup(&[user(&a), ticket(&a), checkpoint()]);
    world.env.run_actions(&magic_calls(&meta)[0]).unwrap();
    world
        .env
        .enter_rollup(&[user(&a), ticket(&a), checkpoint()]);

    let meta = world
        .release(&alice)
        .expect("ReleaseAccount in rollup mode");
    let calls = magic_calls(&meta);
    assert_eq!(calls.len(), 1);
    assert_commit_accounts(&calls[0]);
    assert_eq!(
        calls[0].data,
        schedule(MagicIntentBundleArgs {
            commit_and_undelegate: Some(CommitAndUndelegateArgs {
                commit_type: CommitTypeArgs::Standalone(vec![3, 4]),
                undelegate_type: UndelegateTypeArgs::Standalone,
            }),
            ..Default::default()
        })
    );
    assert_eq!(calls[0].undelegated(), [user(&a), ticket(&a)]);
    assert!(calls[0].committed().is_empty() && calls[0].actions().is_empty());

    // Released in the rollup, but mainnet has not handed them back yet.
    world.env.leave_rollup(&[user(&a), ticket(&a)]);
    assert_err(world.close(&alice), KitError::InvalidAccount);
    // The delegation program undelegates: it calls back into the program,
    // which takes each account back with the committed bytes. Seeds of
    // another account are refused.
    assert_err(
        world
            .env
            .mock_undelegate(&user(&a), &[TICKET_SEED, a.as_ref()]),
        KitError::MagicBlockInvalidAccount,
    );
    let committed = world.env.data(&user(&a));
    world
        .env
        .mock_undelegate(&user(&a), &[USER_SEED, a.as_ref()])
        .expect("the undelegate callback");
    assert_err(world.close(&alice), KitError::InvalidAccount);
    world
        .env
        .mock_undelegate(&ticket(&a), &[TICKET_SEED, a.as_ref()])
        .expect("the undelegate callback");
    assert_eq!(world.env.owner(&user(&a)), Some(ID));
    assert_eq!(world.env.owner(&ticket(&a)), Some(ID));
    assert_eq!(world.env.data(&user(&a)), committed);

    // The rent of all three accounts returns to whoever paid it.
    let admin = world.admin();
    let rent: u64 = [receipt(&a), user(&a), ticket(&a)]
        .iter()
        .map(|account| world.env.lamports(account))
        .sum();
    let before = world.env.lamports(&admin);
    world.close(&alice).expect("CloseAccount on mainnet");
    for account in [receipt(&a), user(&a), ticket(&a)] {
        assert!(!world.env.exists(&account));
    }
    assert_eq!(world.env.lamports(&admin), before + rent);
}

// ---- the sample crank

#[test]
fn the_sample_crank_is_a_bounded_hydra_crank_sponsored_by_the_checkpoint() {
    let Some((mut world, _lp, _alice)) = in_rollup(Dlp::Mock) else {
        return;
    };
    let listed = world.series_at(0);
    world
        .env
        .set_time(listed.expiry - FIXING_WINDOW - SCHEDULE_LEAD);
    let keeper = world.keeper.insecure_clone();
    let crank_address = sample_crank(0, listed.id, &CRANK_NONCE);

    // The crank of another slot, another listing or another nonce, at the
    // old seed without a nonce, or stand-ins for the vault, the Magic
    // program and Hydra.
    for wrong in [
        sample_crank(1, listed.id, &CRANK_NONCE),
        sample_crank(0, listed.id + 1, &CRANK_NONCE),
        sample_crank(0, listed.id, b"crank-02"),
        crank::crank_address(&checkpoint(), &crank_seed(0, listed.id)),
    ] {
        assert_err(
            world.schedule_sample_as(&keeper, 0, &CRANK_NONCE, wrong),
            KitError::MagicBlockInvalidAccount,
        );
    }
    let accounts = |vault: Address, magic: Address, hydra: Address| {
        vec![
            rs(keeper.pubkey()),
            r(config()),
            w(checkpoint()),
            w(series()),
            r(board()),
            w(crank_address),
            w(vault),
            r(magic),
            r(hydra),
        ]
    };
    for wrong in [
        accounts(pool(), MAGIC_PROGRAM, HYDRA),
        accounts(MAGIC_VAULT, SYSTEM, HYDRA),
        accounts(MAGIC_VAULT, MAGIC_PROGRAM, MAGIC_PROGRAM),
    ] {
        let mut data = vec![SCHEDULE_SAMPLE, 0];
        data.extend_from_slice(&CRANK_NONCE);
        let ix = world.env.ix(data, wrong);
        assert_err(
            world.env.send(ix, &[&keeper]),
            KitError::MagicBlockInvalidAccount,
        );
    }
    assert_eq!(world.series_at(0).crank_nonce, [0; 8]);

    let meta = world
        .schedule_sample(0)
        .expect("ScheduleSample in rollup mode");
    let calls = recorded_calls(&meta, &HYDRA);
    assert_eq!(calls.len(), 1);
    // Hydra `Create`: discriminator, seed, authority (the checkpoint
    // account: a wallet cannot take a cancel's refund in the rollup), start
    // slot, interval, runs left, tip, compute limit, then the one scheduled
    // instruction: account count, data length, program, metas (flag 2 =
    // writable), data. The first run is one interval after the current
    // slot: from slot 0 Hydra would run it once a slot to catch up, and on
    // a rollup at slot millions use up every run before the window opens.
    let slot = world.env.svm.get_sysvar::<Clock>().slot;
    let mut expected = vec![0u8];
    expected.extend_from_slice(&crank::nonce_seed(crank_seed(0, listed.id), &CRANK_NONCE));
    expected.extend_from_slice(checkpoint().as_ref());
    for value in [
        slot + SAMPLE_INTERVAL_SLOTS,
        SAMPLE_INTERVAL_SLOTS,
        SAMPLE_RUNS,
        0,
    ] {
        expected.extend_from_slice(&value.to_le_bytes());
    }
    expected.extend_from_slice(&0u32.to_le_bytes());
    expected.push(3);
    expected.extend_from_slice(&3u16.to_le_bytes());
    expected.extend_from_slice(ID.as_ref());
    // Flag 2 = writable, 0 = read-only.
    for (account, flag) in [(series(), 2), (checkpoint(), 0), (board(), 2)] {
        expected.push(flag);
        expected.extend_from_slice(account.as_ref());
    }
    // `Sample` in its quiet form: Hydra parks a crank after 10 failed runs
    // in a row, so what is not due must not fail.
    expected.extend_from_slice(&[SAMPLE, 0, SAMPLE_QUIET]);
    assert_eq!(calls[0].data, expected);
    // What it schedules is an instruction anyone may send: no signer.
    let sample = world.sample_ix(0);
    assert_eq!(sample.data, [SAMPLE, 0]);
    assert_eq!(sample.accounts, [w(series()), r(checkpoint()), w(board())]);
    // The checkpoint account sponsors and signs; the crank, the vault and
    // the Magic program follow.
    assert_eq!(
        seen(&calls[0]),
        [
            (checkpoint(), true, true),
            (crank_address, false, true),
            (MAGIC_VAULT, false, true),
            (MAGIC_PROGRAM, false, false),
        ]
    );
    assert!(magic_calls(&meta).is_empty(), "nothing is committed");
}
