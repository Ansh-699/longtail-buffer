#![cfg(feature = "runtime-tests")]
//! Account substitution, the hostile caller's first move. Every account
//! slot of a valid instruction of each kind is filled in turn with every
//! other account the world knows (a different signer where a signature is
//! asked for), including the instruction's own other accounts, so the same
//! account arrives twice. Each such transaction must be refused, unless the
//! slot is one the program does not read in local mode or the substitute
//! holds the same right (listed in `allowed`).
//!
//! `InitConfig` and `InitSingletons` run once and have their own refusal
//! tests; the other 30 instructions run here.

mod common;
use common::*;
use std::collections::BTreeMap;

const CAPS: [u16; 3] = [2_100, 1_120, 640];
const N: u64 = 100 * USDC;
const PX: i64 = 150 * USDC as i64;

/// The world's keypairs by address.
struct Keys(BTreeMap<Address, Keypair>);

impl Keys {
    fn of(world: &World, extra: &[&Keypair]) -> Self {
        let mut keys = BTreeMap::new();
        let roles = [
            &world.env.payer,
            &world.reporter,
            &world.keeper,
            &world.guardian,
            &world.treasury,
        ];
        for key in roles.into_iter().chain(extra.iter().copied()) {
            keys.insert(key.pubkey(), key.insecure_clone());
        }
        Self(keys)
    }
}

/// Every address worth substituting: the program's accounts, every
/// wallet's accounts, the wallets, the programs and the mint.
fn candidates(world: &World, keys: &Keys) -> Vec<Address> {
    let mut all = vec![
        config(),
        vault(),
        vault_authority(),
        checkpoint(),
        pool(),
        series(),
        board(),
        MINT,
        TOKEN_PROGRAM,
        SYSTEM,
        ID,
    ];
    for owner in keys.0.keys() {
        all.extend([
            *owner,
            receipt(owner),
            user(owner),
            ticket(owner),
            world.ata(owner),
        ]);
    }
    all.sort();
    all.dedup();
    all
}

/// A substitution the program may accept: a slot it does not read in
/// local mode, or a signer that holds the same right.
fn allowed(world: &World, opcode: u8, slot: usize, by: &Address) -> bool {
    let admin = world.admin();
    match (opcode, slot) {
        // The admin is also a keeper; the guardian may add pause bits.
        (LIST_SERIES | INIT_BOARD | BEGIN_CHECKPOINT | FINISH_CHECKPOINT | SCHEDULE_SAMPLE, 0) => {
            *by == admin
        }
        (SET_PAUSE, 0) => *by == world.guardian.pubkey(),
        // Anyone may pay for an account; the system program is only used
        // to delegate.
        (OPEN_ACCOUNT, 0 | 6) => true,
        // The board exists: only the keeper, the config, the checkpoint
        // account and the board it names are read, not the new address.
        (INIT_BOARD, 3..=6) => true,
        // Local mode creates no crank: the crank, the vault and the two
        // programs are not read.
        (SCHEDULE_SAMPLE, 5..=8) => true,
        // Only named in the payout action, which mainnet checks.
        (REQUEST_WITHDRAWAL, 7) => true,
        _ => false,
    }
}

/// Sends `instruction` as captured from a world helper, with one account
/// replaced, on a copy of the world's state. True if it went through.
fn attempt(world: &mut World, keys: &Keys, payer: &Keypair, instruction: &Instruction) -> bool {
    let mut signers: Vec<&Keypair> = vec![payer];
    for meta in instruction.accounts.iter().filter(|m| m.is_signer) {
        let key = keys.0.get(&meta.pubkey).expect("a signer this test holds");
        if !signers.iter().any(|s| s.pubkey() == meta.pubkey) {
            signers.push(key);
        }
    }
    let saved = world.env.svm.clone();
    let sent = world.env.send(instruction.clone(), &signers).is_ok();
    world.env.svm = saved;
    sent
}

/// Runs `make` once to capture a valid instruction (it must succeed), puts
/// the state back, and substitutes every slot. Returns what got through.
fn fuzz(
    world: &mut World,
    keys: &Keys,
    payer: &Keypair,
    label: &str,
    make: impl FnOnce(&mut World) -> Sent,
) -> Vec<String> {
    let saved = (world.env.svm.clone(), world.env.now, world.prices);
    let from = world.env.sent.len();
    make(world).unwrap_or_else(|error| panic!("{label}: the valid instruction failed: {error}"));
    let instruction = world.env.sent[from..]
        .last()
        .cloned()
        .unwrap_or_else(|| panic!("{label}: nothing was sent"));
    (world.env.svm, world.env.now, world.prices) = saved;
    assert!(
        attempt(world, keys, payer, &instruction),
        "{label}: the captured instruction does not replay"
    );
    let opcode = instruction.data[0];
    let everyone = candidates(world, keys);
    let mut through = vec![];
    for slot in 0..instruction.accounts.len() {
        let original = instruction.accounts[slot].clone();
        let substitutes: Vec<Address> = if original.is_signer {
            keys.0.keys().copied().collect()
        } else {
            everyone.clone()
        };
        for by in substitutes.into_iter().filter(|a| *a != original.pubkey) {
            let mut changed = instruction.clone();
            changed.accounts[slot].pubkey = by;
            if attempt(world, keys, payer, &changed) && !allowed(world, opcode, slot, &by) {
                through.push(format!("{label}: slot {slot} accepted {by}"));
            }
        }
    }
    through
}

