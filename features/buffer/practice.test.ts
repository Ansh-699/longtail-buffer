import { expect, it } from "vitest";
import { USDC, lockAtoms, mark } from "@/clients/buffer/src/index.ts";
import { apply, balances, earlyExit, initial, modelCap, restore, type Event } from "./practice.ts";
import { capacity } from "./model.ts";

const buy = {kind: "buy", amount: 100n * USDC + 1n, symbol: "SOL"} as const;

it("conserves every atom through partial market losses, upside caps, withdrawals and pool requests", () => {
  const events: string[] = [];
  let state = initial;
  const step = (e: Event) => {
    events.push(JSON.stringify(e, (_, v) => typeof v === "bigint" ? String(v) : v));
    state = apply(state, e);
    const { escrow, available } = balances(state);
    expect(state.pool + state.cash + state.wallet + escrow).toBe(12000n * USDC);
    expect(available).toBeGreaterThanOrEqual(0n);
  };
  step({kind:"deposit",amount:50n * USDC});
  step({kind:"provide",amount:100n * USDC});
  step(buy);
  expect(balances(state).locked).toBe(11_200_001n);
  step({kind:"redeem"});
  step({kind:"settle",id:1,move:100});
  expect(state.cash).toBe(961_200_000n);
  expect(balances(state).mine).toBeLessThan(100n * USDC);
  expect(() => apply(state,{kind:"settle",id:1,move:100})).toThrow(/closed/);
  step({kind:"release"});
  expect(state.owned).toBe(0n);
  expect(() => apply(state,{kind:"release"})).toThrow();
  step({...buy, symbol:"BTC"});
  step({kind:"settle",id:2,move:-100});
  expect(state.history[0].amount).toBe(5n * USDC);
  step({kind:"withdraw",amount:1n});
  expect(restore(events)).toEqual(state);
  expect(initial.open).toEqual([]);
});

it("requires an outstanding early exit and settles it exactly once", () => {
  let state = apply(initial,buy);
  const paid = earlyExit(state.open[0]);
  state = apply(state,{kind:"request",id:1});
  state = apply(state,{kind:"cancel",id:1});
  expect(() => apply(state,{kind:"fill",id:1})).toThrow();
  state = apply(apply(state,{kind:"request",id:1}),{kind:"fill",id:1});
  expect(state.cash).toBe(initial.cash - buy.amount + paid);
  expect(state.pool).toBe(initial.pool + buy.amount - paid);
  expect(() => apply(state,{kind:"fill",id:1})).toThrow();
});

it("rejects invalid or unaffordable events, stale IDs and a ninth position", () => {
  let state = initial;
  for (let i=0;i<8;i++) state = apply(state,buy);
  expect(() => apply(state,buy)).toThrow(/before opening/);
  for (const move of [101,-101,0.1,NaN]) expect(() => apply(state,{kind:"settle",id:1,move})).toThrow();
  for (const amount of [0n, -1n, 19n*USDC, initial.cash+1n]) expect(() => apply(initial,{...buy,amount})).toThrow();
  expect(() => restore(['{"kind":"deposit","amount":"1000000001"}'])).toThrow();
  expect(() => restore(['{"kind":"settle","id":1,"move":1}'])).toThrow();
});

it("checks the last atom of series, fee and pool capacity before a buy", () => {
  const series = {maxNotional:buy.amount, openNotional:0n, maxCapBps:1120};
  const limits = {protocolFeeBps:10, utilMaxBps:10000};
  const cash = lockAtoms(buy.amount,1120)+100000n;
  const pool = {cash,locked:0n};
  expect(capacity(buy.amount,1120,series,pool,limits)).toBeNull();
  expect(capacity(buy.amount,1121,series,pool,limits)).toMatch(/cap/);
  expect(capacity(buy.amount+1n,1120,series,pool,limits)).toMatch(/series/);
  expect(capacity(buy.amount,1120,series,{...pool,cash:cash-1n},limits)).toMatch(/capital/);
  expect(capacity(buy.amount,1120,series,pool,{...limits,utilMaxBps:9999})).toMatch(/allocation/);
});

it("quotes the highest step that covers the edge across the stress band", () => {
  expect(modelCap(.1,7,2000)).toBe(0);
  const cap = modelCap(.8,30,1000);
  const feasible = (bps: number) => [.68,.8,.92].every(v => mark(1,.1,bps/10000,v,0,30/365) <= .9955);
  expect(cap).toBeGreaterThanOrEqual(200);
  expect(feasible(cap)).toBe(true);
  expect(feasible(cap+10)).toBe(false);
});
