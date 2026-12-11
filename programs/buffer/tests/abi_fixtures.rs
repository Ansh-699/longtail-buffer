#![cfg(feature = "runtime-tests")]
//! Fixtures for the TypeScript client (`clients/buffer`): error codes,
//! opcodes, constants, layouts, PDAs, integer payoffs, account bytes with
//! their decoded values, and one instruction of every kind, all taken from
//! a LiteSVM run in rollup mode in which every one of them succeeded.
//! `clients/buffer/test` must reproduce them byte for byte.
//!
//! ```sh
//! GENERATE_FIXTURES=1 cargo test -p buffer --features runtime-tests --test abi_fixtures
//! ```
//! rewrites `clients/buffer/fixtures/buffer.json`; without the variable the
//! test fails if the committed file is stale.

mod common;
use common::*;
use core::mem::offset_of;
use rollup_kit::magicblock::fee_vault_address;
use std::fmt::Display;

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// A JSON string. 64-bit integers are written this way.
fn q(value: impl Display) -> String {
    format!("\"{value}\"")
}

fn key(bytes: &[u8; 32]) -> String {
    q(Address::new_from_array(*bytes))
}

fn obj(fields: &[(&str, String)]) -> String {
    let fields: Vec<String> = fields
        .iter()
        .map(|(name, value)| format!("\"{name}\": {value}"))
        .collect();
    format!("{{{}}}", fields.join(", "))
}

fn arr(items: impl IntoIterator<Item = String>) -> String {
    format!("[{}]", items.into_iter().collect::<Vec<_>>().join(", "))
}

macro_rules! layout {
    ($ty:ty { $($field:ident),* $(,)? }) => {
        format!(
            "    \"{}\": {{\"size\": {}, \"fields\": {{{}}}}}",
            stringify!($ty),
            size_of::<$ty>(),
            [$(format!("\"{}\": {}", stringify!($field), offset_of!($ty, $field))),*].join(", ")
        )
    };
}

/// Every error. The match has no wildcard, so a new variant does not
/// compile until it is added here and to the list below.
fn error_name(error: Error) -> &'static str {
    match error {
        Error::InvalidInstruction => "InvalidInstruction",
        Error::Unauthorized => "Unauthorized",
        Error::Paused => "Paused",
        Error::InsufficientCash => "InsufficientCash",
        Error::CheckpointInProgress => "CheckpointInProgress",
        Error::CheckpointNotInProgress => "CheckpointNotInProgress",
        Error::CheckpointIncomplete => "CheckpointIncomplete",
        Error::CheckpointAhead => "CheckpointAhead",
        Error::NothingToCheckpoint => "NothingToCheckpoint",
        Error::AccountNotEmpty => "AccountNotEmpty",
        Error::RedeemLocked => "RedeemLocked",
        Error::StalePrice => "StalePrice",
        Error::AssetDisabled => "AssetDisabled",
        Error::SlotBusy => "SlotBusy",
        Error::TooManyPositions => "TooManyPositions",
        Error::NoPosition => "NoPosition",
        Error::SeriesClosed => "SeriesClosed",
        Error::QuoteStale => "QuoteStale",
        Error::CapBelowMin => "CapBelowMin",
        Error::CapAboveLimit => "CapAboveLimit",
        Error::SeriesFull => "SeriesFull",
        Error::PoolUtilisation => "PoolUtilisation",
        Error::NotExpired => "NotExpired",
        Error::FixingIncomplete => "FixingIncomplete",
        Error::ExitOutOfBounds => "ExitOutOfBounds",
        Error::NoExitRequested => "NoExitRequested",
        Error::MarkStale => "MarkStale",
        Error::MarkOutOfBounds => "MarkOutOfBounds",
        Error::NotionalTooSmall => "NotionalTooSmall",
        Error::PoolCash => "PoolCash",
        Error::SampleTooSoon => "SampleTooSoon",
        Error::OutsideWindow => "OutsideWindow",
        Error::RedeemExpired => "RedeemExpired",
    }
}

