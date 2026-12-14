import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { address, getAddressEncoder } from "@solana/kit";
import { TOKEN_PROGRAM_ID } from "rollup-kit-web";
import { payoutBalance } from "./chain.ts";

import { CONSTANTS, OPCODE, decodeBoard, decodeReceipt, decodeSeriesTable, decodeTicket, decodeUser, mark, payoffAtoms, type Board, type Position, type SeriesTable } from "@/clients/buffer/src/index.ts";
import * as model from "./model.ts";

// The accounts of a real LiteSVM run (see clients/buffer/test/fixtures.test.ts).
const fixture = JSON.parse(readFileSync(new URL("../../clients/buffer/fixtures/buffer.json", import.meta.url), "utf8"));
const bytes = (name: string) => new Uint8Array(Buffer.from(fixture.samples[name].hex, "hex"));
const table: SeriesTable = decodeSeriesTable(bytes("series"));
const board: Board = decodeBoard(bytes("board"));
const user = decodeUser(bytes("user"));
const USDC = 1_000_000n;

/** A table with one open SOL series in slot 0 expiring `days` from `now`, and a board quoting it. */
function open(now: number, days: number, caps = [0, 1_120, 0]) {
  const series = { ...table.series[0], id: 7, asset: 0, state: CONSTANTS.SERIES_OPEN, expiry: BigInt(now + days * model.DAY), buyUntil: BigInt(now + model.DAY) };
  const t: SeriesTable = { ...table, series: [series, ...table.series.slice(1)] };
  const quote = { ...board.quotes[0], seriesId: 7, capBps: caps, quoteTime: BigInt(now - 5), fixN: 0, settlePrice: 0n };
  const sol = { ...board.assets[0], price: 150_000_000n, publishTime: BigInt(now - 2), volBps: 8_000, fwdBps: 0 };
  const b: Board = { ...board, assets: [sol, ...board.assets.slice(1)], quotes: [quote, ...board.quotes.slice(1)] };
  return { table: t, board: b };
}

describe("amounts", () => {
  it("formats and parses dollars", () => {
    expect(model.usd(1_234_560_000n)).toBe("1,234.56");
    expect(model.usd(0n)).toBe("0.00");
    expect(model.pct(1_120)).toBe("11.2%");
    expect(model.pct(1_000)).toBe("10%");
    expect(model.pct(725)).toBe("7.25%");
    expect(model.parseUsd("100")).toBe(100n * USDC);
    expect(model.parseUsd(" 1,250.5 ")).toBe(1_250_500_000n);
    expect(model.parseUsd("0.000001")).toBe(1n);
    for (const bad of ["", "abc", "-5", "1.0000001", "1e3", "1.2.3", "1,0", "1,00,0", "1.2,34"]) expect(model.parseUsd(bad), bad).toBeNull();
  });
});

