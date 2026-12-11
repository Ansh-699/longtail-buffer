//! Account layouts. Every account starts with `disc [8], version u8, bump
//! u8` and is checked for owner, type, version, length and canonical PDA on
//! every use (`rollup_kit::account`). All fields are at most 8-byte aligned
//! and every struct is padded by hand.
//!
//! Units: money is USDC atoms (6 decimals); prices are micro-dollars.

use pinocchio::{error::ProgramError, AccountView, Address};
use rollup_kit::{
    account::{load, load_mut, Layout},
    magicblock::Nonce,
    reference::Slot,
};

pub const CONFIG_SEED: &[u8] = b"config";
pub const VAULT_AUTHORITY_SEED: &[u8] = b"vault-authority";
pub const VAULT_SEED: &[u8] = b"vault";
pub const RECEIPT_SEED: &[u8] = b"receipt";
pub const USER_SEED: &[u8] = b"user";
pub const TICKET_SEED: &[u8] = b"ticket";
pub const CHECKPOINT_SEED: &[u8] = b"checkpoint";
pub const POOL_SEED: &[u8] = b"pool";
pub const SERIES_SEED: &[u8] = b"series";
/// The board is `["board", nonce]`, the nonce kept by the checkpoint account
/// (`Checkpoint::board_nonce`).
pub const BOARD_SEED: &[u8] = b"board";

pub const MAX_ASSETS: usize = 16;
pub const MAX_SERIES: usize = 128;
pub const MAX_POSITIONS: usize = 8;
pub const MAX_REPORTERS: usize = 2;

/// The buffers a position can have, in bps. `Buy` names one by index and a
/// series is quoted one cap per tier.
pub const BUFFER_TIERS: [u16; 3] = [500, 1_000, 2_000];

/// Pause bits. The guardian may only set bits; the admin may clear them.
pub const PAUSE_DEPOSITS: u8 = 1 << 0;
/// New positions and pool deposits and redemptions. Exits and settlement
/// are never paused.
pub const PAUSE_TRADING: u8 = 1 << 1;
pub const PAUSE_WITHDRAWALS: u8 = 1 << 2;

/// A price older than this many seconds is stale.
pub const MAX_PRICE_AGE: i64 = 10;
/// A cap quote older than this cannot be bought.
pub const MAX_QUOTE_AGE: i64 = 30;
/// A pool mark older than this cannot price pool shares.
pub const MAX_MARK_AGE: i64 = 120;
/// The fixing is sampled over the last this many seconds before expiry.
/// Buying and exits end when it starts.
pub const FIXING_WINDOW: i64 = 1_800;
/// An early exit may pay a position's time value on top of its payoff at
/// the board price, up to half its lock; that allowance grows from nothing
/// at purchase to the whole half over this many seconds (15 days). An
/// honest mark sits under the payoff for the first days of a 30 day
/// position, so a reporter colluding with a buyer can no longer take half a
/// lock from a buy and an immediate exit, again and again: what it can take
/// is held to half a lock per position per 15 days.
pub const EXIT_RAMP: i64 = 15 * 86_400;
pub const SAMPLE_SPACING: i64 = 10;
/// Samples a fixing needs (60% of the 180 the window has room for).
pub const MIN_SAMPLES: u32 = 108;
/// A series still short of samples this long after expiry returns principal.
pub const FALLBACK_AFTER: i64 = 86_400;
/// 20 USDC.
pub const MIN_NOTIONAL: u64 = 20_000_000;

pub const MAX_PROTOCOL_FEE_BPS: u16 = 100;
pub const MAX_EXIT_SPREAD_BPS: u16 = 1_000;
/// 10 USDC.
pub const MAX_WITHDRAW_FEE: u64 = 10_000_000;
pub const MAX_REDEEM_DELAY: u32 = 30 * 86_400;
/// A pool redemption request can be completed for this long once its delay
/// has passed; then it lapses, and a new request starts the delay again.
/// The delay keeps a provider from timing its exit on what the pool's value
/// does not show yet (a mark up to `MAX_MARK_AGE` old, a fixing made but not
/// yet paid); a request that never lapsed made it a one-time wait.
pub const REDEEM_WINDOW: i64 = 86_400;
/// Forward drift a reporter may post, in bps a year either way.
pub const MAX_FWD_BPS: i32 = 4_000;