#[test]
fn trading_instructions_refuse_every_substituted_account() {
    let mut world = World::new();
    let provider = world.provider(21, 10_000 * USDC);
    let alice = world.user(11, 1_000 * USDC);
    let bob = world.user(12, 1_000 * USDC);
    let treasury = world.wallet(6, 0);
    world.list(0, SOL, 7);
    world.refresh();
    world.quote(0, CAPS).unwrap();
    world.buy(&alice, 0, B10, N, 0).unwrap();
    world.buy(&alice, 0, B10, N, 0).unwrap();
    world.request_exit(&alice, 1, 1).unwrap();
    world.buy(&bob, 0, B10, N, 0).unwrap();
    world
        .lp_request_redeem(&provider, 1_000 * USDC)
        .expect("LpRequestRedeem");
    world.tick(i64::from(world.settings.redeem_delay_s));
    world.refresh();
    world.quote(0, CAPS).unwrap();
    let pool_now = world.pool_state();
    world.post_mark(pool_now.min_liability + 1).unwrap();
    world.env.mint_to(&MINT, &alice.pubkey(), 50 * USDC);
    // A second on, so a new price post is newer than the last.
    world.tick(1);

    let payer = world.env.funded(Keypair::new());
    let stranger = world.env.funded(Keypair::new());
    let keys = Keys::of(&world, &[&provider, &alice, &bob, &treasury, &stranger]);
    let (a, p) = (alice.insecure_clone(), provider.insecure_clone());
    let admin = world.env.payer.insecure_clone();
    let mut through = vec![];
    through.extend(fuzz(&mut world, &keys, &payer, "SetRoles", |w| {
        w.set_roles()
    }));
    through.extend(fuzz(&mut world, &keys, &payer, "SetPause", |w| {
        w.set_pause(&admin, PAUSE_DEPOSITS)
    }));
    through.extend(fuzz(&mut world, &keys, &payer, "SetAsset", |w| {
        w.set_asset(BTC, 1, 4_000, 500_000 * USDC)
    }));
    through.extend(fuzz(&mut world, &keys, &payer, "Deposit", |w| {
        w.deposit(&a, 50 * USDC)
    }));
    through.extend(fuzz(&mut world, &keys, &payer, "InitBoard", |w| {
        w.init_board()
    }));
    through.extend(fuzz(&mut world, &keys, &payer, "ListSeries", |w| {
        w.list(5, BTC, 7);
        Ok(Default::default())
    }));
    through.extend(fuzz(&mut world, &keys, &payer, "PostPrice", |w| {
        w.post_now(SOL, PX + 100_000)
    }));
    through.extend(fuzz(&mut world, &keys, &payer, "PostQuotes", |w| {
        w.quote(0, [2_000, 1_100, 600])
    }));
    through.extend(fuzz(&mut world, &keys, &payer, "PostPoolMark", |w| {
        w.post_mark(pool_now.min_liability + 2)
    }));
    through.extend(fuzz(&mut world, &keys, &payer, "Buy", |w| {
        w.buy(&a, 0, B5, N, 0)
    }));
    through.extend(fuzz(&mut world, &keys, &payer, "RequestExit", |w| {
        w.request_exit(&a, 0, 1)
    }));
    through.extend(fuzz(&mut world, &keys, &payer, "CancelExit", |w| {
        w.cancel_exit(&a, 1)
    }));
    let alice_key = alice.pubkey();
    through.extend(fuzz(&mut world, &keys, &payer, "FillExit", |w| {
        w.fill_exit(&alice_key, 1, N)
    }));
    through.extend(fuzz(&mut world, &keys, &payer, "LpDeposit", |w| {
        w.lp_deposit(&a, 10 * USDC)
    }));
    through.extend(fuzz(&mut world, &keys, &payer, "LpRequestRedeem", |w| {
        w.lp_request_redeem(&p, 500 * USDC)
    }));
    through.extend(fuzz(&mut world, &keys, &payer, "LpRedeem", |w| {
        w.lp_redeem(&p)
    }));
    let treasury_key = treasury.pubkey();
    through.extend(fuzz(&mut world, &keys, &payer, "CollectFees", |w| {
        w.collect_fees_as(&admin, &treasury_key)
    }));
    through.extend(fuzz(&mut world, &keys, &payer, "Donate", |w| {
        w.donate(&a, USDC)
    }));
    through.extend(fuzz(&mut world, &keys, &payer, "RequestWithdrawal", |w| {
        w.request_withdrawal(&a, 10 * USDC)
    }));
    assert!(through.is_empty(), "{through:#?}");
}

