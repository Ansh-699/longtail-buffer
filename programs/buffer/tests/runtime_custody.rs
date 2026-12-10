#![cfg(feature = "runtime-tests")]
//! Setup, roles, accounts, deposits, withdrawals and the close path, in
//! local mode. Mainnet copies of delegated accounts are simulated by
//! handing the accounts to the delegation program (`as_mainnet_copies`).

mod common;
use common::*;
use rollup_kit::account::program_data_address;

const DEPOSIT_AMOUNT: u64 = 1_000 * USDC;

#[test]
fn init_config_records_the_admin_the_vault_and_the_settings() {
    let world = World::new();
    let state = world.config_state();
    assert_eq!(state.admin, world.admin().to_bytes());
    assert_eq!(state.mint, MINT.to_bytes());
    assert_eq!(state.vault, vault().to_bytes());
    assert_eq!(state.validator, LOCAL);
    assert!(!state.rollup());
    assert_eq!(
        (
            state.protocol_fee_bps,
            state.exit_spread_bps,
            state.util_max_bps,
            state.withdraw_fee,
            state.redeem_delay_s
        ),
        (10, 50, 8_000, 0, 3_600)
    );
    assert_eq!(state.reporters[0], world.reporter.pubkey().to_bytes());
    assert_eq!(state.keeper, world.keeper.pubkey().to_bytes());
    assert_eq!(state.treasury, world.treasury.pubkey().to_bytes());
    // The vault is a token account of the mint that only the program's
    // authority PDA can move.
    assert_eq!(world.env.owner(&vault()), Some(TOKEN_PROGRAM));
    let data = world.env.data(&vault());
    assert_eq!(&data[0..32], MINT.as_ref());
    assert_eq!(&data[32..64], vault_authority().as_ref());
    assert_eq!(world.vault_tokens(), 0);
    assert_eq!(state.assets[SOL as usize].enabled, 1);
    assert_eq!(state.assets[2].enabled, 0);
}

#[test]
fn init_config_runs_once_and_refuses_bad_input() {
    let mut world = World::bare();
    // Settings out of range: nothing is created.
    for change in [
        (|s: &mut Settings| s.protocol_fee_bps = MAX_PROTOCOL_FEE_BPS + 1) as fn(&mut Settings),
        |s| s.exit_spread_bps = MAX_EXIT_SPREAD_BPS + 1,
        |s| s.util_max_bps = 10_001,
        |s| s.withdraw_fee = MAX_WITHDRAW_FEE + 1,
        |s| s.redeem_delay_s = MAX_REDEEM_DELAY + 1,
    ] {
        world.settings = Settings::DEFAULT;
        change(&mut world.settings);
        assert_err(world.init_config(LOCAL), Error::InvalidInstruction);
        assert!(!world.env.exists(&config()) && !world.env.exists(&vault()));
    }
    world.settings = Settings::DEFAULT;

    // A mint the token program does not own, and a vault that is not the PDA.
    let fake_mint = Address::new_from_array([9; 32]);
    world.env.install(fake_mint, vec![0; 82], SYSTEM);
    let build = |world: &World, mint: Address, vault_address: Address| {
        let mut data = vec![INIT_CONFIG];
        data.extend_from_slice(&LOCAL);
        data.extend_from_slice(&[10, 0, 50, 0, 0x40, 0x1f]);
        data.extend_from_slice(&0u64.to_le_bytes());
        data.extend_from_slice(&3_600u32.to_le_bytes());
        world.env.ix(
            data,
            vec![
                ws(world.admin()),
                w(config()),
                r(vault_authority()),
                w(vault_address),
                r(mint),
                r(TOKEN_PROGRAM),
                r(SYSTEM),
                r(world.env.program_data()),
            ],
        )
    };
    let ix = build(&world, fake_mint, vault());
    assert_err(world.env.send_payer(ix), KitError::InvalidAccount);
    let ix = build(&world, MINT, pool());
    assert_err(world.env.send_payer(ix), KitError::InvalidAccount);
    // Short data.
    let mut short = build(&world, MINT, vault());
    short.data.truncate(40);
    assert_err(world.env.send_payer(short), KitError::InvalidInstruction);

    let ix = build(&world, MINT, vault());
    world.env.send_payer(ix).expect("InitConfig");
    assert_eq!(world.config_state().util_max_bps, 8_000);
    assert_err(world.init_config(LOCAL), KitError::AlreadyInitialized);
}

