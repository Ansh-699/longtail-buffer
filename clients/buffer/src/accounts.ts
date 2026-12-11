/**
 * Account layouts and decoders. `LAYOUTS` is the Rust `repr(C)` structs'
 * sizes and field offsets; `test/fixtures.test.ts` compares it with what the
 * program was built with and decodes real account bytes with it.
 *
 * Money is USDC atoms and prices are micro-dollars, both as `bigint`.
 */
import { view, type View } from "rollup-kit-web";

import { CONSTANTS } from "./constants.ts";

export const LAYOUTS = {
  AssetConfig: { size: 16, fields: { enabled: 0, settle_source: 1, max_cap_bps: 2, max_series_notional: 8 } },
  Config: {
    size: 640,
    fields: {
      pause: 12,
      admin: 16,
      guardian: 48,
      reporters: 80,
      keeper: 144,
      treasury: 176,
      mint: 208,
      vault: 240,
      validator: 272,
      protocol_fee_bps: 304,
      exit_spread_bps: 306,
      util_max_bps: 308,
      redeem_delay_s: 312,
      withdraw_fee: 320,
      assets: 328,
    },
  },
  Receipt: { size: 96, fields: { owner: 16, deposited_total: 48, paid_total: 56, payer: 64 } },
  Position: {
    size: 48,
    fields: { series_id: 0, slot: 4, state: 5, buffer_bps: 6, cap_bps: 8, life: 12, notional: 16, strike: 24, expiry: 32, min_out: 40 },
  },
  User: {
    size: 512,
    fields: {
      owner: 16,
      cash: 48,
      credited_deposits: 56,
      withdraw_debited_total: 64,
      ckpt_id: 72,
      ckpt_limit: 80,
      ckpt_deposits: 88,
      lp_shares: 96,
      lp_redeem_shares: 104,
      lp_redeem_at: 112,
      flags: 120,
      positions: 128,
    },
  },
  Ticket: { size: 80, fields: { owner: 16, requested_total: 48, paid_period: 56 } },
  Checkpoint: {
    size: 80,
    fields: { in_progress: 10, complete_id: 16, pending_id: 24, finished_at: 32, users_written: 40, dirty_users: 48, dirty_remaining: 56, board_nonce: 64 },
  },
  Pool: { size: 160, fields: { cash: 16, locked: 24, escrow: 32, min_liability: 40, shares: 48, fees_owed: 56 } },
  Series: {
    size: 64,
    fields: { id: 0, asset: 4, state: 5, max_cap_bps: 6, expiry: 8, buy_until: 16, open_notional: 24, max_notional: 32, positions: 40, crank_nonce: 48 },
  },
  SeriesTable: { size: 8208, fields: { next_id: 12, series: 16 } },
  AssetPrice: { size: 40, fields: { slot: 0, vol_bps: 32, fwd_bps: 36 } },
  Quote: {
    size: 48,
    fields: { cap_bps: 0, fix_n: 8, series_id: 12, quote_time: 16, fix_sum: 24, last_sample: 32, settle_price: 40 },
  },
  Board: { size: 6816, fields: { liability_mark: 16, mark_time: 24, assets: 32, quotes: 672 } },
} as const;

export const DISC = {
  Config: "BUFCONFG",
  Receipt: "BUFRCPT_",
  User: "BUFUSER_",
  Ticket: "BUFTICKT",
  Checkpoint: "BUFCKPT_",
  Pool: "BUFPOOL_",
  SeriesTable: "BUFSERIE",
  Board: "BUFBOARD",
} as const;

const open = (bytes: Uint8Array, name: keyof typeof DISC) => view(bytes, LAYOUTS[name].size, DISC[name]);
/** A nonce, copied out of the account's bytes. */
const nonce = (s: View, o: number) => Uint8Array.from(s.slice(o, 8));
const range = (count: number) => Array.from({ length: count }, (_, i) => i);

export interface AssetConfig {
  enabled: number;
  /** Where settlement prices come from: 0 = the reporter's board. */
  settleSource: number;
  maxCapBps: number;
  maxSeriesNotional: bigint;
}

export function decodeConfig(bytes: Uint8Array) {
  const s = open(bytes, "Config");
  const f = LAYOUTS.Config.fields;
  const a = LAYOUTS.AssetConfig;
  return {
    pause: s.u8(f.pause),
    admin: s.key(f.admin),
    guardian: s.key(f.guardian),
    reporters: [s.key(f.reporters), s.key(f.reporters + 32)],
    keeper: s.key(f.keeper),
    treasury: s.key(f.treasury),
    mint: s.key(f.mint),
    vault: s.key(f.vault),
    /** All zeros (the system program's address) in local mode. */
    validator: s.key(f.validator),
    protocolFeeBps: s.u16(f.protocol_fee_bps),
    exitSpreadBps: s.u16(f.exit_spread_bps),
    utilMaxBps: s.u16(f.util_max_bps),
    redeemDelayS: s.u32(f.redeem_delay_s),
    withdrawFee: s.u64(f.withdraw_fee),
    assets: range(CONSTANTS.MAX_ASSETS).map((i): AssetConfig => {
      const o = f.assets + i * a.size;
      return {
        enabled: s.u8(o + a.fields.enabled),
        settleSource: s.u8(o + a.fields.settle_source),
        maxCapBps: s.u16(o + a.fields.max_cap_bps),
        maxSeriesNotional: s.u64(o + a.fields.max_series_notional),
      };
    }),
  };
}
export type Config = ReturnType<typeof decodeConfig>;