#[test]
fn fixing_and_settlement_refuse_every_substituted_account() {
    let mut world = World::new();
    world.provider(21, 10_000 * USDC);
    let alice = world.user(11, 1_000 * USDC);
    // Slot 0 settles first, slot 1 expires with its samples, slot 2 is in
    // its window when both are done.
    let first = world.list(0, SOL, 1);
    let second = first + 3_600;
    let third = second + 1_000;
    let keeper = world.keeper.insecure_clone();
    for (slot, expiry) in [(1, second), (2, third)] {
        world
            .list_as(
                &keeper,
                slot,
                SOL,
                expiry,
                expiry - FIXING_WINDOW,
                3_000,
                100_000 * USDC,
            )
            .expect("ListSeries");
    }
    world.refresh();
    world.quote(0, CAPS).unwrap();
    world.buy(&alice, 0, B10, N, 0).unwrap();
    world.fix(0);
    world.env.set_time(second - FIXING_WINDOW);
    world.take_samples(1, SOL, MIN_SAMPLES);
    world.env.set_time(second);
    world.post_now(SOL, PX).unwrap();

    let payer = world.env.funded(Keypair::new());
    let keys = Keys::of(&world, &[&alice]);
    let key = alice.pubkey();
    let mut through = vec![];
    through.extend(fuzz(&mut world, &keys, &payer, "Sample", |w| w.sample(2)));
    through.extend(fuzz(&mut world, &keys, &payer, "Finalize", |w| {
        w.finalize(1)
    }));
    through.extend(fuzz(&mut world, &keys, &payer, "SettlePosition", |w| {
        w.settle(&key, 0)
    }));
    through.extend(fuzz(&mut world, &keys, &payer, "ScheduleSample", |w| {
        w.schedule_sample(2)
    }));
    assert!(through.is_empty(), "{through:#?}");
}

#[test]
fn checkpoint_instructions_refuse_every_substituted_account() {
    let mut world = World::new();
    let provider = world.provider(21, 10_000 * USDC);
    let alice = world.user(11, 1_000 * USDC);
    world.list(0, SOL, 7);
    world.refresh();
    world.quote(0, CAPS).unwrap();
    world.buy(&alice, 0, B10, N, 0).unwrap();

    let payer = world.env.funded(Keypair::new());
    let keys = Keys::of(&world, &[&provider, &alice]);
    let mut through = vec![];
    through.extend(fuzz(&mut world, &keys, &payer, "BeginCheckpoint", |w| {
        w.begin()
    }));
    world.begin().unwrap();
    world.checkpoint_user(&provider.pubkey()).unwrap();
    let key = alice.pubkey();
    through.extend(fuzz(&mut world, &keys, &payer, "CheckpointUser", |w| {
        w.checkpoint_user(&key)
    }));
    world.checkpoint_user(&key).unwrap();
    through.extend(fuzz(&mut world, &keys, &payer, "FinishCheckpoint", |w| {
        w.finish()
    }));
    assert!(through.is_empty(), "{through:#?}");
}

#[test]
fn custody_instructions_refuse_every_substituted_account() {
    let mut world = World::new();
    let alice = world.user(11, 1_000 * USDC);
    world.request_withdrawal(&alice, 100 * USDC).unwrap();
    // Carol deposited and never traded: closing pays her deposit back.
    let carol = world.wallet(13, 50 * USDC);
    world.deposit(&carol, 50 * USDC).unwrap();
    // Dave holds nothing: his account can be released.
    let dave = world.wallet(14, 0);
    let erin = world.env.funded(Keypair::new_from_array([15; 32]));

    let payer = world.env.funded(Keypair::new());
    let keys = Keys::of(&world, &[&alice, &carol, &dave, &erin]);
    let admin = world.env.payer.insecure_clone();
    let (c, d, e) = (
        carol.insecure_clone(),
        dave.insecure_clone(),
        erin.insecure_clone(),
    );
    let key = alice.pubkey();
    let mut through = vec![];
    through.extend(fuzz(&mut world, &keys, &payer, "OpenAccount", |w| {
        w.open_account(&admin, &e)
    }));
    through.extend(fuzz(&mut world, &keys, &payer, "PayWithdrawal", |w| {
        w.pay(&key)
    }));
    through.extend(fuzz(&mut world, &keys, &payer, "ReleaseAccount", |w| {
        w.release(&d)
    }));
    through.extend(fuzz(&mut world, &keys, &payer, "CloseAccount", |w| {
        w.close(&c)
    }));
    assert!(through.is_empty(), "{through:#?}");
}
