/** The program's errors, with what to tell a person. */
import { KIT_ERRORS, programError, type ErrorTable, type ProgramError } from "rollup-kit-web";

/** `buffer::Error`. `test/fixtures.test.ts` fails when the two lists differ. */
export const BUFFER_ERRORS: ErrorTable = {
  0x7000: { name: "InvalidInstruction", message: "The program did not understand the request." },
  0x7001: { name: "Unauthorized", message: "This key may not do that." },
  0x7002: { name: "Paused", message: "This is paused right now. Exits, settlement and existing withdrawals keep working." },
  0x7003: { name: "InsufficientCash", message: "Not enough cash in your account." },
  0x7004: { name: "CheckpointInProgress", message: "Balances are being saved to Solana. Try again in a few seconds." },
  0x7005: { name: "CheckpointNotInProgress", message: "No checkpoint is open." },
  0x7006: { name: "CheckpointIncomplete", message: "Some accounts are not saved yet." },
  0x7007: { name: "CheckpointAhead", message: "Your latest balance is still being saved to Solana. The payout will follow." },
  0x7008: { name: "NothingToCheckpoint", message: "This account has nothing new to save." },
  0x7009: { name: "AccountNotEmpty", message: "The account still holds cash, pool shares, a position or an unpaid withdrawal." },
  0x700a: { name: "RedeemLocked", message: "The redemption delay has not passed yet." },
  0x700b: { name: "StalePrice", message: "The price feed is behind. Try again in a moment." },
  0x700c: { name: "AssetDisabled", message: "This asset is not available." },
  0x700d: { name: "SlotBusy", message: "That series still has open positions." },
  0x700e: { name: "TooManyPositions", message: "You can hold at most 8 positions at once." },
  0x700f: { name: "NoPosition", message: "There is no position there." },
  0x7010: { name: "SeriesClosed", message: "This series is closed for that: it is too close to expiry or already settled." },
  0x7011: { name: "QuoteStale", message: "The cap quote is out of date. Try again in a moment." },
  0x7012: { name: "CapBelowMin", message: "The cap moved below what you were shown. Review the new cap and try again." },
  0x7013: { name: "CapAboveLimit", message: "The cap is above this series' limit." },
  0x7014: { name: "SeriesFull", message: "This series is full." },
  0x7015: { name: "PoolUtilisation", message: "The pool cannot back a position this size right now. Try a smaller amount." },
  0x7016: { name: "NotExpired", message: "This series has not expired yet." },
  0x7017: { name: "FixingIncomplete", message: "The settlement price is still being sampled." },
  0x7018: { name: "ExitOutOfBounds", message: "The exit value is outside what the program allows." },
  0x7019: { name: "NoExitRequested", message: "No exit was requested for this position." },
  0x701a: { name: "MarkStale", message: "The pool's value is out of date. Try again in a moment." },
  0x701b: { name: "MarkOutOfBounds", message: "The pool mark is outside its bounds." },
  0x701c: { name: "NotionalTooSmall", message: "The smallest position is 20 USDC." },
  0x701d: { name: "PoolCash", message: "The pool does not have enough free cash for that right now." },
  0x701e: { name: "SampleTooSoon", message: "The last fixing sample is less than 10 seconds old." },
  0x701f: { name: "OutsideWindow", message: "Outside the fixing window." },
  0x7020: { name: "RedeemExpired", message: "The redemption request lapsed a day after it was ready: ask again." },
};

export const ERRORS: ErrorTable = { ...KIT_ERRORS, ...BUFFER_ERRORS };

/** The program error in a failed transaction or its logs, if it is one of ours. */
export const explain = (failure: unknown): ProgramError | null => programError(failure, ERRORS);
