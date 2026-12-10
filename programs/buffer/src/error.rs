use pinocchio::error::ProgramError;

/// The program's own errors. Codes are stable: clients match on them.
/// Account and encoding errors come from rollup-kit (`0x6B00..=0x6BFF`).
#[repr(u32)]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Error {
    InvalidInstruction = 0x7000,
    Unauthorized = 0x7001,
    Paused = 0x7002,
    /// The user's cash does not cover the amount.
    InsufficientCash = 0x7003,
    CheckpointInProgress = 0x7004,
    CheckpointNotInProgress = 0x7005,
    CheckpointIncomplete = 0x7006,
    /// The user's committed record is newer than the last complete checkpoint.
    CheckpointAhead = 0x7007,
    NothingToCheckpoint = 0x7008,
    AccountNotEmpty = 0x7009,
    RedeemLocked = 0x700A,
    /// No price for the asset newer than `MAX_PRICE_AGE`.
    StalePrice = 0x700B,
    AssetDisabled = 0x700C,
    /// The series slot still holds positions or a live series.
    SlotBusy = 0x700D,
    TooManyPositions = 0x700E,
    NoPosition = 0x700F,
    /// The series is not open for this: not listed, past `buy_until`, in
    /// its fixing window or already finalised.
    SeriesClosed = 0x7010,
    QuoteStale = 0x7011,
    CapBelowMin = 0x7012,
    CapAboveLimit = 0x7013,
    SeriesFull = 0x7014,
    PoolUtilisation = 0x7015,
    NotExpired = 0x7016,
    FixingIncomplete = 0x7017,
    ExitOutOfBounds = 0x7018,
    NoExitRequested = 0x7019,
    MarkStale = 0x701A,
    MarkOutOfBounds = 0x701B,
    NotionalTooSmall = 0x701C,
    /// The pool's free cash does not cover the lock, the fee or the redemption.
    PoolCash = 0x701D,
    SampleTooSoon = 0x701E,
    /// Outside the fixing window, or the fixing already has its samples.
    OutsideWindow = 0x701F,
    /// The redemption request lapsed (`REDEEM_WINDOW` after its delay):
    /// ask again.
    RedeemExpired = 0x7020,
}

impl From<Error> for ProgramError {
    fn from(error: Error) -> Self {
        ProgramError::Custom(error as u32)
    }
}