/// A fresh deploy's config goes to whoever inits first, so only the
/// program's upgrade authority may: the signer the ProgramData account
/// names, with that account passed.
#[test]
fn only_the_upgrade_authority_inits_the_config() {
    let mut world = World::bare();
    let admin = world.env.payer.insecure_clone();
    let good = world.init_config_ix(LOCAL);
    let send = |world: &mut World, accounts: Vec<AccountMeta>, signers: &[&Keypair]| {
        let ix = world.env.ix(good.data.clone(), accounts);
        world.env.send(ix, signers)
    };

    // Not the program's ProgramData account: the program account itself,
    // another program's ProgramData (the right state, the wrong address),
    // an account of this program.
    let other = Address::new_from_array([44; 32]);
    world.env.add_program(other, program_so!("buffer"));
    for wrong in [ID, program_data_address(&other), MINT] {
        let mut accounts = good.accounts.clone();
        accounts[7] = r(wrong);
        assert_err(
            send(&mut world, accounts, &[&admin]),
            KitError::InvalidAccount,
        );
    }
    // The right address, but not the loader's, or not in the ProgramData
    // state.
    let program_data = world.env.program_data();
    let loader = world.env.owner(&program_data).unwrap();
    world.env.set_owner(program_data, SYSTEM);
    assert_err(
        send(&mut world, good.accounts.clone(), &[&admin]),
        KitError::InvalidAccount,
    );
    world.env.set_owner(program_data, loader);
    let recorded = world.env.data(&program_data);
    let mut buffer = recorded.clone();
    buffer[0] = 1;
    world.env.set_data(program_data, buffer);
    assert_err(
        send(&mut world, good.accounts.clone(), &[&admin]),
        KitError::InvalidAccount,
    );
    world.env.set_data(program_data, recorded);
    // Without the account at all.
    assert_err(
        send(&mut world, good.accounts[..7].to_vec(), &[&admin]),
        ProgramError::NotEnoughAccountKeys,
    );

    // Someone else signing, the authority not signing, a program whose
    // upgrades are disabled.
    let squatter = world.env.funded(Keypair::new());
    let mut accounts = good.accounts.clone();
    accounts[0] = ws(squatter.pubkey());
    assert_err(
        send(&mut world, accounts, &[&squatter]),
        KitError::Unauthorized,
    );
    let mut accounts = good.accounts.clone();
    accounts[0] = w(admin.pubkey());
    assert_err(
        send(&mut world, accounts, &[&squatter]),
        ProgramError::MissingRequiredSignature,
    );
    world.env.set_upgrade_authority(None);
    assert_err(
        send(&mut world, good.accounts.clone(), &[&admin]),
        KitError::Unauthorized,
    );
    assert!(!world.env.exists(&config()) && !world.env.exists(&vault()));

    // The upgrade authority, once set, inits; a new one inherits nothing.
    world.env.set_upgrade_authority(Some(admin.pubkey()));
    send(&mut world, good.accounts.clone(), &[&admin]).expect("InitConfig");
    assert_eq!(world.config_state().admin, admin.pubkey().to_bytes());
    world.env.set_upgrade_authority(Some(squatter.pubkey()));
    let mut accounts = good.accounts.clone();
    accounts[0] = ws(squatter.pubkey());
    assert_err(
        send(&mut world, accounts, &[&squatter]),
        KitError::AlreadyInitialized,
    );
}

