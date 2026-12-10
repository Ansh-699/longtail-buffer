// Buffer end to end on a LOCAL Solana validator and a LOCAL MagicBlock
// rollup, from fresh wallets to USDC paid back on the mainnet layer. Every
// step is followed by a check of what mainnet and the rollup show; exit
// code 1 if any check fails. Refuses any endpoint that is not this machine.
//
// Run (needs about 10 GB free for the rollup; one at a time on a machine):
//
//   ID=$(solana-keygen pubkey <a throwaway keypair>)
//   BUFFER_PROGRAM_ID=$ID cargo build-sbf --manifest-path programs/buffer/Cargo.toml --features bpf-entrypoint --sbf-out-dir target/deploy
//   ../rollup-kit/scripts/local-rollup.sh "$ID=target/deploy/buffer.so" -- \
//     node scripts/local-e2e.mjs --program "$ID" --l1 localnet --er er-local --send
//
// Local services it needs beyond the two validators: NONE for the default
// path. Buffer is not a private program (no query filtering service on
// 6699) and uses no VRF oracle. `--fixing` adds a second position that
// runs through the full fixing (about 32 minutes); its 108 samples are sent
// by this script, because a Hydra cranker may not run locally. `--crank`
// also sends `ScheduleSample` (the Hydra crank program must exist in the
// rollup) and reports whether the crank sampled by itself; the manual
// samples run either way, and a manual sample the crank beat by less than
// 10 s is skipped, not failed.
//
// Manual paths, where a crank or an action could be replaced by a direct
// call: `Sample` (anyone, every 10 s in the window) for the crank, and
// `PayWithdrawal` (anyone, on mainnet) for the post-commit action. The
// script sends `PayWithdrawal` by hand after the action, and checks that
// it is safe to repeat: it pays nothing twice.
//
// Without --send it prints every instruction it would send and exits.
//
// NOT RUN YET: written on 10 Dec 2026 and checked only as a dry run.
import { writeFileSync } from "node:fs";
import { generateKeyPairSigner, lamports } from "@solana/kit";
import { DELEGATION_PROGRAM_ID, topUp, topUpRentPoolPda, transferInstruction } from "rollup-kit-web";
import { accountBytes, banner, CLUSTERS, createMint, mintTo, options, rpcFor, send } from "rollup-kit-web/scripts";

import {
  BufferProgram,
  CONSTANTS,
  decodeBoard,
  decodeCheckpoint,
  decodePool,
  decodeReceipt,
  decodeSeriesTable,
  decodeTicket,
  decodeUser,
  USDC,
} from "../clients/buffer/src/index.ts";

/** The local rollup's identity (`rollup-kit/scripts/local-rollup.sh`). */
const LOCAL_VALIDATOR = "mAGicPQYBMvcYveUZA5F5UNNwyHvfYh5xkLS2Fr1mev";
const CAP_BELOW_MIN = 0x7012;
const SOL = 0;
const SLOT = 0;
const TIER = 1; // the 10% buffer
const CAP_BPS = 1_120;

const o = options({ program: process.env.BUFFER_PROGRAM_ID, out: "", "payer-float": "200000000" });
// Local by default, and nothing else is accepted.
o.l1 = CLUSTERS[o.get("l1") ?? "localnet"] ?? o.get("l1");
o.er = CLUSTERS[o.get("er") ?? "er-local"] ?? o.get("er");
const isLocal = (url) => /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(url);
if (!isLocal(o.l1) || !isLocal(o.er)) throw new Error(`local-e2e runs only against this machine, not ${o.l1} and ${o.er}`);
o.validator = LOCAL_VALIDATOR;
const fixing = o.has("fixing");
const crank = o.has("crank");
banner(o, "Buffer end to end, local rollup");
if (o.send && !o.program) throw new Error("--program <the id buffer.so was built with> (or BUFFER_PROGRAM_ID)");

const [l1, er] = [rpcFor(o.l1), rpcFor(o.er)];
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const now = () => BigInt(Math.floor(Date.now() / 1000));
async function until(what, check, timeoutMs = 60_000) {
  const started = Date.now();
  for (;;) {
    const value = await check().catch(() => null);
    if (value) return { value, ms: Date.now() - started };
    if (Date.now() - started > timeoutMs) return { value: null, ms: timeoutMs, timedOut: what };
    await wait(250);
  }
}

