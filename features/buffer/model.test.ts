import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { address, getAddressEncoder } from "@solana/kit";
import { TOKEN_PROGRAM_ID } from "rollup-kit-web";
import { payoutBalance } from "./chain.ts";

import { CONSTANTS, decodeBoard, decodeSeriesTable, decodeUser, type Board, type Position, type SeriesTable } from "@/clients/buffer/src/index.ts";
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
    expect(reason(model.offer(listing, b, 0, now))).toMatch(/not on offer/);
    // A price older than 10 s, a quote older than 30 s.
    expect(reason(model.offer(listing, b, 1, now + 9))).toMatch(/fresh price/);
    const fresh = { ...b, assets: [{ ...b.assets[0], publishTime: BigInt(now + 26) }, ...b.assets.slice(1)] };
    expect(reason(model.offer(listing, fresh, 1, now + 26))).toMatch(/cap quote/);
    // A quote of another listing in the slot is no quote.
    const other = { ...b, quotes: [{ ...b.quotes[0], seriesId: 8 }, ...b.quotes.slice(1)] };
    const stale = model.listingFor(model.buyable(t, other, 0, now), 30);
    expect(stale?.quote).toBeNull();
    expect(reason(model.offer(stale, other, 1, now))).toMatch(/cap quote/);
    expect(reason(model.offer(null, b, 1, now))).toMatch(/No series/);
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
    expect(phase(expiry)).toBe("settling");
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
