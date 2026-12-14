//! `bufferd run`: the loops. Each one reads, asks a pure module what to do
//! and sends it; the decisions live in `market`, `quoter`, `keeper`,
//! `hedger` and `risk` and are tested there. Since 14 Dec 2026 these loops
//! run against Solana devnet and its MagicBlock rollup (`deploy/vm`).
//!
//! | Loop | Every | Reads | Sends |
//! | --- | --- | --- | --- |
//! | market | 10 s, 1 h | CoinGecko price, 30 days of hourly closes | nothing |
//! | reporter | 4 s | the board | `PostPrice` per asset |
//! | quoter | 5 s | pool, series, board, users | `PostQuotes`, `FillExit`, `PostPoolMark` |
//! | keeper | 10 s | the same, and mainnet's copies | listing, finalising, settlement, checkpoints, payouts, the fee payer's top-up |
//! | sampler | 5 s at most in a fixing window | series, board | `Sample` per series in its window |
//! | hedger | 60 s, unless `HEDGER=off` | users, board | orders to the paper venue |
//!
//! What is sent to Solana itself costs the keeper a fee even when it
//! fails, so that sender has the RPC simulate first ([`senders`]) and each
//! action waits longer between tries (`keeper::Backoff`). The rollup's
//! sender does neither: fees there are zero.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{anyhow, Context, Result};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use buffer::state::*;
use feed_kit::{
    budget::{Budget, Poll},
    client::Client,
    now_s,
    plan::{Plan, PlanKind},
    reference::Reading,
    reporter::{Reporter, ReporterConfig, ReporterStatus},
    rpc::Rpc,
    solana::{b58, pubkey, sign_transaction, Instruction, Keypair, Pubkey},
    status,
    topup::IN_FLIGHT,
};
use rollup_kit::{magicblock::Nonce, reference::Caps};
use serde_json::{json, Value};

use crate::chain::{read, Program};
use crate::hedger::{self, AssetMark, Band, Ledger, PaperVenue, Venue};
use crate::keeper::{self, Action, Paid, UserState};
use crate::market::{self, Sourced};
use crate::quoter::{self, QuoteInputs};
use crate::risk::{self, Product, PRODUCTS};

/// Seconds between hedger passes.
const HEDGE_EVERY_S: u64 = 60;
/// `/healthz` answers 503 once no price post has landed for this long (or
/// twice `POST_WHEN_AGE_S`, if that is longer).
const MAX_SILENCE_S: u64 = 30;

fn var(name: &str) -> Result<String> {
    std::env::var(name).map_err(|_| anyhow!("{name} is not set"))
}

/// A whole number setting; `default` when it is unset or blank.
fn number(name: &str, value: Option<String>, default: u64) -> Result<u64> {
    match value {
        Some(text) if !text.trim().is_empty() => text
            .trim()
            .parse()
            .map_err(|_| anyhow!("{name} must be a whole number, not {text:?}")),
        _ => Ok(default),
    }
}

fn var_or(name: &str, default: u64) -> Result<u64> {
    number(name, std::env::var(name).ok(), default)
}

/// The key the service signs with as `role`: `<ROLE>_KEYPAIR_FILE`, a
/// `solana-keygen` file only its owner can read, or `<ROLE>_KEYPAIR_JSON`
/// for tests and local runs. `var` reads the environment.
fn role_key(role: &str, var: impl Fn(&str) -> Option<String>) -> Result<Keypair> {
    Keypair::for_role(role, var)?.ok_or_else(|| anyhow!("{role}_KEYPAIR_FILE is not set"))
}

/// What the operator set of `keeper::Limits`. `var` reads the environment.
fn limits_from(var: impl Fn(&str) -> Option<String>) -> Result<keeper::Limits> {
    let default = keeper::Limits::default();
    let lamports = |name: &str, default: u64| number(name, var(name), default);
    let seconds = |name: &str, default: i64| {
        i64::try_from(number(name, var(name), default as u64)?)
            .map_err(|_| anyhow!("{name} is too long"))
    };
    Ok(keeper::Limits {
        checkpoint_every: seconds("CHECKPOINT_EVERY_S", default.checkpoint_every)?,
        checkpoint_soonest: seconds("CHECKPOINT_SOONEST_S", default.checkpoint_soonest)?,
        payer_min: lamports("PAYER_MIN_LAMPORTS", default.payer_min)?,
        payer_top_up: lamports("PAYER_TOPUP_LAMPORTS", default.payer_top_up)?,
        keeper_reserve: lamports("KEEPER_RESERVE_LAMPORTS", default.keeper_reserve)?,
    })
}

/// `HEDGER`: whether the paper hedger runs. `paper` (and unset) or `off`.
fn hedging(value: Option<String>) -> Result<bool> {
    match value.as_deref().map(str::trim) {
        None | Some("" | "paper") => Ok(true),
        Some("off") => Ok(false),
        Some(other) => Err(anyhow!("HEDGER must be paper or off, not {other:?}")),
    }
}

/// The three ways to the chains: Solana for reading, Solana for sending
/// (`L1_SEND_URL`, falling back to the first), and the rollup. A failed
/// transaction on Solana still pays its fee, so both of its senders have
/// the RPC simulate first and refuse what would fail. The rollup's does
/// not: fees there are zero and the simulation is one more round trip.
fn senders(l1_url: &str, l1_send_url: &str, er_url: &str) -> Result<(Rpc, Rpc, Rpc)> {
    Ok((
        Rpc::new(l1_url)?.with_preflight(),
        Rpc::new(l1_send_url)?
            .with_fallback(l1_url)
            .with_preflight(),
        Rpc::new(er_url)?,
    ))
}

/// What the market loop knows about one asset.
#[derive(Clone, Debug, Default)]
struct AssetData {
    reference: Option<Sourced>,
    primary: Option<Sourced>,
    stream: Option<Sourced>,
    /// `(sigma, bps)` and when it was computed.
    vol: Option<(f64, u32)>,
    drift: f64,
}