#[test]
fn only_the_admin_sets_roles_and_assets() {
    let mut world = World::new();
    let stranger = world.env.funded(Keypair::new());
    assert_err(world.set_roles_as(&stranger, [0; 32]), Error::Unauthorized);
    assert_err(
        world.set_asset_as(&stranger, SOL, 0, 0, 0),
        Error::Unauthorized,
    );
    // The keeper and the reporter are not the admin either.
    let keeper = world.keeper.insecure_clone();
    assert_err(world.set_roles_as(&keeper, [0; 32]), Error::Unauthorized);
    assert_err(
        world.set_asset_as(&keeper, SOL, 0, 0, 0),
        Error::Unauthorized,
    );
    assert_eq!(world.config_state().assets[SOL as usize].enabled, 1);

    // Out-of-range assets and settings.
    assert_err(world.set_asset(16, 1, 100, 1), Error::InvalidInstruction);
    assert_err(world.set_asset(SOL, 2, 100, 1), Error::InvalidInstruction);
    assert_err(
        world.set_asset(SOL, 1, 10_001, 1),
        Error::InvalidInstruction,
    );
    world.settings.protocol_fee_bps = 101;
    assert_err(world.set_roles(), Error::InvalidInstruction);
    assert_eq!(world.config_state().protocol_fee_bps, 10);

    world.settings = Settings {
        protocol_fee_bps: 25,
        exit_spread_bps: 80,
        util_max_bps: 6_000,
        withdraw_fee: 2 * USDC,
        redeem_delay_s: 7_200,
    };
    world.set_roles().unwrap();
    world.set_asset(5, 1, 2_500, 77 * USDC).unwrap();
    let state = world.config_state();
    assert_eq!(
        (
            state.protocol_fee_bps,
            state.exit_spread_bps,
            state.util_max_bps,
            state.withdraw_fee,
            state.redeem_delay_s
        ),
        (25, 80, 6_000, 2 * USDC, 7_200)
    );
    let asset = state.assets[5];
    assert_eq!(
        (asset.enabled, asset.max_cap_bps, asset.max_series_notional),
        (1, 2_500, 77 * USDC)
    );

    // Handing the admin role over takes it away from the old admin.
    let old = world.env.payer.insecure_clone();
    let new_admin = world.env.funded(Keypair::new());
    world
        .set_roles_as(&old, new_admin.pubkey().to_bytes())
        .unwrap();
    assert_err(world.set_roles_as(&old, [0; 32]), Error::Unauthorized);
    world.set_roles_as(&new_admin, [0; 32]).unwrap();
    assert_eq!(world.config_state().admin, new_admin.pubkey().to_bytes());
}

#[test]
fn the_guardian_can_only_add_pause_bits() {
    let mut world = World::new();
    let guardian = world.guardian.insecure_clone();
    let admin = world.env.payer.insecure_clone();
    let stranger = world.env.funded(Keypair::new());

    world.set_pause(&guardian, PAUSE_DEPOSITS).unwrap();
    assert_eq!(world.config_state().pause, PAUSE_DEPOSITS);
    // Zero from the guardian clears nothing; another bit is added.
    world.set_pause(&guardian, 0).unwrap();
    world.set_pause(&guardian, PAUSE_WITHDRAWALS).unwrap();
    assert_eq!(
        world.config_state().pause,
        PAUSE_DEPOSITS | PAUSE_WITHDRAWALS
    );
    assert_err(world.set_pause(&stranger, 0), Error::Unauthorized);
    let reporter = world.reporter.insecure_clone();
    assert_err(
        world.set_pause(&reporter, PAUSE_TRADING),
        Error::Unauthorized,
    );
    // The admin named but not signing.
    let unsigned = world
        .env
        .ix(vec![SET_PAUSE, 0], vec![r(admin.pubkey()), w(config())]);
    assert_err(
        world.env.send(unsigned, &[&stranger]),
        ProgramError::MissingRequiredSignature,
    );
    assert_eq!(
        world.config_state().pause,
        PAUSE_DEPOSITS | PAUSE_WITHDRAWALS
    );
    world.set_pause(&admin, PAUSE_TRADING).unwrap();
    assert_eq!(world.config_state().pause, PAUSE_TRADING);
    world.set_pause(&admin, 0).unwrap();
    assert_eq!(world.config_state().pause, 0);
}