/// Per-asset limits, set by the admin.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct AssetConfig {
    pub enabled: u8,
    /// Where settlement prices come from: 0 the reporter's board. Reserved
    /// so mainnet can settle on a second source (Pyth) without a migration.
    pub settle_source: u8,
    /// Largest cap a series of this asset may be listed with.
    pub max_cap_bps: u16,
    pub _pad: [u8; 4],
    pub max_series_notional: u64,
}

/// Roles and limits. Mainnet only; the rollup reads it.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Config {
    pub disc: [u8; 8],
    pub version: u8,
    pub bump: u8,
    pub vault_authority_bump: u8,
    pub vault_bump: u8,
    pub pause: u8,
    pub _pad0: [u8; 3],
    pub admin: [u8; 32],
    /// May only set pause bits.
    pub guardian: [u8; 32],
    /// Post prices, quotes, exit fills and the pool mark.
    pub reporters: [[u8; 32]; MAX_REPORTERS],
    /// Lists series, runs checkpoints, creates the board and the cranks.
    pub keeper: [u8; 32],
    /// Owner key of the user account `CollectFees` pays into.
    pub treasury: [u8; 32],
    pub mint: [u8; 32],
    pub vault: [u8; 32],
    /// MagicBlock validator the delegated accounts go to. All zero = local
    /// mode: nothing is delegated or committed.
    pub validator: [u8; 32],
    /// Of a position's notional, paid by the pool when it opens.
    pub protocol_fee_bps: u16,
    /// What the quoter takes off a mark when it fills an exit. Not used on
    /// chain: published here so the service and the app agree.
    pub exit_spread_bps: u16,
    /// Largest share of pool capital that may be locked.
    pub util_max_bps: u16,
    pub _pad1: [u8; 2],
    /// Seconds between a redemption request and the redemption.
    pub redeem_delay_s: u32,
    pub _pad2: [u8; 4],
    /// USDC atoms a withdrawal request costs (covers the mainnet payout).
    pub withdraw_fee: u64,
    pub assets: [AssetConfig; MAX_ASSETS],
    pub _reserved: [u8; 56],
}

impl Config {
    pub fn rollup(&self) -> bool {
        self.validator != [0; 32]
    }

    pub fn is_reporter(&self, key: &Address) -> bool {
        let key = key.to_bytes();
        key != [0; 32] && self.reporters.contains(&key)
    }

    /// The keeper or the admin.
    pub fn is_keeper(&self, key: &Address) -> bool {
        let key = key.to_bytes();
        key == self.admin || (key != [0; 32] && key == self.keeper)
    }
}

/// Deposits and payouts of one wallet. Mainnet only, never delegated.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Receipt {
    pub disc: [u8; 8],
    pub version: u8,
    pub bump: u8,
    pub _pad: [u8; 6],
    pub owner: [u8; 32],
    /// Raised by every deposit; the rollup credits the difference.
    pub deposited_total: u64,
    /// Raised by every payout.
    pub paid_total: u64,
    /// Who paid the rent of the receipt, user account and ticket (the
    /// relayer). `CloseAccount` returns it there.
    pub payer: [u8; 32],
}

pub const POSITION_EMPTY: u8 = 0;
pub const POSITION_OPEN: u8 = 1;
pub const POSITION_EXIT_REQUESTED: u8 = 2;