/// One asset's reporter and what it says about itself.
type Posting = (&'static str, Arc<Mutex<ReporterStatus>>);

#[derive(Default)]
struct Shared {
    market: Mutex<HashMap<u8, AssetData>>,
    streaming: bool,
    /// The last lines each loop logged, newest last.
    log: Mutex<Vec<String>>,
    hedge: Mutex<Value>,
    /// Whether the hedger runs (`HEDGER`); `/status` has `hedge` only then.
    hedging: bool,
    /// The keeper's limits, from the environment.
    limits: keeper::Limits,
    /// When checkpoints run, as the keeper last read the chain.
    checkpoint: Mutex<Value>,
    /// Tries of each mainnet action, to space them.
    backoff: Mutex<keeper::Backoff>,
    /// When each repeating warning was last logged.
    warned: Mutex<HashMap<&'static str, u64>>,
    /// The pool's own edge (`QUOTE_EDGE_BPS`).
    edge_bps: u16,
    /// Per open series: the fair cap beside the quoted one, per tier.
    quotes: Mutex<Value>,
    /// The fee payer's rollup balance and its last top-up.
    payer: Mutex<Value>,
    /// When the last top-up was sent and the rollup balance then: in
    /// flight until the balance rises above it, or for `IN_FLIGHT`.
    payer_sent: Mutex<Option<(u64, u64)>>,
    /// The reporters posting into the board in use, one per asset.
    reporters: Mutex<Vec<Posting>>,
}

impl Shared {
    fn asset(&self, asset: u8) -> AssetData {
        self.market
            .lock()
            .expect("market lock")
            .get(&asset)
            .cloned()
            .unwrap_or_default()
    }

    fn note(&self, line: String) {
        eprintln!("{line}");
        let mut log = self.log.lock().expect("log lock");
        log.push(format!("{} {line}", now_s()));
        let extra = log.len().saturating_sub(100);
        log.drain(..extra);
    }

    /// `line`, unless `what` was logged in the last ten minutes: for a
    /// condition every pass finds again until a person acts.
    fn warn(&self, what: &'static str, line: String) {
        let now = now_s();
        let mut warned = self.warned.lock().expect("warned lock");
        if warned.get(what).is_none_or(|at| now >= at + 600) {
            warned.insert(what, now);
            drop(warned);
            self.note(line);
        }
    }
}

/// Everything the quoter, the keeper and the hedger read in one pass.
struct Chain {
    /// The program naming the board the checkpoint account keeps.
    program: Program,
    config: Config,
    checkpoint: Checkpoint,
    pool: Pool,
    table: Box<SeriesTable>,
    board: Option<Box<Board>>,
    /// As the rollup shows them.
    users: Vec<UserState>,
    /// As mainnet shows them: the committed user account and ticket.
    committed: Vec<UserState>,
    committed_checkpoint: Option<Checkpoint>,
}

/// Owners of every account opened: the receipts never leave mainnet, so
/// they are the list.
async fn owners(l1: &Rpc, program: &Program) -> Result<Vec<Pubkey>> {
    let filters = json!([
        { "dataSize": size_of::<Receipt>() },
        { "memcmp": { "offset": 0, "bytes": b58(b"BUFRCPT_") } },
    ]);
    let slice = json!({ "offset": core::mem::offset_of!(Receipt, owner), "length": 32 });
    let result = l1
        .call(
            "getProgramAccounts",
            json!([b58(&program.id), { "encoding": "base64", "filters": filters, "dataSlice": slice }]),
        )
        .await?;
    result
        .as_array()
        .ok_or_else(|| anyhow!("getProgramAccounts: no list"))?
        .iter()
        .map(|entry| {
            let data = entry["account"]["data"][0]
                .as_str()
                .ok_or_else(|| anyhow!("getProgramAccounts: no data"))?;
            B64.decode(data)?
                .try_into()
                .map_err(|_| anyhow!("getProgramAccounts: an owner is not 32 bytes"))
        })
        .collect()
}

async fn accounts(rpc: &Rpc, keys: &[Pubkey]) -> Result<Vec<Option<Vec<u8>>>> {
    let mut out = Vec::with_capacity(keys.len());
    for chunk in keys.chunks(100) {
        out.extend(rpc.multiple_accounts(chunk).await?);
    }
    Ok(out)
}

async fn load(program: &Program, l1: &Rpc, er: &Rpc, owners: &[Pubkey]) -> Result<Chain> {
    let need = |data: Option<Vec<u8>>, what: &str| data.ok_or_else(|| anyhow!("{what} is missing"));
    let config: Config = read(&need(l1.account(&program.config).await?, "the config")?)?;
    let mut singles = er
        .multiple_accounts(&[program.checkpoint, program.pool, program.series])
        .await?
        .into_iter();
    let mut next = |what: &str| need(singles.next().flatten(), what);
    let checkpoint: Checkpoint = read(&next("the checkpoint account")?)?;
    let pool: Pool = read(&next("the pool")?)?;
    let table: Box<SeriesTable> = Box::new(read(&next("the series table")?)?);
    // The board is ephemeral: it may not exist yet, or not any more. The
    // checkpoint account names it.
    let program = program.with_board(&checkpoint.board_nonce);
    let board = match checkpoint.board_nonce {
        [0, 0, 0, 0, 0, 0, 0, 0] => None,
        _ => er
            .account(&program.board)
            .await?
            .and_then(|data| read::<Board>(&data).ok().map(Box::new)),
    };

    let addresses: Vec<_> = owners.iter().map(|owner| program.user(owner)).collect();
    let rollup_keys: Vec<Pubkey> = addresses.iter().flat_map(|a| [a.user, a.ticket]).collect();
    let mut mainnet_keys: Vec<Pubkey> = addresses
        .iter()
        .flat_map(|a| [a.receipt, a.user, a.ticket, a.token])
        .collect();
    mainnet_keys.push(program.checkpoint);
    let rollup = accounts(er, &rollup_keys).await?;
    let mut mainnet = accounts(l1, &mainnet_keys).await?;
    let committed_checkpoint = mainnet
        .pop()
        .flatten()
        .and_then(|data| read::<Checkpoint>(&data).ok());

    let (mut users, mut committed) = (vec![], vec![]);
    for (index, _) in owners.iter().enumerate() {
        let get = |list: &[Option<Vec<u8>>], at: usize| list.get(at).cloned().flatten();
        let Some(receipt) = get(&mainnet, index * 4).and_then(|d| read::<Receipt>(&d).ok()) else {
            continue;
        };
        let l1_user = get(&mainnet, index * 4 + 1).and_then(|d| read::<User>(&d).ok());
        let l1_ticket = get(&mainnet, index * 4 + 2).and_then(|d| read::<Ticket>(&d).ok());
        let receivable = keeper::receivable(get(&mainnet, index * 4 + 3).as_deref());
        let er_user = get(&rollup, index * 2).and_then(|d| read::<User>(&d).ok());
        let er_ticket = get(&rollup, index * 2 + 1).and_then(|d| read::<Ticket>(&d).ok());
        if let (Some(user), Some(ticket)) = (er_user, er_ticket) {
            users.push(UserState {
                user,
                receipt,
                ticket,
                committed: l1_user,
                receivable,
            });
        }
        if let (Some(user), Some(ticket)) = (l1_user, l1_ticket) {
            committed.push(UserState {
                user,
                receipt,
                ticket,
                committed: Some(user),
                receivable,
            });
        }
    }
    Ok(Chain {
        program,
        config,
        checkpoint,
        pool,
        table,
        board,
        users,
        committed,
        committed_checkpoint,
    })
}

/// A creator's nonce: 8 random bytes, never all zeros (what the program
/// keeps for "not made yet").
fn new_nonce() -> Result<Nonce> {
    use std::io::Read;
    let mut nonce = [0; 8];
    while nonce == [0; 8] {
        std::fs::File::open("/dev/urandom")?.read_exact(&mut nonce)?;
    }
    Ok(nonce)
}

async fn send(rpc: &Rpc, key: &Keypair, instruction: Instruction) -> Result<String> {
    let blockhash = rpc.latest_blockhash().await?;
    let (wire, _) = sign_transaction(key, &[instruction], &blockhash)?;
    rpc.send_transaction(&wire).await
}

fn asset_mark(board: &Board, asset: u8) -> AssetMark {
    let entry = &board.assets[asset as usize];
    AssetMark {
        price: entry.slot.value.max(0) as u64,
        vol_bps: entry.vol_bps,
        fwd_bps: entry.fwd_bps,
    }
}

/// The pool's net asset value in atoms, with the board's mark held inside
/// its bounds as the program holds it.
fn nav(pool: &Pool, board: &Board) -> u64 {
    let most = pool.locked.saturating_add(pool.escrow);
    let liability = board
        .liability_mark
        .clamp(pool.min_liability, most.max(pool.min_liability));
    (i128::from(pool.cash) + i128::from(most) - i128::from(liability)).max(0) as u64
}

fn quote_inputs(shared: &Shared, chain: &Chain, product: &Product) -> Option<QuoteInputs> {
    let data = shared.asset(product.asset);
    Some(QuoteInputs {
        sigma: data.vol?.0,
        drift: data.drift,
        protocol_fee_bps: chain.config.protocol_fee_bps,
        edge_bps: shared.edge_bps,
        utilisation: quoter::utilisation(&chain.pool),
    })
}

// ---- market

fn token_for(symbol: &str) -> Option<String> {
    std::env::var(format!("ONCHAIN_TOKEN_{symbol}"))
        .ok()
        .filter(|v| !v.trim().is_empty())
}

impl AssetData {
    fn reading(&self, streaming: bool, check_token: bool, now: u64) -> Reading {
        let rest = market::reading(self.primary, self.reference, check_token);
        if !streaming || rest.degraded {
            return rest;
        }
        // Never let a healthy REST poll disguise a stalled stream. The REST
        // timestamp still bounds freshness independently in the reporter.
        let Some(tick) = self
            .stream
            .filter(|s| now.checked_sub(s.as_of).is_some_and(|age| age <= 30))
        else {
            return Reading {
                degraded: true,
                reasons: vec!["no fresh stream price".into()],
                ..Reading::default()
            };
        };
        let mut price = market::reading(Some(tick), self.reference, true);
        if check_token {
            let token = market::reading(Some(tick), self.primary, true);
            if token.degraded {
                return token;
            }
            price.confidence = price.confidence.max(token.confidence);
            price.as_of = price.as_of.min(token.as_of);
        }
        price
    }
}

async fn stream_loop(shared: Arc<Shared>, client: Arc<Client>) {
    let ids = PRODUCTS.map(|p| p.coingecko_id);
    let mut delay = 1;
    loop {
        let result = client
            .stream_prices(&ids, |id, price, as_of| {
                let Some(product) = PRODUCTS.iter().find(|p| p.coingecko_id == id) else {
                    return;
                };
                let mut market = shared.market.lock().expect("market lock");
                let data = market.entry(product.asset).or_default();
                if data.stream.is_none_or(|prev| as_of > prev.as_of) {
                    data.stream = Some(Sourced { price, as_of });
                    delay = 1;
                }
            })
            .await;
        if let Err(error) = result {
            shared.note(format!("market: stream: {error}"));
        }
        tokio::time::sleep(Duration::from_secs(delay)).await;
        delay = (delay * 2).min(60);
    }
}

async fn market_loop(
    shared: Arc<Shared>,
    client: Arc<Client>,
    price_every: Duration,
    use_funding: bool,
) {
    let ids: Vec<&str> = PRODUCTS.iter().map(|p| p.coingecko_id).collect();
    // On-chain token addresses to cross-check against, when configured.
    let tokens: Vec<(u8, String)> = PRODUCTS
        .iter()
        .filter_map(|p| Some((p.asset, token_for(p.symbol)?)))
        .collect();
    let mut last_slow = 0u64;
    loop {
        match client.simple_price(&ids, "usd").await {
            Ok(prices) => {
                let mut market = shared.market.lock().expect("market lock");
                for product in &PRODUCTS {
                    market.entry(product.asset).or_default().reference =
                        prices.get(product.coingecko_id).map(|p| Sourced {
                            price: p.price,
                            as_of: p.last_updated_at.unwrap_or(0),
                        });
                }
            }
            Err(error) => shared.note(format!("market: simple/price: {error:#}")),
        }
        if !tokens.is_empty() {
            let addresses: Vec<&str> = tokens.iter().map(|(_, a)| a.as_str()).collect();
            match client.onchain_tokens_multi("solana", &addresses).await {
                Ok(found) => {
                    let now = now_s();
                    let mut market = shared.market.lock().expect("market lock");
                    for (asset, address) in &tokens {
                        market.entry(*asset).or_default().primary = found
                            .iter()
                            .find(|token| &token.address == address)
                            .and_then(|token| token.price_usd)
                            .map(|price| Sourced { price, as_of: now });
                    }
                }
                Err(error) => shared.note(format!("market: on-chain prices: {error:#}")),
            }
        }
        if now_s().saturating_sub(last_slow) >= 3_600 {
            last_slow = now_s();
            for product in &PRODUCTS {
                let path = format!("coins/{}/market_chart", product.coingecko_id);
                // 30 days: CoinGecko answers hourly closes.
                let chart = client
                    .market_chart(product.coingecko_id, "usd", "30", &[])
                    .await;
                match chart {
                    Ok(chart) => {
                        let vol = market::vol_bps(&chart.bars().1);
                        if vol.is_none() {
                            shared.note(format!(
                                "market: {}: no volatility from the chart",
                                product.symbol
                            ));
                        }
                        shared
                            .market
                            .lock()
                            .expect("market lock")
                            .entry(product.asset)
                            .or_default()
                            .vol = vol;
                    }
                    Err(error) => shared.note(format!("market: {path}: {error:#}")),
                }
            }
            if use_funding {
                // The first 250 rows hold the large perpetuals of both assets.
                match client.derivatives(250, 1).await {
                    Ok(tickers) => {
                        let mut market = shared.market.lock().expect("market lock");
                        for product in &PRODUCTS {
                            market.entry(product.asset).or_default().drift =
                                market::drift_from_tickers(&tickers, product.symbol);
                        }
                    }
                    Err(error) => shared.note(format!("market: derivatives: {error:#}")),
                }
            }
        }
        tokio::time::sleep(price_every).await;
    }
}

// ---- quoter

async fn quoter_pass(
    shared: &Shared,
    program: &Program,
    l1: &Rpc,
    er: &Rpc,
    key: &Keypair,
    owners: &[Pubkey],
    post_mark: bool,
) -> Result<()> {
    let chain = load(program, l1, er, owners).await?;
    let Some(board) = chain.board.as_deref() else {
        return Ok(());
    };
    let program = &chain.program;
    let now = now_s() as i64;
    let reporter = key.pubkey();

    let mut quotes = vec![];
    let mut shown = vec![];
    for (slot, series) in chain.table.series.iter().enumerate() {
        if series.state != SERIES_OPEN {
            continue;
        }
        let priced = risk::product(series.asset)
            .and_then(|product| Some((product, quote_inputs(shared, &chain, product)?)));
        let left = series.expiry - now;
        let caps = priced.map_or([0; 3], |(product, inputs)| {
            quoter::caps(product, &inputs, left, series.max_cap_bps)
        });
        let fair = priced.map_or([0; 3], |(product, inputs)| {
            quoter::fair_caps(product, &inputs, left, series.max_cap_bps)
        });
        quotes.push((slot as u8, caps));
        shown.push(json!({
            "slot": slot,
            "seriesId": series.id,
            "asset": risk::product(series.asset).map(|p| p.symbol),
            "expiry": series.expiry,
            "tiers": (0..3).map(|tier| json!({
                "bufferBps": BUFFER_TIERS[tier],
                "fairCapBps": fair[tier],
                "quotedCapBps": caps[tier],
            })).collect::<Vec<_>>(),
        }));
    }
    *shared.quotes.lock().expect("quotes lock") = json!(shown);
    for batch in quotes.chunks(buffer::board::MAX_QUOTES_PER_POST) {
        send(er, key, program.post_quotes(&reporter, batch))
            .await
            .context("PostQuotes")?;
    }

    let mut marks = vec![];
    for state in &chain.users {
        for (index, position) in state.user.positions.iter().enumerate() {
            if position.state == POSITION_EMPTY {
                continue;
            }
            let series = &chain.table.series[position.slot as usize];
            let mark = asset_mark(board, series.asset);
            marks.push(quoter::position_mark(position, &mark, now));
            let fresh = board.assets[series.asset as usize]
                .slot
                .is_fresh(now, MAX_PRICE_AGE);
            if let Some(value) =
                quoter::exit_fill(position, &mark, now, chain.config.exit_spread_bps)
                    .filter(|_| fresh)
            {
                let ix = program.fill_exit(&reporter, &state.user.owner, index as u8, value);
                match send(er, key, ix).await {
                    Ok(_) => shared.note(format!(
                        "quoter: filled an exit of {} at {value}",
                        b58(&state.user.owner)
                    )),
                    Err(error) => shared.note(format!("quoter: FillExit: {error:#}")),
                }
            }
        }
    }
    if post_mark {
        let mark = quoter::pool_mark(&chain.pool, marks);
        send(er, key, program.post_pool_mark(&reporter, mark))
            .await
            .context("PostPoolMark")?;
    }
    Ok(())
}

// ---- keeper

/// Lamports `key` holds on `rpc`.
async fn balance(rpc: &Rpc, key: &Pubkey) -> Result<u64> {
    let result = rpc
        .call(
            "getBalance",
            json!([b58(key), { "commitment": "confirmed" }]),
        )
        .await?;
    result["value"]
        .as_u64()
        .ok_or_else(|| anyhow!("getBalance: no value"))
}

/// Keeps the checkpoint account, which pays every commit in the rollup,
/// above its floor with a delegated lamports transfer from the keeper, and
/// answers its rollup balance. The floor is what the next checkpoint costs
/// on top of `PAYER_MIN_LAMPORTS`: under it no checkpoint is begun
/// (`keeper::payer_short`), which `/status` shows as `feePayer.paused`.
async fn payer_pass(
    shared: &Shared,
    program: &Program,
    l1: &Rpc,
    er: &Rpc,
    key: &Keypair,
) -> Result<u64> {
    let limits = shared.limits;
    let held = balance(er, &program.checkpoint)
        .await
        .context("the fee payer's rollup balance")?;
    let dirty = er
        .account(&program.checkpoint)
        .await
        .context("the checkpoint account")?
        .and_then(|data| read::<Checkpoint>(&data).ok())
        .map_or(0, |checkpoint| checkpoint.dirty_users);
    let floor = keeper::payer_short(0, dirty, limits.payer_min);
    let short = floor.saturating_sub(held);
    let mut status = json!({
        "account": b58(&program.checkpoint),
        "rollupLamports": held,
        "minLamports": limits.payer_min,
        "topUpLamports": limits.payer_top_up,
        "keeperReserveLamports": limits.keeper_reserve,
        "paused": short != 0,
        "shortLamports": short,
        "checkedAt": now_s(),
    });
    if short != 0 {
        shared.warn(
            "paused",
            format!("keeper: the fee payer holds {held} lamports, {short} short of a checkpoint of {dirty} accounts: none is begun until it is topped up"),
        );
    }
    if let Err(error) = top_up_pass(shared, program, l1, key, (held, floor), &mut status).await {
        let line = format!("keeper: fee payer: {error:#}");
        shared.note(line.clone());
        status["warning"] = json!(line);
    }
    let mut stored = shared.payer.lock().expect("payer lock");
    if status.get("lastTopUp").is_none() {
        if let Some(last) = stored.get("lastTopUp") {
            status["lastTopUp"] = last.clone();
        }
    }
    *stored = status;
    Ok(held)
}

/// The top-up of a fee payer holding `held` lamports in the rollup, if it
/// is under `floor` and the keeper can pay for it.
async fn top_up_pass(
    shared: &Shared,
    program: &Program,
    l1: &Rpc,
    key: &Keypair,
    (held, floor): (u64, u64),
    status: &mut Value,
) -> Result<()> {
    let limits = shared.limits;
    let keeper = if held < floor {
        balance(l1, &key.pubkey())
            .await
            .context("the keeper's balance")?
    } else {
        0
    };
    // A top-up the rollup does not show yet may still be landing: another
    // now would pay twice (feed-kit's TopUp waits the same way).
    let landing = shared
        .payer_sent
        .lock()
        .expect("payer lock")
        .is_some_and(|(at, before)| held <= before && now_s() < at + IN_FLIGHT.as_secs());
    let now = now_s() as i64;
    let waiting =
        !shared
            .backoff
            .lock()
            .expect("backoff lock")
            .ready(Paid::TopUp, &program.checkpoint, now);
    match keeper::top_up(
        held,
        keeper,
        floor,
        limits.payer_top_up,
        limits.keeper_reserve,
    ) {
        keeper::TopUp::Enough => {
            *shared.payer_sent.lock().expect("payer lock") = None;
            shared
                .backoff
                .lock()
                .expect("backoff lock")
                .keep(Paid::TopUp, &[]);
        }
        keeper::TopUp::Send(_) if landing => {}
        keeper::TopUp::Send(_) if waiting => {
            // The last try failed or never showed: what was said of it
            // stands until the next one goes.
            let last = shared.payer.lock().expect("payer lock")["warning"].clone();
            if !last.is_null() {
                status["warning"] = last;
            }
        }
        keeper::TopUp::Send(lamports) => {
            // Sent or refused, it is a try: the next waits longer.
            let wait = shared.backoff.lock().expect("backoff lock").tried(
                Paid::TopUp,
                &program.checkpoint,
                now,
            );
            // The salt names a one-shot transfer account: never reuse one.
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |d| d.as_nanos());
            let mut salt = [0u8; 32];
            salt[..16].copy_from_slice(&nanos.to_le_bytes());
            salt[16..24].copy_from_slice(&held.to_le_bytes());
            let ix = feed_kit::topup::delegated_lamports_transfer(
                &key.pubkey(),
                &program.checkpoint,
                lamports,
                &salt,
            )?;
            let signature = send(l1, key, ix)
                .await
                .with_context(|| format!("the top-up (next try in {wait} s)"))?;
            *shared.payer_sent.lock().expect("payer lock") = Some((now_s(), held));
            shared.note(format!(
                "keeper: topped up the fee payer by {lamports} lamports ({held} held) {signature}"
            ));
            status["lastTopUp"] =
                json!({ "lamports": lamports, "signature": signature, "at": now_s() });
        }
        keeper::TopUp::KeeperShort { needs, has } => {
            let line = format!("keeper: the fee payer holds {held} lamports and the keeper only {has} of the {needs} a top-up needs: fund the keeper");
            shared.warn("keeper short", line.clone());
            status["warning"] = json!(line);
        }
    }
    Ok(())
}