#[test]
fn the_singletons_are_created_once_by_the_admin() {
    let mut world = World::bare();
    world.init_config(LOCAL).unwrap();
    let stranger = world.env.funded(Keypair::new());
    assert_err(world.init_singletons_as(&stranger), Error::Unauthorized);

    // The pool and the series table swapped.
    let swapped = world.env.ix(
        vec![INIT_SINGLETONS],
        vec![
            ws(world.admin()),
            r(config()),
            w(checkpoint()),
            w(series()),
            w(pool()),
            r(SYSTEM),
        ],
    );
    assert_err(world.env.send_payer(swapped), KitError::InvalidAccount);
    assert!(!world.env.exists(&checkpoint()), "nothing was left behind");

    world.init_singletons().unwrap();
    for (address, disc, len) in [
        (checkpoint(), *b"BUFCKPT_", size_of::<Checkpoint>()),
        (pool(), *b"BUFPOOL_", size_of::<Pool>()),
        (series(), *b"BUFSERIE", size_of::<SeriesTable>()),
    ] {
        let data = world.env.data(&address);
        assert_eq!((&data[..8], data[8], data.len()), (&disc[..], 1, len));
        assert!(data[10..].iter().all(|byte| *byte == 0), "starts empty");
        assert_eq!(world.env.owner(&address), Some(ID));
    }
    assert_err(world.init_singletons(), KitError::AlreadyInitialized);
}

#[test]
fn a_relayer_opens_an_account_for_a_wallet_with_no_sol() {
    let mut world = World::new();
    let relayer = world.env.funded(Keypair::new());
    let owner = Keypair::new();
    let key = owner.pubkey();
    let before = world.env.lamports(&relayer.pubkey());
    world.open_account(&relayer, &owner).unwrap();

    let receipt_state = world.receipt_of(&key);
    assert_eq!(receipt_state.owner, key.to_bytes());
    assert_eq!(receipt_state.payer, relayer.pubkey().to_bytes());
    assert_eq!(
        (receipt_state.deposited_total, receipt_state.paid_total),
        (0, 0)
    );
    let account = world.account(&key);
    assert_eq!(account.owner, key.to_bytes());
    assert_eq!((account.cash, account.lp_shares, account.flags), (0, 0, 0));
    assert!(account.positions.iter().all(|p| *p == Position::EMPTY));
    assert_eq!(world.ticket_of(&key).owner, key.to_bytes());
    // The owner paid nothing; the relayer paid three rents and the fee.
    assert_eq!(world.env.lamports(&key), 0);
    let rent: u64 = [receipt(&key), user(&key), ticket(&key)]
        .iter()
        .map(|address| world.env.lamports(address))
        .sum();
    assert_eq!(
        before - world.env.lamports(&relayer.pubkey()),
        rent + 2 * 5_000
    );

    assert_err(
        world.open_account(&relayer, &owner),
        KitError::AlreadyInitialized,
    );
}

#[test]
fn open_account_needs_the_owners_signature_and_the_owners_own_addresses() {
    let mut world = World::new();
    let relayer = world.env.funded(Keypair::new());
    let owner = Keypair::new();
    let other = Keypair::new();
    let key = owner.pubkey();
    let accounts = |owner_meta: AccountMeta, receipt_of: &Address, user_of: &Address| {
        vec![
            ws(relayer.pubkey()),
            owner_meta,
            r(config()),
            w(receipt(receipt_of)),
            w(user(user_of)),
            w(ticket(&key)),
            r(SYSTEM),
        ]
    };
    // A relayer cannot open an account for a wallet that did not sign.
    let unsigned = world
        .env
        .ix(vec![OPEN_ACCOUNT], accounts(r(key), &key, &key));
    assert_err(
        world.env.send(unsigned, &[&relayer]),
        ProgramError::MissingRequiredSignature,
    );
    // Accounts of another wallet.
    for (receipt_of, user_of) in [(other.pubkey(), key), (key, other.pubkey())] {
        let ix = world
            .env
            .ix(vec![OPEN_ACCOUNT], accounts(rs(key), &receipt_of, &user_of));
        assert_err(
            world.env.send(ix, &[&relayer, &owner]),
            KitError::InvalidAccount,
        );
    }
    assert!(!world.env.exists(&receipt(&key)) && !world.env.exists(&user(&key)));
}