/// One position, inline in the user account.
#[repr(C)]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Position {
    pub series_id: u32,
    /// Index of the series in the table.
    pub slot: u8,
    pub state: u8,
    pub buffer_bps: u16,
    pub cap_bps: u16,
    pub _pad: [u8; 2],
    /// Seconds from the purchase to expiry (saturating): the position's age
    /// is this less the time left. Bounds the early exit (`EXIT_RAMP`).
    pub life: u32,
    /// USDC atoms paid in.
    pub notional: u64,
    /// The board price when the position opened.
    pub strike: u64,
    pub expiry: i64,
    /// Least the holder accepts for an early exit.
    pub min_out: u64,
}

impl Position {
    pub const EMPTY: Self = Self {
        series_id: 0,
        slot: 0,
        state: POSITION_EMPTY,
        buffer_bps: 0,
        cap_bps: 0,
        _pad: [0; 2],
        life: 0,
        notional: 0,
        strike: 0,
        expiry: 0,
        min_out: 0,
    };
}

/// Set when cash moved between this account and the pool since its last
/// checkpoint record, so the next checkpoint must write it.
pub const USER_DIRTY: u8 = 1;
/// The ticket holds withdrawals its last commit did not carry (requests
/// after the first of a checkpoint period): the next checkpoint commits it.
/// Always set together with `USER_DIRTY`.
pub const USER_TICKET_AHEAD: u8 = 2;

#[repr(C)]
#[derive(Clone, Copy)]
pub struct User {
    pub disc: [u8; 8],
    pub version: u8,
    pub bump: u8,
    pub _pad: [u8; 6],
    pub owner: [u8; 32],
    /// Deposits credited and payouts received, less what was spent on
    /// positions, pool shares and withdrawals.
    pub cash: i64,
    /// `receipt.deposited_total` already credited.
    pub credited_deposits: u64,
    /// Total withdrawals debited from `cash`; mirrors the ticket.
    pub withdraw_debited_total: u64,
    /// Written only by `CheckpointUser`: the id, the cumulative withdrawal
    /// limit (`withdraw_debited_total + cash`) and `credited_deposits` at
    /// that instant. `PayWithdrawal` reads only these.
    pub ckpt_id: u64,
    pub ckpt_limit: u64,
    pub ckpt_deposits: u64,
    pub lp_shares: u64,
    /// Shares asked to redeem, and when.
    pub lp_redeem_shares: u64,
    pub lp_redeem_at: i64,
    pub flags: u8,
    pub _pad1: [u8; 7],
    pub positions: [Position; MAX_POSITIONS],
}

/// The withdrawals a wallet has asked for. Committed, with the payout as
/// its action, by the first request of each checkpoint period, and by the
/// next checkpoint when later requests are waiting.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Ticket {
    pub disc: [u8; 8],
    pub version: u8,
    pub bump: u8,
    pub _pad: [u8; 6],
    pub owner: [u8; 32],
    pub requested_total: u64,
    /// `Checkpoint.complete_id + 1` when a request last had the checkpoint
    /// account pay for this ticket's commit; 0 = never. One such commit
    /// per checkpoint period.
    pub paid_period: u64,
    pub _reserved: [u8; 16],
}

/// The global checkpoint. Also the program's fee payer in the rollup: it
/// signs commits and sponsors the board and the cranks, and it keeps the
/// board's nonce.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Checkpoint {
    pub disc: [u8; 8],
    pub version: u8,
    pub bump: u8,
    pub in_progress: u8,
    pub _pad: [u8; 5],
    pub complete_id: u64,
    pub pending_id: u64,
    pub finished_at: i64,
    /// Users written in the pending checkpoint.
    pub users_written: u64,
    /// Accounts flagged `USER_DIRTY`, and of those not yet written in the
    /// pending checkpoint.
    pub dirty_users: u64,
    pub dirty_remaining: u64,
    /// The board's last seed, chosen by the keeper in `InitBoard`; zeros
    /// while there is none. At a fixed address anyone could block the board
    /// for good by funding it on Solana first: the rollup then refuses to
    /// create it there.
    pub board_nonce: Nonce,
    pub _reserved: [u8; 8],
}

