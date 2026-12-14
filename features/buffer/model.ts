/**
 * What the pages show, as pure functions of decoded accounts: which series
 * can be bought, what a cap means in dollars, what a position is worth.
 * No React and no network, so vitest covers all of it.
 */
import {
  CONSTANTS,
  OPCODE,
  exitCeilingAtoms,
  floorAtoms,
  lockAtoms,
  mark,
  payoff,
  payoffAtoms,
  positionValue,
  unpaid,
  type AssetPrice,
  type Board,
  type Pool,
  type Position,
  type Quote,
  type Receipt,
  type Series,
  type SeriesTable,
  type Ticket,
  type User,
} from "@/clients/buffer/src/index.ts";
import { TOKEN } from "./config.ts";

export const DAY = 86_400;

/** The buffer each listed asset is sold with, in bps: the service quotes one tier per asset. */
export const BUFFERS = { SOL: 1_000, BTC: 500 } as const;

/** USDC atoms as dollars, two decimals: `1234560000n` -> `"1,234.56"`. */
export function usd(atoms: bigint | number): string {
  const value = Number(atoms) / 1e6;
  return value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** An amount of the token as the pages write it: `1,234.56 test USDC`. The dollar sign is kept for prices of SOL and bitcoin. */
export const tokens = (atoms: bigint | number): string => `${usd(atoms)} ${TOKEN}`;

/** Basis points as a percentage: `1120` -> `"11.2%"`. */
export function pct(bps: number): string {
  const value = bps / 100;
  return `${Number.isInteger(value) ? value.toFixed(0) : value.toFixed(value * 10 === Math.round(value * 10) ? 1 : 2)}%`;
}

/** Dollars typed by a person as USDC atoms; `null` when it is not an amount. */
export function parseUsd(text: string): bigint | null {
  if (text.includes(",") && !/^\d{1,3}(,\d{3})+(\.\d{0,6})?$/.test(text.trim())) return null;
  const match = /^\s*(\d{1,12})(?:\.(\d{0,6}))?\s*$/.exec(text.replace(/,/g, ""));
  if (!match) return null;
  return BigInt(match[1]) * 1_000_000n + BigInt((match[2] ?? "").padEnd(6, "0"));
}

/** A loaded wallet without a receipt can open its account in the same deposit. */
export function depositNeeded(amount: bigint | null, cash: bigint | null, hasAccount: boolean): bigint {
  if (amount === null || amount < CONSTANTS.MIN_NOTIONAL || (hasAccount && cash === null)) return 0n;
  return amount > (cash ?? 0n) ? amount - (cash ?? 0n) : 0n;
}

export function freshPrice(price: AssetPrice | undefined, now: number): price is AssetPrice {
  return !!price && price.price > 0n && Math.abs(now - Number(price.publishTime)) <= CONSTANTS.MAX_PRICE_AGE;
}

/** pool::liability only requires a fresh mark when positions are open. */
export function freshPoolMark(pool: Pick<Pool, "locked" | "escrow">, board: Pick<Board, "markTime">, now: number): boolean {
  return pool.locked + pool.escrow === 0n || (board.markTime > 0n && Math.abs(now - Number(board.markTime)) <= CONSTANTS.MAX_MARK_AGE);
}

export interface Listing {
  slot: number;
  series: Series;
  quote: Quote | null;
  /** Seconds to expiry. */
  left: number;
}

/** The board's entry for a series, if it belongs to that listing. */
export function quoteOf(board: Board | null, slot: number, series: Series): Quote | null {
  const quote = board?.quotes[slot];
  return quote && quote.seriesId === series.id ? quote : null;
}

/** Every series of `asset` that can be bought now, the longest term first. */
export function buyable(table: SeriesTable | null, board: Board | null, asset: number, now: number): Listing[] {
  if (!table) return [];
  return table.series
    .map((series, slot) => ({ slot, series, quote: quoteOf(board, slot, series), left: Number(series.expiry) - now }))
    .filter(({ series }) => series.state === CONSTANTS.SERIES_OPEN && series.asset === asset && now < Number(series.buyUntil))
    .sort((a, b) => b.left - a.left);
}

/** The listing to offer for a term in days: the buyable series whose time left is nearest to it, within a day and a half. */
export function listingFor(listings: readonly Listing[], termDays: number): Listing | null {
  const near = listings
    .map((listing) => ({ listing, off: Math.abs(listing.left - termDays * DAY) }))
    .filter(({ off }) => off <= 1.5 * DAY)
    .sort((a, b) => a.off - b.off);
  return near[0]?.listing ?? null;
}

/** The keeper lists one series per asset a day, five minutes after 16:00 UTC (`LIST_AFTER` in `services/bufferd/src/keeper.rs`), and buying the last one ends at 16:00 UTC. */
export const NO_SERIES = "No series is open for buying right now. The service lists the next one at 16:05 UTC each day.";

export type Offer =
  | { ok: true; capBps: number; bufferBps: number; slot: number; expiry: number }
  | { ok: false; reason: string };

/**
 * What can be bought in `listing` at buffer tier `tier`, or why not. The
 * reasons are the program's own refusals (`Buy`), said before the wallet is
 * asked to sign.
 */
export function offer(listing: Listing | null, board: Board | null, tier: number, now: number): Offer {
  if (!board) return { ok: false, reason: "Waiting for the price board." };
  if (!listing) return { ok: false, reason: NO_SERIES };
  const price = board.assets[listing.series.asset];
  if (!freshPrice(price, now)) return { ok: false, reason: "Waiting for a fresh price." };
  const quote = listing.quote;
  if (!quote || Math.abs(now - Number(quote.quoteTime)) > CONSTANTS.MAX_QUOTE_AGE) return { ok: false, reason: "Waiting for a fresh cap quote." };
  const capBps = quote.capBps[tier] ?? 0;
  if (capBps === 0) return { ok: false, reason: "No series is open for buying right now: the pricing model has no cap to offer for this buffer." };
  return { ok: true, capBps, bufferBps: CONSTANTS.BUFFER_TIERS[tier], slot: listing.slot, expiry: Number(listing.series.expiry) };
}

/** A listed series as the Status page names it: an open one whose buying window has ended is "buying closed". */
export function seriesState(series: Pick<Series, "state" | "buyUntil">, now: number): string {
  if (series.state === CONSTANTS.SERIES_OPEN) return now < Number(series.buyUntil) ? "open" : "buying closed";
  return ["free", "open", "sampling", "settled", "returned"][series.state] ?? String(series.state);
}

/** What a buffer does, in words that cannot be read as a floor on the loss. */
export function bufferSentence(bufferBps: number): string {
  const points = pct(bufferBps).replace("%", "");
  return `The first ${points}% of a fall is absorbed. Beyond that you lose what the asset loses, less ${points} points.`;
}

/**
 * How a position is paid for, said wherever a visitor decides. The buyer is
 * charged nothing at purchase: `Buy` moves the notional into escrow and the
 * pool pays the protocol fee. The price is in the cap, which the service
 * quotes below its model's fair cap. An early exit is filled at the model's
 * value less `exitSpreadBps`, the figure the program's config publishes.
 */
export function pricingNote(exitSpreadBps: number | undefined): string {
  const spread = exitSpreadBps === undefined ? "the exit spread" : pct(exitSpreadBps);
  return `Nothing is charged when you buy. The cap you are offered is lower than the cap the service’s model calls fair, and that difference is how the pool is paid. Leaving early pays the model’s value of the position less ${spread}, so buying and leaving at once returns less than you paid.`;
}

/**
 * The two caps `pricingNote` speaks of, as figures: the model's fair cap
 * from `quotes` of `/api/service` and the cap on sale from the board.
 * `null` unless the service reports this series, in this slot, quoting
 * this very cap for this buffer. The service cuts a fair cap off at the
 * series limit (`to_bps` in `crates/pricing/src/cap.rs`), so a reading at
 * the limit is written "at least".
 */
export function capsLine(quotes: unknown, listing: Pick<Listing, "slot" | "series"> | null, bufferBps: number, capBps: number): string | null {
  if (!listing || !Array.isArray(quotes)) return null;
  type Tier = { bufferBps?: unknown; fairCapBps?: unknown; quotedCapBps?: unknown } | null;
  const entry = (quotes as ({ slot?: unknown; seriesId?: unknown; tiers?: unknown } | null)[]).find((q) => q?.slot === listing.slot && q?.seriesId === listing.series.id);
  const tier = Array.isArray(entry?.tiers) ? (entry.tiers as Tier[]).find((t) => t?.bufferBps === bufferBps && t?.quotedCapBps === capBps) : null;
  const fair = tier?.fairCapBps;
  if (typeof fair !== "number" || !Number.isInteger(fair) || fair <= capBps) return null;
  return `Today the model’s fair cap for this series is ${fair >= listing.series.maxCapBps ? "at least " : ""}${pct(fair)} and the cap on sale is ${pct(capBps)}.`;
}

/** What stands under "Exit now" on the Positions page: how an early exit is priced. */
export function exitNote(exitSpreadBps: number | undefined): string {
  return `An early exit is filled at the service’s model value of the position less ${exitSpreadBps === undefined ? "the exit spread" : pct(exitSpreadBps)}. That can be less than you paid.`;
}

/** Whether the service's report (`market` of `/api/service`) carries an on-chain price for any asset. Only then is GeckoTerminal credited. */
export function onchainUsed(market: unknown): boolean {
  return Array.isArray(market) && market.some((asset) => typeof (asset as { onchainPrice?: unknown } | null)?.onchainPrice === "number");
}

/**
 * What the pages say about the day's sponsored accounts, from
 * `opensLeftToday` of `GET /api/relay`; `null` while it is not known. The
 * relayer counts per UTC day (`worker/relayer.ts`).
 */
export function sponsoredLine(left: number | null | undefined): string | null {
  if (typeof left !== "number" || !Number.isInteger(left) || left < 0) return null;
  if (left === 0)
    return "No sponsored accounts are left today. The count resets at 00:00 UTC. Until then you can still read every page and use the payout calculator. Accounts that are already open are not affected.";
  return `${left} sponsored account${left === 1 ? "" : "s"} left today. The count resets at 00:00 UTC.`;
}

/** The cap to send as `minCapBps`: the cap shown less a tenth of a point, so a tick down between click and landing does not fail the buy. */
export const minCap = (capBps: number): number => Math.max(capBps - 10, 0);

export interface Outcome {
  label: string;
  /** The asset's move, as a fraction. */
  move: number;
  /** What the position pays, in atoms. */
  payout: bigint;
}

/** Three worked outcomes for a notional: a fall inside the buffer, a fall beyond it, and a rise beyond the cap. */
export function outcomes(notional: bigint, bufferBps: number, capBps: number): Outcome[] {
  const strike = 1_000_000_000n;
  const at = (move: number) => payoffAtoms(BigInt(Math.round(1e9 * (1 + move))), strike, notional, bufferBps, capBps);
  const inside = -bufferBps / 2 / 1e4;
  const beyond = -(bufferBps * 2) / 1e4;
  const above = (capBps * 1.5) / 1e4;
  return [
    { label: `If it falls ${pct(-inside * 1e4)}`, move: inside, payout: at(inside) },
    { label: `If it falls ${pct(-beyond * 1e4)}`, move: beyond, payout: at(beyond) },
    { label: `If it rises ${pct(above * 1e4)}`, move: above, payout: at(above) },
  ];
}

/** Points of the payoff diagram: `[price over strike, payout over notional]`, the four corners of its three segments. */
export function payoffCurve(bufferBps: number, capBps: number, from = 0.6, to = 1.4): [number, number][] {
  const [buffer, cap] = [bufferBps / 1e4, capBps / 1e4];
  const high = Math.max(to, 1 + cap + 0.1);
  return [from, 1 - buffer, 1, 1 + cap, high].map((q) => [q, payoff(q, buffer, cap)]);
}

export interface PositionView {
  index: number;
  asset: number;
  notional: bigint;
  bufferBps: number;
  capBps: number;
  /** The least and the most it can pay. */
  floor: bigint;
  most: bigint;
  /** An estimate from the board; `null` without a price. */
  value: number | null;
  /** Where `value` sits between the floor and the most, 0 to 1. */
  bar: number | null;
  /** The asset's move since the position opened, as a fraction. */
  move: number | null;
  daysLeft: number;
  /** Unix seconds. */
  expiry: number;
  /** Seconds to expiry, never negative. */
  left: number;
  exitRequested: boolean;
  minOut: bigint;
  /** The most the program lets an early exit pay at the current price. */
  exitCeiling: bigint | null;
  /** Prices sampled for the fixing so far, of the `CONSTANTS.MIN_SAMPLES` it needs. */
  fixN: number;
  /** The fixing and what this position pays at it, once the series has one. */
  settled: { price: bigint; payout: bigint } | null;
  /**
   * `"open"`, `"fixing"` (the last 30 minutes), `"settling"` (expired, no
   * fixing yet), `"settled"` (fixed, waiting to be paid into cash) or
   * `"returned"` (the fixing failed: principal back).
   */
  phase: "open" | "fixing" | "settling" | "settled" | "returned";
}

export function positionView(position: Position, index: number, table: SeriesTable | null, board: Board | null, now: number): PositionView | null {
  if (position.state === CONSTANTS.POSITION_EMPTY) return null;
  const current = table?.series[position.slot];
  const series = current?.id === position.seriesId ? current : undefined;
  const asset = series?.asset ?? -1;
  const price = board?.assets[asset];
  const priced = !!series && freshPrice(price, now);
  const floor = floorAtoms(position.notional, position.bufferBps);
  const most = position.notional + lockAtoms(position.notional, position.capBps);
  const value = priced ? positionValue(position, { price: price.price, volBps: price.volBps, fwdBps: price.fwdBps }, now) : null;
  const expiry = Number(position.expiry);
  const quote = series ? quoteOf(board, position.slot, series) : null;
  // A series is fixed only after its expiry.
  const settled =
    now >= expiry && series?.state === CONSTANTS.SERIES_SETTLED && quote && quote.settlePrice > 0n
      ? { price: quote.settlePrice, payout: payoffAtoms(quote.settlePrice, position.strike, position.notional, position.bufferBps, position.capBps) }
      : null;
  const phase =
    series?.state === CONSTANTS.SERIES_FALLBACK ? "returned" : settled ? "settled" : now >= expiry ? "settling" : now >= expiry - CONSTANTS.FIXING_WINDOW ? "fixing" : "open";
  return {
    index,
    asset,
    notional: position.notional,
    bufferBps: position.bufferBps,
    capBps: position.capBps,
    floor,
    most,
    value,
    bar: value === null ? null : Math.min(Math.max((value - Number(floor)) / Number(most - floor), 0), 1),
    move: priced ? Number(price.price) / Number(position.strike) - 1 : null,
    daysLeft: Math.max(expiry - now, 0) / DAY,
    expiry,
    left: Math.max(expiry - now, 0),
    exitRequested: position.state === CONSTANTS.POSITION_EXIT_REQUESTED,
    minOut: position.minOut,
    exitCeiling: priced ? exitCeilingAtoms(position, price.price, now) : null,
    fixN: quote?.fixN ?? 0,
    settled,
    phase,
  };
}

/**
 * The floor to ask for an early exit: the position's estimated value less
 * the quoter's spread and a further half percent of slack, never above the
 * program's ceiling. `null` when there is nothing to go on.
 */
export function exitFloor(view: PositionView, exitSpreadBps: number): bigint | null {
  if (view.value === null || view.exitCeiling === null || view.phase !== "open") return null;
  const ask = BigInt(Math.floor(view.value * (1 - exitSpreadBps / 1e4) * 0.995));
  const floor = ask < view.exitCeiling ? ask : view.exitCeiling;
  return floor > 0n ? floor : null;
}

/** Match the program's fee rounding and capital test before a buy reaches the signer. */
export function capacity(
  amount: bigint, capBps: number, series: Pick<Series, "openNotional" | "maxNotional" | "maxCapBps">,
  pool: Pick<Pool, "cash" | "locked">, limits: { protocolFeeBps: number; utilMaxBps: number },
): string | null {
  if (amount + series.openNotional > series.maxNotional) return "This amount exceeds the remaining series capacity.";
  if (capBps > series.maxCapBps) return "Waiting for a cap within the series limit.";
  const locked = lockAtoms(amount, capBps);
  const fee = amount * BigInt(limits.protocolFeeBps) / 10_000n;
  if (pool.cash < locked + fee) return "The pool has too little free capital for this position.";
  if ((pool.locked + locked) * 10_000n > (pool.cash + pool.locked - fee) * BigInt(limits.utilMaxBps))
    return "The pool would exceed its allocation limit. Try a smaller amount.";
  return null;
}

/** Time to expiry as a person reads it: days, then hours and minutes, then `mm:ss` in the last hour. */
export function timeLeft(seconds: number): string {
  const left = Math.max(Math.floor(seconds), 0);
  if (left >= DAY) return `${(left / DAY).toFixed(1)} days`;
  if (left >= 3_600) return `${Math.floor(left / 3_600)} h ${Math.floor((left % 3_600) / 60)} min`;
  return `${String(Math.floor(left / 60)).padStart(2, "0")}:${String(left % 60).padStart(2, "0")}`;
}

/**
 * Why `ReleaseAccount` and `CloseAccount` would refuse this account, or
 * `null` when it can be closed: no cash, no positions, no pool shares,
 * every withdrawal paid and nothing the next checkpoint still has to write.
 */
export function closeBlocked(user: User | null, receipt: Receipt | null, ticket: Ticket | null, cash: bigint | null): string | null {
  if (!receipt) return "There is no account to close.";
  if (!user || !ticket || cash === null) return "Waiting for your rollup account.";
  if (user.positions.some((p) => p.state !== CONSTANTS.POSITION_EMPTY)) return "Exit or settle every position first.";
  if (user.lpShares > 0n) return "Redeem your pool shares first.";
  if (cash !== 0n) return "Withdraw your cash first.";
  if (unpaid(receipt, ticket) > 0n) return "A withdrawal is still on its way to your wallet.";
  if (user.flags & CONSTANTS.USER_DIRTY || user.cash !== 0n || ticket.requestedTotal !== user.withdrawDebitedTotal) return "Waiting for the next checkpoint to record the empty account.";
  return null;
}

const OPCODE_LABELS: Record<number, string> = {
  [OPCODE.OPEN_ACCOUNT]: "Account opened",
  [OPCODE.DEPOSIT]: "Deposit",
  [OPCODE.BUY]: "Buy",
  [OPCODE.REQUEST_EXIT]: "Exit requested",
  [OPCODE.CANCEL_EXIT]: "Exit cancelled",
  [OPCODE.FILL_EXIT]: "Exit filled",
  [OPCODE.SETTLE_POSITION]: "Position settled",
  [OPCODE.LP_DEPOSIT]: "Added to the pool",
  [OPCODE.LP_REQUEST_REDEEM]: "Redemption requested",
  [OPCODE.LP_REDEEM]: "Redeemed from the pool",
  [OPCODE.CHECKPOINT_USER]: "Checkpoint",
  [OPCODE.REQUEST_WITHDRAWAL]: "Withdrawal requested",
  [OPCODE.PAY_WITHDRAWAL]: "Withdrawal paid",
  [OPCODE.COLLECT_FEES]: "Fees collected",
  [OPCODE.DONATE]: "Donation to the pool",
  [OPCODE.RELEASE_ACCOUNT]: "Account released",
  [OPCODE.CLOSE_ACCOUNT]: "Account closed",
};

/** What a transaction did, from the first data byte of each of the program's instructions in it. */
export function opcodeLabel(opcodes: readonly number[]): string {
  const names = [...new Set(opcodes.map((code) => OPCODE_LABELS[code] ?? `Instruction ${code}`))];
  return names.length ? names.join(", ") : "Transaction";
}

// Same zero-drift Black-76 price test as pricing::cap, searching whole 10 bp increments.
export function modelCap(vol: number, days: number, bufferBps: number) {
  const margin = Math.max(0.1, 0.15 * vol);
  let lo = 0, hi = 1001;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    const feasible = [vol - margin, vol, vol + margin].every(sigma =>
      mark(1, bufferBps / 10000, mid / 1000, sigma, 0, days / 365) <= 1 - 0.0045);
    if (feasible) lo = mid;
    else hi = mid;
  }
  return lo >= 20 ? lo * 10 : 0;
}