#[test]
fn deposit_moves_tokens_and_raises_the_receipt_only() {
    let mut world = World::new();
    let alice = world.wallet(11, 1_000);
    let key = alice.pubkey();
    world.deposit(&alice, 400).unwrap();
    world.deposit(&alice, 100).unwrap();
    assert_eq!(world.vault_tokens(), 500);
    assert_eq!(world.wallet_tokens(&key), 500);
    assert_eq!(world.receipt_of(&key).deposited_total, 500);
    // Credit happens on the next rollup touch, not here.
    assert_eq!(world.cash(&key), 0);
    // More than the wallet holds: the token program refuses, nothing moves.
    assert_err(world.deposit(&alice, 501), ProgramError::Custom(1));
    assert_eq!(world.receipt_of(&key).deposited_total, 500);
}

#[test]
fn deposit_refuses_zero_pause_and_foreign_accounts() {
    let mut world = World::new();
    let alice = world.wallet(11, 1_000);
    let bob = world.wallet(12, 1_000);
    let key = alice.pubkey();
    assert_err(world.deposit(&alice, 0), Error::InvalidInstruction);
    world.pause(PAUSE_DEPOSITS);
    assert_err(world.deposit(&alice, 10), Error::Paused);
    world.pause(0);

    // A token account that is not the vault, another wallet's receipt, a
    // program that is not the token program.
    for (index, wrong) in [
        (4, w(world.ata(&bob.pubkey()))),
        (2, w(receipt(&bob.pubkey()))),
        (5, r(SYSTEM)),
    ] {
        let mut ix = world.deposit_ix(&key, 10);
        ix.accounts[index] = wrong;
        assert_err(world.env.send(ix, &[&alice]), KitError::InvalidAccount);
    }
    // The owner named but not signing.
    let mut ix = world.deposit_ix(&key, 10);
    ix.accounts[0] = r(key);
    assert_err(
        world.env.send(ix, &[&bob]),
        ProgramError::MissingRequiredSignature,
    );
    // Someone else's tokens as the source: the token program refuses.
    let mut ix = world.deposit_ix(&key, 10);
    ix.accounts[3] = w(world.ata(&bob.pubkey()));
    assert_err(world.env.send(ix, &[&alice]), ProgramError::Custom(4));
    assert_eq!(world.vault_tokens(), 0);
    assert_eq!(world.receipt_of(&key).deposited_total, 0);
}

#[test]
fn deposits_are_withdrawable_before_any_checkpoint() {
    let mut world = World::new();
    let alice = world.user(11, DEPOSIT_AMOUNT);
    let key = alice.pubkey();
    world.request_withdrawal(&alice, 300).unwrap();
    let account = world.account(&key);
    assert_eq!(account.cash, DEPOSIT_AMOUNT as i64 - 300);
    assert_eq!(account.credited_deposits, DEPOSIT_AMOUNT);
    assert_eq!(account.withdraw_debited_total, 300);
    assert_eq!(account.flags, 0, "no fee, so nothing moved to the pool");
    assert_eq!(world.ticket_of(&key).requested_total, 300);
    assert_eq!(
        world.wallet_tokens(&key),
        0,
        "nothing is paid in the rollup"
    );

    world.as_mainnet_copies(&key);
    world.pay(&key).unwrap();
    assert_eq!(world.wallet_tokens(&key), 300);
    assert_eq!(world.vault_tokens(), DEPOSIT_AMOUNT - 300);
    assert_eq!(world.receipt_of(&key).paid_total, 300);
    // Paying again changes nothing, whoever sends it.
    world.pay(&key).unwrap();
    let stranger = world.env.funded(Keypair::new());
    let ix = world.pay_ix(&key, world.ata(&key));
    world.env.send(ix, &[&stranger]).unwrap();
    assert_eq!(world.wallet_tokens(&key), 300);
    assert_eq!(world.receipt_of(&key).paid_total, 300);
}

