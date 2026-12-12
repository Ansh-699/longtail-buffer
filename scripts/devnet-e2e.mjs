// From a fresh Buffer user to a verified USDC payout on Solana devnet.
//   node scripts/devnet-e2e.mjs                 # keyless, offline dry run
//   node scripts/devnet-e2e.mjs --send --program <id> --mint <test mint> --validator <validator> \
//        --keypair <payer.json> --keeper <keeper.json> --reporter <reporter.json> --user <funded user.json>
//
// Use a dedicated program initialized by scripts/init.mjs, with bufferd
// stopped. The script supplies synthetic prices for about 32 minutes.
// By default the user deposits 600 test USDC, keeps 200 in LP shares and
// withdraws 400 plus the realized gain less any withdrawal fee.
// --amount sets the LP portion in whole USDC.
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { newNonce } from "rollup-kit-web";
import { accountBytes, customCode, devnetOnly, rpcFor, send } from "rollup-kit-web/scripts";

import {
  BUFFER_ERRORS, CONSTANTS, decodeBoard, decodeCheckpoint, decodeConfig, decodeReceipt,
  decodeSeriesTable, decodeTicket, decodeUser, payoffAtoms,
} from "../clients/buffer/src/index.ts";
import { atFreshNonce, scriptBanner, setup, signer, storedBoardNonce, USDC, waitFor } from "./common.mjs";

const { o, program } = await setup({ amount: "200" });
scriptBanner(o, `Buffer end to end on ${program.program}`);
const [l1, er] = [rpcFor(o.l1), rpcFor(o.er)];
await devnetOnly(o, l1);
if (o.send && (await er.getIdentity().send()).identity !== o.validator) throw new Error("unexpected rollup validator");
const admin = await signer(o, "keypair", o.keypair);
const keeper = await signer(o, "keeper");
const reporter = await signer(o, "reporter");
const user = await signer(o, "user");
const amount = BigInt(o.amount) * USDC;
const deposit = amount * 3n;
const notional = amount / 4n;
const maxNotional = 10_000n * USDC;
if (notional < CONSTANTS.MIN_NOTIONAL || notional * 2n > maxNotional) {
  throw new Error("--amount must allow two positions between the minimum notional and series limit (80 to 20000 whole USDC)");
}
// Advance a simulated clock during dry runs so the printed publish times
// and the example fixing sample obey the same ordering as a live run.
const wallTime = () => BigInt(Math.floor(Date.now() / 1000));
let simulatedTime = wallTime();
const now = () => o.send ? wallTime() : simulatedTime;
const waitUntil = async (timestamp) => {
  if (o.send) await sleep(Math.max(0, Number(timestamp) * 1000 - Date.now()));
  else if (timestamp > simulatedTime) simulatedTime = timestamp;
};
const SOL = 0;
let slot = 0;
const p = program.pdas;
const mine = await program.user(user.address);
const ata = await program.token(user.address);
const read = async (rpc, key, decode) => {
  const account = await accountBytes(rpc, key);
  return account && decode(account.data);
};
const balance = async (key) => {
  const account = await accountBytes(l1, key);
  return account && new DataView(account.data.buffer, account.data.byteOffset).getBigUint64(64, true);
};
const board = () => read(er, program.board, decodeBoard);
const series = async () => (await read(er, p.series, decodeSeriesTable))?.series[slot];

