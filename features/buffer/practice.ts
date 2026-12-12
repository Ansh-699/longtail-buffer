import { CONSTANTS, USDC, exitCeilingAtoms, lockAtoms, mark, payoffAtoms, type AssetInfo } from "@/clients/buffer/src/index.ts";
import { DAY } from "./model.ts";

type Symbol = AssetInfo["symbol"];
export const sampleTerms = {
  SOL: { buffer: 1000, cap: 1120, vol: 0.8 },
  BTC: { buffer: 500, cap: 530, vol: 0.45 },
} as const;
export type Example = { id: number; symbol: Symbol; amount: bigint; exiting: boolean };
export type Event =
  | { kind: "buy"; symbol: Symbol; amount: bigint }
  | { kind: "settle"; id: number; move: number }
  | { kind: "request" | "cancel" | "fill"; id: number }
  | { kind: "deposit" | "withdraw" | "provide"; amount: bigint }
  | { kind: "redeem" | "release" };
export const initial = {
  cash: 1000n * USDC, wallet: 1000n * USDC, pool: 10000n * USDC,
  shares: 10000n * USDC, owned: 0n, redeeming: 0n, next: 1,
  open: [] as Example[], history: [] as { label: string; amount: bigint }[],
};
export type Ledger = typeof initial;

export function settlement(p: Example, move: number) {
  if (!Number.isInteger(move) || move < -100 || move > 100) throw Error("Choose a move between −100% and +100%.");
  const { buffer, cap } = sampleTerms[p.symbol];
  return payoffAtoms(BigInt(100 + move), 100n, p.amount, buffer, cap);
}

// A halfway exit at an unchanged spot, with 25 basis points of spread.
function halfway(p: Example) {
  const { buffer, cap, vol } = sampleTerms[p.symbol];
  return Number(p.amount) * mark(1, buffer / 10000, cap / 10000, vol, 0, 15 / 365);
}
export function earlyExit(p: Example) {
  const { buffer, cap } = sampleTerms[p.symbol];
  const ceiling = exitCeilingAtoms({ notional: p.amount, bufferBps: buffer, capBps: cap, strike: 100n, life: 30 * DAY, expiry: BigInt(30 * DAY) }, 100n, 15 * DAY);
  const offer = BigInt(Math.floor(halfway(p) * 0.9975));
  return offer < ceiling ? offer : ceiling;
}

export function balances(s: Ledger) {
  const escrow = s.open.reduce((n, p) => n + p.amount, 0n);
  const locked = s.open.reduce((n, p) => n + lockAtoms(p.amount, sampleTerms[p.symbol].cap), 0n);
  const nav = s.open.reduce((n, p) => n + p.amount - BigInt(Math.floor(halfway(p))), s.pool);
  return { locked, escrow, nav, mine: s.owned * nav / s.shares, available: s.pool - locked };
}

export function apply(s: Ledger, e: Event): Ledger {
  const t = { ...s };
  const { nav } = balances(s);
  const amount = "amount" in e ? e.amount : 0n;
  if ("amount" in e && (typeof amount !== "bigint" || amount <= 0n)) throw Error("Enter a positive amount.");
  let label: string;
  switch (e.kind) {
    case "buy":
      if (!Object.hasOwn(sampleTerms, e.symbol) || amount < CONSTANTS.MIN_NOTIONAL) throw Error("Choose SOL or BTC and at least 20 USDC.");
      if (s.open.length >= CONSTANTS.MAX_POSITIONS) throw Error("Settle a position before opening another.");
      t.open = [...s.open, { id: s.next, symbol: e.symbol, amount, exiting: false }];
      t.next++;
      t.cash -= amount;
      label = "Opened " + e.symbol;
      break;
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
        const paid = e.kind === "settle" ? settlement(p, e.move) : earlyExit(p);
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