// The program floors the payout, so a size rounded up by one atom can exceed the loss budget.
export function sizeForLoss(loss: bigint, buffer: number, cash: bigint) {
  if (loss < 0n || cash < 0n || !Number.isInteger(buffer) || buffer < 0 || buffer >= 10000) throw Error("Invalid risk limit.");
  const size = loss * 10000n / BigInt(10000 - buffer);
  return (size < cash ? size : cash) / 10000n * 10000n;
}

// Use earlier peaks and troughs only. These are samples, not intraday extremes.
export function swings(points: readonly (readonly [number, number])[]) {
  if (points.length < 2) return [];
  let low = points[0], high = low, last = -1;
  let fall = { move: 0, from: 0, to: 0 }, rise = fall;
  for (const [time, value] of points) {
    if (!Number.isSafeInteger(time) || time <= last || time > 8.64e15 || !Number.isFinite(value) || value <= 0) return [];
    last = time;
    const down = (value / high[1] - 1) * 100;
    const up = (value / low[1] - 1) * 100;
    if (down < fall.move) fall = { move: down, from: high[0], to: time };
    if (up > rise.move) rise = { move: up, from: low[0], to: time };
    if (value > high[1]) high = [time, value];
    if (value < low[1]) low = [time, value];
  }
  return [fall, rise].filter(s => Number.isFinite(s.move) && Math.abs(s.move) >= 0.005);
}