describe("what the pages say", () => {
  it("writes test tokens as test USDC, never with a dollar sign", () => {
    expect(model.tokens(1_000n * USDC)).toBe("1,000.00 test USDC");
    expect(model.tokens(0n)).toBe("0.00 test USDC");
    expect(model.tokens(12_001_940_000n)).not.toContain("$");
  });

  it("describes a buffer as what it absorbs, in step with the payoff", () => {
    expect(model.bufferSentence(1_000)).toBe("The first 10% of a fall is absorbed. Beyond that you lose what the asset loses, less 10 points.");
    expect(model.bufferSentence(500)).toBe("The first 5% of a fall is absorbed. Beyond that you lose what the asset loses, less 5 points.");
    expect(model.bufferSentence(1_000)).not.toMatch(/protect|floor|guarantee/i);
    // The sentence is the program's payoff: a fall inside the buffer loses nothing, a fall of f beyond it loses f less the buffer, down to zero.
    for (const [bufferBps, points] of [[1_000, 10n], [500, 5n]] as const) {
      expect(payoffAtoms(100n - points, 100n, 100n * USDC, bufferBps, 870)).toBe(100n * USDC);
      for (const fall of [20n, 40n, 100n]) expect(payoffAtoms(100n - fall, 100n, 100n * USDC, bufferBps, 870)).toBe((100n - fall + points) * USDC);
    }
  });

  it("says how a position is paid for, with the exit spread the config publishes", () => {
    const note = model.pricingNote(50);
    expect(note).toBe("Nothing is charged when you buy. The cap you are offered is lower than the cap the service’s model calls fair, and that difference is how the pool is paid. Leaving early pays the model’s value of the position less 0.5%, so buying and leaving at once returns less than you paid.");
    expect(model.pricingNote(125)).toContain("less 1.25%");
    expect(model.pricingNote(undefined)).toContain("less the exit spread");
    expect(model.exitNote(50)).toBe("An early exit is filled at the service’s model value of the position less 0.5%. That can be less than you paid.");
    expect(model.exitNote(undefined)).toContain("less the exit spread.");
    for (const text of [note, model.pricingNote(undefined), model.exitNote(50)]) expect(text).not.toMatch(/no fee|no premium|free/i);
  });

  it("gives the fair cap and the cap on sale as figures, only from the service's reading of that very quote", () => {
    // The shape of `quotes` as the hosted service answered on 14 Dec 2026 at 22:26 UTC.
    const tiers = (bufferBps: number, fairCapBps: number, quotedCapBps: number) => [500, 1_000, 2_000].map((b) => (b === bufferBps ? { bufferBps, fairCapBps, quotedCapBps } : { bufferBps: b, fairCapBps: 0, quotedCapBps: 0 }));
    const quotes = [{ slot: 4, seriesId: 5, asset: "SOL", tiers: tiers(1_000, 1_420, 850) }, { slot: 5, seriesId: 6, asset: "BTC", tiers: tiers(500, 2_000, 1_520) }];
    const sol = { slot: 4, series: { ...table.series[0], id: 5, maxCapBps: 3_000 } };
    const btc = { slot: 5, series: { ...table.series[0], id: 6, maxCapBps: 2_000 } };
    expect(model.capsLine(quotes, sol, 1_000, 850)).toBe("Today the model’s fair cap for this series is 14.2% and the cap on sale is 8.5%.");
    // The service cuts the fair cap off at the series limit: the reading is then a lower bound.
    expect(model.capsLine(quotes, btc, 500, 1_520)).toBe("Today the model’s fair cap for this series is at least 20% and the cap on sale is 15.2%.");
    // Nothing is said of another listing in the slot, another buffer, a cap the reading does not quote, or a fair cap that is not above it.
    expect(model.capsLine(quotes, { ...sol, series: { ...sol.series, id: 3 } }, 1_000, 850)).toBeNull();
    expect(model.capsLine(quotes, { ...sol, slot: 2 }, 1_000, 850)).toBeNull();
    expect(model.capsLine(quotes, sol, 500, 850)).toBeNull();
    expect(model.capsLine(quotes, sol, 1_000, 860)).toBeNull();
    expect(model.capsLine([{ slot: 4, seriesId: 5, tiers: tiers(1_000, 850, 850) }], sol, 1_000, 850)).toBeNull();
    expect(model.capsLine(quotes, null, 1_000, 850)).toBeNull();
    for (const absent of [undefined, null, [], [null], [{ slot: 4, seriesId: 5 }], [{ slot: 4, seriesId: 5, tiers: "none" }], [{ slot: 4, seriesId: 5, tiers: [null, { bufferBps: 1_000, quotedCapBps: 850 }] }], "quotes"]) expect(model.capsLine(absent, sol, 1_000, 850)).toBeNull();
  });

  it("credits GeckoTerminal only when the service reports an on-chain price", () => {
    // What the hosted service answered on 14 Dec 2026: no on-chain token is configured.
    expect(model.onchainUsed([{ asset: "SOL", onchainPrice: null, price: 57.2 }, { asset: "BTC", onchainPrice: null, price: 46_825 }])).toBe(false);
    expect(model.onchainUsed([{ asset: "SOL", onchainPrice: null }, { asset: "BTC", onchainPrice: 46_801.5 }])).toBe(true);
    for (const absent of [undefined, null, [], [null], [{ asset: "SOL" }], "onchainPrice", { onchainPrice: 1 }]) expect(model.onchainUsed(absent)).toBe(false);
  });

  it("says how many sponsored accounts are left today, and what is still possible when none is", () => {
    expect(model.sponsoredLine(30)).toBe("30 sponsored accounts left today. The count resets at 00:00 UTC.");
    expect(model.sponsoredLine(1)).toBe("1 sponsored account left today. The count resets at 00:00 UTC.");
    expect(model.sponsoredLine(0)).toBe("No sponsored accounts are left today. The count resets at 00:00 UTC. Until then you can still read every page and use the payout calculator. Accounts that are already open are not affected.");
    // Not known yet, or not a count: nothing is said.
    for (const unknown of [null, undefined, -1, 1.5, Number.NaN]) expect(model.sponsoredLine(unknown)).toBeNull();
  });

  it("calls an open series past its buying window closed", () => {
    const now = 2_000_000_000;
    const series = { state: CONSTANTS.SERIES_OPEN, buyUntil: BigInt(now + 60) };
    expect(model.seriesState(series, now)).toBe("open");
    expect(model.seriesState(series, now + 60)).toBe("buying closed");
    expect(model.seriesState({ ...series, state: CONSTANTS.SERIES_SAMPLING }, now + 60)).toBe("sampling");
    expect(model.seriesState({ ...series, state: CONSTANTS.SERIES_SETTLED }, now)).toBe("settled");
    expect(model.seriesState({ ...series, state: CONSTANTS.SERIES_FALLBACK }, now)).toBe("returned");
  });
});