/// Samples every series inside its fixing window and answers the seconds
/// to sleep before the next look (`keeper::sample_wake`). It reads the
/// rollup only: the series table, the checkpoint account and its board.
async fn sampler_pass(shared: &Shared, program: &Program, er: &Rpc, key: &Keypair) -> Result<i64> {
    let need = |data: Option<Vec<u8>>, what: &str| data.ok_or_else(|| anyhow!("{what} is missing"));
    let mut singles = er
        .multiple_accounts(&[program.checkpoint, program.series])
        .await?
        .into_iter();
    let mut next = |what: &str| need(singles.next().flatten(), what);
    let checkpoint: Checkpoint = read(&next("the checkpoint account")?)?;
    let table: Box<SeriesTable> = Box::new(read(&next("the series table")?)?);
    let program = program.with_board(&checkpoint.board_nonce);
    let board = match checkpoint.board_nonce {
        [0, 0, 0, 0, 0, 0, 0, 0] => None,
        _ => er
            .account(&program.board)
            .await?
            .and_then(|data| read::<Board>(&data).ok().map(Box::new)),
    };
    let now = now_s() as i64;
    let Some(board) = board.as_deref() else {
        return Ok(keeper::sample_wake(now, &table, None));
    };
    for action in keeper::samples(now, &table, board) {
        let Action::Sample { slot } = action else {
            continue;
        };
        // Sent, not confirmed: the next look reads what landed.
        if let Err(error) = send(er, key, program.sample(slot)).await {
            shared.note(format!("sampler: {action:?}: {error:#}"));
        }
    }
    Ok(keeper::sample_wake(now, &table, Some(board)))
}

