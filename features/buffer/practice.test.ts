import { expect, it } from "vitest";
import { USDC, lockAtoms, mark, payoffAtoms } from "@/clients/buffer/src/index.ts";
import { apply, balances, sizeForLoss, swings, current, valuation, initial, modelCap, restore, type Event } from "./practice.ts";
import { assetBySymbol } from "./config.ts";
import { capacity } from "./model.ts";

const now = 1_800_000_000;
const market = {
  SOL: {price: 150_000_000, volBps: 8000, asOf: now},
  BTC: {price: 90_000_000_000, volBps: 4500, asOf: now},
};
const buy = {kind: "buy", amount: 100n * USDC + 1n, symbol: "SOL", market} as const;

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
  const cap = modelCap(.8,30,1000);
  expect(balances(state).locked).toBe(lockAtoms(buy.amount, cap));
  step({kind:"redeem"});
  step({kind:"settle",id:1,move:100});
  expect(state.cash).toBe(950n * USDC + payoffAtoms(2n, 1n, buy.amount, 1000, cap) - buy.amount);
  expect(balances(state).mine!).toBeLessThan(100n * USDC);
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
  const paid = valuation(state.open[0], market.SOL)!.exit;
  state = apply(state,{kind:"request",id:1});
  state = apply(state,{kind:"cancel",id:1});
  expect(() => apply(state,{kind:"fill",id:1,market})).toThrow();
  state = apply(apply(state,{kind:"request",id:1}),{kind:"fill",id:1,market});
  expect(state.cash).toBe(initial.cash - buy.amount + paid);
  expect(state.pool).toBe(initial.pool + buy.amount - paid);
  expect(() => apply(state,{kind:"fill",id:1,market})).toThrow();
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

it("locks the market strike and cap but revalues exits and pool shares as prices move", () => {
  const state = apply(initial,buy);
  const p = state.open[0];
  const rising = { ...market.SOL, price: 170_000_000, asOf: now + 60 };
  expect(p.strike).toBe(market.SOL.price);
  expect(p.cap).toBe(modelCap(.8,30,1000));
  expect(valuation(p,rising)!.exit).toBeGreaterThan(valuation(p,market.SOL)!.exit);
  expect(balances(state,{ SOL: rising }).nav!).toBeLessThan(balances(state,market).nav!);
  expect(valuation(p,{...rising,asOf: now - 1})).toBeNull();
  expect(balances(state).nav).toBeNull();
  expect(() => apply(state,{ kind:"provide",amount: USDC })).toThrow(/marks/);
  const requested = apply(state,{kind:"request",id:1});
  expect(() => apply(requested,{kind:"fill",id:1})).toThrow(/current exit quote/);
  const settled = apply(state,{ kind:"settle",id:1,move:100,market:{ SOL: {...rising, volBps: 2000} } });
  expect(settled.history[0].amount).toBe(payoffAtoms(2n,1n,p.amount,1000,p.cap));
});

it("accepts only fresh, valid market inputs and never invents a missing offer", () => {
  const tick = { ...market.SOL, through: now * 1000, points: [[1,149],[2,150]] as [number,number][] };
  expect(current({SOL:tick}, now)).toEqual({SOL:tick});
  for (const change of [{asOf:now-181},{asOf:now+31},{through:(now - 10801)*1000},{price:0},{volBps:-10},{points:[]}]) {
    expect(current({SOL:{...tick,...change}},now)).toEqual({});
  }
  for (const tape of [undefined, {}, {SOL: {...market.SOL,volBps:1000}}]) {
    expect(() => apply(initial,{...buy,market:tape})).toThrow(/current market quote/);
  }
});

it("opens Tesla xStock only with its own market quote and keeps it outside the configured list", () => {
  expect(assetBySymbol("TSLA")).toBeUndefined();
  const stock = {price: 400_000_000, volBps: 6000, asOf: now};
  const order = {...buy, amount:100n * USDC, symbol:"TSLA"} as const;
  expect(() => apply(initial, order)).toThrow(/market quote/);
  const opened = apply(initial,{ ...order,market:{ TSLA: stock } });
  const p = opened.open[0];
  expect(p.strike).toBe(stock.price);
  expect(p.cap).toBe(modelCap(.6,30,1000));
  const mixed = apply(opened, buy);
  expect(balances(mixed,market).nav).toBeNull();
  expect(balances(mixed,{ ...market,TSLA: stock }).nav).not.toBeNull();
  const closed = apply(opened,{kind:"settle",id:p.id,move:-20});
  expect(closed.cash).toBe(initial.cash - 10n * USDC);
  expect(closed.pool).toBe(initial.pool + 10n * USDC);
});

it("limits a zero-price loss down to one atom and never uses a future peak", () => {
  for (const buffer of [500,1000,2000]) {
    for (const budget of [0n,1n,19_234_567n,45_000_000n,20_000_000_000n]) {
      const cash = 1000n * USDC + 1n;
      const amount = sizeForLoss(budget, buffer, cash);
      const loss = (n: bigint) => n - payoffAtoms(0n, 1n, n, buffer, 1000);
      expect(amount <= cash && loss(amount) <= budget).toBe(true);
      expect(amount + 10000n > cash || loss(amount + 10000n) > budget).toBe(true);
    }
  }
  const points = [[1,100],[2,50],[3,150],[4,120]] as [number,number][];
  expect(swings(points)).toEqual([{move:-50,from:1,to:2},{move:200,from:2,to:3}]);
  expect(swings(points.reverse())).toEqual([]);
});
