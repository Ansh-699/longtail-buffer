/**
 * The program's opcodes and limits. `test/fixtures.test.ts` fails when any
 * of them differs from what the Rust program was built with.
 */
import { address } from "@solana/kit";

/** First byte of every instruction. */
export const OPCODE = {
  INIT_CONFIG: 0,
  SET_ROLES: 1,
  SET_PAUSE: 2,
  INIT_SINGLETONS: 3,
  OPEN_ACCOUNT: 4,
  DEPOSIT: 5,
  INIT_BOARD: 6,
  LIST_SERIES: 7,
  POST_PRICE: 8,
  POST_QUOTES: 9,
  BUY: 10,
  REQUEST_EXIT: 11,
  CANCEL_EXIT: 12,
  FILL_EXIT: 13,
  SAMPLE: 14,
  FINALIZE: 15,
  SETTLE_POSITION: 16,
  POST_POOL_MARK: 17,
  LP_DEPOSIT: 18,
  LP_REQUEST_REDEEM: 19,
  LP_REDEEM: 20,
  BEGIN_CHECKPOINT: 21,
  CHECKPOINT_USER: 22,
  FINISH_CHECKPOINT: 23,
  REQUEST_WITHDRAWAL: 24,
  PAY_WITHDRAWAL: 25,
  SCHEDULE_SAMPLE: 26,
  COLLECT_FEES: 27,
  DONATE: 28,
  RELEASE_ACCOUNT: 29,
  CLOSE_ACCOUNT: 30,
  SET_ASSET: 31,
} as const;

export const CONSTANTS = {
  MAX_ASSETS: 16,
  MAX_SERIES: 128,
  MAX_POSITIONS: 8,
  /** The buffers a position can have, in bps. `Buy` names one by index. */
  BUFFER_TIERS: [500, 1_000, 2_000],
  /** Seconds after which a price, a quote and the pool mark are stale. */
  MAX_PRICE_AGE: 10,
  MAX_QUOTE_AGE: 30,
  MAX_MARK_AGE: 120,
  /** The fixing is sampled over the last 30 minutes; buying and exits end when it starts. */
  FIXING_WINDOW: 1_800,
  /** An early exit's time-value allowance grows from nothing to half the lock over this many seconds after purchase. */
  EXIT_RAMP: 1_296_000,
  SAMPLE_SPACING: 10,
  MIN_SAMPLES: 108,
  /** A series still short of samples this long after expiry returns principal. */
  FALLBACK_AFTER: 86_400,
  /** A pool redemption request can be completed for this long once its delay has passed, then lapses. */
  REDEEM_WINDOW: 86_400,
  SCHEDULE_LEAD: 60,
  MAX_QUOTES_PER_POST: 32,
  MAX_FWD_BPS: 4_000,
  /** 20 USDC. */
  MIN_NOTIONAL: 20_000_000n,
  DEAD_SHARES: 1_000_000n,
  /** Lamports the checkpoint account takes into the rollup at `InitSingletons`. */
  SPONSOR_LAMPORTS: 867_200n,
  PAUSE_DEPOSITS: 1,
  PAUSE_TRADING: 2,
  PAUSE_WITHDRAWALS: 4,
  POSITION_EMPTY: 0,
  POSITION_OPEN: 1,
  POSITION_EXIT_REQUESTED: 2,
  SERIES_FREE: 0,
  SERIES_OPEN: 1,
  SERIES_SAMPLING: 2,
  SERIES_SETTLED: 3,
  SERIES_FALLBACK: 4,
  USER_DIRTY: 1,
  /** The ticket holds withdrawals no commit carried yet: the next checkpoint commits it. */
  USER_TICKET_AHEAD: 2,
} as const;

/** MagicBlock's Hydra crank program in the rollup. */
export const HYDRA_PROGRAM_ID = address("eHyd5BU8QffvHi4GnXwxrK4WpS7pM2x9UGKHBWii7mf");

/** USDC atoms per USDC, and micro-dollars per dollar of price. */
export const USDC = 1_000_000n;

/** The assets the service lists, by their index in `Config.assets` and on the board. */
export const ASSETS = [
  { index: 0, symbol: "SOL", name: "Solana", coingeckoId: "solana" },
  { index: 1, symbol: "BTC", name: "Bitcoin", coingeckoId: "bitcoin" },
] as const;
export type AssetInfo = (typeof ASSETS)[number];