// Ensure the rollup and roles are ready before moving the test user's funds.
const boardNonce = o.send ? await storedBoardNonce(er, program) : newNonce();
if (!boardNonce) throw new Error("no board yet: run scripts/init.mjs first");
await program.useBoard(boardNonce);
let lastPublish = 0n;
let startBalance, startVault;
let withdrawFee = 0n;
if (o.send) {
  const config = await read(l1, p.config, decodeConfig);
  assert.equal(config?.validator, program.validator, "validator differs from the deployed config");
  assert.equal(config.mint, program.mint, "mint differs from the deployed config");
  assert.equal(config.keeper, keeper.address, "keeper differs from the deployed config");
  assert(config.reporters.includes(reporter.address), "reporter is not configured");
  assert.equal(config.pause, 0, "the program is paused");
  const checkpoint = await read(er, p.checkpoint, decodeCheckpoint);
  assert(checkpoint && !checkpoint.inProgress && checkpoint.dirtyUsers === 0n, "finish the previous checkpoint first");
  slot = (await read(er, p.series, decodeSeriesTable)).series.findIndex((s) => s.state === CONSTANTS.SERIES_FREE);
  assert(slot >= 0, "no free series slot");
  assert.equal(await accountBytes(l1, mine.user), null, "use a fresh Buffer user");
  lastPublish = (await board()).assets[SOL].publishTime;
  withdrawFee = config.withdrawFee;
  assert(withdrawFee < deposit - amount, "withdrawal fee exceeds available cash");
  startBalance = await balance(ata);
  startVault = await balance(p.vault);
  assert(startBalance !== null && startBalance >= deposit, `user needs ${deposit / USDC} test USDC`);
  assert(startVault !== null, "the program vault is missing");
}

await send(o, l1, "OpenAccount", [await program.openAccount({ payer: user.address, owner: user.address })], user);
await send(o, l1, "Deposit", [await program.deposit({ owner: user.address, amount: deposit })], user);
if (o.send) {
  for (const account of [mine.user, mine.ticket]) {
    await waitFor(`delegation of ${account}`, async () => (await accountBytes(er, account))?.owner === program.program);
  }
  await waitFor("the deposit in the rollup", async () => (await read(er, mine.receipt, decodeReceipt))?.depositedTotal === deposit);
}

// The program refuses two posts with the same publish time. Keep a one
// second allowance for clock skew and refresh the quote with each buy.
const strike = 150n * USDC;
const fixingPrice = 151n * USDC;
const tier = 1;
const capBps = 1_120;
async function post(price = strike) {
  await waitUntil(lastPublish + 2n);
  lastPublish = now() - 1n;
  return program.postPrice({ reporter: reporter.address, asset: SOL, price, confidence: 0n, publishTime: lastPublish, volBps: 8_000, fwdBps: 0 });
}
await send(o, er, "PostPrice + LpDeposit", [await post(), await program.lpDeposit({ owner: user.address, amount })], reporter, [user]);
const buyUntil = now() + 120n;
const expiry = buyUntil + BigInt(CONSTANTS.FIXING_WINDOW);
await send(o, er, "ListSeries", [program.listSeries({ keeper: keeper.address, slot, asset: SOL, expiry, buyUntil, maxCapBps: 3_000, maxNotional })], keeper);
const quote = () => program.postQuotes({ reporter: reporter.address, quotes: [{ slot, caps: [0, capBps, 0] }] });
for (const label of ["Buy (to exit)", "Buy (to settle)"]) {
  await send(o, er, label, [await post(), quote(), await program.buy({ owner: user.address, slot, tier, notional, minCapBps: 1_000 })], reporter, [user]);
}
await send(o, er, "PostPoolMark", [program.postPoolMark({ reporter: reporter.address, mark: notional * 2n })], reporter);
await send(o, er, "RequestExit", [await program.requestExit({ owner: user.address, index: 0, minOut: notional * 99n / 100n })], user);
await send(o, er, "FillExit", [await post(), await program.fillExit({ reporter: reporter.address, owner: user.address, index: 0, value: notional })], reporter);