describe("withdrawals and liquidity", () => {
  it("distinguishes an empty payout account from a missing, frozen or mismatched account", () => {
    const mint = address("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
    const owner = user.owner;
    const data = new Uint8Array(165);
    const token = { owner: TOKEN_PROGRAM_ID, data };
    data.set(getAddressEncoder().encode(mint), 0);
    data.set(getAddressEncoder().encode(owner), 32);
    expect(payoutBalance(null, mint, owner)).toBeNull();
    expect(payoutBalance(token, mint, owner)).toBeNull();
    data[108] = 1;
    expect(payoutBalance(token, mint, owner)).toBe(0n);
    new DataView(data.buffer).setBigUint64(64, 12n * USDC, true);
    expect(payoutBalance(token, mint, owner)).toBe(12n * USDC);
    expect(payoutBalance(token, owner, mint)).toBeNull();
    expect(payoutBalance({ ...token, owner }, mint, owner)).toBeNull();
    data[108] = 2;
    expect(payoutBalance(token, mint, owner)).toBeNull();
  });

  it("refuses stale marks only for pools with open exposure", () => {
    const pool = { locked: USDC, escrow: 10n * USDC };
    const now = 2_000_000_000;
    const markTime = BigInt(now - CONSTANTS.MAX_MARK_AGE);
    expect(model.freshPoolMark(pool, { markTime }, now)).toBe(true);
    expect(model.freshPoolMark(pool, { markTime }, now + 1)).toBe(false);
    expect(model.freshPoolMark(pool, { markTime: 0n }, now)).toBe(false);
    expect(model.freshPoolMark({ locked: 0n, escrow: 0n }, { markTime: 0n }, now)).toBe(true);
  });
});

describe("what can be bought", () => {
  const now = 2_000_000_000;

  it("funds a first buy and waits for known cash on existing accounts", () => {
    expect(model.depositNeeded(100n * USDC, null, false)).toBe(100n * USDC);
    expect(model.depositNeeded(100n * USDC, null, true)).toBe(0n);
    expect(model.depositNeeded(100n * USDC, 30n * USDC, true)).toBe(70n * USDC);
    expect(model.depositNeeded(100n * USDC, 110n * USDC, true)).toBe(0n);
    expect(model.depositNeeded(1n, null, false)).toBe(0n);
  });

  it("offers the open series nearest the term, with its cap", () => {
    const { table: t, board: b } = open(now, 30);
    const listings = model.buyable(t, b, 0, now);
    expect(listings.map((l) => l.slot)).toEqual([0]);
    expect(model.buyable(t, b, 1, now)).toEqual([]);
    const listing = model.listingFor(listings, 30);
    expect(listing?.series.id).toBe(7);
    expect(model.listingFor(listings, 7)).toBeNull();
    expect(model.offer(listing, b, 1, now)).toEqual({ ok: true, capBps: 1_120, bufferBps: 1_000, slot: 0, expiry: now + 30 * model.DAY });
    expect(model.minCap(1_120)).toBe(1_110);
    expect(model.minCap(5)).toBe(0);
  });

  it("says why nothing is on offer, as the program would refuse", () => {
    const { table: t, board: b } = open(now, 30);
    const listing = model.listingFor(model.buyable(t, b, 0, now), 30);
    const reason = (o: model.Offer) => (o.ok ? "" : o.reason);
    // A tier the quoter does not sell.
    expect(reason(model.offer(listing, b, 0, now))).toMatch(/No series is open for buying right now: the pricing model has no cap/);
    // A price older than 10 s, a quote older than 30 s.
    expect(reason(model.offer(listing, b, 1, now + 9))).toMatch(/fresh price/);
    const fresh = { ...b, assets: [{ ...b.assets[0], publishTime: BigInt(now + 26) }, ...b.assets.slice(1)] };
    expect(reason(model.offer(listing, fresh, 1, now + 26))).toMatch(/cap quote/);
    // A quote of another listing in the slot is no quote.
    const other = { ...b, quotes: [{ ...b.quotes[0], seriesId: 8 }, ...b.quotes.slice(1)] };
    const stale = model.listingFor(model.buyable(t, other, 0, now), 30);
    expect(stale?.quote).toBeNull();
    expect(reason(model.offer(stale, other, 1, now))).toMatch(/cap quote/);
    // Between 16:00 and 16:05 UTC nothing is listed for sale: the page says when the next series comes.
    expect(reason(model.offer(null, b, 1, now))).toBe("No series is open for buying right now. The service lists the next one at 16:05 UTC each day.");
    // No board is not "no series": the listing time is said only when the board was read.
    expect(reason(model.offer(listing, null, 1, now))).toBe("Waiting for the price board.");
    expect(reason(model.offer(null, null, 1, now))).toBe("Waiting for the price board.");
    // Past its buying window a series is not listed for sale.
    expect(model.buyable(t, b, 0, now + model.DAY)).toEqual([]);
    expect(model.buyable(null, b, 0, now)).toEqual([]);
  });

  it("works three outcomes out to the atom", () => {
    const [inside, beyond, above] = model.outcomes(100n * USDC, 1_000, 1_120);
    // Down 5%: nothing lost. Down 20%: lose 10%. Up 16.8%: capped at 11.2%.
    expect([inside.payout, beyond.payout, above.payout]).toEqual([100n * USDC, 90n * USDC, 111_200_000n]);
    expect([inside.label, beyond.label, above.label]).toEqual(["If it falls 5%", "If it falls 20%", "If it rises 16.8%"]);
    const curve = model.payoffCurve(1_000, 1_120);
    expect(curve.map(([q]) => q)).toEqual([0.6, 0.9, 1, 1.112, 1.4]);
    expect(curve.map(([, y]) => Number(y.toFixed(6)))).toEqual([0.7, 1, 1, 1.112, 1.112]);
  });
});

const atTime = (time: number) => ({...board, assets: board.assets.map((p) => ({...p, publishTime: BigInt(time)}))});

describe("positions", () => {
  it("reads the positions of a real account", () => {
    const now = Number(user.positions[0].expiry) - 20 * model.DAY;
    const views = user.positions.map((p, i) => model.positionView(p, i, table, atTime(now), now)).filter((v) => v !== null);
    expect(views.length).toBe(2);
    const [asked, held] = views;
    expect([asked.exitRequested, held.exitRequested]).toEqual([true, false]);
    expect(asked.minOut).toBe(48n * USDC);
    // 100 USDC at a 10% buffer and an 11.2% cap: between 10 and 111.2.
    expect([held.floor, held.most]).toEqual([10n * USDC, 111_200_000n]);
    expect(held.daysLeft).toBeCloseTo(20, 6);
    expect(held.phase).toBe("open");
    // The board price equals the strike: worth about the notional, inside the bar.
    expect(held.move).toBe(0);
    expect(held.value).toBeGreaterThan(97e6);
    expect(held.value).toBeLessThan(101e6);
    expect(held.bar).toBeGreaterThan(0.8);
    expect(held.bar).toBeLessThan(0.92);
    // Viewed before its purchase (a 7 day position, 20 days out) the exit
    // ceiling is the payoff at the board price, with nothing for time value.
    expect(held.exitCeiling).toBe(100n * USDC);
    // Five days after the purchase a third of the half lock (5.6) is on top.
    const bought = Number(user.positions[1].expiry) - user.positions[1].life;
    const later = model.positionView(user.positions[1], 1, table, atTime(bought + 5 * model.DAY), bought + 5 * model.DAY);
    expect(later?.exitCeiling).toBe(100n * USDC + 1_866_666n);
  });

  it("follows a position through its last half hour and after", () => {
    const position: Position = user.positions[1];
    const expiry = Number(position.expiry);
    const phase = (now: number, t = table) => model.positionView(position, 1, t, board, now)?.phase;
    expect(phase(expiry - CONSTANTS.FIXING_WINDOW - 1)).toBe("open");
    expect(phase(expiry - CONSTANTS.FIXING_WINDOW)).toBe("fixing");
    // The fixture's series was fixed at its strike: once expired, the position says what it pays.
    const fixed = model.positionView(position, 1, table, board, expiry)!;
    expect(fixed.phase).toBe("settled");
    expect(fixed.fixN).toBe(CONSTANTS.MIN_SAMPLES);
    expect(fixed.settled).toEqual({ price: position.strike, payout: position.notional });
    const up = { ...board, quotes: board.quotes.map((q, i) => (i === position.slot ? { ...q, settlePrice: position.strike * 151n / 150n } : q)) };
    expect(model.positionView(position, 1, table, up, expiry)?.settled?.payout).toBe(payoffAtoms(151n, 150n, position.notional, position.bufferBps, position.capBps));
    // Expired with no fixing yet.
    const sampling = { ...table, series: table.series.map((s, i) => (i === position.slot ? { ...s, state: CONSTANTS.SERIES_SAMPLING } : s)) };
    expect(phase(expiry, sampling)).toBe("settling");
    expect(model.positionView(position, 1, sampling, board, expiry)?.settled).toBeNull();
    expect(model.positionView(position, 1, table, board, expiry - 100)?.left).toBe(100);
    const fellBack = { ...table, series: table.series.map((s, i) => (i === position.slot ? { ...s, state: CONSTANTS.SERIES_FALLBACK } : s)) };
    expect(phase(expiry + 5, fellBack)).toBe("returned");
    expect(model.positionView({ ...position, state: CONSTANTS.POSITION_EMPTY }, 1, table, board, 0)).toBeNull();
    // Without a board there is no estimate, only the bounds.
    const blind = model.positionView(position, 1, table, null, expiry - 5 * model.DAY);
    expect([blind?.value, blind?.bar, blind?.exitCeiling]).toEqual([null, null, null]);
    expect(blind?.most).toBe(111_200_000n);
  });

  it("asks an exit floor under the estimate and inside the program's ceiling", () => {
    const position: Position = user.positions[1];
    const now = Number(position.expiry) - 20 * model.DAY;
    const stale = model.positionView(position, 1, table, atTime(now - 11), now)!;
    expect(model.exitFloor(stale, 50)).toBeNull();
    const view = model.positionView(position, 1, table, atTime(now), now)!;
    const floor = model.exitFloor(view, 50)!;
    expect(Number(floor)).toBeLessThan(view.value!);
    expect(Number(floor)).toBeGreaterThan(view.value! * 0.98);
    expect(floor <= view.exitCeiling!).toBe(true);
    // Deep in the money the estimate can exceed the ceiling: the ceiling is asked.
    expect(model.exitFloor({ ...view, value: 500e6 }, 0)).toBe(view.exitCeiling);
    expect(model.exitFloor({ ...view, phase: "fixing" }, 50)).toBeNull();
    expect(model.exitFloor({ ...view, value: null }, 50)).toBeNull();
  });
});

describe("time, closing and history", () => {
  it("says the time left in days, then hours, then minutes and seconds", () => {
    expect(model.timeLeft(29.5 * model.DAY)).toBe("29.5 days");
    expect(model.timeLeft(5 * 3_600 + 12 * 60 + 59)).toBe("5 h 12 min");
    expect(model.timeLeft(3_599)).toBe("59:59");
    expect(model.timeLeft(61)).toBe("01:01");
    expect(model.timeLeft(-4)).toBe("00:00");
  });

  it("lets an account close only when the program would", () => {
    const receipt = decodeReceipt(bytes("receipt"));
    const ticket = decodeTicket(bytes("ticket"));
    const none = { ...user.positions[0], state: CONSTANTS.POSITION_EMPTY };
    const empty = { ...user, cash: 0n, lpShares: 0n, flags: 0, positions: user.positions.map(() => none), withdrawDebitedTotal: ticket.requestedTotal };
    const paid = { ...receipt, paidTotal: ticket.requestedTotal };
    expect(model.closeBlocked(empty, paid, ticket, 0n)).toBeNull();
    expect(model.closeBlocked(empty, null, ticket, 0n)).toMatch(/no account/);
    expect(model.closeBlocked(null, paid, ticket, null)).toMatch(/rollup account/);
    expect(model.closeBlocked({ ...empty, positions: user.positions }, paid, ticket, 0n)).toMatch(/position/);
    expect(model.closeBlocked({ ...empty, lpShares: 1n }, paid, ticket, 0n)).toMatch(/pool shares/);
    expect(model.closeBlocked(empty, paid, ticket, 1n)).toMatch(/Withdraw your cash/);
    expect(model.closeBlocked(empty, paid, { ...ticket, requestedTotal: ticket.requestedTotal + 5n }, 0n)).toMatch(/on its way/);
    expect(model.closeBlocked({ ...empty, flags: CONSTANTS.USER_DIRTY }, paid, ticket, 0n)).toMatch(/checkpoint/);
    // Cash due is nothing, but the account itself has not been brought level yet.
    expect(model.closeBlocked({ ...empty, cash: 3n }, paid, ticket, 0n)).toMatch(/checkpoint/);
  });

  it("names a transaction by the program's opcodes in it", () => {
    expect(model.opcodeLabel([OPCODE.BUY])).toBe("Buy");
    expect(model.opcodeLabel([OPCODE.FINALIZE, OPCODE.SETTLE_POSITION, OPCODE.SETTLE_POSITION])).toBe(`Instruction ${OPCODE.FINALIZE}, Position settled`);
    expect(model.opcodeLabel([OPCODE.RELEASE_ACCOUNT])).toBe("Account released");
    expect(model.opcodeLabel([])).toBe("Transaction");
  });
});

describe("the calculator", () => {
  it("quotes the highest step that covers the edge across the stress band", () => {
    expect(model.modelCap(.1, 7, 2000)).toBe(0);
    const cap = model.modelCap(.8, 30, 1000);
    const feasible = (bps: number) => [.68, .8, .92].every(v => mark(1, .1, bps / 10000, v, 0, 30 / 365) <= .9955);
    expect(cap).toBeGreaterThanOrEqual(200);
    expect(feasible(cap)).toBe(true);
    expect(feasible(cap + 10)).toBe(false);
  });

  it("limits a zero-price loss down to one atom and never uses a future peak", () => {
    for (const buffer of [500, 1000, 2000]) {
      for (const budget of [0n, 1n, 19_234_567n, 45_000_000n, 20_000_000_000n]) {
        const cash = 1000n * USDC + 1n;
        const amount = model.sizeForLoss(budget, buffer, cash);
        const loss = (n: bigint) => n - payoffAtoms(0n, 1n, n, buffer, 1000);
        expect(amount <= cash && loss(amount) <= budget).toBe(true);
        expect(amount + 10000n > cash || loss(amount + 10000n) > budget).toBe(true);
      }
    }
    const points = [[1, 100], [2, 50], [3, 150], [4, 120]] as [number, number][];
    expect(model.swings(points)).toEqual([{ move: -50, from: 1, to: 2 }, { move: 200, from: 2, to: 3 }]);
    expect(model.swings(points.reverse())).toEqual([]);
  });
});