const results = [];
function check(name, pass, detail = "") {
  results.push({ check: name, pass: !!pass, detail: String(detail) });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  return !!pass;
}
const steps = [];
async function step(name, rpc, instructions, payer, extra = []) {
  const where = rpc === l1 ? "L1" : "ER";
  const sent = await send(o, rpc, `${where} ${name}`, instructions, payer, extra);
  if (sent) steps.push({ step: name, where, ...sent });
  return sent;
}
/** The program error code of a failed send, or null if it went through. */
const refusal = (promise) =>
  promise.then(
    () => null,
    // The RPC hands the code back as a bigint, which the send helper prints quoted.
    (error) => Number(/"Custom":"?(\d+)/.exec(String(error.message))?.[1] ?? -1),
  );

// ---- wallets: all fresh. The admin is also the test USDC's mint authority.
const [admin, keeper, reporter, user, lp] = await Promise.all([1, 2, 3, 4, 5].map(() => generateKeyPairSigner()));
if (o.send) {
  for (const wallet of [admin, keeper, reporter, user, lp]) {
    const signature = await l1.requestAirdrop(wallet.address, lamports(10_000_000_000n)).send();
    await until("an airdrop", async () => (await l1.getSignatureStatuses([signature]).send()).value[0]?.confirmationStatus);
  }
}
const mint = await createMint(o, l1, admin, 6);
const program = await BufferProgram.at(o.program ?? "BufferProgram1111111111111111111111111111111", mint, LOCAL_VALIDATOR);
const p = program.pdas;
const [mine, theirs] = await Promise.all([program.user(user.address), program.user(lp.address)]);

const read = async (rpc, account, decode) => {
  const a = await accountBytes(rpc, account);
  return a ? { owner: a.owner, lamports: a.lamports, ...decode(a.data) } : null;
};
const tokenBalance = async (account) => {
  const a = await accountBytes(l1, account);
  return a ? new DataView(a.data.buffer, a.data.byteOffset).getBigUint64(64, true) : null;
};
const settings = { protocolFeeBps: 10, exitSpreadBps: 50, utilMaxBps: 8_000, withdrawFee: 0n, redeemDelayS: 60 };
// The program refuses a post whose publish time is not after the last one
// (StalePost), and the rollup lands transactions milliseconds apart, so two
// posts in one second collide (seen on the local rollup, 10 Dec 2026). Like
// the reporter, post only a newer reading: wait for the next second.
let lastPublish = 0n;
async function priceNow(price) {
  let publishTime = now() - 1n;
  while (o.send && publishTime <= lastPublish) {
    await wait(100);
    publishTime = now() - 1n;
  }
  lastPublish = publishTime;
  return program.postPrice({ reporter: reporter.address, asset: SOL, price, confidence: 0n, publishTime, volBps: 8_000, fwdBps: 0 });
}
const PRICE = 150n * USDC;

// ---- 1. Mainnet setup: config, roles, one asset, the delegated singletons.
const deposit = 300n * USDC;
const lpCash = 2_000n * USDC;
if (o.send) {
  await mintTo(o, l1, admin, mint, user.address, deposit);
  await mintTo(o, l1, admin, mint, lp.address, lpCash);
}
await step("InitConfig (rollup mode)", l1, [program.initConfig({ admin: admin.address, settings })], admin);
await step(
  "SetRoles",
  l1,
  [program.setRoles({ admin: admin.address, settings, newAdmin: admin.address, guardian: admin.address, reporters: [reporter.address, reporter.address], keeper: keeper.address, treasury: admin.address })],
  admin,
);
await step("SetAsset SOL", l1, [program.setAsset({ admin: admin.address, asset: SOL, enabled: 1, settleSource: 0, maxCapBps: 3_000, maxSeriesNotional: 100_000n * USDC })], admin);
await step("InitSingletons (delegates checkpoint, pool, series)", l1, [await program.initSingletons({ admin: admin.address })], admin);
if (o.send) {
  for (const [name, account] of [["checkpoint", p.checkpoint], ["pool", p.pool], ["series table", p.series]]) {
    check(`${name} is delegated on L1`, (await accountBytes(l1, account))?.owner === DELEGATION_PROGRAM_ID);
  }
  const seen = await until("the pool in the rollup", async () => (await accountBytes(er, p.pool))?.owner === program.program);
  check("the rollup sees the delegated pool as the program's", !seen.timedOut, `${seen.ms} ms`);
}

// ---- 2. The fee payer: the checkpoint account pays every commit, and a
// payer holding only its rent cannot commit. Top it up from mainnet.
const float = BigInt(o["payer-float"]);
const payerBefore = o.send ? ((await accountBytes(er, p.checkpoint))?.lamports ?? 0n) : 0n;
// A fresh local validator's shared rent pool is empty (devnet's is not).
await step("Fund the local rent pool", l1, [transferInstruction(admin.address, await topUpRentPoolPda(), 50_000_000)], admin);
await step("TopUp the fee payer (checkpoint account)", l1, [await topUp(admin.address, p.checkpoint, float)], admin);
if (o.send) {
  const funded = await until("the top-up in the rollup", async () => (await accountBytes(er, p.checkpoint))?.lamports >= payerBefore + float);
  check("the top-up reached the fee payer in the rollup", !funded.timedOut, `${float} lamports in ${funded.ms} ms`);
}

// ---- 3. Accounts and deposits on mainnet; the user and ticket are delegated.
for (const [who, amount] of [[user, deposit], [lp, lpCash]]) {
  await step(`OpenAccount ${who === user ? "user" : "provider"}`, l1, [await program.openAccount({ payer: who.address, owner: who.address })], who);
  await step(`Deposit ${amount / USDC} USDC`, l1, [await program.deposit({ owner: who.address, amount })], who);
}
if (o.send) {
  check("user account is delegated on L1", (await accountBytes(l1, mine.user))?.owner === DELEGATION_PROGRAM_ID);
  check("the receipt stays the program's on L1", (await accountBytes(l1, mine.receipt))?.owner === program.program);
  check("the vault holds both deposits", (await tokenBalance(p.vault)) === deposit + lpCash, `${await tokenBalance(p.vault)}`);
}

// ---- 4. The rollup: the ephemeral board, a price, pool capital, a series, a quote.
await step("InitBoard (ephemeral)", er, [program.initBoard({ keeper: keeper.address })], keeper);
if (o.send) {
  check("the board exists in the rollup", (await accountBytes(er, p.board))?.owner === program.program);
  check("the board does not exist on L1", (await accountBytes(l1, p.board)) === null);
}
await step("PostPrice + LpDeposit 1000", er, [await priceNow(PRICE), await program.lpDeposit({ owner: lp.address, amount: 1_000n * USDC })], reporter, [lp]);
const buyWindow = fixing ? 90n : 600n;
const expiry = now() + BigInt(CONSTANTS.FIXING_WINDOW) + buyWindow;
await step(
  "ListSeries",
  er,
  [program.listSeries({ keeper: keeper.address, slot: SLOT, asset: SOL, expiry, buyUntil: expiry - BigInt(CONSTANTS.FIXING_WINDOW), maxCapBps: 3_000, maxNotional: 10_000n * USDC })],
  keeper,
);
const quote = () => program.postQuotes({ reporter: reporter.address, quotes: [{ slot: SLOT, caps: [0, CAP_BPS, 0] }] });
await step("PostQuotes", er, [quote()], reporter);

// ---- 5. One refusal: a buyer asking for more cap than is quoted.
const notional = 100n * USDC;
const greedy = async () => [await priceNow(PRICE), quote(), await program.buy({ owner: user.address, slot: SLOT, tier: TIER, notional, minCapBps: CAP_BPS + 10 })];
if (o.send) {
  const before = await read(er, mine.user, decodeUser);
  const code = await refusal(step("Buy above the quoted cap (must be refused)", er, await greedy(), reporter, [user]));
  check("a buy asking more than the quoted cap is refused with CapBelowMin", code === CAP_BELOW_MIN, `code ${code}`);
  const after = await read(er, mine.user, decodeUser);
  check("the refused buy changed nothing", after?.positions[0].state === CONSTANTS.POSITION_EMPTY && after?.cash === before?.cash);
} else {
  await step("Buy above the quoted cap (must be refused)", er, await greedy(), reporter, [user]);
}

// ---- 6. Buy, then exit early at the notional.
const buy = async () => [await priceNow(PRICE), quote(), await program.buy({ owner: user.address, slot: SLOT, tier: TIER, notional, minCapBps: CAP_BPS })];
await step("Buy 100 USDC, 10% buffer", er, await buy(), reporter, [user]);
if (o.send) {
  const position = (await read(er, mine.user, decodeUser))?.positions[0];
  check("the position is open in the rollup", position?.state === CONSTANTS.POSITION_OPEN && position?.capBps === CAP_BPS && position?.strike === PRICE);
  const pool = await read(er, p.pool, decodePool);
  check("the pool locked the cap and holds the notional in escrow", pool?.escrow === notional && pool?.locked === (notional * BigInt(CAP_BPS) + 9_999n) / 10_000n);
  check("nothing reached L1 yet (no commit)", (await read(l1, mine.user, decodeUser))?.positions[0].state === CONSTANTS.POSITION_EMPTY);
}
await step("RequestExit (min 99 USDC)", er, [await program.requestExit({ owner: user.address, index: 0, minOut: 99n * USDC })], user);
await step("FillExit at 100 USDC", er, [await priceNow(PRICE), await program.fillExit({ reporter: reporter.address, owner: user.address, index: 0, value: notional })], reporter);
if (o.send) {
  const after = await read(er, mine.user, decodeUser);
  check("the exit paid the notional back", after?.positions[0].state === CONSTANTS.POSITION_EMPTY && after?.cash === deposit, `cash ${after?.cash}`);
}

// ---- 7. Optional: a second position through the whole fixing.
let settledCash = deposit;
if (fixing) {
  await step("Buy for the fixing", er, await buy(), reporter, [user]);
  const table = o.send ? await read(er, p.series, decodeSeriesTable) : null;
  const seriesId = table ? table.series[SLOT].id : 1;
  if (crank) await step("ScheduleSample (Hydra crank)", er, [await program.scheduleSample({ keeper: keeper.address, slot: SLOT, seriesId })], keeper);
  if (o.send) {
    const opens = Number(expiry) - CONSTANTS.FIXING_WINDOW;
    await wait(Math.max(0, opens - Number(now()) + 1) * 1000);
    let crankSampled = false;
    for (let i = 0; i < CONSTANTS.MIN_SAMPLES + 3; i++) {
      // The board price must be fresh for every sample, crank or not.
      await step("PostPrice", er, [await priceNow(PRICE + 1n * USDC)], reporter);
      const board = await read(er, p.board, decodeBoard);
      if ((board?.quotes[SLOT].fixN ?? 0) >= CONSTANTS.MIN_SAMPLES) break;
      if (crank && i === 4 && (board?.quotes[SLOT].fixN ?? 0) > 0) crankSampled = true;
      const skipped = await refusal(step(`Sample ${i + 1}`, er, [await priceNow(PRICE + 1n * USDC), program.sample({ slot: SLOT })], reporter));
      if (skipped !== null) console.log(`      sample ${i + 1} skipped (error ${skipped}: the crank may have sampled)`);
      await wait(CONSTANTS.SAMPLE_SPACING * 1000 + 200);
    }
    if (crank) console.log(`      the Hydra crank ${crankSampled ? "did" : "did NOT"} sample by itself (informational)`);
    await wait(Math.max(0, Number(expiry) - Number(now()) + 2) * 1000);
  }
  await step("Finalize", er, [program.finalize({ slot: SLOT })], keeper);
  await step("SettlePosition", er, [await program.settlePosition({ owner: user.address, index: 0 })], keeper);
  if (o.send) {
    const board = await read(er, p.board, decodeBoard);
    check("the fixing is the average of the samples", board?.quotes[SLOT].settlePrice === PRICE + 1n * USDC, `${board?.quotes[SLOT].settlePrice}`);
    // Struck at 150, fixed at 151: the holder gains 1/150 of the notional.
    settledCash = deposit + (notional * 1n * USDC) / PRICE;
    const after = await read(er, mine.user, decodeUser);
    check("settlement paid the payoff at the fixing", after?.cash === settledCash, `cash ${after?.cash}`);
  }
}

// ---- 8. Checkpoint: user state reaches mainnet as one instant.
await step("BeginCheckpoint", er, [program.beginCheckpoint({ keeper: keeper.address })], keeper);
for (const who of [user, lp]) await step("CheckpointUser", er, [await program.checkpointUser({ owner: who.address })], keeper);
await step("FinishCheckpoint (commits series, pool, checkpoint)", er, [await program.finishCheckpoint({ keeper: keeper.address })], keeper);
if (o.send) {
  const rollupId = (await read(er, p.checkpoint, decodeCheckpoint))?.completeId;
  const landed = await until("the checkpoint on L1", async () => (await read(l1, p.checkpoint, decodeCheckpoint))?.completeId === rollupId && rollupId > 0n);
  check("the checkpoint landed on L1", !landed.timedOut, `id ${rollupId} in ${landed.ms} ms`);
  const pool = await read(l1, p.pool, decodePool);
  check("L1's pool shows the provider's capital and the fee it paid", pool?.escrow === 0n && pool?.shares > 0n, `cash ${pool?.cash}`);
  const record = await read(l1, mine.user, decodeUser);
  check("L1's copy of the user carries the checkpoint", record?.ckptId === rollupId && record?.ckptLimit === settledCash, `limit ${record?.ckptLimit}`);
}

// ---- 9. Withdraw: the ticket is committed with PayWithdrawal as its action.
const ata = await program.token(user.address);
const usdcBefore = o.send ? await tokenBalance(ata) : 0n;
await step(`RequestWithdrawal ${settledCash} atoms`, er, [await program.requestWithdrawal({ owner: user.address, amount: settledCash })], user);
let actionRan = false;
if (o.send) {
  const ticket = await until("the ticket on L1", async () => (await read(l1, mine.ticket, decodeTicket))?.requestedTotal === settledCash);
  check("the ticket was committed to L1", !ticket.timedOut, `${ticket.ms} ms`);
  const paid = await until("the PayWithdrawal action", async () => (await tokenBalance(ata)) === usdcBefore + settledCash, 30_000);
  actionRan = !paid.timedOut;
  check("the post-commit action paid the user on L1", actionRan, actionRan ? `${paid.ms} ms after the ticket` : "not yet: the manual retry below must pay");
}

// ---- 10. The retry of the action by hand: anyone may send it, it pays
// what is owed and nothing twice.
await step("PayWithdrawal by hand (the retry path)", l1, [await program.payWithdrawal({ owner: user.address })], admin);
if (o.send) {
  check("the user holds every USDC back on L1", (await tokenBalance(ata)) === usdcBefore + settledCash, `${await tokenBalance(ata)}`);
  await step("PayWithdrawal by hand, again", l1, [await program.payWithdrawal({ owner: user.address })], admin);
  const receipt = await read(l1, mine.receipt, decodeReceipt);
  check("a repeated PayWithdrawal pays nothing more", (await tokenBalance(ata)) === usdcBefore + settledCash && receipt?.paidTotal === settledCash, `paid ${receipt?.paidTotal}`);
  // The provider's deposit, less the gain the pool paid the user if the fixing ran.
  const owed = deposit + lpCash - settledCash;
  check("the vault holds exactly what is still owed", (await tokenBalance(p.vault)) === owed, `${await tokenBalance(p.vault)} of ${owed}`);
}

if (!o.send) {
  console.log("dry run complete: nothing was sent");
  process.exit(0);
}
const failed = results.filter((x) => !x.pass);
if (o.out) writeFileSync(o.out, JSON.stringify({ l1: o.l1, er: o.er, program: program.program, fixing, crank, actionRan, steps, results }, null, 2));
console.log(`\n${results.length - failed.length} of ${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