const ERRORS: [Error; 33] = [
    Error::InvalidInstruction,
    Error::Unauthorized,
    Error::Paused,
    Error::InsufficientCash,
    Error::CheckpointInProgress,
    Error::CheckpointNotInProgress,
    Error::CheckpointIncomplete,
    Error::CheckpointAhead,
    Error::NothingToCheckpoint,
    Error::AccountNotEmpty,
    Error::RedeemLocked,
    Error::StalePrice,
    Error::AssetDisabled,
    Error::SlotBusy,
    Error::TooManyPositions,
    Error::NoPosition,
    Error::SeriesClosed,
    Error::QuoteStale,
    Error::CapBelowMin,
    Error::CapAboveLimit,
    Error::SeriesFull,
    Error::PoolUtilisation,
    Error::NotExpired,
    Error::FixingIncomplete,
    Error::ExitOutOfBounds,
    Error::NoExitRequested,
    Error::MarkStale,
    Error::MarkOutOfBounds,
    Error::NotionalTooSmall,
    Error::PoolCash,
    Error::SampleTooSoon,
    Error::OutsideWindow,
    Error::RedeemExpired,
];

const OPCODES: [(&str, u8); 32] = [
    ("INIT_CONFIG", INIT_CONFIG),
    ("SET_ROLES", SET_ROLES),
    ("SET_PAUSE", SET_PAUSE),
    ("INIT_SINGLETONS", INIT_SINGLETONS),
    ("OPEN_ACCOUNT", OPEN_ACCOUNT),
    ("DEPOSIT", DEPOSIT),
    ("INIT_BOARD", INIT_BOARD),
    ("LIST_SERIES", LIST_SERIES),
    ("POST_PRICE", POST_PRICE),
    ("POST_QUOTES", POST_QUOTES),
    ("BUY", BUY),
    ("REQUEST_EXIT", REQUEST_EXIT),
    ("CANCEL_EXIT", CANCEL_EXIT),
    ("FILL_EXIT", FILL_EXIT),
    ("SAMPLE", SAMPLE),
    ("FINALIZE", FINALIZE),
    ("SETTLE_POSITION", SETTLE_POSITION),
    ("POST_POOL_MARK", POST_POOL_MARK),
    ("LP_DEPOSIT", LP_DEPOSIT),
    ("LP_REQUEST_REDEEM", LP_REQUEST_REDEEM),
    ("LP_REDEEM", LP_REDEEM),
    ("BEGIN_CHECKPOINT", BEGIN_CHECKPOINT),
    ("CHECKPOINT_USER", CHECKPOINT_USER),
    ("FINISH_CHECKPOINT", FINISH_CHECKPOINT),
    ("REQUEST_WITHDRAWAL", REQUEST_WITHDRAWAL),
    ("PAY_WITHDRAWAL", PAY_WITHDRAWAL),
    ("SCHEDULE_SAMPLE", SCHEDULE_SAMPLE),
    ("COLLECT_FEES", COLLECT_FEES),
    ("DONATE", DONATE),
    ("RELEASE_ACCOUNT", RELEASE_ACCOUNT),
    ("CLOSE_ACCOUNT", CLOSE_ACCOUNT),
    ("SET_ASSET", SET_ASSET),
];

/// The instructions recorded so far, as JSON.
struct Recorded(Vec<String>);

impl Recorded {
    /// Records the last instruction sent with `opcode`, which succeeded,
    /// under `name` with the arguments a client would build it from.
    fn add(&mut self, world: &World, name: &str, opcode: u8, args: &[(&str, String)]) {
        let ix = world
            .env
            .sent
            .iter()
            .rev()
            .find(|ix| ix.data[0] == opcode)
            .unwrap_or_else(|| panic!("no {name} was sent"));
        let accounts = ix
            .accounts
            .iter()
            .map(|m| format!("[\"{}\", {}, {}]", m.pubkey, m.is_signer, m.is_writable));
        assert!(
            !self.0.iter().any(|line| line.contains(&q(name))),
            "{name} recorded twice"
        );
        self.0.push(format!(
            "    {{\"name\": \"{name}\", \"args\": {}, \"data\": \"{}\", \"accounts\": {}}}",
            obj(args),
            hex(&ix.data),
            arr(accounts)
        ));
    }
}

fn settings_json(settings: &Settings) -> String {
    obj(&[
        ("protocolFeeBps", settings.protocol_fee_bps.to_string()),
        ("exitSpreadBps", settings.exit_spread_bps.to_string()),
        ("utilMaxBps", settings.util_max_bps.to_string()),
        ("withdrawFee", q(settings.withdraw_fee)),
        ("redeemDelayS", settings.redeem_delay_s.to_string()),
    ])
}

fn position_json(p: &Position) -> String {
    obj(&[
        ("seriesId", p.series_id.to_string()),
        ("slot", p.slot.to_string()),
        ("state", p.state.to_string()),
        ("bufferBps", p.buffer_bps.to_string()),
        ("capBps", p.cap_bps.to_string()),
        ("life", p.life.to_string()),
        ("notional", q(p.notional)),
        ("strike", q(p.strike)),
        ("expiry", q(p.expiry)),
        ("minOut", q(p.min_out)),
    ])
}

