import { ASSETS, CONSTANTS, USDC, exitCeilingAtoms, lockAtoms, mark, payoffAtoms, positionValue } from "@/clients/buffer/src/index.ts";
import type { Market, Quote } from "@/deploy/cloudflare/market.ts";
import { DAY } from "./model.ts";

// The tokenized stock is practice-only. It has no on-chain index or series.
export const practiceAssets = [...ASSETS, { symbol: "TSLA", name: "Tesla xStock" }] as const;
export type PracticeAsset = (typeof practiceAssets)[number];
type Symbol = PracticeAsset["symbol"];
export const buffers = { SOL: 1000, BTC: 500, TSLA: 1000 } as const;
export type Tick = Pick<Quote, "price" | "volBps" | "asOf">;
type Tape = Partial<Record<Symbol, Tick>>;
export type Example = { id: number; symbol: Symbol; amount: bigint; exiting: boolean; strike: number; opened: number; cap: number };

function valid(tick: Tick | undefined): tick is Tick {
  return !!tick && [tick.price, tick.volBps, tick.asOf].every(n => Number.isSafeInteger(n) && n > 0);
}

export function current(market: Market | null, now: number): Market {
  const fresh: Market = {};
  for (const {symbol} of practiceAssets) {
    const q = market?.[symbol];
    if (valid(q) && q.asOf >= now - 180 && q.asOf <= now + 30 && q.through >= (now - 10800) * 1000 &&
        q.through <= (now + 60) * 1000 && Array.isArray(q.points) && q.points.length >= 2 &&
        q.points.every(point => Array.isArray(point) && point[1] > 0 && point.every(Number.isFinite))) fresh[symbol] = q;
  }
  return fresh;
}

export function terms(symbol: Symbol, q?: Tick) {
  const buffer = buffers[symbol];
  return { buffer, cap: valid(q) ? modelCap(q.volBps / 1e4, 30, buffer) : 0 };
}

export type Event = (
  | { kind: "buy"; symbol: Symbol; amount: bigint }
  | { kind: "settle"; id: number; move: number }
  | { kind: "request" | "cancel" | "fill"; id: number }
  | { kind: "deposit" | "withdraw" | "provide"; amount: bigint }
  | { kind: "redeem" | "release" }
) & { market?: Tape };
export const initial = {
  cash: 1000n * USDC, wallet: 1000n * USDC, pool: 10000n * USDC,
  shares: 10000n * USDC, owned: 0n, redeeming: 0n, next: 1,
  open: [] as Example[], history: [] as { label: string; amount: bigint }[],
};
export type Ledger = typeof initial;

export function settlement(p: Example, move: number) {
  if (!Number.isInteger(move) || move < -100 || move > 100) throw Error("Choose a move between −100% and +100%.");
  return payoffAtoms(BigInt(100 + move), 100n, p.amount, buffers[p.symbol], p.cap);
}

export function valuation(p: Example, tick?: Tick) {
  if (!valid(tick) || tick.asOf < p.opened) return null;
  const life = 30 * DAY;
  const position = { notional: p.amount, bufferBps: buffers[p.symbol], capBps: p.cap,
    strike: BigInt(p.strike), life, expiry: BigInt(p.opened + life) };
  const price = BigInt(tick.price);
  const value = positionValue(position, { price, volBps: tick.volBps, fwdBps: 0 }, tick.asOf);
  const ceiling = exitCeilingAtoms(position, price, tick.asOf);
  const offer = BigInt(Math.floor(value * 0.9975));
  return { value: BigInt(Math.floor(value)), exit: offer < ceiling ? offer : ceiling };
}

export function balances(s: Ledger, market?: Tape) {
  const escrow = s.open.reduce((n, p) => n + p.amount, 0n);
  const locked = s.open.reduce((n, p) => n + lockAtoms(p.amount, p.cap), 0n);
  let nav: bigint | null = s.pool;
  for (const p of s.open) {
    const mark = valuation(p, market?.[p.symbol]);
    if (!mark) { nav = null; break; }
    nav += p.amount - mark.value;
  }
  return { locked, escrow, nav, mine: nav === null ? null : s.owned * nav / s.shares, available: s.pool - locked };
}