#[test]
fn a_withdrawal_needs_the_cash_and_the_owners_signature() {
    let mut world = World::new();
    let alice = world.user(11, DEPOSIT_AMOUNT);
    let bob = world.user(12, DEPOSIT_AMOUNT);
    let key = alice.pubkey();
    assert_err(
        world.request_withdrawal(&alice, 0),
        Error::InvalidInstruction,
    );
    assert_err(
        world.request_withdrawal(&alice, DEPOSIT_AMOUNT + 1),
        Error::InsufficientCash,
    );
    assert_err(
        world.request_withdrawal(&alice, u64::MAX),
        Error::InsufficientCash,
    );
    // Bob signing for alice's accounts: they are not the signer's PDAs.
    let mut data = vec![REQUEST_WITHDRAWAL];
    data.extend_from_slice(&10u64.to_le_bytes());
    let forged = world.env.ix(
        data,
        vec![
            rs(bob.pubkey()),
            r(config()),
            w(user(&key)),
            r(receipt(&key)),
            w(ticket(&key)),
            w(pool()),
            w(checkpoint()),
            r(world.ata(&bob.pubkey())),
        ],
    );
    assert_err(world.env.send(forged, &[&bob]), KitError::InvalidAccount);
    assert_eq!(world.ticket_of(&key).requested_total, 0);

    world.request_withdrawal(&alice, DEPOSIT_AMOUNT).unwrap();
    assert_eq!(world.cash(&key), 0);
    assert_err(world.request_withdrawal(&alice, 1), Error::InsufficientCash);
}

#[test]
fn the_withdrawal_fee_goes_to_the_pools_fee_balance() {
    let mut world = World::new();
    world.settings.withdraw_fee = 2 * USDC;
    world.set_roles().unwrap();
    let alice = world.user(11, DEPOSIT_AMOUNT);
    let key = alice.pubkey();
    // The fee comes on top of the amount.
    assert_err(
        world.request_withdrawal(&alice, DEPOSIT_AMOUNT - 2 * USDC + 1),
        Error::InsufficientCash,
    );
    world.request_withdrawal(&alice, 100 * USDC).unwrap();
    let account = world.account(&key);
    assert_eq!(account.cash, (DEPOSIT_AMOUNT - 102 * USDC) as i64);
    assert_eq!(account.withdraw_debited_total, 100 * USDC);
    assert_eq!(world.ticket_of(&key).requested_total, 100 * USDC);
    assert_eq!(world.pool_state().fees_owed, 2 * USDC);
    // Cash moved to the pool's books: the next checkpoint must write both.
    assert_eq!(account.flags, USER_DIRTY);
    assert_eq!(world.checkpoint_state().dirty_users, 1);

    world.as_mainnet_copies(&key);
    world.pay(&key).unwrap();
    assert_eq!(world.wallet_tokens(&key), 100 * USDC);
    // The fee stays in the vault, owed to the treasury.
    assert_eq!(world.vault_tokens(), DEPOSIT_AMOUNT - 100 * USDC);
}

#[test]
fn requests_wait_while_a_checkpoint_runs() {
    let mut world = World::new();
    let alice = world.user(11, DEPOSIT_AMOUNT);
    world.begin().unwrap();
    assert_err(
        world.request_withdrawal(&alice, 1),
        Error::CheckpointInProgress,
    );
    world.finish().unwrap();
    world.request_withdrawal(&alice, 1).unwrap();
}

#[test]
fn payout_only_to_the_owners_canonical_token_account_and_not_when_paused() {
    let mut world = World::new();
    let alice = world.user(11, DEPOSIT_AMOUNT);
    let bob = world.user(12, DEPOSIT_AMOUNT);
    let key = alice.pubkey();
    world.request_withdrawal(&alice, 100).unwrap();
    world.as_mainnet_copies(&key);

    let wrong = world.pay_ix(&key, world.ata(&bob.pubkey()));
    assert_err(world.env.send_payer(wrong), KitError::InvalidAccount);
    // A token account alice owns that is not her associated one.
    let side = Address::new_from_array([44; 32]);
    world.env.install(side, vec![0; 165], TOKEN_PROGRAM);
    let init =
        spl_token_interface::instruction::initialize_account3(&TOKEN_PROGRAM, &side, &MINT, &key);
    world.env.send_payer(init.unwrap()).unwrap();
    let wrong = world.pay_ix(&key, side);
    assert_err(world.env.send_payer(wrong), KitError::InvalidAccount);

    world.pause(PAUSE_WITHDRAWALS);
    assert_err(world.pay(&key), Error::Paused);
    world.as_rollup_copies(&key);
    assert_err(world.request_withdrawal(&alice, 1), Error::Paused);
    world.pause(0);
    world.as_mainnet_copies(&key);
    world.pay(&key).unwrap();
    assert_eq!(world.wallet_tokens(&key), 100);
    assert_eq!(world.wallet_tokens(&bob.pubkey()), 0);
}