async fn keeper_pass(
    shared: &Shared,
    program: &Program,
    l1: &Rpc,
    er: &Rpc,
    key: &Keypair,
    owners: &[Pubkey],
    // The fee payer's rollup balance; `None` when it could not be read.
    payer: Option<u64>,
) -> Result<()> {
    let chain = load(program, l1, er, owners).await?;
    let program = &chain.program;
    let now = now_s() as i64;
    let keeper = key.pubkey();
    let limits = shared.limits;
    let plan = keeper::schedule(&chain.checkpoint, &chain.users, &limits);
    *shared.checkpoint.lock().expect("checkpoint lock") = json!({
        "finishedAt": plan.finished_at,
        "everyS": limits.checkpoint_every,
        "soonestS": limits.checkpoint_soonest,
        "nextRoutineAt": plan.next_routine_at,
        "nextEarliestAt": plan.next_earliest_at,
        "waiting": plan.waiting,
    });
    let Some(board) = chain.board.as_deref() else {
        // At a fresh nonce: one someone funded is refused (AddressTaken)
        // and the next pass tries another. The program leaves a board the
        // checkpoint account names alone while it exists.
        let nonce = new_nonce()?;
        let ix = program.init_board(&keeper, &nonce, &chain.checkpoint.board_nonce);
        let signature = send(er, key, ix).await.context("InitBoard")?;
        shared.note(format!("keeper: InitBoard {signature}"));
        return Ok(());
    };
    let mut actions = keeper::listings(
        now,
        &chain.config,
        &chain.table,
        &PRODUCTS,
        nav(&chain.pool, board),
        |product, left, max_cap| {
            quote_inputs(shared, &chain, product).map_or([0; 3], |inputs| {
                quoter::caps(product, &inputs, left, max_cap)
            })
        },
    );
    // The samples are the sampler's: its loop wakes when one is due.
    actions.extend(keeper::finalizations(now, &chain.table, board));
    actions.extend(keeper::settlements(&chain.table, board, &chain.users));
    // A balance that could not be read covers nothing: no checkpoint begins.
    actions.extend(keeper::checkpoint(
        now,
        &chain.checkpoint,
        &chain.users,
        &limits,
        payer.unwrap_or(0),
    ));
    if let Some(committed) = &chain.committed_checkpoint {
        let owed: Vec<Pubkey> = keeper::payouts(&chain.config, committed, &chain.committed)
            .iter()
            .filter_map(|action| match action {
                Action::Pay { owner } => Some(*owner),
                _ => None,
            })
            .collect();
        // A payout no longer owed went through; one still owed is tried
        // again only when its wait is over.
        let mut backoff = shared.backoff.lock().expect("backoff lock");
        backoff.keep(Paid::Pay, &owed);
        actions.extend(
            owed.into_iter()
                .filter(|owner| backoff.ready(Paid::Pay, owner, now))
                .map(|owner| Action::Pay { owner }),
        );
    }
    for action in actions {
        // On mainnet a try costs a fee whether it lands or fails: count it
        // before it is sent, so that the next one waits.
        let wait = match &action {
            Action::Pay { owner } => Some(shared.backoff.lock().expect("backoff lock").tried(
                Paid::Pay,
                owner,
                now,
            )),
            _ => None,
        };
        let (rpc, ix) = match &action {
            Action::List {
                slot,
                asset,
                expiry,
                buy_until,
                max_cap_bps,
                max_notional,
            } => (
                er,
                program.list_series(
                    &keeper,
                    *slot,
                    *asset,
                    *expiry,
                    *buy_until,
                    *max_cap_bps,
                    *max_notional,
                ),
            ),
            Action::Sample { slot } => (er, program.sample(*slot)),
            Action::Finalize { slot } => (er, program.finalize(*slot)),
            Action::Settle { owner, index } => (er, program.settle_position(owner, *index)),
            Action::BeginCheckpoint => (er, program.begin_checkpoint(&keeper)),
            Action::CheckpointUser { owner } => (er, program.checkpoint_user(owner)),
            Action::FinishCheckpoint => (er, program.finish_checkpoint(&keeper)),
            Action::Pay { owner } => (l1, program.pay_withdrawal(owner)),
        };
        match send(rpc, key, ix).await {
            Ok(signature) => {
                // Sent, not confirmed: the next pass reads what landed.
                if !matches!(action, Action::Sample { .. }) {
                    shared.note(format!("keeper: {action:?} {signature}"));
                }
            }
            Err(error) => {
                let Some(wait) = wait else {
                    shared.note(format!("keeper: {action:?}: {error:#}"));
                    // A checkpoint is a sequence: stop at the first step
                    // that could not be sent and plan again.
                    break;
                };
                // A payout is on its own: the others still go.
                shared.note(format!(
                    "keeper: {action:?}: {error:#} (next try in {wait} s)"
                ));
            }
        }
    }
    Ok(())
}

// ---- hedger

async fn hedger_pass(
    shared: &Shared,
    program: &Program,
    l1: &Rpc,
    er: &Rpc,
    owners: &[Pubkey],
    venue: &mut PaperVenue,
    ledger: &Ledger,
) -> Result<()> {
    let chain = load(program, l1, er, owners).await?;
    let Some(board) = chain.board.as_deref() else {
        return Ok(());
    };
    let now = now_s() as i64;
    let mut marks = vec![0.0; MAX_ASSETS];
    let mut book = vec![];
    for product in &PRODUCTS {
        let mark = asset_mark(board, product.asset);
        let price = mark.price as f64 / 1e6;
        marks[product.asset as usize] = price;
        let fresh = board.assets[product.asset as usize]
            .slot
            .is_fresh(now, MAX_PRICE_AGE);
        let positions = chain
            .users
            .iter()
            .flat_map(|state| state.user.positions.iter())
            .filter(|position| {
                position.state != POSITION_EMPTY
                    && chain.table.series[position.slot as usize].asset == product.asset
            });
        let target = hedger::target_units(positions, &mark, now);
        // A perp pays funding on what is held; the market loop's drift is
        // the estimate of it (zero unless QUOTE_USE_FUNDING=1).
        venue.accrue_funding(
            product.asset,
            shared.asset(product.asset).drift,
            price,
            HEDGE_EVERY_S as f64,
        );
        // Without a fresh price the hedge stays where it is.
        let fill = if fresh {
            hedger::rebalance(venue, &Band::DEFAULT, product.asset, target, price)?
        } else {
            None
        };
        if let Some(fill) = fill {
            shared.note(format!(
                "hedger: {} {:+.4} at {:.4} (paper)",
                product.symbol, fill.units, fill.price
            ));
        }
        book.push(json!({ "asset": product.symbol, "target": target, "held": venue.position(product.asset), "priceFresh": fresh }));
    }
    let equity = venue.equity(&marks);
    *shared.hedge.lock().expect("hedge lock") = json!({
        "venue": "paper",
        "book": book,
        "equityUsd": equity,
        "trades": venue.trades,
        "tradedUsd": venue.traded_usd,
        "fundingPaidUsd": venue.funding_paid_usd,
        // What a live venue would donate to the pool now. Paper profit is
        // not money: nothing is sent.
        "owedToPoolAtoms": ledger.owed(equity),
        "donatedAtoms": ledger.donated,
    });
    Ok(())
}

/// The body of `/status`. `hedge` is there only while the hedger runs.
fn status_body(shared: &Shared, coingecko: Value) -> Value {
    let market: Vec<Value> = PRODUCTS
        .iter()
        .map(|product| {
            let data = shared.asset(product.asset);
            let offered = [0, 1, 2].map(|tier| product.offered(tier));
            json!({
                "asset": product.symbol,
                "offered": offered,
                "price": data.reference.map(|s| s.price),
                "priceAsOf": data.reference.map(|s| s.as_of),
                "streamPrice": data.stream.map(|s| s.price),
                "streamAsOf": data.stream.map(|s| s.as_of),
                "onchainPrice": data.primary.map(|s| s.price),
                "volBps": data.vol.map(|(_, bps)| bps),
                "fwdBps": market::fwd_bps(data.drift),
            })
        })
        .collect();
    let reporters: Vec<Value> = shared
        .reporters
        .lock()
        .expect("reporters lock")
        .iter()
        .map(|(symbol, status)| json!({ "asset": symbol, "status": *status.lock().expect("status lock") }))
        .collect();
    let mut body = json!({
        "service": "bufferd",
        "attribution": "Data by CoinGecko API (https://www.coingecko.com/en/api)",
        "coingecko": coingecko,
        "streaming": shared.streaming,
        "edgeBps": shared.edge_bps,
        "market": market,
        "quotes": *shared.quotes.lock().expect("quotes lock"),
        "feePayer": *shared.payer.lock().expect("payer lock"),
        "checkpoint": *shared.checkpoint.lock().expect("checkpoint lock"),
        "reporters": reporters,
        "log": *shared.log.lock().expect("log lock"),
    });
    if shared.hedging {
        body["hedge"] = shared.hedge.lock().expect("hedge lock").clone();
    }
    body
}

/// Starts the reporters against the board the checkpoint account names,
/// once there is one, and again at the new address when it moves (a rollup
/// restart dropped it and the keeper made another at a fresh nonce).
async fn reporters_loop(
    shared: Arc<Shared>,
    program: Program,
    er: Rpc,
    reporter_key: Keypair,
    configs: Vec<(Product, ReporterConfig)>,
) {
    let mut running: Option<(Pubkey, Vec<tokio::task::JoinHandle<()>>)> = None;
    loop {
        let named = er.account(&program.checkpoint).await.map(|data| {
            data.and_then(|data| read::<Checkpoint>(&data).ok())
                .map(|checkpoint| checkpoint.board_nonce)
                .filter(|nonce| *nonce != [0; 8])
        });
        match named {
            Ok(Some(nonce))
                if running
                    .as_ref()
                    .is_none_or(|(board, _)| *board != program.board_at(&nonce)) =>
            {
                for task in running.take().map(|(_, tasks)| tasks).unwrap_or_default() {
                    task.abort();
                }
                let program = program.with_board(&nonce);
                match start_reporters(&shared, program, er.url(), &reporter_key, &configs) {
                    Ok(tasks) => {
                        shared.note(format!(
                            "reporters: posting into the board {}",
                            b58(&program.board)
                        ));
                        running = Some((program.board, tasks));
                    }
                    Err(error) => shared.note(format!("reporters: {error:#}")),
                }
            }
            Ok(_) => {}
            Err(error) => shared.note(format!("reporters: the checkpoint account: {error:#}")),
        }
        tokio::time::sleep(Duration::from_secs(5)).await;
    }
}

