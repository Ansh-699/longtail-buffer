import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import * as m from "../src/mark.ts";

// Written by `crates/pricing/tests/golden.rs`: the numbers the service prices with.
const golden = JSON.parse(readFileSync(new URL("../../../crates/pricing/fixtures/golden.json", import.meta.url), "utf8"));
const close = (ours: number, theirs: number, label: string) => expect(Math.abs(ours - theirs), label).toBeLessThanOrEqual(golden.tolerance);

describe("marks against the pricing crate's golden vectors", () => {
  it("has the same normal distribution function", () => {
    expect(golden.normCdf.length).toBeGreaterThan(10);
    for (const [x, expected] of golden.normCdf as [number, number][]) close(m.normCdf(x), expected, `N(${x})`);
  });

  it("prices calls, puts and deltas the same", () => {
    for (const v of golden.black76) {
      const label = JSON.stringify(v);
      close(m.call(v.forward, v.strike, v.vol, v.t), v.call, label);
      close(m.put(v.forward, v.strike, v.vol, v.t), v.put, label);
      close(m.callDelta(v.forward, v.strike, v.vol, v.t), v.callDelta, label);
    }
  });

  it("marks a position the same, with its delta and its payoff", () => {
    expect(golden.mark.length).toBeGreaterThan(90);
    for (const v of golden.mark) {
      const label = JSON.stringify(v);
      close(m.mark(v.q, v.buffer, v.cap, v.vol, v.drift, v.t), v.mark, label);
      close(m.delta(v.q, v.buffer, v.cap, v.vol, v.drift, v.t), v.delta, label);
      close(m.payoff(v.q, v.buffer, v.cap), v.payoff, label);
    }
  });

  it("values a position from the board and bounds an exit as the program does", () => {
    const position = { notional: 100_000_000n, strike: 150_000_000n, bufferBps: 1_000, capBps: 1_120, expiry: 2_592_000n };
    const board = { price: 150_000_000n, volBps: 8_000, fwdBps: 0 };
    // Thirty days out, at the strike: the mark of the golden vector, times the notional.
    const value = m.positionValue(position, board, 0);
    close(value / 1e8, m.mark(1, 0.1, 0.112, 0.8, 0, 30 / 365), "30 days out");
    // At expiry it is the payoff.
    expect(m.positionValue(position, { ...board, price: 165_000_000n }, 2_592_000)).toBeCloseTo(110_000_000, 3);
    expect(m.positionValue(position, { ...board, price: 90_000_000n }, 9_999_999)).toBeCloseTo(70_000_000, 3);
    // The program's own examples (position.rs): intrinsic plus half the lock, capped at what is held.
    expect(m.exitCeilingAtoms({ ...position, capBps: 1_200 }, 150_000_000n)).toBe(106_000_000n);
    expect(m.exitCeilingAtoms({ ...position, capBps: 1_200 }, 90_000_000n)).toBe(76_000_000n);
    expect(m.exitCeilingAtoms({ ...position, capBps: 1_200 }, 165_000_000n)).toBe(112_000_000n);
  });
});