#[test]
fn a_payout_names_the_right_vault_authority_and_token_program() {
    let mut world = World::new();
    let alice = world.user(11, DEPOSIT_AMOUNT);
    let bob = world.wallet(12, 0);
    let key = alice.pubkey();
    world.request_withdrawal(&alice, 100).unwrap();
    world.as_mainnet_copies(&key);
    for (index, wrong) in [
        (5, w(world.ata(&bob.pubkey()))), // not the vault
        (6, r(config())),                 // not the vault authority
        (8, r(SYSTEM)),                   // not the token program
    ] {
        let mut ix = world.pay_ix(&key, world.ata(&key));
        ix.accounts[index] = wrong;
        assert_err(world.env.send_payer(ix), KitError::InvalidAccount);
    }
    assert_eq!(world.receipt_of(&key).paid_total, 0);
    assert_eq!(world.vault_tokens(), DEPOSIT_AMOUNT);
}

#[test]
fn another_users_ticket_or_a_foreign_account_is_refused() {
    let mut world = World::new();
    let alice = world.user(11, DEPOSIT_AMOUNT);
    let bob = world.user(12, DEPOSIT_AMOUNT);
    let key = alice.pubkey();
    world.request_withdrawal(&bob, 500).unwrap();
    world.as_mainnet_copies(&key);
    world.as_mainnet_copies(&bob.pubkey());
    // Bob's ticket, or bob's user record, substituted into alice's payout.
    for (index, wrong) in [(3, r(ticket(&bob.pubkey()))), (2, r(user(&bob.pubkey())))] {
        let mut forged = world.pay_ix(&key, world.ata(&key));
        forged.accounts[index] = wrong;
        assert_err(world.env.send_payer(forged), KitError::InvalidAccount);
    }
    // Alice's user account owned by some other program.
    world
        .env
        .set_owner(user(&key), Address::new_from_array([99; 32]));
    assert_err(world.pay(&key), KitError::InvalidAccount);
    assert_eq!(world.wallet_tokens(&key), 0);
}

#[test]
fn an_empty_account_closes_and_the_rent_returns_to_whoever_paid_it() {
    let mut world = World::new();
    let relayer = world.env.funded(Keypair::new());
    let alice = world.env.funded(Keypair::new_from_array([11; 32]));
    let key = alice.pubkey();
    world.env.mint_to(&MINT, &key, 80);
    world.open_account(&relayer, &alice).unwrap();
    world.deposit(&alice, 50).unwrap();

    // The deposit is credited by the touch, so the account is not empty.
    assert_err(world.release(&alice), Error::AccountNotEmpty);
    world.request_withdrawal(&alice, 50).unwrap();
    // Requested but not paid yet.
    world.release(&alice).unwrap();
    let close = world.close_ix(&key, relayer.pubkey());
    assert_err(
        world.env.send(close.clone(), &[&alice]),
        Error::AccountNotEmpty,
    );
    world.pay(&key).unwrap();
    assert_eq!(world.wallet_tokens(&key), 80);

    // A deposit made after the release never reaches the rollup: closing
    // pays it back.
    world.deposit(&alice, 30).unwrap();
    assert_eq!((world.wallet_tokens(&key), world.vault_tokens()), (50, 30));

    // The rent goes to the payer on record, nobody else.
    let to_owner = world.close_ix(&key, key);
    assert_err(
        world.env.send(to_owner, &[&alice]),
        KitError::InvalidAccount,
    );
    // And only the owner can close.
    let stranger = world.env.funded(Keypair::new());
    let mut by_stranger = world.close_ix(&key, relayer.pubkey());
    by_stranger.accounts[0] = rs(stranger.pubkey());
    assert_err(
        world.env.send(by_stranger, &[&stranger]),
        KitError::InvalidAccount,
    );

    let rent: u64 = [receipt(&key), user(&key), ticket(&key)]
        .iter()
        .map(|address| world.env.lamports(address))
        .sum();
    let before = world.env.lamports(&relayer.pubkey());
    world.env.send(close, &[&alice]).expect("CloseAccount");
    assert_eq!(world.env.lamports(&relayer.pubkey()), before + rent);
    assert_eq!((world.wallet_tokens(&key), world.vault_tokens()), (80, 0));
    for address in [receipt(&key), user(&key), ticket(&key)] {
        assert!(!world.env.exists(&address));
    }
}