export function decodeReceipt(bytes: Uint8Array) {
  const s = open(bytes, "Receipt");
  const f = LAYOUTS.Receipt.fields;
  return { owner: s.key(f.owner), depositedTotal: s.u64(f.deposited_total), paidTotal: s.u64(f.paid_total), payer: s.key(f.payer) };
}
export type Receipt = ReturnType<typeof decodeReceipt>;

export interface Position {
  seriesId: number;
  /** Index of the series in the table. */
  slot: number;
  /** `POSITION_EMPTY`, `POSITION_OPEN` or `POSITION_EXIT_REQUESTED`. */
  state: number;
  bufferBps: number;
  capBps: number;
  /** Seconds from the purchase to expiry: the position's age is this less the time left. */
  life: number;
  notional: bigint;
  /** The board price when the position opened. */
  strike: bigint;
  expiry: bigint;
  minOut: bigint;
}

function position(s: View, o: number): Position {
  const f = LAYOUTS.Position.fields;
  return {
    seriesId: s.u32(o + f.series_id),
    slot: s.u8(o + f.slot),
    state: s.u8(o + f.state),
    bufferBps: s.u16(o + f.buffer_bps),
    capBps: s.u16(o + f.cap_bps),
    life: s.u32(o + f.life),
    notional: s.u64(o + f.notional),
    strike: s.u64(o + f.strike),
    expiry: s.i64(o + f.expiry),
    minOut: s.u64(o + f.min_out),
  };
}

export function decodeUser(bytes: Uint8Array) {
  const s = open(bytes, "User");
  const f = LAYOUTS.User.fields;
  return {
    owner: s.key(f.owner),
    /** Before deposits made since the account was last touched are credited: see `cashDue`. */
    cash: s.i64(f.cash),
    creditedDeposits: s.u64(f.credited_deposits),
    withdrawDebitedTotal: s.u64(f.withdraw_debited_total),
    ckptId: s.u64(f.ckpt_id),
    ckptLimit: s.u64(f.ckpt_limit),
    ckptDeposits: s.u64(f.ckpt_deposits),
    lpShares: s.u64(f.lp_shares),
    lpRedeemShares: s.u64(f.lp_redeem_shares),
    lpRedeemAt: s.i64(f.lp_redeem_at),
    flags: s.u8(f.flags),
    positions: range(CONSTANTS.MAX_POSITIONS).map((i) => position(s, f.positions + i * LAYOUTS.Position.size)),
  };
}
export type User = ReturnType<typeof decodeUser>;

export function decodeTicket(bytes: Uint8Array) {
  const s = open(bytes, "Ticket");
  const f = LAYOUTS.Ticket.fields;
  return { owner: s.key(f.owner), requestedTotal: s.u64(f.requested_total), paidPeriod: s.u64(f.paid_period) };
}
export type Ticket = ReturnType<typeof decodeTicket>;

export function decodeCheckpoint(bytes: Uint8Array) {
  const s = open(bytes, "Checkpoint");
  const f = LAYOUTS.Checkpoint.fields;
  return {
    inProgress: s.u8(f.in_progress),
    completeId: s.u64(f.complete_id),
    pendingId: s.u64(f.pending_id),
    finishedAt: s.i64(f.finished_at),
    usersWritten: s.u64(f.users_written),
    dirtyUsers: s.u64(f.dirty_users),
    dirtyRemaining: s.u64(f.dirty_remaining),
    /** The board's last seed (`boardPda`); all zeros while there is no board. */
    boardNonce: nonce(s, f.board_nonce),
  };
}
export type Checkpoint = ReturnType<typeof decodeCheckpoint>;

export function decodePool(bytes: Uint8Array) {
  const s = open(bytes, "Pool");
  const f = LAYOUTS.Pool.fields;
  return {
    /** Free capital. */
    cash: s.i64(f.cash),
    /** Sum of open positions' largest gains. */
    locked: s.u64(f.locked),
    /** Sum of open positions' notionals. */
    escrow: s.u64(f.escrow),
    /** The least the pool can owe open positions. */
    minLiability: s.u64(f.min_liability),
    shares: s.u64(f.shares),
    feesOwed: s.u64(f.fees_owed),
  };
}
export type Pool = ReturnType<typeof decodePool>;

export interface Series {
  id: number;
  asset: number;
  /** `SERIES_FREE` .. `SERIES_FALLBACK`. */
  state: number;
  maxCapBps: number;
  expiry: bigint;
  buyUntil: bigint;
  openNotional: bigint;
  maxNotional: bigint;
  positions: number;
  /** The last 8 bytes of the sample crank's seed (`sampleCrank`); all zeros until the listing has its crank. */
  crankNonce: Uint8Array;
}

