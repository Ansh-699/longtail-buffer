/**
 * What the pages show, as pure functions of decoded accounts: which series
 * can be bought, what a cap means in dollars, what a position is worth.
 * No React and no network, so vitest covers all of it.
 */
import {
  CONSTANTS,
  exitCeilingAtoms,
  floorAtoms,
  lockAtoms,
  payoff,
  payoffAtoms,
  positionValue,
  type AssetPrice,
  type Board,
  type Pool,
  type Position,
  type Quote,
  type Series,
  type SeriesTable,
} from "@/clients/buffer/src/index.ts";

export const DAY = 86_400;

/** USDC atoms as dollars, two decimals: `1234560000n` -> `"1,234.56"`. */
export function usd(atoms: bigint | number): string {
  const value = Number(atoms) / 1e6;
  return value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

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

export type Offer =
  | { ok: true; capBps: number; bufferBps: number; slot: number; expiry: number }
  | { ok: false; reason: string };

/**
 * What can be bought in `listing` at buffer tier `tier`, or why not. The
 * reasons are the program's own refusals (`Buy`), said before the wallet is
 * asked to sign.
 */
export function offer(listing: Listing | null, board: Board | null, tier: number, now: number): Offer {
  if (!listing || !board) return { ok: false, reason: "No series is open for this term right now." };
  const price = board.assets[listing.series.asset];
  if (!freshPrice(price, now)) return { ok: false, reason: "Waiting for a fresh price." };
  const quote = listing.quote;
  if (!quote || Math.abs(now - Number(quote.quoteTime)) > CONSTANTS.MAX_QUOTE_AGE) return { ok: false, reason: "Waiting for a fresh cap quote." };
  const capBps = quote.capBps[tier] ?? 0;
  if (capBps === 0) return { ok: false, reason: "This buffer is not on offer for this asset right now." };
  return { ok: true, capBps, bufferBps: CONSTANTS.BUFFER_TIERS[tier], slot: listing.slot, expiry: Number(listing.series.expiry) };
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
  exitRequested: boolean;
  minOut: bigint;
  /** The most the program lets an early exit pay at the current price. */
  exitCeiling: bigint | null;
  /** `"open"`, `"fixing"` (the last 30 minutes), `"settling"` or `"returned"` (the fixing failed: principal back). */
  phase: "open" | "fixing" | "settling" | "returned";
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
  const phase =
    series?.state === CONSTANTS.SERIES_FALLBACK ? "returned" : now >= expiry ? "settling" : now >= expiry - CONSTANTS.FIXING_WINDOW ? "fixing" : "open";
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
    exitRequested: position.state === CONSTANTS.POSITION_EXIT_REQUESTED,
    minOut: position.minOut,
    exitCeiling: priced ? exitCeilingAtoms(position, price.price, now) : null,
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
