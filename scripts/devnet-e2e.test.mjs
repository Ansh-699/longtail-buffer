// node --test scripts/devnet-e2e.test.mjs
// These checks only run the keyless CLI against unreachable endpoints.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { CONSTANTS, OPCODE, USDC, payoffAtoms } from "../clients/buffer/src/index.ts";
import { waitFor } from "./common.mjs";

function dryRun(script, ...args) {
  const output = execFileSync(process.execPath, [script, ...args], {
    cwd: import.meta.dirname,
    env: { L1_RPC_URL: "https://l1.invalid/test-path?token=test-value", ER_RPC_URL: "https://er.invalid/test-path" },
    encoding: "utf8", timeout: 10_000,
  });
  assert.match(output, /dry run/);
  assert.doesNotMatch(output, /test-path|test-value/);
  return output;
}

test("a default dry run includes delegation and the checkpoint top-up before the board", () => {
  const output = dryRun("init.mjs");
  assert.match(output, /InitSingletons[\s\S]*TopUp[\s\S]*InitBoard/);
});

test("the devnet flow refreshes prices and quotes, fixes in the window and withdraws the gain exactly once", () => {
  const output = dryRun("devnet-e2e.mjs");
  const ixs = [...output.matchAll(/accounts, data ([a-f0-9]+)/g)].map(([, hex]) => Buffer.from(hex, "hex"));
  const by = (opcode) => ixs.filter((data) => data[0] === opcode);
  const posts = by(OPCODE.POST_PRICE);
  const times = posts.map((data) => data.readBigInt64LE(18));
  assert.equal(posts.length, 5);
  for (let i = 1; i < times.length; i++) assert(times[i] > times[i - 1]);
  for (const ix of by(OPCODE.BUY)) assert.equal(ixs[ixs.indexOf(ix) - 1][0], OPCODE.POST_QUOTES);
  const listing = by(OPCODE.LIST_SERIES)[0];
  const expiry = listing.readBigInt64LE(3);
  const opens = expiry - BigInt(CONSTANTS.FIXING_WINDOW);
  assert(times.at(-1) >= opens && times.at(-1) < expiry);
  const gain = payoffAtoms(151n * USDC, 150n * USDC, 50n * USDC, 1000, 1120) - 50n * USDC;
  assert.equal(by(OPCODE.REQUEST_WITHDRAWAL)[0].readBigUInt64LE(1), 400n * USDC + gain);
  assert.equal(by(OPCODE.PAY_WITHDRAWAL).length, 2);
  assert.match(output, /dry run complete: nothing was sent/);
});

test("a missing commit fails explicitly instead of continuing after a fixed sleep", async () => {
  await assert.rejects(waitFor("the ticket", async () => null, 0), /Timed out waiting for the ticket/);
  assert.equal(await waitFor("the ticket", async () => 42n, 0), 42n);
});

test("the live rehearsal leaves pricing and exit execution to the daemon", () => {
  const output = dryRun("devnet-live.mjs");
  assert.match(output, /Deposit[\s\S]*LpDeposit[\s\S]*Buy[\s\S]*RequestExit[\s\S]*RequestWithdrawal[\s\S]*PayWithdrawal/);
  assert.doesNotMatch(output, /PostPrice|PostQuotes|FillExit/);
});
