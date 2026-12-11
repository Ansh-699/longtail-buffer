import { readFileSync } from "node:fs";
import { AccountRole, address, type AccountMeta, type Address, type Instruction } from "@solana/kit";
import { ataPda, feeVaultPda, HYDRA_EPHEMERAL_PROGRAM_ID, KIT_ERRORS } from "rollup-kit-web";
import { describe, expect, it } from "vitest";

import * as buffer from "../src/index.ts";

// Written by `programs/buffer/tests/abi_fixtures.rs` from a LiteSVM run in
// rollup mode in which every recorded instruction succeeded.
const fixture = JSON.parse(readFileSync(new URL("../fixtures/buffer.json", import.meta.url), "utf8"));
const hex = (bytes: ArrayLike<number>) => Buffer.from(Uint8Array.from(bytes)).toString("hex");
const bytes = (h: string) => new Uint8Array(Buffer.from(h, "hex"));
/** Decoded values in the fixture's form: 64-bit integers as strings, nonces as hex. */
const plainValues = (value: unknown) =>
  JSON.parse(JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v instanceof Uint8Array ? hex(v) : v)));

const program = address(fixture.programId);
const mint = address(fixture.inputs.mint);
const validator = address(fixture.inputs.validator);
const owner = address(fixture.inputs.owner);
const pdas = fixture.pdas as Record<string, Address>;
const client = await buffer.BufferProgram.at(program, mint, validator);
const boardNonce = bytes(fixture.inputs.boardNonce);
const crankNonce = bytes(fixture.inputs.crankNonce);
await client.useBoard(boardNonce);

/** An instruction in the fixture's form: hex data and `[address, signer, writable]` accounts. */
function plain(ix: Instruction) {
  const signer = (m: AccountMeta) => m.role === AccountRole.READONLY_SIGNER || m.role === AccountRole.WRITABLE_SIGNER;
  const writable = (m: AccountMeta) => m.role === AccountRole.WRITABLE || m.role === AccountRole.WRITABLE_SIGNER;
  return { data: hex(ix.data ?? []), accounts: (ix.accounts ?? []).map((m) => [m.address, signer(m), writable(m)]) };
}

