// node --test scripts/journey.test.mjs
// The journey's rules without a network: its arguments, its dry run, and
// where it starts from the accounts it finds. The account bytes are the
// client's fixtures (what the program wrote), changed field by field.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";

import { CONSTANTS, LAYOUTS, USDC, decodeReceipt, decodeTicket, decodeUser } from "../clients/buffer/src/index.ts";
import { checkpointDue, parseArgs, plan, resumePoint, serviceView, STEPS, Stop, waitBudget } from "./journey.mjs";

const script = new URL("journey.mjs", import.meta.url).pathname;
// Loaded before the script: any use of the network ends the process with 97.
const noNetwork = `data:text/javascript,${encodeURIComponent(
  'import net from "node:net"; import dns from "node:dns";' +
    'const refuse = (what) => () => { console.error("network touched: " + what); process.exit(97); };' +
    'globalThis.fetch = refuse("fetch"); net.Socket.prototype.connect = refuse("socket"); dns.lookup = refuse("dns"); dns.promises.lookup = refuse("dns");',
)}`;
const run = (...args) => spawnSync(process.execPath, ["--import", noNetwork, ...args], { env: { HOME: "/nonexistent-home", PATH: process.env.PATH }, encoding: "utf8", timeout: 20_000 });

test("the guard against network use works", () => {
  assert.equal(run("-e", 'fetch("https://site.invalid/")').status, 97);
});

test("a dry run prints the plan and touches no network and no key", () => {
  for (const args of [[], ["--fresh"], ["--wallet", "/nonexistent-home/journey.json", "--site", "https://site.invalid", "--out", "/nonexistent-home/out.json"]]) {
    const { status, stdout, stderr } = run(script, ...args);
    assert.equal(status, 0, stderr);
    assert.match(stdout, /dry run: no network, no key/);
    assert.match(stdout, /dry run complete: nothing was read or sent/);
    for (let n = 0; n < STEPS.length; n++) assert.match(stdout, new RegExp(`^${n}\\. `, "m"));
    assert.doesNotMatch(stdout, /SENDING/);
  }
  assert.match(run(script).stdout, /against https:\/\/buffer\.ansht\.in\n/);
  assert.match(run(script, "--fresh").stdout, /a key made in memory/);
});

test("bad arguments end with exit code 2 before anything else", () => {
  const { status, stderr, stdout } = run(script, "--sned");
  assert.equal(status, 2);
  assert.match(stderr, /unknown argument: --sned/);
  assert.equal(stdout, "");
});

test("the argument rules", () => {
  const refused = (argv, pattern) => assert.throws(() => parseArgs(argv), (error) => error instanceof Stop && error.code === 2 && pattern.test(error.message));
  assert.deepEqual(parseArgs([]), { site: "https://buffer.ansht.in", wallet: null, fresh: false, out: null, send: false, payoutWaitS: 600 });
  assert.deepEqual(parseArgs(["--site", "https://buffer.ansht.in/", "--wallet", "w.json", "--out", "o.json", "--payout-wait-s", "0", "--send"]), {
    site: "https://buffer.ansht.in", wallet: "w.json", fresh: false, out: "o.json", send: true, payoutWaitS: 0,
  });
  assert.equal(parseArgs(["--fresh", "--send"]).fresh, true);
  assert.equal(parseArgs(["--site", "http://localhost:3000"]).site, "http://localhost:3000");
  // Sending needs a wallet named one way, never both.
  refused(["--send"], /--send needs --wallet <keypair file> or --fresh/);
  refused(["--wallet", "w.json", "--fresh"], /not both/);
  refused(["--site", "http://buffer.ansht.in"], /must be https/);
  refused(["--site", "https://buffer.ansht.in/buy/SOL"], /origin/);
  refused(["--site", "https://user:secret@buffer.ansht.in"], /origin/);
  refused(["--site", "buffer"], /not a URL/);
  refused(["--wallet"], /--wallet needs a value/);
  refused(["--wallet", "--send"], /--wallet needs a value/);
  refused(["--payout-wait-s", "ten"], /whole number/);
  refused(["--payout-wait-s", "86401"], /at most 86400/);
  refused(["--step", "buy"], /unknown argument/);
  assert.match(plan(parseArgs(["--payout-wait-s", "90"])), /waited for up to 90 s/);
});

// ---- canned accounts: the fixtures' bytes, with single fields rewritten
const samples = JSON.parse(readFileSync(new URL("../clients/buffer/fixtures/buffer.json", import.meta.url), "utf8")).samples;
const bytes = (name) => Uint8Array.from(Buffer.from(samples[name].hex, "hex"));
const edit = (name, change) => {
  const data = bytes(name);
  change(new DataView(data.buffer));
  return data;
};
const U = LAYOUTS.User.fields;
const stateAt = (index) => U.positions + index * LAYOUTS.Position.size + LAYOUTS.Position.fields.state;
/** The fixture's user without its pool shares; `more` rewrites further fields. */
const user = (more = () => {}) =>
  decodeUser(edit("user", (view) => {
    view.setBigUint64(U.lp_shares, 0n, true);
    more(view);
  }));
const noPositions = (view) => [0, 1].forEach((index) => view.setUint8(stateAt(index), CONSTANTS.POSITION_EMPTY));
const receipt = decodeReceipt(bytes("receipt"));
const ticket = decodeTicket(bytes("ticket"));
const at = (state) => resumePoint({ released: false, receipt, ticket, ...state });