fn start_reporters(
    shared: &Arc<Shared>,
    program: Program,
    er_url: &str,
    reporter_key: &Keypair,
    configs: &[(Product, ReporterConfig)],
) -> Result<Vec<tokio::task::JoinHandle<()>>> {
    let mut statuses = vec![];
    let mut tasks = vec![];
    for (product, config) in configs.iter().cloned() {
        let offset =
            core::mem::offset_of!(Board, assets) + product.asset as usize * size_of::<AssetPrice>();
        let reporter = Arc::new(Reporter::new(
            er_url,
            er_url,
            reporter_key.clone(),
            program.board,
            offset,
            config,
        )?);
        statuses.push((product.symbol, reporter.status()));
        let key = reporter_key.pubkey();
        let expect_primary = token_for(product.symbol).is_some();
        let (for_reading, for_post) = (shared.clone(), shared.clone());
        tasks.push(tokio::spawn(reporter.run(
            move || {
                let data = for_reading.asset(product.asset);
                let reading = data.reading(for_reading.streaming, expect_primary, now_s());
                async move { Ok::<Reading, anyhow::Error>(reading) }
            },
            move |post| {
                let data = for_post.asset(product.asset);
                let vol_bps = data.vol.map_or(0, |(_, bps)| bps);
                program.post_price(
                    &key,
                    product.asset,
                    post.value,
                    post.confidence,
                    post.publish_time,
                    vol_bps,
                    market::fwd_bps(data.drift),
                )
            },
        )));
    }
    *shared.reporters.lock().expect("reporters lock") = statuses;
    Ok(tasks)
}

// The board is an ordinary account in single-ledger tests. Never send
// CoinGecko data there, even in a transaction that the program would reject.
async fn check_feed_destination(program: &Program, l1: &Rpc, er: &Rpc) -> Result<()> {
    anyhow::ensure!(
        l1.url().trim_end_matches('/') != er.url().trim_end_matches('/'),
        "ER_RPC_URL must be separate from L1_RPC_URL"
    );
    let data = l1
        .account(&program.config)
        .await?
        .context("missing Buffer config")?;
    let config: Config = read(&data)?;
    anyhow::ensure!(
        config.rollup() && config.validator == program.validator,
        "MAGICBLOCK_VALIDATOR must match Buffer's nonzero on-chain validator"
    );
    er.require_rollup(&program.validator).await
}