describe("the client against the Rust fixtures", () => {
  it("knows every program error by its code", () => {
    const ours = Object.fromEntries(Object.entries(buffer.BUFFER_ERRORS).map(([code, { name }]) => [name, Number(code)]));
    expect(ours).toEqual(fixture.errors);
    for (const [name, code] of Object.entries(fixture.errors as Record<string, number>)) {
      expect(buffer.explain({ InstructionError: [0, { Custom: code }] })?.name).toBe(name);
      expect(buffer.explain(`Program log: custom program error: 0x${code.toString(16)}`)?.code).toBe(code);
    }
    // The kit's errors are still explained, and the two ranges do not overlap.
    expect(buffer.explain({ InstructionError: [0, { Custom: 0x6b01 }] })?.name).toBe("InvalidAccount");
    expect(Object.keys(buffer.BUFFER_ERRORS).filter((code) => code in KIT_ERRORS)).toEqual([]);
    expect(buffer.explain({ InstructionError: [0, { Custom: 1 }] })).toBeNull();
  });

  it("uses the program's opcodes, limits and layouts", () => {
    expect(buffer.OPCODE).toEqual(fixture.opcodes);
    expect(plainValues(buffer.CONSTANTS)).toEqual(fixture.constants);
    expect(buffer.LAYOUTS).toEqual(fixture.layouts);
    expect(HYDRA_EPHEMERAL_PROGRAM_ID).toBe(pdas.hydraProgram);
  });

  it("derives every address the program derives", async () => {
    const user = await client.user(owner);
    const ours = {
      ...client.pdas,
      board: await buffer.boardPda(program, boardNonce),
      ...user,
      ata: await client.token(owner),
      sampleCrank: await buffer.sampleCrank(client.pdas.checkpoint, fixture.inputs.sampleSlot, fixture.inputs.sampleSeriesId, crankNonce),
      feeVault: await feeVaultPda(validator),
    };
    for (const [name, value] of Object.entries(ours)) expect(value, name).toBe(pdas[name]);
    expect(Object.keys(ours).length).toBe(Object.keys(pdas).length - 1); // all but the Hydra program id
    expect(client.board).toBe(pdas.board);
    expect(await ataPda(owner, mint)).toBe(pdas.ata);
    expect(hex(buffer.sampleSeed(3, 0x01020304))).toBe(hex(new TextEncoder().encode("buffer-sample")) + "0304030201" + "00".repeat(14));
    // The nonces the checkpoint account and the series keep are the ones the addresses were made with.
    expect(hex(buffer.decodeCheckpoint(bytes(fixture.samples.checkpoint.hex)).boardNonce)).toBe(fixture.inputs.boardNonce);
    expect(hex(buffer.decodeSeriesTable(bytes(fixture.samples.series.hex)).series[0].crankNonce)).toBe(fixture.inputs.crankNonce);
  });

  it("decodes live account bytes", () => {
    const s = fixture.samples;
    const config = buffer.decodeConfig(bytes(s.config.hex));
    expect(plainValues({ ...config, assets: config.assets.slice(0, 2) })).toEqual(s.config.values);
    expect(config.assets.slice(2).every((a) => a.enabled === 0 && a.maxSeriesNotional === 0n)).toBe(true);
    expect(config.validator).toBe(validator);

    expect(plainValues(buffer.decodeReceipt(bytes(s.receipt.hex)))).toEqual(s.receipt.values);
    expect(plainValues(buffer.decodeUser(bytes(s.user.hex)))).toEqual(s.user.values);
    expect(plainValues(buffer.decodeTicket(bytes(s.ticket.hex)))).toEqual(s.ticket.values);
    expect(plainValues(buffer.decodeCheckpoint(bytes(s.checkpoint.hex)))).toEqual(s.checkpoint.values);
    expect(plainValues(buffer.decodePool(bytes(s.pool.hex)))).toEqual(s.pool.values);

    const table = buffer.decodeSeriesTable(bytes(s.series.hex));
    expect(plainValues({ ...table, series: table.series.slice(0, 3) })).toEqual(s.series.values);
    expect(table.series.length).toBe(buffer.CONSTANTS.MAX_SERIES);
    expect(table.series.slice(3).every((x) => x.state === buffer.CONSTANTS.SERIES_FREE && x.id === 0)).toBe(true);

    const board = buffer.decodeBoard(bytes(s.board.hex));
    expect(plainValues({ ...board, assets: board.assets.slice(0, 3), quotes: board.quotes.slice(0, 3) })).toEqual(s.board.values);
    expect(board.assets[1].fwdBps).toBeLessThan(0);
    expect(board.quotes[0].settlePrice).toBe(board.quotes[0].fixSum / BigInt(board.quotes[0].fixN));
  });

  it("refuses bytes of another account type or a short account", () => {
    const user = bytes(fixture.samples.user.hex);
    expect(() => buffer.decodePool(user)).toThrow(/BUFPOOL_/);
    expect(() => buffer.decodeUser(user.subarray(0, 511))).toThrow(/too short/);
    expect(() => buffer.decodeBoard(bytes(fixture.samples.series.hex))).toThrow(/BUFBOARD/);
  });

  it("derives what a user can spend and what the pool is worth", () => {
    const s = fixture.samples;
    const user = buffer.decodeUser(bytes(s.user.hex));
    const receipt = buffer.decodeReceipt(bytes(s.receipt.hex));
    const ticket = buffer.decodeTicket(bytes(s.ticket.hex));
    // The user sample predates the withdrawal request the ticket records.
    expect(buffer.cashDue(user, receipt, ticket)).toBe(user.cash - ticket.requestedTotal);
    expect(buffer.cashDue(user, { ...receipt, depositedTotal: receipt.depositedTotal + 5n }, { ...ticket, requestedTotal: 0n })).toBe(user.cash + 5n);
    expect(buffer.unpaid(receipt, ticket)).toBe(0n);
    expect(buffer.unpaid({ ...receipt, paidTotal: 0n }, ticket)).toBe(ticket.requestedTotal);

    const pool = buffer.decodePool(bytes(s.pool.hex));
    const most = pool.locked + pool.escrow;
    // Whatever mark the board carries, the pool's value stays inside its bounds.
    expect(buffer.poolNav(pool, { liabilityMark: 0n }).nav).toBe(pool.cash + most - pool.minLiability);
    expect(buffer.poolNav(pool, { liabilityMark: most * 2n }).nav).toBe(pool.cash);
    const at = buffer.poolNav(pool, { liabilityMark: pool.minLiability + 7n });
    expect(at.nav).toBe(pool.cash + most - pool.minLiability - 7n);
    expect(at.sharePrice).toBe((at.nav * 1_000_000n) / pool.shares);
    expect(at.utilisationBps).toBe(Number((pool.locked * 10_000n) / (pool.cash + pool.locked)));
  });

  it("pays what the program pays, to the atom", () => {
    expect(fixture.payoffs.length).toBeGreaterThan(20);
    for (const p of fixture.payoffs) {
      const [settle, strike, notional] = [BigInt(p.settle), BigInt(p.strike), BigInt(p.notional)];
      expect(buffer.payoffAtoms(settle, strike, notional, p.bufferBps, p.capBps).toString(), JSON.stringify(p)).toBe(p.payout);
      expect(buffer.lockAtoms(notional, p.capBps).toString()).toBe(p.lock);
      expect(buffer.floorAtoms(notional, p.bufferBps).toString()).toBe(p.floor);
      // The float twin agrees to rounding.
      const float = buffer.payoff(Number(settle) / Number(strike), p.bufferBps / 1e4, p.capBps / 1e4) * Number(notional);
      expect(Math.abs(float - Number(p.payout))).toBeLessThanOrEqual(2 + Number(notional) * 2e-9);
    }
    expect(() => buffer.payoffAtoms(1n, 0n, 1n, 500, 500)).toThrow(RangeError);
  });

  // One builder call per recorded instruction, from the arguments the fixture names.
  type Args = Record<string, any>;
  const a = (text: string) => address(text);
  const builders: Record<string, (x: Args) => Instruction | Promise<Instruction>> = {
    initConfig: (x) => client.initConfig({ admin: a(x.admin), settings: x.settings }),
    setRoles: (x) =>
      client.setRoles({
        admin: a(x.admin),
        newAdmin: a(x.newAdmin),
        guardian: a(x.guardian),
        reporters: [a(x.reporters[0]), a(x.reporters[1])],
        keeper: a(x.keeper),
        treasury: a(x.treasury),
        settings: x.settings,
      }),
    setAsset: (x) => client.setAsset({ ...x, admin: a(x.admin) } as Parameters<typeof client.setAsset>[0]),
    setPause: (x) => client.setPause({ signer: a(x.signer), flags: x.flags }),
    initSingletons: (x) => client.initSingletons({ admin: a(x.admin) }),
    initBoard: (x) => client.initBoard({ keeper: a(x.keeper), nonce: bytes(x.nonce) }),
    openAccount: (x) => client.openAccount({ payer: a(x.payer), owner: a(x.owner) }),
    deposit: (x) => client.deposit({ owner: a(x.owner), amount: x.amount }),
    lpDeposit: (x) => client.lpDeposit({ owner: a(x.owner), amount: x.amount }),
    postPrice: (x) => client.postPrice({ ...x, reporter: a(x.reporter) } as Parameters<typeof client.postPrice>[0]),
    listSeries: (x) => client.listSeries({ ...x, keeper: a(x.keeper) } as Parameters<typeof client.listSeries>[0]),
    postQuotes: (x) => client.postQuotes({ reporter: a(x.reporter), quotes: x.quotes }),
    buy: (x) => client.buy({ ...x, owner: a(x.owner) } as Parameters<typeof client.buy>[0]),
    postPoolMark: (x) => client.postPoolMark({ reporter: a(x.reporter), mark: x.mark }),
    cancelExit: (x) => client.cancelExit({ owner: a(x.owner), index: x.index }),
    requestExit: (x) => client.requestExit({ owner: a(x.owner), index: x.index, minOut: x.minOut }),
    lpRequestRedeem: (x) => client.lpRequestRedeem({ owner: a(x.owner), shares: x.shares }),
    donate: (x) => client.donate({ owner: a(x.owner), amount: x.amount }),
    fillExit: (x) => client.fillExit({ reporter: a(x.reporter), owner: a(x.owner), index: x.index, value: x.value }),
    lpRedeem: (x) => client.lpRedeem({ owner: a(x.owner) }),
    scheduleSample: (x) => client.scheduleSample({ keeper: a(x.keeper), slot: x.slot, seriesId: x.seriesId, nonce: bytes(x.nonce) }),
    sample: (x) => client.sample({ slot: x.slot }),
    finalize: (x) => client.finalize({ slot: x.slot }),
    settlePosition: (x) => client.settlePosition({ owner: a(x.owner), index: x.index }),
    collectFees: (x) => client.collectFees({ admin: a(x.admin), treasury: a(x.treasury) }),
    beginCheckpoint: (x) => client.beginCheckpoint({ keeper: a(x.keeper) }),
    checkpointUser: (x) => client.checkpointUser({ owner: a(x.owner) }),
    finishCheckpoint: (x) => client.finishCheckpoint({ keeper: a(x.keeper) }),
    requestWithdrawal: (x) => client.requestWithdrawal({ owner: a(x.owner), amount: x.amount }),
    payWithdrawal: (x) => client.payWithdrawal({ owner: a(x.owner) }),
    releaseAccount: (x) => client.releaseAccount({ owner: a(x.owner) }),
    closeAccount: (x) => client.closeAccount({ owner: a(x.owner), rentRecipient: a(x.rentRecipient) }),
  };

  it("has a builder for every opcode and every recorded instruction", () => {
    const recorded = fixture.instructions.map((i: { name: string }) => i.name).sort();
    expect(Object.keys(builders).sort()).toEqual(recorded);
    expect(recorded.length).toBe(Object.keys(buffer.OPCODE).length);
    const opcodes = fixture.instructions.map((i: { data: string }) => Number.parseInt(i.data.slice(0, 2), 16)).sort((x: number, y: number) => x - y);
    expect(opcodes).toEqual(Object.values(buffer.OPCODE).sort((x, y) => x - y));
  });

  for (const recorded of fixture.instructions as { name: string; args: Args; data: string; accounts: unknown[] }[]) {
    it(`builds ${recorded.name} as the program accepted it`, async () => {
      const built = await builders[recorded.name](recorded.args);
      expect(built.programAddress).toBe(program);
      expect(plain(built)).toEqual({ data: recorded.data, accounts: recorded.accounts });
    });
  }

  it("leaves the rollup accounts out in local mode", async () => {
    const local = await buffer.BufferProgram.at(program, mint);
    expect(local.rollup).toBe(false);
    expect(client.rollup).toBe(true);
    const admin = address(fixture.instructions[0].args.admin);
    expect((await local.initSingletons({ admin })).accounts?.length).toBe(6);
    expect((await client.initSingletons({ admin })).accounts?.length).toBe(6 + 15);
    expect((await local.openAccount({ payer: admin, owner })).accounts?.length).toBe(7);
    expect((await local.requestWithdrawal({ owner, amount: 1 })).accounts?.length).toBe(8);
    expect((await client.requestWithdrawal({ owner, amount: 1 })).accounts?.length).toBe(11);
    expect((await local.checkpointUser({ owner })).accounts?.length).toBe(5);
    expect((await local.finishCheckpoint({ keeper: admin })).accounts?.length).toBe(5);
    expect((await local.releaseAccount({ owner })).accounts?.length).toBe(6);
  });

  it("names the board only once the checkpoint account's nonce is known", async () => {
    const fresh = await buffer.BufferProgram.at(program, mint, validator);
    expect(fresh.board).toBeNull();
    expect(() => fresh.sample({ slot: 0 })).toThrow(/useBoard/);
    await expect(fresh.buy({ owner, slot: 0, tier: 1, notional: 1, minCapBps: 0 })).rejects.toThrow(/useBoard/);
    // Once the checkpoint names a board, InitBoard carries it last, so the program can leave a live one alone.
    const keeper = owner;
    const first = await fresh.initBoard({ keeper, nonce: boardNonce, current: new Uint8Array(8) });
    const again = await fresh.initBoard({ keeper, nonce: crankNonce, current: boardNonce });
    expect(first.accounts?.length).toBe(7);
    expect(again.accounts?.map((m) => m.address)).toEqual([...(first.accounts ?? []).map((m, i) => (i === 3 ? again.accounts?.[3].address : m.address)), pdas.board]);
    expect(again.accounts?.[3].address).toBe(await buffer.boardPda(program, crankNonce));
  });

  it("refuses values that do not fit their field", () => {
    const reporter = owner;
    expect(() => client.postPrice({ reporter, asset: 0, price: 1, confidence: 0, publishTime: 0, volBps: 0, fwdBps: 2 ** 31 })).toThrow(RangeError);
    expect(() => client.postPrice({ reporter, asset: 256, price: 1, confidence: 0, publishTime: 0, volBps: 0, fwdBps: 0 })).toThrow(RangeError);
    expect(() => client.postQuotes({ reporter, quotes: [{ slot: 0, caps: [1, 2] }] })).toThrow(RangeError);
    expect(() => client.postPoolMark({ reporter, mark: -1 })).toThrow(RangeError);
  });
});