/// The pool every position trades against.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Pool {
    pub disc: [u8; 8],
    pub version: u8,
    pub bump: u8,
    pub _pad: [u8; 6],
    /// Free capital. Never negative: every position's largest payout is
    /// moved out of it into `locked` when the position opens.
    pub cash: i64,
    /// Sum of open positions' locks (`ceil(notional * cap)`).
    pub locked: u64,
    /// Sum of open positions' notionals.
    pub escrow: u64,
    /// Sum of open positions' floors (`notional * buffer`): the least the
    /// pool can owe them.
    pub min_liability: u64,
    /// Pool shares issued.
    pub shares: u64,
    /// Protocol and withdrawal fees waiting for `CollectFees`.
    pub fees_owed: u64,
    pub _reserved: [u8; 96],
}

pub const SERIES_FREE: u8 = 0;
pub const SERIES_OPEN: u8 = 1;
/// The fixing has its first sample.
pub const SERIES_SAMPLING: u8 = 2;
pub const SERIES_SETTLED: u8 = 3;
/// The fixing failed: positions get their notional back.
pub const SERIES_FALLBACK: u8 = 4;

#[repr(C)]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Series {
    /// Unique per listing, so a position cannot settle against a later
    /// series in the same slot.
    pub id: u32,
    pub asset: u8,
    pub state: u8,
    pub max_cap_bps: u16,
    pub expiry: i64,
    pub buy_until: i64,
    pub open_notional: u64,
    pub max_notional: u64,
    /// Open positions.
    pub positions: u32,
    pub _pad: [u8; 4],
    /// The last 8 bytes of the sample crank's seed, chosen by the keeper in
    /// `ScheduleSample`; zeros until the listing has its crank.
    pub crank_nonce: Nonce,
    pub _reserved: [u8; 8],
}

/// Every series in one account: one delegation and one commit.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct SeriesTable {
    pub disc: [u8; 8],
    pub version: u8,
    pub bump: u8,
    pub _pad: [u8; 2],
    /// Id of the last series listed.
    pub next_id: u32,
    pub series: [Series; MAX_SERIES],
}

/// One asset's reference price with what the quoter derived from it.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct AssetPrice {
    /// Micro-dollars.
    pub slot: Slot,
    /// Annualised volatility the caps were priced with, in bps.
    pub vol_bps: u32,
    /// Annual forward drift, in bps.
    pub fwd_bps: i32,
}

/// What the board holds per series slot.
#[repr(C)]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Quote {
    /// The cap on offer per buffer tier; 0 = not on offer.
    pub cap_bps: [u16; 3],
    pub _pad: [u8; 2],
    /// Fixing samples taken.
    pub fix_n: u32,
    /// The listing this entry belongs to. The board and the series table
    /// can fall out of step (a rollup reset restores the table from
    /// mainnet; the board is not on mainnet), so an entry of another
    /// listing counts as empty.
    pub series_id: u32,
    pub quote_time: i64,
    /// Sum of the sampled prices.
    pub fix_sum: u64,
    pub last_sample: i64,
    /// The fixing: `fix_sum / fix_n`, written by `Finalize`. 0 = none.
    pub settle_price: u64,
}

impl Quote {
    pub const EMPTY: Self = Self::empty(0);

    /// An entry of listing `series_id` with no caps and no samples.
    pub const fn empty(series_id: u32) -> Self {
        Self {
            cap_bps: [0; 3],
            _pad: [0; 2],
            fix_n: 0,
            series_id,
            quote_time: 0,
            fix_sum: 0,
            last_sample: 0,
            settle_price: 0,
        }
    }

    /// This entry if it belongs to listing `series_id`, emptied for that
    /// listing first if it does not.
    pub fn of(&mut self, series_id: u32) -> &mut Self {
        if self.series_id != series_id {
            *self = Self::empty(series_id);
        }
        self
    }
}