pub async fn run() -> Result<()> {
    let plan = Plan::from_env()?;
    let kind = plan.kind;
    let streaming = var_or("CG_STREAM", 0)?;
    anyhow::ensure!(streaming <= 1, "CG_STREAM must be 0 or 1");
    let streaming = streaming == 1;
    anyhow::ensure!(
        !streaming || kind == PlanKind::Pro,
        "CG_STREAM needs COINGECKO_PLAN=pro"
    );
    let budget = Arc::new(Budget::from_env(kind)?);
    let price_every = Duration::from_secs(var_or(
        "PRICE_POLL_S",
        if streaming {
            30
        } else if kind == PlanKind::Pro {
            10
        } else {
            plan.default_poll_seconds()
        },
    )?);
    let use_funding = std::env::var("QUOTE_USE_FUNDING").is_ok_and(|v| v == "1");
    let edge_bps = u16::try_from(var_or(
        "QUOTE_EDGE_BPS",
        u64::from(pricing::cap::DEFAULT_EDGE_BPS),
    )?)
    .context("QUOTE_EDGE_BPS is in bps")?;
    let env = |name: &str| std::env::var(name).ok();
    let limits = limits_from(env)?;
    let hedging = hedging(env("HEDGER"))?;
    let reporter_key = role_key("REPORTER", env)?;
    let keeper_key = role_key("KEEPER", env)?;
    let cross_checked = PRODUCTS.iter().any(|p| token_for(p.symbol).is_some());
    let mut polls = vec![
        Poll::new("simple/price", price_every, 1),
        Poll::new(
            "market_chart",
            Duration::from_secs(3_600),
            PRODUCTS.len() as u32,
        ),
    ];
    if streaming {
        // Two quotes and a heartbeat per ten seconds, 0.1 credits each.
        // Actual frames share the REST budget even if the rate increases.
        polls.push(Poll::new(
            "CGSimplePrice",
            Duration::from_secs(100),
            PRODUCTS.len() as u32 + 1,
        ));
    }
    if cross_checked {
        polls.push(Poll::new("onchain tokens", price_every, 1));
    }
    if use_funding {
        polls.push(Poll::new("derivatives", Duration::from_secs(3_600), 1));
    }
    // Refuses to start a polling plan the key's quota cannot carry.
    budget.plan(&polls)?;
    let client = Arc::new(Client::new(plan, budget.clone())?);

    let program = Program::new(
        pubkey(&var("BUFFER_PROGRAM_ID")?)?,
        pubkey(&var("BUFFER_MINT")?)?,
        pubkey(&var("MAGICBLOCK_VALIDATOR")?)?,
    );
    let (l1_url, er_url) = (var("L1_RPC_URL")?, var("ER_RPC_URL")?);
    let l1_send = std::env::var("L1_SEND_URL")
        .ok()
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| l1_url.clone());
    let (l1, l1_sender, er) = senders(&l1_url, &l1_send, &er_url)?;
    check_feed_destination(&program, &l1, &er).await?;
    let shared = Arc::new(Shared {
        streaming,
        edge_bps,
        hedging,
        limits,
        ..Shared::default()
    });

    if streaming {
        tokio::spawn(stream_loop(shared.clone(), client.clone()));
    }
    tokio::spawn(market_loop(
        shared.clone(),
        client,
        price_every,
        use_funding,
    ));

    // One feed-kit reporter per asset, posting into the board the
    // checkpoint account names: it posts every few seconds while the source
    // is fresh and stops, saying why, when it is not.
    let mut configs = vec![];
    let mut max_silence_s = MAX_SILENCE_S;
    for product in PRODUCTS {
        let config = ReporterConfig {
            post_when_age_s: var_or("POST_WHEN_AGE_S", if streaming { 1 } else { 4 })?,
            // REST prices are seconds to a minute old when they arrive.
            source_max_age_s: var_or("SOURCE_MAX_AGE_S", 120)?,
            ..ReporterConfig::from_env(1e6, Caps::DEFAULT)?
        };
        // At least twice the longest a reporter waits between posts.
        max_silence_s = max_silence_s.max(2 * config.post_when_age_s);
        configs.push((product, config));
    }
    tokio::spawn(reporters_loop(
        shared.clone(),
        program,
        er.clone(),
        reporter_key.clone(),
        configs,
    ));

    let quoter = {
        let (shared, key) = (shared.clone(), reporter_key);
        let (l1, er) = (l1.clone(), er.clone());
        async move {
            let mut pass = 0u64;
            loop {
                let found = owners(&l1, &program).await.unwrap_or_default();
                // The pool mark every sixth pass: 30 s, a quarter of its life.
                if let Err(error) = quoter_pass(
                    &shared,
                    &program,
                    &l1,
                    &er,
                    &key,
                    &found,
                    pass.is_multiple_of(6),
                )
                .await
                {
                    shared.note(format!("quoter: {error:#}"));
                }
                pass += 1;
                tokio::time::sleep(Duration::from_secs(5)).await;
            }
        }
    };
    tokio::spawn(quoter);

    // The fixing's samples, apart from the keeper's pass: a sample is due
    // every `SAMPLE_SPACING` (10 s) and a fixing needs 108 of the 180 its
    // window has room for, which a pass every 10 s behind mainnet reads
    // could not take.
    let sampler = {
        let (shared, er, key) = (shared.clone(), er.clone(), keeper_key.clone());
        async move {
            loop {
                let wake = match sampler_pass(&shared, &program, &er, &key).await {
                    Ok(wake) => wake,
                    Err(error) => {
                        shared.note(format!("sampler: {error:#}"));
                        keeper::SAMPLE_WAKE_MOST
                    }
                };
                let wake = wake.clamp(1, keeper::SAMPLE_IDLE) as u64;
                tokio::time::sleep(Duration::from_secs(wake)).await;
            }
        }
    };
    tokio::spawn(sampler);

    let keeper = {
        let shared = shared.clone();
        let (l1, er) = (l1.clone(), er.clone());
        async move {
            loop {
                // Before anything that commits: a payer at its rent cannot.
                let payer = payer_pass(&shared, &program, &l1_sender, &er, &keeper_key)
                    .await
                    .map_err(|error| shared.note(format!("keeper: fee payer: {error:#}")))
                    .ok();
                match owners(&l1, &program).await {
                    Ok(found) => {
                        if let Err(error) = keeper_pass(
                            &shared,
                            &program,
                            &l1_sender,
                            &er,
                            &keeper_key,
                            &found,
                            payer,
                        )
                        .await
                        {
                            shared.note(format!("keeper: {error:#}"));
                        }
                    }
                    Err(error) => shared.note(format!("keeper: listing accounts: {error:#}")),
                }
                tokio::time::sleep(Duration::from_secs(10)).await;
            }
        }
    };
    tokio::spawn(keeper);

    // The paper hedger, unless `HEDGER=off`.
    if hedging {
        let shared = shared.clone();
        tokio::spawn(async move {
            // 5 bps a trade, as the backtest charged.
            let mut venue = PaperVenue::new(MAX_ASSETS, 0.0005);
            let ledger = Ledger::default();
            loop {
                let found = owners(&l1, &program).await.unwrap_or_default();
                if let Err(error) =
                    hedger_pass(&shared, &program, &l1, &er, &found, &mut venue, &ledger).await
                {
                    shared.note(format!("hedger: {error:#}"));
                }
                tokio::time::sleep(Duration::from_secs(HEDGE_EVERY_S)).await;
            }
        });
    }

    // Where the status endpoint listens (`HTTP_BIND`).
    let bind = std::env::var("HTTP_BIND")
        .ok()
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| "127.0.0.1:8787".into());
    let landed = shared.clone();
    let for_status = shared.clone();
    let router = status::router(
        move || status_body(&for_status, json!(budget.status())),
        // Healthy while any asset's price post landed in the last 30 s: the
        // reporters post every 4 s (`POST_WHEN_AGE_S`) while their source is
        // fresh.
        move || {
            landed
                .reporters
                .lock()
                .expect("reporters lock")
                .iter()
                .filter_map(|(_, status)| status.lock().expect("status lock").last_landed_at)
                .max()
        },
        max_silence_s,
    );
    eprintln!("bufferd: status on http://{bind}/status");
    tokio::select! {
        served = status::serve(bind.parse().context("HTTP_BIND")?, router) => served,
        _ = tokio::signal::ctrl_c() => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stream_cannot_mask_an_outage_or_disagreement() {
        use feed_kit::reference::index_target;
        let at = |price, as_of| Some(Sourced { price, as_of });
        let mut data = AssetData {
            reference: at(100., 950),
            ..Default::default()
        };
        assert!(data.reading(true, false, 1000).degraded);
        assert_eq!(data.reading(false, false, 1000).value, Some(100.));
        data.stream = at(100.5, 999);
        assert_eq!(
            index_target(&data.reading(true, false, 1000), 1000, 60).unwrap(),
            (100.5, 0.25)
        );
        assert!(data.reading(true, false, 1030).degraded);
        assert!(data.reading(true, true, 1000).degraded);
        data.primary = at(99.1, 940);
        assert!(data.reading(true, true, 1000).degraded);
        data.primary = at(100., 940);
        assert_eq!(data.reading(true, true, 1000).as_of, Some(940));
        data.reference = at(95., 995);
        assert!(data.reading(true, false, 1000).degraded);
        data.reference = at(100., 800);
        assert!(index_target(&data.reading(true, false, 1000), 1000, 120).is_err());
    }

    /// What the JSON-RPC stand-in below answers with, and what it saw.
    #[derive(Default)]
    struct Fake {
        /// The fee payer's balance, and the keeper's.
        payer: u64,
        keeper: u64,
        /// Accounts flagged dirty in the checkpoint account.
        dirty: u64,
        /// The options of every `sendTransaction`.
        sent: Vec<Value>,
    }
    type State = Arc<Mutex<Fake>>;

    /// A JSON-RPC endpoint playing the rollup and mainnet at once.
    async fn chain(payer: Pubkey) -> (String, State) {
        let state: State = Arc::new(Mutex::new(Fake {
            keeper: 10_000_000_000,
            ..Fake::default()
        }));
        let shared = state.clone();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let app = axum::Router::new().route(
            "/",
            axum::routing::post(move |axum::Json(call): axum::Json<Value>| {
                let state = shared.clone();
                async move {
                    let mut s = state.lock().unwrap();
                    let result = match call["method"].as_str().unwrap() {
                        "getBalance" if call["params"][0] == b58(&payer) => json!({ "value": s.payer }),
                        "getBalance" => json!({ "value": s.keeper }),
                        "getMultipleAccounts" => {
                            assert_eq!(call["params"][0], json!([b58(&payer)]));
                            let mut checkpoint = zeroed::<Checkpoint>();
                            checkpoint.dirty_users = s.dirty;
                            json!({ "value": [{ "data": [B64.encode(bytes_of(&checkpoint)), "base64"] }] })
                        }
                        "getLatestBlockhash" => json!({ "value": { "blockhash": b58(&[9; 32]), "lastValidBlockHeight": 1 } }),
                        "sendTransaction" => {
                            s.sent.push(call["params"][1].clone());
                            json!(format!("signature-{}", s.sent.len()))
                        }
                        other => panic!("unexpected {other}"),
                    };
                    axum::Json(json!({ "jsonrpc": "2.0", "id": 1, "result": result }))
                }
            }),
        );
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (url, state)
    }

    /// Account bytes of a layout: the struct as it lies in memory.
    fn bytes_of<T: Copy>(value: &T) -> Vec<u8> {
        // SAFETY: the layouts are `repr(C)` integers and byte arrays.
        unsafe { std::slice::from_raw_parts((value as *const T).cast::<u8>(), size_of::<T>()) }
            .to_vec()
    }

    fn zeroed<T: rollup_kit::account::Layout>() -> T {
        // SAFETY: layouts are plain integers and byte arrays.
        let mut value: T = unsafe { core::mem::zeroed() };
        let bytes = (&mut value as *mut T).cast::<u8>();
        // SAFETY: every layout starts with `disc [8], version u8`.
        unsafe {
            std::ptr::copy_nonoverlapping(T::DISC.as_ptr(), bytes, 8);
            *bytes.add(8) = T::VERSION;
        }
        value
    }

    /// A JSON-RPC endpoint playing the rollup and mainnet at once from a
    /// map of accounts (anything else does not exist), counting sends.
    async fn ledger(accounts: HashMap<Pubkey, Vec<u8>>) -> (String, Arc<Mutex<u64>>) {
        let sends = Arc::new(Mutex::new(0));
        let counted = sends.clone();
        let accounts = Arc::new(accounts);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let app = axum::Router::new().route(
            "/",
            axum::routing::post(move |axum::Json(call): axum::Json<Value>| {
                let (accounts, sends) = (accounts.clone(), counted.clone());
                async move {
                    let result = match call["method"].as_str().unwrap() {
                        "getIdentity" => json!({ "identity": b58(&[9; 32]) }),
                        "getMultipleAccounts" => {
                            let value: Vec<Value> = call["params"][0]
                                .as_array()
                                .unwrap()
                                .iter()
                                .map(|key| {
                                    let key = pubkey(key.as_str().unwrap()).unwrap();
                                    accounts.get(&key).map_or(Value::Null, |data| {
                                        json!({ "data": [B64.encode(data), "base64"] })
                                    })
                                })
                                .collect();
                            json!({ "value": value })
                        }
                        "getLatestBlockhash" => json!({ "value": { "blockhash": b58(&[9; 32]), "lastValidBlockHeight": 1 } }),
                        "sendTransaction" => {
                            *sends.lock().unwrap() += 1;
                            json!("signature")
                        }
                        other => panic!("unexpected {other}"),
                    };
                    axum::Json(json!({ "jsonrpc": "2.0", "id": 1, "result": result }))
                }
            }),
        );
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (url, sends)
    }

    #[tokio::test]
    async fn live_feed_requires_the_configured_rollup_before_any_send() {
        let (url, sends) = ledger(HashMap::new()).await;
        let er = Rpc::new(&url).unwrap();
        for (configured, on_chain, allowed) in [
            (0, 0, false),
            (9, 0, false),
            (9, 8, false),
            (8, 8, false),
            (9, 9, true),
        ] {
            let program = Program::new([7; 32], [8; 32], [configured; 32]);
            let mut config = zeroed::<Config>();
            config.validator = [on_chain; 32];
            let (base, sent) = ledger(HashMap::from([(program.config, bytes_of(&config))])).await;
            let l1 = Rpc::new(&base).unwrap();
            assert_eq!(
                check_feed_destination(&program, &l1, &er).await.is_ok(),
                allowed
            );
            assert!(check_feed_destination(&program, &l1, &l1).await.is_err());
            assert_eq!(*sent.lock().unwrap(), 0);
        }
        assert_eq!(*sends.lock().unwrap(), 0);
    }

    /// The round-4 review's suspicion: `payouts` plans `PayWithdrawal` for
    /// everyone mainnet owes, every 10 s pass, and feed-kit sent with
    /// `skipPreflight`, so a payout that cannot land still landed as a failed
    /// transaction and cost the keeper its fee each pass. Here the owner
    /// is owed 100 USDC and vouched for by a complete checkpoint, but closed
    /// their USDC token account (`PayWithdrawal` pays only there), or
    /// withdrawals are paused. One that can land is sent once: while
    /// mainnet still owes it, the next try waits (`keeper::Backoff`).
    #[tokio::test]
    async fn a_payout_that_cannot_land_is_not_sent() {
        let program = Program::new([7; 32], [8; 32], [9; 32]);
        let owner: Pubkey = [1; 32];
        let nonce = [5; 8];
        let mut config = zeroed::<Config>();
        config.validator = [9; 32];
        let mut checkpoint = zeroed::<Checkpoint>();
        checkpoint.complete_id = 1;
        checkpoint.board_nonce = nonce;
        let mut user = zeroed::<User>();
        user.owner = owner;
        user.ckpt_id = 1;
        user.ckpt_limit = 100 * 1_000_000;
        let mut ticket = zeroed::<Ticket>();
        ticket.owner = owner;
        ticket.requested_total = 100 * 1_000_000;
        let mut receipt = zeroed::<Receipt>();
        receipt.owner = owner;
        receipt.deposited_total = 100 * 1_000_000;
        let addresses = program.user(&owner);
        let mut accounts: HashMap<Pubkey, Vec<u8>> = HashMap::from([
            (program.config, bytes_of(&config)),
            (program.checkpoint, bytes_of(&checkpoint)),
            (program.pool, bytes_of(&zeroed::<Pool>())),
            (program.series, bytes_of(&zeroed::<SeriesTable>())),
            (program.board_at(&nonce), bytes_of(&zeroed::<Board>())),
            (addresses.user, bytes_of(&user)),
            (addresses.ticket, bytes_of(&ticket)),
            (addresses.receipt, bytes_of(&receipt)),
        ]);
        let pass = |accounts: HashMap<Pubkey, Vec<u8>>| async move {
            let (url, sends) = ledger(accounts).await;
            let rpc = Rpc::new(&url).unwrap();
            let key = Keypair::from_seed(&[2; 32]);
            let shared = Shared::default();
            for _ in 0..3 {
                keeper_pass(&shared, &program, &rpc, &rpc, &key, &[owner], None)
                    .await
                    .unwrap();
            }
            let sent = *sends.lock().unwrap();
            sent
        };
        assert_eq!(pass(accounts.clone()).await, 0, "no token account");
        // A token account frozen by the mint's freeze authority (state 2).
        let mut token = vec![0u8; 165];
        token[108] = 2;
        accounts.insert(addresses.token, token.clone());
        assert_eq!(pass(accounts.clone()).await, 0, "a frozen token account");
        // Withdrawals paused, the token account fine.
        token[108] = 1;
        accounts.insert(addresses.token, token);
        let mut paused = config;
        paused.pause = PAUSE_WITHDRAWALS;
        let mut halted = accounts.clone();
        halted.insert(program.config, bytes_of(&paused));
        assert_eq!(pass(halted).await, 0, "withdrawals paused");
        // The same payout that can land is sent, and not again on the
        // passes right after it: the second try is 15 s after the first.
        assert_eq!(pass(accounts.clone()).await, 1, "it can land");
        // A service that just started knows of no try: it sends its own.
        let (url, sends) = ledger(accounts).await;
        let rpc = Rpc::new(&url).unwrap();
        let key = Keypair::from_seed(&[2; 32]);
        for _ in 0..2 {
            keeper_pass(
                &Shared::default(),
                &program,
                &rpc,
                &rpc,
                &key,
                &[owner],
                None,
            )
            .await
            .unwrap();
        }
        assert_eq!(*sends.lock().unwrap(), 2);
    }

    /// The keeper passes every 10 s. A top-up the rollup does not show yet
    /// may still be landing (on the local rollup one took 754 ms; nothing
    /// bounds it on a cluster), and another sent meanwhile pays twice: the
    /// keeper's SOL goes into the fee payer 0.25 SOL a pass until its
    /// reserve stops it.
    #[tokio::test]
    async fn a_top_up_still_landing_is_not_sent_again() {
        let program = Program::new([7; 32], [8; 32], [9; 32]);
        let (url, state) = chain(program.checkpoint).await;
        let rpc = Rpc::new(&url).unwrap();
        let key = Keypair::from_seed(&[1; 32]);
        let shared = Shared::default();
        let set = |balance: u64| state.lock().unwrap().payer = balance;
        let sends = || state.lock().unwrap().sent.len();

        // Low: one top-up. The next passes, before it shows: no second one.
        set(1_000);
        for _ in 0..3 {
            let held = payer_pass(&shared, &program, &rpc, &rpc, &key)
                .await
                .unwrap();
            assert_eq!(held, 1_000);
        }
        assert_eq!(sends(), 1);
        // It landed: nothing to send. Spent down to the floor again later:
        // the next one goes.
        set(shared.limits.payer_top_up);
        payer_pass(&shared, &program, &rpc, &rpc, &key)
            .await
            .unwrap();
        set(1_000);
        payer_pass(&shared, &program, &rpc, &rpc, &key)
            .await
            .unwrap();
        assert_eq!(sends(), 2);
    }

    /// The hosted checkpoint account is funded by a keeper that may itself
    /// run dry. A checkpoint begun then could not commit and left every buy,
    /// exit and withdrawal refused; now none is begun, `/status` says so,
    /// and the keeper tops the payer up to what the next checkpoint costs
    /// as soon as it can.
    #[tokio::test]
    async fn a_fee_payer_short_of_the_next_checkpoint_is_paused_and_says_so() {
        let program = Program::new([7; 32], [8; 32], [9; 32]);
        let (url, state) = chain(program.checkpoint).await;
        let rpc = Rpc::new(&url).unwrap();
        let key = Keypair::from_seed(&[1; 32]);
        let shared = Shared {
            limits: keeper::Limits {
                payer_min: 20_000_000,
                payer_top_up: 50_000_000,
                keeper_reserve: 10_000_000,
                ..keeper::Limits::default()
            },
            ..Shared::default()
        };
        let fee_payer = || status_body(&shared, Value::Null)["feePayer"].clone();
        // Two accounts changed: a checkpoint commits five, and the payer
        // keeps 0.02 SOL. It holds a little less, and the keeper nothing.
        {
            let mut fake = state.lock().unwrap();
            (fake.payer, fake.keeper, fake.dirty) = (24_000_000, 0, 2);
        }
        let held = payer_pass(&shared, &program, &rpc, &rpc, &key)
            .await
            .unwrap();
        assert_eq!(held, 24_000_000);
        let status = fee_payer();
        assert_eq!(status["paused"], json!(true));
        assert_eq!(status["shortLamports"], json!(1_000_000));
        assert_eq!(status["rollupLamports"], json!(24_000_000));
        assert!(status["warning"]
            .as_str()
            .unwrap()
            .contains("fund the keeper"));
        assert!(state.lock().unwrap().sent.is_empty());
        // The keeper is funded: it sends the top-up, and the pause ends
        // when the rollup shows it.
        state.lock().unwrap().keeper = 65_000_000;
        payer_pass(&shared, &program, &rpc, &rpc, &key)
            .await
            .unwrap();
        assert_eq!(state.lock().unwrap().sent.len(), 1);
        assert_eq!(fee_payer()["paused"], json!(true));
        state.lock().unwrap().payer = 74_000_000;
        payer_pass(&shared, &program, &rpc, &rpc, &key)
            .await
            .unwrap();
        let status = fee_payer();
        assert_eq!(status["paused"], json!(false));
        assert_eq!(status["shortLamports"], json!(0));
        assert_eq!(status["lastTopUp"]["lamports"], json!(50_000_000));
        assert!(status.get("warning").is_none());
        assert_eq!(state.lock().unwrap().sent.len(), 1);
    }

    /// One dirty account, a checkpoint never finished (so due), a board and
    /// nothing else to do: what a keeper pass sends is the checkpoint.
    fn checkpoint_due(program: &Program, owner: Pubkey) -> HashMap<Pubkey, Vec<u8>> {
        let nonce = [5; 8];
        let mut config = zeroed::<Config>();
        config.validator = [9; 32];
        let mut checkpoint = zeroed::<Checkpoint>();
        checkpoint.board_nonce = nonce;
        checkpoint.dirty_users = 1;
        let mut user = zeroed::<User>();
        user.owner = owner;
        user.flags = USER_DIRTY;
        let mut ticket = zeroed::<Ticket>();
        ticket.owner = owner;
        let mut receipt = zeroed::<Receipt>();
        receipt.owner = owner;
        let addresses = program.user(&owner);
        HashMap::from([
            (program.config, bytes_of(&config)),
            (program.checkpoint, bytes_of(&checkpoint)),
            (program.pool, bytes_of(&zeroed::<Pool>())),
            (program.series, bytes_of(&zeroed::<SeriesTable>())),
            (program.board_at(&nonce), bytes_of(&zeroed::<Board>())),
            (addresses.user, bytes_of(&user)),
            (addresses.ticket, bytes_of(&ticket)),
            (addresses.receipt, bytes_of(&receipt)),
        ])
    }

    #[tokio::test]
    async fn the_keeper_begins_no_checkpoint_on_a_dry_fee_payer() {
        let program = Program::new([7; 32], [8; 32], [9; 32]);
        let owner: Pubkey = [1; 32];
        let key = Keypair::from_seed(&[2; 32]);
        let needs = 4 * keeper::COMMIT_LAMPORTS + keeper::Limits::default().payer_min;
        for (payer, sends) in [
            (Some(0), 0),
            (Some(867_200), 0),
            (Some(needs - 1), 0),
            // Its balance could not be read.
            (None, 0),
            // Begin, the account, finish.
            (Some(needs), 3),
        ] {
            let (url, sent) = ledger(checkpoint_due(&program, owner)).await;
            let rpc = Rpc::new(&url).unwrap();
            let shared = Shared::default();
            keeper_pass(&shared, &program, &rpc, &rpc, &key, &[owner], payer)
                .await
                .unwrap();
            assert_eq!(*sent.lock().unwrap(), sends, "{payer:?}");
            // The pass says when checkpoints run, begun or not.
            let status = status_body(&shared, Value::Null)["checkpoint"].clone();
            assert_eq!(
                status,
                json!({
                    "finishedAt": 0,
                    "everyS": 3_600,
                    "soonestS": 300,
                    "nextRoutineAt": 3_600,
                    "nextEarliestAt": 300,
                    "waiting": false,
                })
            );
        }
    }

    /// The table and board of one SOL series expiring `left` seconds from
    /// now, its price just posted.
    fn one_series(program: &Program, left: i64) -> HashMap<Pubkey, Vec<u8>> {
        let now = now_s() as i64;
        let mut accounts = checkpoint_due(program, [1; 32]);
        let mut table = zeroed::<SeriesTable>();
        table.series[0].id = 1;
        table.series[0].state = SERIES_OPEN;
        table.series[0].expiry = now + left;
        table.series[0].buy_until = now + left - FIXING_WINDOW;
        let mut board = zeroed::<Board>();
        board.assets[0].slot.value = 150_000_000;
        board.assets[0].slot.publish_time = now;
        board.quotes[0] = Quote::empty(1);
        accounts.insert(program.series, bytes_of(&table));
        accounts.insert(program.board_at(&[5; 8]), bytes_of(&board));
        accounts
    }

    /// The crank a keeper pass used to schedule a minute before a window
    /// is never made, and the samples come from the sampler's own loop: one
    /// for a series inside its window, none for one outside.
    #[tokio::test]
    async fn the_sampler_samples_a_series_in_its_window_and_no_crank_is_scheduled() {
        let program = Program::new([7; 32], [8; 32], [9; 32]);
        let key = Keypair::from_seed(&[2; 32]);
        let shared = Shared::default();
        // Ten minutes from expiry: inside the 30 minute window.
        let (url, sent) = ledger(one_series(&program, 600)).await;
        let rpc = Rpc::new(&url).unwrap();
        let wake = sampler_pass(&shared, &program, &rpc, &key).await.unwrap();
        assert_eq!(*sent.lock().unwrap(), 1);
        assert_eq!(wake, keeper::SAMPLE_RECHECK);
        // The keeper's pass sends neither a sample nor a crank, there or in
        // the minute before the window, where the crank was scheduled.
        for left in [600, FIXING_WINDOW + 30] {
            let (url, sent) = ledger(one_series(&program, left)).await;
            let rpc = Rpc::new(&url).unwrap();
            keeper_pass(&shared, &program, &rpc, &rpc, &key, &[], None)
                .await
                .unwrap();
            assert_eq!(*sent.lock().unwrap(), 0, "{left}");
        }
        // A day from its window: left alone, and the loop idles. Thirty
        // seconds from it: nothing yet, and the loop wakes as it opens.
        for (left, sleeps) in [
            (
                FIXING_WINDOW + 86_400,
                keeper::SAMPLE_IDLE..=keeper::SAMPLE_IDLE,
            ),
            (FIXING_WINDOW + 20, 18..=20),
        ] {
            let (url, sent) = ledger(one_series(&program, left)).await;
            let rpc = Rpc::new(&url).unwrap();
            let wake = sampler_pass(&shared, &program, &rpc, &key).await.unwrap();
            assert_eq!(*sent.lock().unwrap(), 0, "{left}");
            assert!(sleeps.contains(&wake), "{wake} at {left}");
        }
        // No board yet: nothing to sample into.
        let mut boardless = one_series(&program, 600);
        boardless.remove(&program.board_at(&[5; 8]));
        let (url, sent) = ledger(boardless).await;
        let rpc = Rpc::new(&url).unwrap();
        let wake = sampler_pass(&shared, &program, &rpc, &key).await.unwrap();
        assert_eq!((*sent.lock().unwrap(), wake), (0, keeper::SAMPLE_WAKE_MOST));
    }

    /// On Solana a failed transaction still pays its fee, and feed-kit's
    /// plain sender skips the RPC's simulation: a payout or a top-up that
    /// could not succeed landed, failed and was paid for. The Solana
    /// senders simulate first; the rollup's, where fees are zero, does not.
    #[tokio::test]
    async fn the_solana_senders_simulate_first_and_the_rollup_sender_does_not() {
        let program = Program::new([7; 32], [8; 32], [9; 32]);
        let key = Keypair::from_seed(&[2; 32]);
        let (l1_url, l1_seen) = chain(program.checkpoint).await;
        let (send_url, send_seen) = chain(program.checkpoint).await;
        let (er_url, er_seen) = chain(program.checkpoint).await;
        let (l1, l1_sender, er) = senders(&l1_url, &send_url, &er_url).unwrap();
        assert_eq!(
            (l1.url(), l1_sender.url(), er.url()),
            (&*l1_url, &*send_url, &*er_url)
        );
        for rpc in [&l1, &l1_sender, &er] {
            send(rpc, &key, program.pay_withdrawal(&[1; 32]))
                .await
                .unwrap();
        }
        let options = |seen: &State| {
            let sent = seen.lock().unwrap().sent.clone();
            assert_eq!(sent.len(), 1);
            sent[0].clone()
        };
        for seen in [&l1_seen, &send_seen] {
            assert_eq!(options(seen)["skipPreflight"], json!(false));
            assert_eq!(options(seen)["preflightCommitment"], json!("confirmed"));
        }
        assert_eq!(options(&er_seen)["skipPreflight"], json!(true));
        // The keeper's own mainnet transaction, through the sender `run`
        // gives it: the top-up is simulated too.
        let shared = Shared::default();
        payer_pass(&shared, &program, &l1_sender, &er, &key)
            .await
            .unwrap();
        let sent = send_seen.lock().unwrap().sent.clone();
        assert_eq!(sent.len(), 2);
        assert_eq!(sent[1]["skipPreflight"], json!(false));
        assert_eq!(er_seen.lock().unwrap().sent.len(), 1);
    }

    /// A top-up the RPC refuses (its simulation failed) is a try: the next
    /// passes send nothing until its wait is over, and `/status` says why.
    #[tokio::test]
    async fn a_refused_top_up_is_not_sent_again_on_the_next_pass() {
        let program = Program::new([7; 32], [8; 32], [9; 32]);
        let (er_url, er_state) = chain(program.checkpoint).await;
        let er = Rpc::new(&er_url).unwrap();
        // A mainnet RPC that reads fine and refuses every send.
        let attempts = Arc::new(Mutex::new(0));
        let counted = attempts.clone();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let l1_url = format!("http://{}", listener.local_addr().unwrap());
        let app = axum::Router::new().route(
            "/",
            axum::routing::post(move |axum::Json(call): axum::Json<Value>| {
                let attempts = counted.clone();
                async move {
                    let reply = |result: Value| json!({ "jsonrpc": "2.0", "id": 1, "result": result });
                    axum::Json(match call["method"].as_str().unwrap() {
                        "getBalance" => reply(json!({ "value": 10_000_000_000u64 })),
                        "getLatestBlockhash" => reply(json!({ "value": { "blockhash": b58(&[9; 32]), "lastValidBlockHeight": 1 } })),
                        "sendTransaction" => {
                            *attempts.lock().unwrap() += 1;
                            json!({ "jsonrpc": "2.0", "id": 1, "error": { "code": -32002, "message": "Transaction simulation failed" } })
                        }
                        other => panic!("unexpected {other}"),
                    })
                }
            }),
        );
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let (_, l1_sender, _) = senders(&l1_url, &l1_url, &er_url).unwrap();
        let key = Keypair::from_seed(&[1; 32]);
        let shared = Shared::default();
        er_state.lock().unwrap().payer = 1_000;
        for _ in 0..4 {
            // The balance is still known: the keeper's pass goes on.
            let held = payer_pass(&shared, &program, &l1_sender, &er, &key)
                .await
                .unwrap();
            assert_eq!(held, 1_000);
        }
        assert_eq!(*attempts.lock().unwrap(), 1);
        let status = status_body(&shared, Value::Null)["feePayer"].clone();
        assert_eq!(status["paused"], json!(true));
        let warning = status["warning"].as_str().unwrap().to_string();
        assert!(
            warning.contains("next try in 15 s") && warning.contains("simulation failed"),
            "{warning}"
        );
        assert!(status.get("lastTopUp").is_none());
        // Once the wait is over the next one goes, and waits twice as long.
        let account = program.checkpoint;
        let later = now_s() as i64 + keeper::Backoff::FIRST;
        let mut backoff = shared.backoff.lock().unwrap();
        assert!(backoff.ready(Paid::TopUp, &account, later));
        assert_eq!(backoff.tried(Paid::TopUp, &account, later), 30);
    }

    fn key_json(seed: u8) -> (String, Pubkey) {
        let key = Keypair::from_seed(&[seed; 32]);
        let mut bytes = vec![seed; 32];
        bytes.extend_from_slice(&key.pubkey());
        (serde_json::to_string(&bytes).unwrap(), key.pubkey())
    }

    #[test]
    fn a_role_key_is_read_from_its_file_and_a_missing_one_is_named() {
        let none = |_: &str| None;
        for role in ["REPORTER", "KEEPER"] {
            let error = role_key(role, none).err().unwrap().to_string();
            assert_eq!(error, format!("{role}_KEYPAIR_FILE is not set"));
        }
        // The JSON form, for tests and local runs.
        let (json, public) = key_json(3);
        let only_json = |name: &str| (name == "KEEPER_KEYPAIR_JSON").then(|| json.clone());
        assert_eq!(role_key("KEEPER", only_json).unwrap().pubkey(), public);
        assert!(role_key("REPORTER", only_json).is_err());
        // A key file only its owner can read.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let path =
                std::env::temp_dir().join(format!("bufferd-test-{}-key.json", std::process::id()));
            std::fs::write(&path, &json).unwrap();
            let mode = |mode| std::fs::set_permissions(&path, PermissionsExt::from_mode(mode));
            let name = path.to_str().unwrap().to_string();
            let from_file = |var: &str| (var == "REPORTER_KEYPAIR_FILE").then(|| name.clone());
            mode(0o600).unwrap();
            assert_eq!(role_key("REPORTER", from_file).unwrap().pubkey(), public);
            // Both forms set, or a file others can read: refused, and the
            // key's bytes are not in the error.
            let both = |var: &str| from_file(var).or_else(|| Some(json.clone()));
            let error = role_key("REPORTER", both).err().unwrap().to_string();
            assert!(
                error.contains("not both") && !error.contains("[3,"),
                "{error}"
            );
            mode(0o640).unwrap();
            let error = role_key("REPORTER", from_file).err().unwrap().to_string();
            assert!(
                error.contains("chmod 600") && !error.contains("[3,"),
                "{error}"
            );
            std::fs::remove_file(&path).unwrap();
        }
    }

    #[test]
    fn the_keepers_limits_and_the_hedger_are_the_operators_settings() {
        let unset = |_: &str| None;
        assert_eq!(limits_from(unset).unwrap(), keeper::Limits::default());
        // Blank counts as unset (a name left empty in the env file).
        assert_eq!(
            limits_from(|_| Some(" ".into())).unwrap(),
            keeper::Limits::default()
        );
        // The hosted values.
        let hosted = |name: &str| {
            Some(
                match name {
                    "CHECKPOINT_EVERY_S" => "21600",
                    "CHECKPOINT_SOONEST_S" => "7200",
                    "PAYER_MIN_LAMPORTS" => "20000000",
                    "PAYER_TOPUP_LAMPORTS" => "50000000",
                    "KEEPER_RESERVE_LAMPORTS" => " 10000000 ",
                    other => panic!("{other} is not a limit"),
                }
                .to_string(),
            )
        };
        assert_eq!(
            limits_from(hosted).unwrap(),
            keeper::Limits {
                checkpoint_every: 21_600,
                checkpoint_soonest: 7_200,
                payer_min: 20_000_000,
                payer_top_up: 50_000_000,
                keeper_reserve: 10_000_000,
            }
        );
        // Each is read under its own name; no count of the day's
        // checkpoints is among them.
        let only = |wanted: &'static str| {
            limits_from(move |name: &str| (name == wanted).then(|| "7".to_string())).unwrap()
        };
        assert_eq!(only("CHECKPOINT_EVERY_S").checkpoint_every, 7);
        assert_eq!(only("CHECKPOINT_SOONEST_S").checkpoint_soonest, 7);
        assert_eq!(only("KEEPER_RESERVE_LAMPORTS").keeper_reserve, 7);
        assert_eq!(only("CHECKPOINT_MAX_PER_DAY"), keeper::Limits::default());
        for bad in ["1h", "-5", "1.5", "99999999999999999999"] {
            let error = limits_from(|_| Some(bad.to_string())).err().unwrap();
            assert!(error.to_string().contains("CHECKPOINT_EVERY_S"), "{error}");
        }

        assert!(hedging(None).unwrap() && hedging(Some(String::new())).unwrap());
        assert!(hedging(Some("paper".into())).unwrap());
        assert!(!hedging(Some("off".into())).unwrap());
        assert!(!hedging(Some(" off\n".into())).unwrap());
        for bad in ["live", "0", "OFF", "false"] {
            let error = hedging(Some(bad.into())).err().unwrap().to_string();
            assert!(error.contains("HEDGER must be paper or off"), "{error}");
        }
    }

    #[test]
    fn status_has_no_hedge_while_the_hedger_is_off() {
        let off = Shared::default();
        *off.hedge.lock().unwrap() = json!({ "venue": "paper" });
        let body = status_body(&off, json!({ "plan": "pro" }));
        assert!(body.get("hedge").is_none());
        for key in [
            "service",
            "coingecko",
            "market",
            "quotes",
            "feePayer",
            "checkpoint",
            "reporters",
            "log",
        ] {
            assert!(body.get(key).is_some(), "{key}");
        }
        let paper = Shared {
            hedging: true,
            ..Shared::default()
        };
        *paper.hedge.lock().unwrap() = json!({ "venue": "paper" });
        assert_eq!(
            status_body(&paper, Value::Null)["hedge"]["venue"],
            json!("paper")
        );
    }
}