fn series_json(s: &Series) -> String {
    obj(&[
        ("id", s.id.to_string()),
        ("asset", s.asset.to_string()),
        ("state", s.state.to_string()),
        ("maxCapBps", s.max_cap_bps.to_string()),
        ("expiry", q(s.expiry)),
        ("buyUntil", q(s.buy_until)),
        ("openNotional", q(s.open_notional)),
        ("maxNotional", q(s.max_notional)),
        ("positions", s.positions.to_string()),
        ("crankNonce", q(hex(&s.crank_nonce))),
    ])
}

fn sample(name: &str, bytes: &[u8], values: String) -> String {
    format!(
        "    \"{name}\": {{\"hex\": \"{}\", \"values\": {values}}}",
        hex(bytes)
    )
}

fn build() -> String {
    let mut world = World::bare();
    world.env.load_mock_delegation_program();
    world.env.load_mock_magic_program();
    world.env.load_recorder(HYDRA);
    world.settings.withdraw_fee = 50_000;
    world.settings.redeem_delay_s = 60;
    let settings = world.settings;
    let admin = world.env.payer.insecure_clone();
    let (reporter, keeper) = (
        world.reporter.insecure_clone(),
        world.keeper.insecure_clone(),
    );
    let guardian = world.guardian.insecure_clone();
    let treasury = world.treasury.pubkey();
    let zero = Address::new_from_array([0; 32]);
    let mut ixs = Recorded(vec![]);
    let mut samples = vec![];

    // ---- setup, on mainnet
    world.init_config(VALIDATOR).unwrap();
    ixs.add(
        &world,
        "initConfig",
        INIT_CONFIG,
        &[
            ("admin", q(admin.pubkey())),
            ("settings", settings_json(&settings)),
        ],
    );
    world.set_roles().unwrap();
    ixs.add(
        &world,
        "setRoles",
        SET_ROLES,
        &[
            ("admin", q(admin.pubkey())),
            ("newAdmin", q(zero)),
            ("guardian", q(guardian.pubkey())),
            ("reporters", arr([q(reporter.pubkey()), q(zero)])),
            ("keeper", q(keeper.pubkey())),
            ("treasury", q(treasury)),
            ("settings", settings_json(&settings)),
        ],
    );
    world.set_asset(BTC, 1, 4_000, 250_000 * USDC).unwrap();
    world.set_asset(SOL, 1, 5_000, 1_000_000 * USDC).unwrap();
    ixs.add(
        &world,
        "setAsset",
        SET_ASSET,
        &[
            ("admin", q(admin.pubkey())),
            ("asset", SOL.to_string()),
            ("enabled", "1".into()),
            ("settleSource", "0".into()),
            ("maxCapBps", "5000".into()),
            ("maxSeriesNotional", q(1_000_000 * USDC)),
        ],
    );
    world.set_pause(&guardian, PAUSE_TRADING).unwrap();
    ixs.add(
        &world,
        "setPause",
        SET_PAUSE,
        &[
            ("signer", q(guardian.pubkey())),
            ("flags", PAUSE_TRADING.to_string()),
        ],
    );
    samples.push(sample("config", &world.env.data(&config()), {
        let c = world.config_state();
        let asset = |a: &AssetConfig| {
            obj(&[
                ("enabled", a.enabled.to_string()),
                ("settleSource", a.settle_source.to_string()),
                ("maxCapBps", a.max_cap_bps.to_string()),
                ("maxSeriesNotional", q(a.max_series_notional)),
            ])
        };
        obj(&[
            ("pause", c.pause.to_string()),
            ("admin", key(&c.admin)),
            ("guardian", key(&c.guardian)),
            ("reporters", arr(c.reporters.iter().map(key))),
            ("keeper", key(&c.keeper)),
            ("treasury", key(&c.treasury)),
            ("mint", key(&c.mint)),
            ("vault", key(&c.vault)),
            ("validator", key(&c.validator)),
            ("protocolFeeBps", c.protocol_fee_bps.to_string()),
            ("exitSpreadBps", c.exit_spread_bps.to_string()),
            ("utilMaxBps", c.util_max_bps.to_string()),
            ("redeemDelayS", c.redeem_delay_s.to_string()),
            ("withdrawFee", q(c.withdraw_fee)),
            ("assets", arr(c.assets[..2].iter().map(asset))),
        ])
    }));
    world.pause(0);
    world.init_singletons().unwrap();
    ixs.add(
        &world,
        "initSingletons",
        INIT_SINGLETONS,
        &[("admin", q(admin.pubkey()))],
    );
    world.env.enter_rollup(&[checkpoint(), pool(), series()]);
    world.init_board().unwrap();
    ixs.add(
        &world,
        "initBoard",
        INIT_BOARD,
        &[
            ("keeper", q(keeper.pubkey())),
            ("nonce", q(hex(&BOARD_NONCE))),
        ],
    );

    // ---- accounts and deposits
    let relayer = world.env.funded(Keypair::new_from_array([30; 32]));
    let alice = world.env.funded(Keypair::new_from_array([11; 32]));
    let a = alice.pubkey();
    world.env.mint_to(&MINT, &a, 1_000 * USDC);
    world.open_account(&relayer, &alice).unwrap();
    ixs.add(
        &world,
        "openAccount",
        OPEN_ACCOUNT,
        &[("payer", q(relayer.pubkey())), ("owner", q(a))],
    );
    world.env.enter_rollup(&[user(&a), ticket(&a)]);
    world.deposit(&alice, 1_000 * USDC).unwrap();
    ixs.add(
        &world,
        "deposit",
        DEPOSIT,
        &[("owner", q(a)), ("amount", q(1_000 * USDC))],
    );
    let lp = world.provider(21, 10_000 * USDC);
    ixs.add(
        &world,
        "lpDeposit",
        LP_DEPOSIT,
        &[("owner", q(lp.pubkey())), ("amount", q(10_000 * USDC))],
    );
    world.wallet(6, 0);

    // ---- the board and a series
    world.tick(1);
    let now = world.env.now;
    let px = 150 * USDC as i64;
    world
        .post_price_as(&reporter, SOL, px, 75_000, now, 8_250, 300)
        .unwrap();
    world.prices[SOL as usize] = px;
    world
        .post_price_as(&reporter, BTC, 90_000 * USDC as i64, 0, now, 6_500, -125)
        .unwrap();
    ixs.add(
        &world,
        "postPrice",
        POST_PRICE,
        &[
            ("reporter", q(reporter.pubkey())),
            ("asset", BTC.to_string()),
            ("price", q(90_000 * USDC)),
            ("confidence", q(0)),
            ("publishTime", q(now)),
            ("volBps", "6500".into()),
            ("fwdBps", "-125".into()),
        ],
    );
    let expiry = now + 7 * DAY;
    world
        .list_as(&keeper, 1, BTC, expiry + DAY, expiry, 900, 50_000 * USDC)
        .unwrap();
    world
        .list_as(
            &keeper,
            0,
            SOL,
            expiry,
            expiry - FIXING_WINDOW,
            3_000,
            100_000 * USDC,
        )
        .unwrap();
    ixs.add(
        &world,
        "listSeries",
        LIST_SERIES,
        &[
            ("keeper", q(keeper.pubkey())),
            ("slot", "0".into()),
            ("asset", SOL.to_string()),
            ("expiry", q(expiry)),
            ("buyUntil", q(expiry - FIXING_WINDOW)),
            ("maxCapBps", "3000".into()),
            ("maxNotional", q(100_000 * USDC)),
        ],
    );
    let caps = [(0u8, [2_100u16, 1_120, 640]), (1, [900, 0, 310])];
    world.quotes_as(&reporter, &caps).unwrap();
    ixs.add(
        &world,
        "postQuotes",
        POST_QUOTES,
        &[
            ("reporter", q(reporter.pubkey())),
            (
                "quotes",
                arr(caps.iter().map(|(slot, caps)| {
                    obj(&[
                        ("slot", slot.to_string()),
                        ("caps", arr(caps.iter().map(u16::to_string))),
                    ])
                })),
            ),
        ],
    );

    // ---- positions, exits and the pool
    world.buy(&alice, 0, B5, 50 * USDC, 0).unwrap();
    world.buy(&alice, 0, B10, 100 * USDC, 1_000).unwrap();
    ixs.add(
        &world,
        "buy",
        BUY,
        &[
            ("owner", q(a)),
            ("slot", "0".into()),
            ("tier", B10.to_string()),
            ("notional", q(100 * USDC)),
            ("minCapBps", "1000".into()),
        ],
    );
    world.post_mark(155 * USDC).unwrap();
    ixs.add(
        &world,
        "postPoolMark",
        POST_POOL_MARK,
        &[("reporter", q(reporter.pubkey())), ("mark", q(155 * USDC))],
    );
    world.lp_deposit(&alice, 200 * USDC).unwrap();
    world.request_exit(&alice, 1, 95 * USDC).unwrap();
    world.cancel_exit(&alice, 1).unwrap();
    ixs.add(
        &world,
        "cancelExit",
        CANCEL_EXIT,
        &[("owner", q(a)), ("index", "1".into())],
    );
    world.request_exit(&alice, 0, 48 * USDC).unwrap();
    ixs.add(
        &world,
        "requestExit",
        REQUEST_EXIT,
        &[
            ("owner", q(a)),
            ("index", "0".into()),
            ("minOut", q(48 * USDC)),
        ],
    );
    world.lp_request_redeem(&alice, 1_000_000).unwrap();
    ixs.add(
        &world,
        "lpRequestRedeem",
        LP_REQUEST_REDEEM,
        &[("owner", q(a)), ("shares", q(1_000_000))],
    );
    world.donate(&alice, 3 * USDC).unwrap();
    ixs.add(
        &world,
        "donate",
        DONATE,
        &[("owner", q(a)), ("amount", q(3 * USDC))],
    );
    samples.push(sample("user", &world.env.data(&user(&a)), {
        let u = world.account(&a);
        obj(&[
            ("owner", key(&u.owner)),
            ("cash", q(u.cash)),
            ("creditedDeposits", q(u.credited_deposits)),
            ("withdrawDebitedTotal", q(u.withdraw_debited_total)),
            ("ckptId", q(u.ckpt_id)),
            ("ckptLimit", q(u.ckpt_limit)),
            ("ckptDeposits", q(u.ckpt_deposits)),
            ("lpShares", q(u.lp_shares)),
            ("lpRedeemShares", q(u.lp_redeem_shares)),
            ("lpRedeemAt", q(u.lp_redeem_at)),
            ("flags", u.flags.to_string()),
            ("positions", arr(u.positions.iter().map(position_json))),
        ])
    }));
    samples.push(sample("pool", &world.env.data(&pool()), {
        let p = world.pool_state();
        obj(&[
            ("cash", q(p.cash)),
            ("locked", q(p.locked)),
            ("escrow", q(p.escrow)),
            ("minLiability", q(p.min_liability)),
            ("shares", q(p.shares)),
            ("feesOwed", q(p.fees_owed)),
        ])
    }));
    world.fill_exit(&a, 0, 49 * USDC).unwrap();
    ixs.add(
        &world,
        "fillExit",
        FILL_EXIT,
        &[
            ("reporter", q(reporter.pubkey())),
            ("owner", q(a)),
            ("index", "0".into()),
            ("value", q(49 * USDC)),
        ],
    );
    world.tick(61);
    world.lp_redeem(&alice).unwrap();
    ixs.add(&world, "lpRedeem", LP_REDEEM, &[("owner", q(a))]);

    // ---- the fixing and settlement
    world.env.set_time(expiry - FIXING_WINDOW - SCHEDULE_LEAD);
    world.schedule_sample(0).unwrap();
    let id = world.series_at(0).id;
    ixs.add(
        &world,
        "scheduleSample",
        SCHEDULE_SAMPLE,
        &[
            ("keeper", q(keeper.pubkey())),
            ("slot", "0".into()),
            ("seriesId", id.to_string()),
            ("nonce", q(hex(&CRANK_NONCE))),
        ],
    );
    world.fix(0);
    ixs.add(&world, "sample", SAMPLE, &[("slot", "0".into())]);
    ixs.add(&world, "finalize", FINALIZE, &[("slot", "0".into())]);
    world.post_mark(104 * USDC).unwrap();
    samples.push(sample("series", &world.env.data(&series()), {
        let table = world.env.get::<SeriesTable>(&series());
        obj(&[
            ("nextId", table.next_id.to_string()),
            ("series", arr(table.series[..3].iter().map(series_json))),
        ])
    }));
    samples.push(sample("board", &world.env.data(&board()), {
        let b = world.board_state();
        let asset = |p: &AssetPrice| {
            obj(&[
                ("price", q(p.slot.value)),
                ("confidence", q(p.slot.confidence)),
                ("publishTime", q(p.slot.publish_time)),
                ("sequence", q(p.slot.sequence)),
                ("volBps", p.vol_bps.to_string()),
                ("fwdBps", p.fwd_bps.to_string()),
            ])
        };
        let quote = |t: &Quote| {
            obj(&[
                ("capBps", arr(t.cap_bps.iter().map(u16::to_string))),
                ("fixN", t.fix_n.to_string()),
                ("seriesId", t.series_id.to_string()),
                ("quoteTime", q(t.quote_time)),
                ("fixSum", q(t.fix_sum)),
                ("lastSample", q(t.last_sample)),
                ("settlePrice", q(t.settle_price)),
            ])
        };
        obj(&[
            ("liabilityMark", q(b.liability_mark)),
            ("markTime", q(b.mark_time)),
            ("assets", arr(b.assets[..3].iter().map(asset))),
            ("quotes", arr(b.quotes[..3].iter().map(quote))),
        ])
    }));
    world.settle(&a, 1).unwrap();
    ixs.add(
        &world,
        "settlePosition",
        SETTLE_POSITION,
        &[("owner", q(a)), ("index", "1".into())],
    );
    world.collect_fees_as(&admin, &treasury).unwrap();
    ixs.add(
        &world,
        "collectFees",
        COLLECT_FEES,
        &[("admin", q(admin.pubkey())), ("treasury", q(treasury))],
    );

    // ---- checkpoint, withdrawal and payout
    world.checkpoint(&[lp.pubkey(), treasury, a]);
    ixs.add(
        &world,
        "beginCheckpoint",
        BEGIN_CHECKPOINT,
        &[("keeper", q(keeper.pubkey()))],
    );
    ixs.add(
        &world,
        "checkpointUser",
        CHECKPOINT_USER,
        &[("owner", q(a))],
    );
    ixs.add(
        &world,
        "finishCheckpoint",
        FINISH_CHECKPOINT,
        &[("keeper", q(keeper.pubkey()))],
    );
    samples.push(sample("checkpoint", &world.env.data(&checkpoint()), {
        let c = world.checkpoint_state();
        obj(&[
            ("inProgress", c.in_progress.to_string()),
            ("completeId", q(c.complete_id)),
            ("pendingId", q(c.pending_id)),
            ("finishedAt", q(c.finished_at)),
            ("usersWritten", q(c.users_written)),
            ("dirtyUsers", q(c.dirty_users)),
            ("dirtyRemaining", q(c.dirty_remaining)),
            ("boardNonce", q(hex(&c.board_nonce))),
        ])
    }));
    world.request_withdrawal(&alice, 300 * USDC).unwrap();
    ixs.add(
        &world,
        "requestWithdrawal",
        REQUEST_WITHDRAWAL,
        &[("owner", q(a)), ("amount", q(300 * USDC))],
    );
    samples.push(sample("ticket", &world.env.data(&ticket(&a)), {
        let t = world.ticket_of(&a);
        obj(&[
            ("owner", key(&t.owner)),
            ("requestedTotal", q(t.requested_total)),
            ("paidPeriod", q(t.paid_period)),
        ])
    }));
    world
        .env
        .leave_rollup(&[user(&a), ticket(&a), checkpoint()]);
    world.pay(&a).unwrap();
    ixs.add(&world, "payWithdrawal", PAY_WITHDRAWAL, &[("owner", q(a))]);
    assert_eq!(world.wallet_tokens(&a), 300 * USDC);
    samples.push(sample("receipt", &world.env.data(&receipt(&a)), {
        let r = world.receipt_of(&a);
        obj(&[
            ("owner", key(&r.owner)),
            ("depositedTotal", q(r.deposited_total)),
            ("paidTotal", q(r.paid_total)),
            ("payer", key(&r.payer)),
        ])
    }));
    world.env.enter_rollup(&[checkpoint()]);

    // ---- release and close, with an account that was never used
    let carol = world.wallet(12, 0);
    let c = carol.pubkey();
    world.release(&carol).unwrap();
    ixs.add(
        &world,
        "releaseAccount",
        RELEASE_ACCOUNT,
        &[("owner", q(c))],
    );
    world.env.leave_rollup(&[user(&c), ticket(&c)]);
    world
        .env
        .mock_undelegate(&user(&c), &[USER_SEED, c.as_ref()])
        .unwrap();
    world
        .env
        .mock_undelegate(&ticket(&c), &[TICKET_SEED, c.as_ref()])
        .unwrap();
    world.close(&carol).unwrap();
    ixs.add(
        &world,
        "closeAccount",
        CLOSE_ACCOUNT,
        &[("owner", q(c)), ("rentRecipient", q(admin.pubkey()))],
    );
    assert_eq!(ixs.0.len(), OPCODES.len(), "one instruction of every kind");

    let errors: Vec<String> = ERRORS
        .iter()
        .map(|e| format!("    \"{}\": {}", error_name(*e), *e as u32))
        .collect();
    let opcodes: Vec<String> = OPCODES
        .iter()
        .map(|(name, code)| format!("    \"{name}\": {code}"))
        .collect();
    let constants = [
        ("MAX_ASSETS", MAX_ASSETS.to_string()),
        ("MAX_SERIES", MAX_SERIES.to_string()),
        ("MAX_POSITIONS", MAX_POSITIONS.to_string()),
        ("BUFFER_TIERS", arr(BUFFER_TIERS.iter().map(u16::to_string))),
        ("MAX_PRICE_AGE", MAX_PRICE_AGE.to_string()),
        ("MAX_QUOTE_AGE", MAX_QUOTE_AGE.to_string()),
        ("MAX_MARK_AGE", MAX_MARK_AGE.to_string()),
        ("FIXING_WINDOW", FIXING_WINDOW.to_string()),
        ("EXIT_RAMP", EXIT_RAMP.to_string()),
        ("SAMPLE_SPACING", SAMPLE_SPACING.to_string()),
        ("MIN_SAMPLES", MIN_SAMPLES.to_string()),
        ("FALLBACK_AFTER", FALLBACK_AFTER.to_string()),
        ("REDEEM_WINDOW", REDEEM_WINDOW.to_string()),
        ("SCHEDULE_LEAD", SCHEDULE_LEAD.to_string()),
        ("SAMPLE_INTERVAL_SLOTS", SAMPLE_INTERVAL_SLOTS.to_string()),
        ("SAMPLE_RUNS", SAMPLE_RUNS.to_string()),
        ("MAX_QUOTES_PER_POST", MAX_QUOTES_PER_POST.to_string()),
        ("MAX_FWD_BPS", MAX_FWD_BPS.to_string()),
        ("MIN_NOTIONAL", q(MIN_NOTIONAL)),
        ("DEAD_SHARES", q(DEAD_SHARES)),
        ("SPONSOR_LAMPORTS", q(SPONSOR_LAMPORTS)),
        ("PAUSE_DEPOSITS", PAUSE_DEPOSITS.to_string()),
        ("PAUSE_TRADING", PAUSE_TRADING.to_string()),
        ("PAUSE_WITHDRAWALS", PAUSE_WITHDRAWALS.to_string()),
        ("POSITION_EMPTY", POSITION_EMPTY.to_string()),
        ("POSITION_OPEN", POSITION_OPEN.to_string()),
        (
            "POSITION_EXIT_REQUESTED",
            POSITION_EXIT_REQUESTED.to_string(),
        ),
        ("SERIES_FREE", SERIES_FREE.to_string()),
        ("SERIES_OPEN", SERIES_OPEN.to_string()),
        ("SERIES_SAMPLING", SERIES_SAMPLING.to_string()),
        ("SERIES_SETTLED", SERIES_SETTLED.to_string()),
        ("SERIES_FALLBACK", SERIES_FALLBACK.to_string()),
        ("USER_DIRTY", USER_DIRTY.to_string()),
        ("USER_TICKET_AHEAD", USER_TICKET_AHEAD.to_string()),
    ]
    .map(|(name, value)| format!("    \"{name}\": {value}"));
    let layouts = [
        layout!(AssetConfig {
            enabled,
            settle_source,
            max_cap_bps,
            max_series_notional
        }),
        layout!(Config {
            pause,
            admin,
            guardian,
            reporters,
            keeper,
            treasury,
            mint,
            vault,
            validator,
            protocol_fee_bps,
            exit_spread_bps,
            util_max_bps,
            redeem_delay_s,
            withdraw_fee,
            assets
        }),
        layout!(Receipt {
            owner,
            deposited_total,
            paid_total,
            payer
        }),
        layout!(Position {
            series_id,
            slot,
            state,
            buffer_bps,
            cap_bps,
            life,
            notional,
            strike,
            expiry,
            min_out
        }),
        layout!(User {
            owner,
            cash,
            credited_deposits,
            withdraw_debited_total,
            ckpt_id,
            ckpt_limit,
            ckpt_deposits,
            lp_shares,
            lp_redeem_shares,
            lp_redeem_at,
            flags,
            positions
        }),
        layout!(Ticket {
            owner,
            requested_total,
            paid_period
        }),
        layout!(Checkpoint {
            in_progress,
            complete_id,
            pending_id,
            finished_at,
            users_written,
            dirty_users,
            dirty_remaining,
            board_nonce
        }),
        layout!(Pool {
            cash,
            locked,
            escrow,
            min_liability,
            shares,
            fees_owed
        }),
        layout!(Series {
            id,
            asset,
            state,
            max_cap_bps,
            expiry,
            buy_until,
            open_notional,
            max_notional,
            positions,
            crank_nonce
        }),
        layout!(SeriesTable { next_id, series }),
        layout!(AssetPrice {
            slot,
            vol_bps,
            fwd_bps
        }),
        layout!(Quote {
            cap_bps,
            fix_n,
            series_id,
            quote_time,
            fix_sum,
            last_sample,
            settle_price
        }),
        layout!(Board {
            liability_mark,
            mark_time,
            assets,
            quotes
        }),
    ];
    let pdas = [
        ("config", config()),
        ("vault", vault()),
        ("vaultAuthority", vault_authority()),
        ("checkpoint", checkpoint()),
        ("pool", pool()),
        ("series", series()),
        ("board", world.board()),
        ("programData", world.env.program_data()),
        ("receipt", receipt(&a)),
        ("user", user(&a)),
        ("ticket", ticket(&a)),
        ("ata", world.ata(&a)),
        ("sampleCrank", sample_crank(0, id, &CRANK_NONCE)),
        ("feeVault", fee_vault_address(&VALIDATOR)),
        ("hydraProgram", HYDRA),
    ]
    .map(|(name, address)| format!("    \"{name}\": \"{address}\""));
    // What the integer payoff pays, for the client's twin of it.
    let mut payoffs = vec![];
    for (notional, buffer_bps, cap_bps) in [
        (100 * USDC, 1_000u16, 1_120u16),
        (20_000_001, 500, 333),
        (7_777_777_777, 2_000, 640),
    ] {
        for settle in [
            0u64,
            90_000_000,
            134_999_999,
            135_000_000,
            150_000_000,
            157_500_000,
            166_800_000,
            999_999_999_999,
        ] {
            let strike = 150_000_000u64;
            payoffs.push(format!(
                "    {}",
                obj(&[
                    ("settle", q(settle)),
                    ("strike", q(strike)),
                    ("notional", q(notional)),
                    ("bufferBps", buffer_bps.to_string()),
                    ("capBps", cap_bps.to_string()),
                    (
                        "payout",
                        q(payoff::payoff(settle, strike, notional, buffer_bps, cap_bps).unwrap())
                    ),
                    ("lock", q(payoff::lock(notional, cap_bps).unwrap())),
                    ("floor", q(payoff::floor(notional, buffer_bps).unwrap())),
                ])
            ));
        }
    }

    format!(
        concat!(
            "{{\n",
            "  \"programId\": \"{program}\",\n",
            "  \"inputs\": {{\"mint\": \"{mint}\", \"validator\": \"{validator}\", \"owner\": \"{owner}\", \"boardNonce\": \"{board_nonce}\", \"sampleSlot\": 0, \"sampleSeriesId\": {id}, \"crankNonce\": \"{crank_nonce}\"}},\n",
            "  \"errors\": {{\n{errors}\n  }},\n",
            "  \"opcodes\": {{\n{opcodes}\n  }},\n",
            "  \"constants\": {{\n{constants}\n  }},\n",
            "  \"layouts\": {{\n{layouts}\n  }},\n",
            "  \"pdas\": {{\n{pdas}\n  }},\n",
            "  \"payoffs\": [\n{payoffs}\n  ],\n",
            "  \"samples\": {{\n{samples}\n  }},\n",
            "  \"instructions\": [\n{instructions}\n  ]\n",
            "}}\n"
        ),
        program = ID,
        mint = MINT,
        validator = Address::new_from_array(VALIDATOR),
        owner = a,
        board_nonce = hex(&BOARD_NONCE),
        id = id,
        crank_nonce = hex(&CRANK_NONCE),
        errors = errors.join(",\n"),
        opcodes = opcodes.join(",\n"),
        constants = constants.join(",\n"),
        layouts = layouts.join(",\n"),
        pdas = pdas.join(",\n"),
        payoffs = payoffs.join(",\n"),
        samples = samples.join(",\n"),
        instructions = ixs.0.join(",\n"),
    )
}

#[test]
fn client_fixtures_are_current() {
    let json = build();
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../clients/buffer/fixtures/buffer.json");
    if std::env::var("GENERATE_FIXTURES").is_ok() {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, json).unwrap();
        return;
    }
    let committed = std::fs::read_to_string(&path).expect("run with GENERATE_FIXTURES=1 first");
    assert!(
        committed == json,
        "clients/buffer/fixtures/buffer.json is stale: rerun with GENERATE_FIXTURES=1"
    );
}