/// Everything derived from market data: prices, volatility, caps, fixing
/// samples, settlement prices and the pool's liability mark. In the rollup
/// this is an ephemeral account, which cannot be committed, so none of it
/// ever reaches mainnet. In local mode it is an ordinary program account.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Board {
    pub disc: [u8; 8],
    pub version: u8,
    pub bump: u8,
    pub _pad: [u8; 6],
    /// The reporter's estimate of what open positions are worth.
    pub liability_mark: u64,
    pub mark_time: i64,
    pub assets: [AssetPrice; MAX_ASSETS],
    pub quotes: [Quote; MAX_SERIES],
}

unsafe impl Layout for Config {
    const DISC: [u8; 8] = *b"BUFCONFG";
}
unsafe impl Layout for Receipt {
    const DISC: [u8; 8] = *b"BUFRCPT_";
}
unsafe impl Layout for User {
    const DISC: [u8; 8] = *b"BUFUSER_";
}
unsafe impl Layout for Ticket {
    const DISC: [u8; 8] = *b"BUFTICKT";
}
unsafe impl Layout for Checkpoint {
    const DISC: [u8; 8] = *b"BUFCKPT_";
}
unsafe impl Layout for Pool {
    const DISC: [u8; 8] = *b"BUFPOOL_";
}
unsafe impl Layout for SeriesTable {
    const DISC: [u8; 8] = *b"BUFSERIE";
}
unsafe impl Layout for Board {
    const DISC: [u8; 8] = *b"BUFBOARD";
}

const _: () = {
    assert!(size_of::<AssetConfig>() == 16);
    assert!(size_of::<Config>() == 640);
    assert!(size_of::<Receipt>() == 96);
    assert!(size_of::<Position>() == 48);
    assert!(size_of::<User>() == 512);
    assert!(size_of::<Ticket>() == 80);
    assert!(size_of::<Checkpoint>() == 80);
    assert!(size_of::<Pool>() == 160);
    assert!(size_of::<Series>() == 64);
    assert!(size_of::<SeriesTable>() == 8_208);
    assert!(size_of::<AssetPrice>() == 40);
    assert!(size_of::<Quote>() == 48);
    assert!(size_of::<Board>() == 6_816);
    // Delegated and ephemeral accounts must fit one commit.
    assert!(size_of::<SeriesTable>() <= 10_240 && size_of::<Board>() <= 10_240);
};

pub fn load_config<'a>(
    view: &'a AccountView,
    program_id: &Address,
) -> Result<&'a Config, ProgramError> {
    load::<Config, 1>(view, &[CONFIG_SEED], program_id, false)
}

pub fn load_pool<'a>(
    view: &'a AccountView,
    program_id: &Address,
) -> Result<&'a mut Pool, ProgramError> {
    load_mut::<Pool, 1>(view, &[POOL_SEED], program_id)
}

pub fn load_series<'a>(
    view: &'a AccountView,
    program_id: &Address,
) -> Result<&'a mut SeriesTable, ProgramError> {
    load_mut::<SeriesTable, 1>(view, &[SERIES_SEED], program_id)
}

/// The board's nonce, kept by the checkpoint account: every instruction
/// finds the board through it.
pub fn board_nonce(checkpoint: &AccountView, program_id: &Address) -> Result<Nonce, ProgramError> {
    Ok(load::<Checkpoint, 1>(checkpoint, &[CHECKPOINT_SEED], program_id, false)?.board_nonce)
}

pub fn load_board<'a>(
    view: &'a AccountView,
    nonce: &Nonce,
    program_id: &Address,
) -> Result<&'a Board, ProgramError> {
    load::<Board, 2>(view, &[BOARD_SEED, nonce], program_id, false)
}

pub fn load_board_mut<'a>(
    view: &'a AccountView,
    nonce: &Nonce,
    program_id: &Address,
) -> Result<&'a mut Board, ProgramError> {
    load_mut::<Board, 2>(view, &[BOARD_SEED, nonce], program_id)
}