#[test]
fn an_account_with_cash_shares_a_position_or_unwritten_changes_cannot_be_released() {
    let mut world = World::new();
    let alice = world.user(11, DEPOSIT_AMOUNT);
    let key = alice.pubkey();
    assert_err(world.release(&alice), Error::AccountNotEmpty);

    // Everything in the pool: no cash, but shares and a pending checkpoint.
    world.lp_deposit(&alice, DEPOSIT_AMOUNT).unwrap();
    assert_eq!(world.cash(&key), 0);
    assert_err(world.release(&alice), Error::AccountNotEmpty);
    assert_err(world.close(&alice), Error::AccountNotEmpty);
    world.checkpoint(&[key]);
    assert_err(world.release(&alice), Error::AccountNotEmpty);
    assert_err(world.close(&alice), Error::AccountNotEmpty);

    // An open position, with the cash back out of the pool.
    let carol = world.user(13, DEPOSIT_AMOUNT);
    world.list(0, SOL, 7);
    world.refresh();
    world.quote(0, [0, 1_000, 0]).unwrap();
    world.buy(&carol, 0, B10, DEPOSIT_AMOUNT, 0).unwrap();
    world.checkpoint(&[carol.pubkey()]);
    let account = world.account(&carol.pubkey());
    assert_eq!((account.cash, account.lp_shares, account.flags), (0, 0, 0));
    assert_err(world.release(&carol), Error::AccountNotEmpty);
    assert_err(world.close(&carol), Error::AccountNotEmpty);

    // Release waits for a running checkpoint, and needs the owner.
    let bob = world.wallet(12, 0);
    world.begin().unwrap();
    assert_err(world.release(&bob), Error::CheckpointInProgress);
    world.finish().unwrap();
    let mut ix = world.env.ix(
        vec![RELEASE_ACCOUNT],
        vec![
            r(bob.pubkey()),
            r(config()),
            w(user(&bob.pubkey())),
            r(receipt(&bob.pubkey())),
            w(ticket(&bob.pubkey())),
            w(checkpoint()),
        ],
    );
    assert_err(
        world.env.send(ix.clone(), &[&alice]),
        ProgramError::MissingRequiredSignature,
    );
    ix.accounts[0] = rs(bob.pubkey());
    world.env.send(ix, &[&bob]).unwrap();
    world.close(&bob).unwrap();
    assert!(!world.env.exists(&user(&bob.pubkey())));
}

#[test]
fn closing_pays_uncredited_deposits_only_while_withdrawals_are_open() {
    let mut world = World::new();
    let alice = world.wallet(11, 100);
    let key = alice.pubkey();
    world.deposit(&alice, 100).unwrap();
    // Never touched in the rollup: the account itself is empty.
    assert_eq!(world.cash(&key), 0);
    world.pause(PAUSE_WITHDRAWALS);
    assert_err(world.close(&alice), Error::Paused);
    world.pause(0);
    // Into another wallet's token account: refused.
    let bob = world.wallet(12, 0);
    let mut ix = world.close_ix(&key, world.admin());
    ix.accounts[7] = w(world.ata(&bob.pubkey()));
    assert_err(world.env.send(ix, &[&alice]), KitError::InvalidAccount);
    world.close(&alice).unwrap();
    assert_eq!((world.wallet_tokens(&key), world.vault_tokens()), (100, 0));
}

#[test]
fn unknown_opcodes_and_empty_data_are_refused() {
    let mut world = World::new();
    for data in [vec![], vec![32], vec![195], vec![255]] {
        let ix = world.env.ix(data, vec![r(config())]);
        assert_err(world.env.send_payer(ix), Error::InvalidInstruction);
    }
    // Too few accounts for an instruction.
    let ix = world.env.ix(vec![DEPOSIT, 1], vec![r(config())]);
    assert_err(world.env.send_payer(ix), ProgramError::NotEnoughAccountKeys);
}