test("the fixtures are what these tests take them for", () => {
  const sample = decodeUser(bytes("user"));
  assert.deepEqual(sample.positions.map((p) => p.state).slice(0, 3), [CONSTANTS.POSITION_EXIT_REQUESTED, CONSTANTS.POSITION_OPEN, CONSTANTS.POSITION_EMPTY]);
  assert.equal(sample.cash, 647n * USDC);
  assert.equal(receipt.depositedTotal, 1_000n * USDC);
  assert.equal(receipt.paidTotal, 300n * USDC);
  assert.equal(ticket.requestedTotal, 300n * USDC);
});

test("a wallet with no account starts at the faucet", () => {
  assert.deepEqual(resumePoint({ receipt: null, user: null, ticket: null, released: false }), { at: "open", first: 1, why: "the wallet has no account" });
});

test("an account that exists is never opened or funded again", () => {
  // Cash and no position: buy.
  assert.equal(at({ user: user(noPositions) }).at, "buy");
  assert.equal(at({ user: user(noPositions) }).first, 3);
  // Less than a position's minimum (cash due is what it holds less the 300 the ticket records): withdraw it.
  const little = at({ user: user((view) => (noPositions(view), view.setBigInt64(U.cash, 310n * USDC, true))) });
  assert.deepEqual([little.at, little.first], ["withdraw", 5]);
  // Empty: only closing is left.
  const empty = at({ user: user((view) => (noPositions(view), view.setBigInt64(U.cash, 300n * USDC, true))) });
  assert.deepEqual([empty.at, empty.first], ["close", 6]);
  // Released to Solana: the rollup holds nothing any more.
  assert.deepEqual(resumePoint({ receipt, user: null, ticket: null, released: true }).at, "close");
});

test("a position that is open is exited, and a requested exit is waited for", () => {
  // The fixture holds both: the requested exit comes first.
  assert.deepEqual([at({ user: user() }).at, at({ user: user() }).first], ["fill", 4]);
  const open = at({ user: user((view) => view.setUint8(stateAt(0), CONSTANTS.POSITION_EMPTY)) });
  assert.deepEqual([open.at, open.first], ["exit", 4]);
  // An open position outranks an unpaid withdrawal: its cash is withdrawn after the exit.
  assert.equal(at({ user: user(), receipt: { ...receipt, paidTotal: 0n } }).at, "fill");
});

test("a withdrawal that is requested and not paid is waited for, not requested again", () => {
  const pending = edit("receipt", (view) => view.setBigUint64(LAYOUTS.Receipt.fields.paid_total, 100n * USDC, true));
  const point = at({ user: user(noPositions), receipt: decodeReceipt(pending) });
  assert.deepEqual([point.at, point.first], ["payout", 5]);
  // Even with cash left to buy with: the payout is carried to its end first.
  assert.equal(at({ user: user((view) => (noPositions(view), view.setBigInt64(U.cash, 900n * USDC, true))), receipt: decodeReceipt(pending) }).at, "payout");
});

test("states the journey cannot carry on from are refused", () => {
  assert.throws(() => at({ user: decodeUser(bytes("user")) }), /pool shares/);
  assert.throws(() => at({ user: null, ticket: null }), /rollup does not show it/);
});

test("the service as the pages read it", () => {
  const status = { feePayer: { paused: false }, checkpoint: { nextEarliestAt: 7_200, nextRoutineAt: 21_600, waiting: false }, reporters: [{ status: { lastLandedAt: 1_000 } }, { status: { lastLandedAt: 990 } }, { status: null }] };
  assert.deepEqual(serviceView(status, 1_030), { now: 1_030, landedAt: 1_000, down: false, paused: false, checkpoint: status.checkpoint });
  assert.equal(serviceView(status, 1_031).down, true);
  assert.equal(serviceView({ ...status, feePayer: { paused: true } }, 1_000).paused, true);
  // Nothing landed, or nothing said: down, and not paused.
  assert.deepEqual(serviceView({}, 5), { now: 5, landedAt: null, down: true, paused: false, checkpoint: null });
});

test("when the checkpoint a payout or a close waits for can run, and whether to wait for it", () => {
  const checkpoint = { nextEarliestAt: 7_200, nextRoutineAt: 21_600, waiting: false };
  // A waiting payout brings one forward; an account that only has to be written waits for the routine one.
  assert.equal(checkpointDue(checkpoint, "payout"), 7_200);
  assert.equal(checkpointDue(checkpoint, "close"), 21_600);
  assert.equal(checkpointDue({ ...checkpoint, waiting: true }, "close"), 7_200);
  // The routine one when it comes first.
  assert.equal(checkpointDue({ nextEarliestAt: 7_200, nextRoutineAt: 3_600 }, "payout"), 3_600);
  assert.equal(checkpointDue(null, "payout"), null);
  assert.equal(checkpointDue({}, "close"), null);
  // Inside the budget (or already due, or unknown): wait the budget. Beyond it: do not wait at all.
  assert.equal(waitBudget(7_200, 6_700, 600), 600);
  assert.equal(waitBudget(7_200, 6_600, 600), 600);
  assert.equal(waitBudget(7_200, 6_599, 600), 0);
  assert.equal(waitBudget(7_200, 9_000, 600), 600);
  assert.equal(waitBudget(null, 9_000, 600), 600);
});