export function decodeSeriesTable(bytes: Uint8Array) {
  const s = open(bytes, "SeriesTable");
  const f = LAYOUTS.Series.fields;
  return {
    nextId: s.u32(LAYOUTS.SeriesTable.fields.next_id),
    series: range(CONSTANTS.MAX_SERIES).map((i): Series => {
      const o = LAYOUTS.SeriesTable.fields.series + i * LAYOUTS.Series.size;
      return {
        id: s.u32(o + f.id),
        asset: s.u8(o + f.asset),
        state: s.u8(o + f.state),
        maxCapBps: s.u16(o + f.max_cap_bps),
        expiry: s.i64(o + f.expiry),
        buyUntil: s.i64(o + f.buy_until),
        openNotional: s.u64(o + f.open_notional),
        maxNotional: s.u64(o + f.max_notional),
        positions: s.u32(o + f.positions),
        crankNonce: nonce(s, o + f.crank_nonce),
      };
    }),
  };
}
export type SeriesTable = ReturnType<typeof decodeSeriesTable>;

export interface AssetPrice {
  /** Micro-dollars; 0 = never posted. */
  price: bigint;
  confidence: bigint;
  publishTime: bigint;
  sequence: bigint;
  /** Annualised volatility the caps were priced with, in bps. */
  volBps: number;
  /** Annual forward drift, in bps; may be negative. */
  fwdBps: number;
}

export interface Quote {
  /** The cap on offer per buffer tier; 0 = not on offer. */
  capBps: number[];
  fixN: number;
  /** The listing this entry belongs to; an entry of another listing counts as empty. */
  seriesId: number;
  quoteTime: bigint;
  fixSum: bigint;
  lastSample: bigint;
  /** The fixing; 0 = none yet. */
  settlePrice: bigint;
}

/** The board: reference data that lives only in the rollup. */
export function decodeBoard(bytes: Uint8Array) {
  const s = open(bytes, "Board");
  const f = LAYOUTS.Board.fields;
  const a = LAYOUTS.AssetPrice;
  const t = LAYOUTS.Quote;
  return {
    liabilityMark: s.u64(f.liability_mark),
    markTime: s.i64(f.mark_time),
    assets: range(CONSTANTS.MAX_ASSETS).map((i): AssetPrice => {
      const o = f.assets + i * a.size;
      return {
        price: s.i64(o),
        confidence: s.u64(o + 8),
        publishTime: s.i64(o + 16),
        sequence: s.u64(o + 24),
        volBps: s.u32(o + a.fields.vol_bps),
        fwdBps: s.v.getInt32(o + a.fields.fwd_bps, true),
      };
    }),
    quotes: range(CONSTANTS.MAX_SERIES).map((i): Quote => {
      const o = f.quotes + i * t.size;
      return {
        capBps: [0, 2, 4].map((at) => s.u16(o + t.fields.cap_bps + at)),
        fixN: s.u32(o + t.fields.fix_n),
        seriesId: s.u32(o + t.fields.series_id),
        quoteTime: s.i64(o + t.fields.quote_time),
        fixSum: s.u64(o + t.fields.fix_sum),
        lastSample: s.i64(o + t.fields.last_sample),
        settlePrice: s.u64(o + t.fields.settle_price),
      };
    }),
  };
}
export type Board = ReturnType<typeof decodeBoard>;

/**
 * The cash a user can spend now: what the account holds, plus deposits the
 * rollup has not credited yet, less withdrawals the ticket records and the
 * account does not. The program applies both before every instruction.
 */
export function cashDue(user: User, receipt: Receipt, ticket: Ticket): bigint {
  const credit = receipt.depositedTotal > user.creditedDeposits ? receipt.depositedTotal - user.creditedDeposits : 0n;
  const debit = ticket.requestedTotal > user.withdrawDebitedTotal ? ticket.requestedTotal - user.withdrawDebitedTotal : 0n;
  return user.cash + credit - debit;
}

/** Requested withdrawals mainnet has not paid yet. */
export const unpaid = (receipt: Receipt, ticket: Ticket): bigint =>
  ticket.requestedTotal > receipt.paidTotal ? ticket.requestedTotal - receipt.paidTotal : 0n;

/**
 * The pool's net asset value and the value of one share (in atoms per
 * 1e6 shares), from the board's mark held inside its bounds as the program
 * holds it.
 */
export function poolNav(pool: Pool, board: Pick<Board, "liabilityMark">) {
  const most = pool.locked + pool.escrow;
  const liability = board.liabilityMark < pool.minLiability ? pool.minLiability : board.liabilityMark > most ? most : board.liabilityMark;
  const nav = pool.cash + BigInt(most) - liability;
  const capital = pool.cash + BigInt(pool.locked);
  return {
    nav,
    liability,
    sharePrice: pool.shares > 0n ? (nav * 1_000_000n) / pool.shares : 1_000_000n,
    /** Locked capital over all pool capital, in bps. */
    utilisationBps: capital > 0n ? Number((pool.locked * 10_000n) / capital) : 0,
  };
}
