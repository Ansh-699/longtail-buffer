// End to end on devnet, from fresh wallets to USDC paid out on Solana:
// open, deposit, fund the pool, list, quote, buy, exit, settle a second
// position through a fallback-free fixing, checkpoint, withdraw, pay.
//
//   node scripts/devnet-e2e.mjs            # dry run: prints every instruction, needs no network and no key
//   node scripts/devnet-e2e.mjs --send --program <id> --mint <test mint> --validator <validator> \
//        --keypair <admin.json> --keeper <keeper.json> --reporter <reporter.json> --user <funded user.json>
//
// With --send it needs: the program initialised (scripts/init.mjs), the
// user holding test USDC and a little SOL, and bufferd NOT running (this
// script is the reporter and the keeper). NOT YET RUN against a cluster:
// there were no keys. The same sequence passes in LiteSVM
// (programs/buffer/tests/runtime_rollup.rs and abi_fixtures.rs).
import { newNonce } from "rollup-kit-web";
import { accountBytes, banner, rpcFor, send } from "rollup-kit-web/scripts";

import { CONSTANTS, decodeSeriesTable } from "../clients/buffer/src/index.ts";
import { atFreshNonce, setup, signer, storedBoardNonce, USDC } from "./common.mjs";

const { o, program } = await setup({ amount: "200" });
banner(o, `Buffer end to end on ${program.program}`);
const admin = await signer(o, "keypair", o.keypair);
const keeper = await signer(o, "keeper");
const reporter = await signer(o, "reporter");
const user = await signer(o, "user");
const [l1, er] = [rpcFor(o.l1), rpcFor(o.er)];
const amount = BigInt(o.amount) * USDC;
const now = () => BigInt(Math.floor(Date.now() / 1000));
const wait = (seconds) => (o.send ? new Promise((r) => setTimeout(r, seconds * 1000)) : null);
const SOL = 0;
const slot = 0;

// 1. Mainnet: the user's account (they pay their own rent here) and a deposit.
await send(o, l1, "OpenAccount", [await program.openAccount({ payer: user.address, owner: user.address })], user);
await send(o, l1, "Deposit", [await program.deposit({ owner: user.address, amount: amount * 3n })], user);
await wait(5); // the validator picks the delegation up

// 2. Rollup: a price, a series that expires as soon as the program allows, a quote.
// The board scripts/init.mjs made, at the nonce the checkpoint account keeps.
const boardNonce = o.send ? await storedBoardNonce(er, program) : newNonce();
if (!boardNonce) throw new Error("no board yet: run scripts/init.mjs first");
await program.useBoard(boardNonce);
const price = 150n * USDC;
const post = () => program.postPrice({ reporter: reporter.address, asset: SOL, price, confidence: 0n, publishTime: now() - 1n, volBps: 8_000, fwdBps: 0 });
await send(o, er, "PostPrice", [post()], reporter);
await send(o, er, "LpDeposit", [await program.lpDeposit({ owner: user.address, amount })], user);
const expiry = now() + BigInt(CONSTANTS.FIXING_WINDOW) + 120n;
await send(o, er, "ListSeries", [program.listSeries({ keeper: keeper.address, slot, asset: SOL, expiry, buyUntil: expiry - BigInt(CONSTANTS.FIXING_WINDOW), maxCapBps: 3_000, maxNotional: 10_000n * USDC })], keeper);
await send(o, er, "PostQuotes", [program.postQuotes({ reporter: reporter.address, quotes: [{ slot, caps: [0, 1_120, 0] }] })], reporter);

// 3. Two positions; one exits early at its notional, the other runs to the fixing.
for (const label of ["Buy (to exit)", "Buy (to settle)"]) {
  await send(o, er, label, [post(), await program.buy({ owner: user.address, slot, tier: 1, notional: amount / 4n, minCapBps: 1_000 })], reporter, [user]);
}
await send(o, er, "PostPoolMark", [program.postPoolMark({ reporter: reporter.address, mark: amount / 2n })], reporter);
await send(o, er, "RequestExit", [await program.requestExit({ owner: user.address, index: 0, minOut: (amount / 4n) * 99n / 100n })], user);
await send(o, er, "FillExit", [post(), await program.fillExit({ reporter: reporter.address, owner: user.address, index: 0, value: amount / 4n })], reporter);

// 4. The fixing: the crank is asked for, and this script samples as well so
//    the run does not depend on it. 108 samples, 10 s apart: 18 minutes.
// The crank's address carries the listing's id: read it when sending (a
// fresh program lists its first series as 1).
const listed = o.send ? await accountBytes(er, program.pdas.series) : null;
const seriesId = listed ? decodeSeriesTable(listed.data).series[slot].id : 1;
await atFreshNonce(o, er, "ScheduleSample", async (nonce) => [await program.scheduleSample({ keeper: keeper.address, slot, seriesId, nonce })], keeper);
for (let i = 0; i < (o.send ? CONSTANTS.MIN_SAMPLES : 1); i++) {
  await wait(CONSTANTS.SAMPLE_SPACING);
  await send(o, er, `Sample ${i + 1}`, [post(), program.sample({ slot })], reporter).catch((error) => console.log(`  (sample skipped: ${String(error).split("\n")[0]})`));
}
await wait(CONSTANTS.FIXING_WINDOW - CONSTANTS.MIN_SAMPLES * CONSTANTS.SAMPLE_SPACING + 5);
await send(o, er, "Finalize", [program.finalize({ slot })], keeper);
await send(o, er, "SettlePosition", [await program.settlePosition({ owner: user.address, index: 1 })], keeper);

// 5. Checkpoint, then everything the user has back to Solana.
await send(o, er, "BeginCheckpoint", [program.beginCheckpoint({ keeper: keeper.address })], keeper);
await send(o, er, "CheckpointUser", [await program.checkpointUser({ owner: user.address })], keeper);
await send(o, er, "FinishCheckpoint", [await program.finishCheckpoint({ keeper: keeper.address })], keeper);
await wait(10); // the commits land on Solana
await send(o, er, "RequestWithdrawal", [await program.requestWithdrawal({ owner: user.address, amount: amount * 2n - 1n * USDC })], user);
await wait(10);
// The post-commit action should have paid already; sending it again is
// safe and is how a dropped action is recovered.
await send(o, l1, "PayWithdrawal (retry)", [await program.payWithdrawal({ owner: user.address })], admin);
console.log(o.send ? "done: check the user's USDC balance on Solana" : "dry run complete: nothing was sent");