// Hydra may only be scheduled from SCHEDULE_LEAD seconds before the
// fixing opens. Manual samples back it up. Count accepted samples on the
// board, including Hydra's, rather than attempted transactions.
const listed = o.send ? await series() : { id: 1, expiry };
assert.equal(listed?.expiry, expiry, "unexpected listing in the chosen series slot");
const opens = listed.expiry - BigInt(CONSTANTS.FIXING_WINDOW);
await waitUntil(opens - BigInt(CONSTANTS.SCHEDULE_LEAD) + 1n);
await atFreshNonce(o, er, "ScheduleSample", async (nonce) => [await program.scheduleSample({ keeper: keeper.address, slot, seriesId: listed.id, nonce })], keeper);
await waitUntil(opens + 1n);
for (let i = 1; ; i++) {
  if (o.send) {
    const fixing = (await board()).quotes[slot];
    if (fixing.fixN >= CONSTANTS.MIN_SAMPLES) break;
    await waitUntil(fixing.lastSample + BigInt(CONSTANTS.SAMPLE_SPACING) + 1n);
    if (now() >= expiry) throw new Error(`Fixing expired with only ${fixing.fixN} of ${CONSTANTS.MIN_SAMPLES} samples`);
  }
  try {
    await send(o, er, `Sample ${i}`, [await post(fixingPrice), program.sample({ slot })], reporter);
  } catch (error) {
    // A concurrent Hydra sample wins this interval. Other failures matter.
    if (BUFFER_ERRORS[customCode(error)]?.name !== "SampleTooSoon") throw error;
  }
  if (!o.send) break;
}
await waitUntil(expiry + 2n);
await send(o, er, "Finalize", [program.finalize({ slot })], keeper);
await send(o, er, "SettlePosition", [await program.settlePosition({ owner: user.address, index: 1 })], keeper);
const gain = payoffAtoms(fixingPrice, strike, notional, CONSTANTS.BUFFER_TIERS[tier], capBps) - notional;
const cash = deposit - amount + gain;
if (o.send) {
  const fixing = (await board()).quotes[slot];
  assert(fixing.fixN >= CONSTANTS.MIN_SAMPLES && fixing.settlePrice === fixingPrice, "fixing did not settle at the sampled price");
  const settled = await read(er, mine.user, decodeUser);
  assert(settled.positions.every((position) => position.state === CONSTANTS.POSITION_EMPTY), "a position remains open");
  assert.equal(settled.cash, cash, "unexpected cash after exit and settlement");
  assert(settled.lpShares > 0n, "missing LP shares");
}

// The checkpoint and the user's record arrive in separate L1 commits.
await send(o, er, "BeginCheckpoint", [program.beginCheckpoint({ keeper: keeper.address })], keeper);
await send(o, er, "CheckpointUser", [await program.checkpointUser({ owner: user.address })], keeper);
await send(o, er, "FinishCheckpoint", [await program.finishCheckpoint({ keeper: keeper.address })], keeper);
if (o.send) {
  const id = (await read(er, p.checkpoint, decodeCheckpoint)).completeId;
  assert(id > 0n, "the checkpoint did not complete");
  await waitFor("the L1 checkpoint", async () => (await read(l1, p.checkpoint, decodeCheckpoint))?.completeId === id);
  await waitFor("the L1 user record", async () => {
    const record = await read(l1, mine.user, decodeUser);
    return record?.ckptId === id && record.ckptLimit === cash;
  });
}
const withdrawal = cash - withdrawFee;
await send(o, er, "RequestWithdrawal", [await program.requestWithdrawal({ owner: user.address, amount: withdrawal })], user);
if (o.send) {
  await waitFor("the committed L1 ticket", async () => (await read(l1, mine.ticket, decodeTicket))?.requestedTotal === withdrawal);
}
// Anyone can retry a dropped action. Retrying twice also tests the case
// where the first manual retry made the payment.
for (const label of ["PayWithdrawal (retry)", "PayWithdrawal (idempotence)"]) {
  await send(o, l1, label, [await program.payWithdrawal({ owner: user.address })], admin);
  if (o.send) {
    await waitFor("the paid L1 receipt", async () => (await read(l1, mine.receipt, decodeReceipt))?.paidTotal === withdrawal);
    assert.equal(await balance(ata), startBalance - deposit + withdrawal, "user payout differs from the ticket");
    assert.equal(await balance(p.vault), startVault + deposit - withdrawal, "vault does not reconcile");
  }
}
console.log(o.send ? `PASS: paid ${withdrawal} USDC atoms exactly once, ${amount / USDC} USDC remains invested in LP shares` : "dry run complete: nothing was sent");