export function apply(s: Ledger, e: Event): Ledger {
  const t = { ...s };
  const { nav } = balances(s, e.market);
  const amount = "amount" in e ? e.amount : 0n;
  if ("amount" in e && (typeof amount !== "bigint" || amount <= 0n)) throw Error("Enter a positive amount.");
  let label: string;
  switch (e.kind) {
    case "buy": {
      if (!Object.hasOwn(buffers, e.symbol) || amount < CONSTANTS.MIN_NOTIONAL) throw Error("Choose a listed asset and at least 20 USDC.");
      if (s.open.length >= CONSTANTS.MAX_POSITIONS) throw Error("Settle a position before opening another.");
      const tick = e.market?.[e.symbol];
      const { cap } = terms(e.symbol, tick);
      if (!tick || !cap) throw Error("A current market quote is required.");
      t.open = [...s.open, { id: s.next, symbol: e.symbol, amount, exiting: false, strike: tick.price, opened: tick.asOf, cap }];
      t.next++;
      t.cash -= amount;
      label = "Opened " + e.symbol;
      break;
    }
    case "settle": case "request": case "cancel": case "fill": {
      const p = s.open.find(({ id }) => id === e.id);
      if (!p) throw Error("This position is already closed.");
      if (e.kind === "request" || e.kind === "cancel") {
        const exiting = e.kind === "request";
        if (p.exiting === exiting) throw Error("The request already changed.");
        t.open = s.open.map((item) => item === p ? { ...p, exiting } : item);
        label = (exiting ? "Exit requested · " : "Exit cancelled · ") + p.symbol;
      } else {
        if (e.kind === "fill" && !p.exiting) throw Error("Request an exit first.");
        const paid = e.kind === "settle" ? settlement(p, e.move) : valuation(p, e.market?.[p.symbol])?.exit;
        if (paid === undefined) throw Error("A current exit quote is required.");
        t.cash += paid;
        t.pool += p.amount - paid;
        t.open = s.open.filter((item) => item !== p);
        label = (e.kind === "settle" ? "Settled " : "Exited ") + p.symbol;
      }
      break;
    }
    case "withdraw":
    case "deposit": {
      const change = e.kind === "deposit" ? amount : -amount;
      t.wallet -= change;
      t.cash += change;
      label = change > 0n ? "Wallet deposit" : "Wallet withdrawal";
      break;
    }
    case "provide": {
      if (nav === null) throw Error("Wait for current pool marks.");
      const minted = amount * s.shares / nav;
      if (!minted) throw Error("Increase the amount to receive shares.");
      t.cash -= amount;
      t.pool += amount;
      t.shares += minted;
      t.owned += minted;
      label = "Added to pool";
      break;
    }
    case "redeem":
      if (!s.owned || s.redeeming) throw Error("No shares available to request.");
      t.redeeming = s.owned;
      label = "Redemption requested";
      break;
    case "release": {
      if (!s.redeeming) throw Error("Request redemption first.");
      if (nav === null) throw Error("Wait for current pool marks.");
      const value = s.redeeming * nav / s.shares;
      t.cash += value;
      t.pool -= value;
      t.shares -= s.redeeming;
      t.owned -= s.redeeming;
      t.redeeming = 0n;
      label = "Redeemed shares";
      break;
    }
    default: throw Error("Unknown practice action.");
  }
  if (t.cash < 0n || t.wallet < 0n) throw Error("That exceeds the available practice balance.");
  if (balances(t).locked * 10n > t.pool * 8n) throw Error("The pool needs to retain more capital.");
  t.history = [{ label, amount: t.cash - s.cash }, ...s.history].slice(0, 30);
  return t;
}

export function restore(events: string[]): Ledger {
  return events.reduce((s, raw) => apply(s, JSON.parse(raw, (key, v) => key === "amount" ? BigInt(v) : v)), initial);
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

// Use earlier peaks and troughs only. These are daily samples, not intraday extremes.
export function swings(points: Quote["points"]) {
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
