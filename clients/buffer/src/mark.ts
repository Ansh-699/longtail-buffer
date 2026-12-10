/**
 * What a position pays and what it is worth before expiry: the twin of
 * `crates/pricing` (floating point, for display) and of the program's
 * `payoff.rs` (integers, the one that moves money). `test/mark.test.ts`
 * reproduces the golden vectors of both.
 */
import { CONSTANTS } from "./constants.ts";

/** Standard normal distribution function (Hart, as given by West 2005): the coefficients of `black76.rs`. */
export function normCdf(x: number): number {
  const a = Math.abs(x);
  let c: number;
  if (a > 37) {
    c = 0;
  } else {
    const e = Math.exp((-a * a) / 2);
    if (a < 7.07106781186547) {
      let n = 3.52624965998911e-2 * a + 0.700383064443688;
      n = n * a + 6.37396220353165;
      n = n * a + 33.912866078383;
      n = n * a + 112.079291497871;
      n = n * a + 221.213596169931;
      n = n * a + 220.206867912376;
      let d = 8.83883476483184e-2 * a + 1.75566716318264;
      d = d * a + 16.064177579207;
      d = d * a + 86.7807322029461;
      d = d * a + 296.564248779674;
      d = d * a + 637.333633378831;
      d = d * a + 793.826512519948;
      d = d * a + 440.413735824752;
      c = (e * n) / d;
    } else {
      let b = a + 0.65;
      b = a + 4 / b;
      b = a + 3 / b;
      b = a + 2 / b;
      b = a + 1 / b;
      c = e / b / 2.506628274631;
    }
  }
  return x > 0 ? 1 - c : c;
}

const degenerate = (forward: number, strike: number, vol: number, t: number) => !(vol > 0 && t > 0 && forward > 0 && strike > 0);

function d1(forward: number, strike: number, vol: number, t: number): number {
  const s = vol * Math.sqrt(t);
  return (Math.log(forward / strike) + (s * s) / 2) / s;
}

/** Undiscounted Black-76 call on a forward, `t` years out. */
export function call(forward: number, strike: number, vol: number, t: number): number {
  if (degenerate(forward, strike, vol, t)) return Math.max(forward - strike, 0);
  const a = d1(forward, strike, vol, t);
  return forward * normCdf(a) - strike * normCdf(a - vol * Math.sqrt(t));
}

export function put(forward: number, strike: number, vol: number, t: number): number {
  if (degenerate(forward, strike, vol, t)) return Math.max(strike - forward, 0);
  const a = d1(forward, strike, vol, t);
  return strike * normCdf(-(a - vol * Math.sqrt(t))) - forward * normCdf(-a);
}

export function callDelta(forward: number, strike: number, vol: number, t: number): number {
  if (degenerate(forward, strike, vol, t)) return forward > strike ? 1 : 0;
  return normCdf(d1(forward, strike, vol, t));
}

/** What a position pays at expiry per unit of notional; `q` is the settlement price over the strike. */
export function payoff(q: number, buffer: number, cap: number): number {
  if (q >= 1 + cap) return 1 + cap;
  if (q >= 1) return q;
  if (q >= 1 - buffer) return 1;
  return q + buffer;
}

/** What a position is worth `t` years before expiry, per unit of notional. Between `buffer` and `1 + cap`. */
export function mark(q: number, buffer: number, cap: number, vol: number, drift: number, t: number): number {
  const forward = q * Math.exp(drift * Math.max(t, 0));
  return 1 + call(forward, 1, vol, t) - call(forward, 1 + cap, vol, t) - put(forward, 1 - buffer, vol, t);
}

/** `d mark / d q`. */
export function delta(q: number, buffer: number, cap: number, vol: number, drift: number, t: number): number {
  const growth = Math.exp(drift * Math.max(t, 0));
  const forward = q * growth;
  return growth * (callDelta(forward, 1, vol, t) - callDelta(forward, 1 + cap, vol, t) - (callDelta(forward, 1 - buffer, vol, t) - 1));
}

const ONE = 1_000_000_000n;
const BPS = ONE / 10_000n;

/** The most a position can gain, rounded up: what the pool locks for it. */
export const lockAtoms = (notional: bigint, capBps: number): bigint => (notional * BigInt(capBps) + 9_999n) / 10_000n;

/** The least a position can pay. */
export const floorAtoms = (notional: bigint, bufferBps: number): bigint => (notional * BigInt(bufferBps)) / 10_000n;

/** The program's payout in USDC atoms at `settle` for a position struck at `strike` (both micro-dollars). Rounds down. */
export function payoffAtoms(settle: bigint, strike: bigint, notional: bigint, bufferBps: number, capBps: number): bigint {
  if (strike <= 0n) throw new RangeError("a position has a positive strike");
  const q = (settle * ONE) / strike;
  const b = BigInt(bufferBps) * BPS;
  const c = BigInt(capBps) * BPS;
  if (q >= ONE + c) return (notional * (ONE + c)) / ONE;
  if (q >= ONE) return (notional * q) / ONE;
  if (q + b >= ONE) return notional;
  return (notional * (q + b)) / ONE;
}

export const SECONDS_PER_YEAR = 31_536_000;

/** What the board says about a position's asset. */
export interface MarkInputs {
  /** Micro-dollars. */
  price: bigint;
  volBps: number;
  fwdBps: number;
}

/**
 * An open position's value now in USDC atoms, from the board's price,
 * volatility and drift. An estimate: only settlement and an exit fill pay.
 */
export function positionValue(
  position: { notional: bigint; strike: bigint; bufferBps: number; capBps: number; expiry: bigint },
  board: MarkInputs,
  now: number,
): number {
  const q = Number(board.price) / Number(position.strike);
  const t = (Number(position.expiry) - now) / SECONDS_PER_YEAR;
  return Number(position.notional) * mark(q, position.bufferBps / 1e4, position.capBps / 1e4, board.volBps / 1e4, board.fwdBps / 1e4, t);
}

/**
 * The most the program lets the quoter pay for an early exit at `price` and
 * unix time `now`: the payoff there plus a time-value allowance that grows
 * from nothing at purchase to half the lock after `CONSTANTS.EXIT_RAMP`,
 * and never more than the pool holds for the position.
 */
export function exitCeilingAtoms(
  position: { notional: bigint; strike: bigint; bufferBps: number; capBps: number; life: number; expiry: bigint },
  price: bigint,
  now: number,
): bigint {
  const lock = lockAtoms(position.notional, position.capBps);
  const age = BigInt(Math.min(Math.max(position.life - (Number(position.expiry) - Math.floor(now)), 0), CONSTANTS.EXIT_RAMP));
  const allowance = ((lock / 2n) * age) / BigInt(CONSTANTS.EXIT_RAMP);
  const value = payoffAtoms(price, position.strike, position.notional, position.bufferBps, position.capBps) + allowance;
  const held = position.notional + lock;
  return value < held ? value : held;
}
