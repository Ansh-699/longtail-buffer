// Buffer end to end on a LOCAL Solana validator and a LOCAL MagicBlock
// rollup, from fresh wallets to USDC paid back on the mainnet layer. Every
// step is followed by a check of what mainnet and the rollup show; exit
// code 1 if any check fails. Refuses any endpoint that is not this machine.
//
// Run with a throwaway program id and upgrade authority (target/ is
// gitignored; one rollup per machine, and the rollup preallocates 8.1 GB).
// InitConfig accepts only the program's upgrade authority, so the program is
// loaded upgradeable with that authority (`@<file>`) and the script signs
// as it:
//
//   solana-keygen new --no-bip39-passphrase -o target/e2e/buffer-keypair.json
//   solana-keygen new --no-bip39-passphrase -o target/e2e/authority.json
//   ID=$(solana-keygen pubkey target/e2e/buffer-keypair.json)
//   BUFFER_PROGRAM_ID=$ID cargo build-sbf --manifest-path programs/buffer/Cargo.toml --features bpf-entrypoint --sbf-out-dir target/e2e
//   ../rollup-kit/scripts/local-rollup.sh "$ID=target/e2e/buffer.so@target/e2e/authority.json" -- \
//     node scripts/local-e2e.mjs --program "$ID" --authority target/e2e/authority.json --l1 localnet --er er-local --send
//
// Modes:
//
// * plain: the path above, the withdrawal-commit bound (the first request of
//   a checkpoint period commits with its action; six more cost the fee
//   payer nothing and ride the next checkpoint) and the costs it measured.
// * `--crank`, with `LOCAL_ROLLUP_CRANKER=1` (Hydra's crank runner):
//   schedules the sample crank a minute before a window that opens 30 s
//   after listing, keeps the board price fresh, sends no Sample itself, and
//   requires Hydra to take three samples on its own.
// * `--fixing`: a second position through the whole fixing (about 33
//   minutes): sampled by this script, or by the crank alone with `--crank`.
//   Then Finalize, SettlePosition and the gain paid out on the mainnet layer.
// * `--squat` (with `--crank`): a stranger sends lamports on the mainnet
//   layer to the board's and the sample crank's old fixed addresses, and to
//   the address of the first nonce the script tries for each, before they
//   are made, and to their addresses once they exist. The first try is
//   refused with AddressTaken, the next nonce makes each, and nothing after
//   that is blocked.
//
// The board and the crank are made at a nonce the script picks at random
// (rollup-kit's `withFreshNonce`); the checkpoint account keeps the board's
// and the series the crank's, and every address is derived from them.
//
// No query filtering service (Buffer is not a private program) and no VRF
// oracle. Manual paths where a crank or an action could be replaced by a
// direct call: `Sample` (anyone) and `PayWithdrawal` (anyone, on mainnet);
// the script sends `PayWithdrawal` by hand and checks it pays nothing twice.
//
// Without --send it prints every instruction it would send and exits.
//
// Run on a local rollup (ephemeral-validator 2.0.3) on 11 Dec 2026, round
// 4's program: plain 30 of 30, `--crank` 36 of 36, `--fixing` 33 of 33 and
// `--fixing --crank` 39 of 39. Round 5 (f31c4dd, the nonces and the 100-slot
// crank): plain 31 of 31, `--crank` 38 of 38, `--crank --squat` 41 of 41;
// the fixing modes were refused by the launcher's disk guard (12.7 GB free
// of the 14.34 it asks). What they measured is in docs/cost.md. `--fixing`
// runs about 33 minutes: give the launcher LOCAL_ROLLUP_MINUTES=35 (it then
// asks for about 14.4 GB free; the local validator's ledger grows about 150
// MB a minute).
import { writeFileSync } from "node:fs";
import { generateKeyPairSigner, lamports } from "@solana/kit";
import {
  actionEscrowPda,
  ADDRESS_TAKEN,
  addressBytes,
  crankPda,
  DELEGATION_PROGRAM_ID,
  HYDRA_EPHEMERAL_PROGRAM_ID,
  newNonce,
  pda,
  topUp,
  topUpRentPoolPda,
  transferInstruction,
  withFreshNonce,
} from "rollup-kit-web";
import { accountBytes, banner, CLUSTERS, createMint, customCode, loadSigner, mintTo, options, rpcFor, send } from "rollup-kit-web/scripts";

import {
  boardPda,
  BufferProgram,
  CONSTANTS,
  decodeBoard,
  decodeCheckpoint,
  decodePool,
  decodeReceipt,
  decodeSeriesTable,
  decodeTicket,
  decodeUser,
  sampleCrank,
  sampleSeed,
  USDC,
} from "../clients/buffer/src/index.ts";

/** The local rollup's identity (`rollup-kit/scripts/local-rollup.sh`). */
const LOCAL_VALIDATOR = "mAGicPQYBMvcYveUZA5F5UNNwyHvfYh5xkLS2Fr1mev";
const CAP_BELOW_MIN = 0x7012;
/** rollup-kit's Unauthorized. */
const UNAUTHORIZED = 0x6b04;
const SOL = 0;
const SLOT = 0;
const TIER = 1; // the 10% buffer
const CAP_BPS = 1_120;

const o = options({ program: process.env.BUFFER_PROGRAM_ID, out: "", "payer-float": "200000000", authority: undefined });
// Local by default, and nothing else is accepted.
o.l1 = CLUSTERS[o.get("l1") ?? "localnet"] ?? o.get("l1");
o.er = CLUSTERS[o.get("er") ?? "er-local"] ?? o.get("er");
const isLocal = (url) => /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(url);
if (!isLocal(o.l1) || !isLocal(o.er)) throw new Error(`local-e2e runs only against this machine, not ${o.l1} and ${o.er}`);
o.validator = LOCAL_VALIDATOR;
const fixing = o.has("fixing");
const crank = o.has("crank");
const squatting = o.has("squat");
if (squatting && !crank) throw new Error("--squat goes with --crank: it funds the crank's addresses too");
banner(o, "Buffer end to end, local rollup");
if (o.send && !o.program) throw new Error("--program <the id buffer.so was built with> (or BUFFER_PROGRAM_ID)");
if (o.send && !o.authority) throw new Error("--authority <keypair file>: the upgrade authority the program was loaded with (<id>=<so>@<file>)");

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
/** The program error code of a failed send, or null if it went through (-1: no program error). */
const refusal = (promise) =>
  promise.then(
    () => null,
    (error) => customCode(error) ?? -1,
  );
const hex = (bytes) => Buffer.from(bytes ?? []).toString("hex");
/** What a stranger sends to an address on the mainnet layer: about the cost of blocking it. */
const SQUAT = 1_000_000n;

// ---- wallets: all fresh but the admin, the program's upgrade authority.
// The admin is also the test USDC's mint authority.
const [keeper, reporter, user, lp, squatter] = await Promise.all([1, 2, 3, 4, 5].map(() => generateKeyPairSigner()));
const admin = o.send ? await loadSigner(o.authority) : await generateKeyPairSigner();
if (o.send) {
  for (const wallet of [admin, keeper, reporter, user, lp, squatter]) {
    const signature = await l1.requestAirdrop(wallet.address, lamports(10_000_000_000n)).send();
    await until("an airdrop", async () => (await l1.getSignatureStatuses([signature]).send()).value[0]?.confirmationStatus);
  }
}
/** The stranger (`squatter`) sends `SQUAT` lamports to `target` on the mainnet layer; asking the rollup about it has the rollup load it. */
async function squat(target, what) {
  await send(o, l1, `L1 a stranger sends ${SQUAT} lamports to ${what}`, [transferInstruction(squatter.address, target, SQUAT)], squatter, [], () => {});
  const seen = await accountBytes(er, target);
  console.log(`      ${what}: the rollup shows ${seen ? `owner ${seen.owner}, ${seen.lamports} lamports, ${seen.data.length} bytes` : "nothing"}`);
}
/**
 * Sends `make(nonce)` at a fresh nonce, and at another while the address is
 * taken (rollup-kit's `withFreshNonce`); the first pick is `squatted` when
 * given, an address the stranger funded. The nonce that made it, and the
 * refusals on the way.
 */
async function createAtNonce(name, make, signer, squatted = null) {
  const refusals = [];
  let first = true;
  const nonce = await withFreshNonce(async (fresh) => {
    const pick = first && squatted ? squatted : fresh;
    first = false;
    try {
      await step(`${name} at nonce ${hex(pick)}`, er, await make(pick), signer);
      return pick;
    } catch (error) {
      refusals.push(error);
      throw error;
    }
  });
  return { nonce, refusals };
}

const mint = await createMint(o, l1, admin, 6);
const program = await BufferProgram.at(o.program ?? "BufferProgram1111111111111111111111111111111", mint, LOCAL_VALIDATOR);
const p = program.pdas;
const [mine, theirs] = await Promise.all([program.user(user.address), program.user(lp.address)]);

/** What the local rollup measured, printed at the end and written to --out. */
const measured = {};
const lamportsOn = async (rpc, account) => (await accountBytes(rpc, account))?.lamports ?? 0n;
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
// Only the upgrade authority may init a fresh deploy.
const squatted = await refusal(step("InitConfig by a wallet that is not the upgrade authority (must be refused)", l1, [program.initConfig({ admin: squatter.address, settings })], squatter));
if (o.send) check("InitConfig by anyone but the upgrade authority is refused with Unauthorized", squatted === UNAUTHORIZED, `code ${squatted}`);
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
  measured.topUpMs = funded.ms;
}
// Everything the fee payer spends from here, to catch a charge that comes later than the commit.
const payerStart = o.send ? await lamportsOn(er, p.checkpoint) : 0n;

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

// ---- 4. The rollup: the ephemeral board at a fresh nonce, a price, pool
// capital, a series, a quote.
let takenBoard = null;
if (squatting && o.send) {
  await squat(await pda(program.program, ["board"]), "the board's old fixed address");
  takenBoard = newNonce();
  await squat(await boardPda(program.program, takenBoard), `the board's address at nonce ${hex(takenBoard)}, the first the script tries`);
}
const payerBeforeBoard = o.send ? await lamportsOn(er, p.checkpoint) : 0n;
const boards = await createAtNonce("InitBoard (ephemeral)", async (nonce) => [await program.initBoard({ keeper: keeper.address, nonce })], keeper, takenBoard);
await program.useBoard(boards.nonce);
if (o.send) {
  measured.boardRent = payerBeforeBoard - (await lamportsOn(er, p.checkpoint));
  check("the board exists in the rollup", (await accountBytes(er, program.board))?.owner === program.program, `${program.board} at nonce ${hex(boards.nonce)}`);
  check("the board does not exist on L1", (await accountBytes(l1, program.board)) === null);
  const kept = (await read(er, p.checkpoint, decodeCheckpoint))?.boardNonce;
  check("the checkpoint account keeps the board's nonce", hex(kept) === hex(boards.nonce));
  if (squatting) {
    const [first] = boards.refusals;
    check(
      "InitBoard at the address the stranger funded is refused with AddressTaken, and the next nonce makes the board",
      boards.refusals.length === 1 && customCode(first) === ADDRESS_TAKEN && hex(boards.nonce) !== hex(takenBoard),
      `code ${customCode(first)}`,
    );
    await squat(program.board, "the board's address, once it exists");
  }
}
await step("PostPrice + LpDeposit 1000", er, [await priceNow(PRICE), await program.lpDeposit({ owner: lp.address, amount: 1_000n * USDC })], reporter, [lp]);
if (o.send && squatting) {
  const board = await accountBytes(er, program.board);
  check("after the stranger funded its address the board is still the program's and took a price", board?.owner === program.program && decodeBoard(board.data).assets[SOL].price === PRICE);
}
// Long enough for steps 4 to 6; with --crank or --fixing the window opens
// soon after, and the crank may be scheduled a minute before it does.
const buyWindow = fixing ? 90n : crank ? 30n : 600n;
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

// ---- 7. The fixing window. `--crank` schedules Hydra's crank and requires
// it to sample on its own: the script sends no Sample, it only keeps the
// board price fresh. `--fixing` takes a second position through the whole
// fixing (about 32 minutes), sampled by the crank with `--crank` and by the
// script without it.
let settledCash = deposit;
const FIXING_PRICE = PRICE + 1n * USDC;
/** Posts a fresh price every 2 s until stopped, quietly: what the reporter does. */
function keepPosting(price) {
  let running = true;
  const loop = (async () => {
    while (running) {
      await send(o, er, "PostPrice", [await priceNow(price)], reporter, [], () => {}).catch(() => {});
      await wait(2_000);
    }
  })();
  return async () => {
    running = false;
    await loop;
  };
}
const fixN = async () => (await read(er, program.board, decodeBoard))?.quotes[SLOT].fixN ?? 0;
/** Hydra's crank header (hydra-api 0.2.2 `state::Crank`): authority, its next run, interval, runs left and done. */
async function crankState(address) {
  const a = await accountBytes(er, address);
  if (!a) return null;
  const v = new DataView(a.data.buffer, a.data.byteOffset);
  const u64 = (offset) => v.getBigUint64(offset, true);
  return { authority: a.data.slice(0, 32), next: u64(64), interval: u64(72), remaining: u64(80), executed: u64(96) };
}
let crankAddress = null;
let crankStart = 0n;
if (crank || fixing) {
  if (fixing) await step("Buy for the fixing", er, await buy(), reporter, [user]);
  const seriesId = o.send ? (await read(er, p.series, decodeSeriesTable)).series[SLOT].id : 1;
  const opens = Number(expiry) - CONSTANTS.FIXING_WINDOW;
  let stopPosting = null;
  if (crank) {
    // Accepted from a minute before the window opens.
    if (o.send) await wait(Math.max(0, opens - CONSTANTS.SCHEDULE_LEAD - Number(now()) + 1) * 1000);
    let takenCrank = null;
    if (squatting && o.send) {
      await squat(await crankPda(p.checkpoint, sampleSeed(SLOT, seriesId)), "the sample crank's old fixed address");
      takenCrank = newNonce();
      await squat(await sampleCrank(p.checkpoint, SLOT, seriesId, takenCrank), `the crank's address at nonce ${hex(takenCrank)}, the first the script tries`);
    }
    const sponsorBefore = o.send ? await lamportsOn(er, p.checkpoint) : 0n;
    const slotBefore = o.send ? await er.getSlot().send() : 0n;
    const cranks = await createAtNonce(
      `ScheduleSample (Hydra crank, ${CONSTANTS.SAMPLE_RUNS} runs every ${CONSTANTS.SAMPLE_INTERVAL_SLOTS} slots)`,
      async (nonce) => [await program.scheduleSample({ keeper: keeper.address, slot: SLOT, seriesId, nonce })],
      keeper,
      takenCrank,
    );
    crankAddress = await sampleCrank(p.checkpoint, SLOT, seriesId, cranks.nonce);
    if (o.send) {
      const slotAfter = await er.getSlot().send();
      const kept = (await read(er, p.series, decodeSeriesTable))?.series[SLOT].crankNonce;
      check("the series keeps its crank's nonce", hex(kept) === hex(cranks.nonce), `nonce ${hex(cranks.nonce)}`);
      if (squatting) {
        const [first] = cranks.refusals;
        check(
          "ScheduleSample at the address the stranger funded is refused with AddressTaken, and the next nonce makes the crank",
          cranks.refusals.length === 1 && customCode(first) === ADDRESS_TAKEN && hex(cranks.nonce) !== hex(takenCrank),
          `code ${customCode(first)}`,
        );
      }
      const account = await accountBytes(er, crankAddress);
      check("the crank exists in the rollup, owned by Hydra", account?.owner === HYDRA_EPHEMERAL_PROGRAM_ID, `${account?.data.length} bytes`);
      // From slot 0 Hydra would run it once a slot until it caught up with the rollup's slot.
      const state = await crankState(crankAddress);
      crankStart = state?.next ?? 0n;
      const interval = BigInt(CONSTANTS.SAMPLE_INTERVAL_SLOTS);
      check(
        "its first run is one interval after the slot it was made in",
        state && state.executed === 0n && crankStart >= slotBefore + interval && crankStart <= slotAfter + interval,
        `made in slots ${slotBefore}..${slotAfter}, first run at ${crankStart}`,
      );
      check("its authority is the checkpoint account", state && Buffer.from(state.authority).equals(Buffer.from(addressBytes(p.checkpoint))));
      measured.crankRent = sponsorBefore - (await lamportsOn(er, p.checkpoint));
      measured.crankBytes = account?.data.length;
      if (squatting) await squat(crankAddress, "the crank's address, once it exists");
      stopPosting = keepPosting(FIXING_PRICE);
    }
  }
  if (o.send) {
    await wait(Math.max(0, opens - Number(now()) + 1) * 1000);
    const slot0 = await er.getSlot().send();
    const opened = Date.now();
    if (crank) {
      const three = await until("three crank samples", async () => (await fixN()) >= 3, 120_000);
      check("Hydra's crank sampled the fixing three times on its own", !three.timedOut, `${await fixN()} samples ${three.ms} ms after the window opened`);
      const slot1 = await er.getSlot().send();
      measured.rollupSlotMs = Math.round((Date.now() - opened) / Number(slot1 - slot0));
      const board = await read(er, program.board, decodeBoard);
      check("its samples are the posted price", board?.quotes[SLOT].fixSum === FIXING_PRICE * BigInt(board?.quotes[SLOT].fixN ?? 0), `sum ${board?.quotes[SLOT].fixSum}`);
      // Once an interval: no more runs than intervals since the first was due.
      const state = await crankState(crankAddress);
      const due = slot1 >= crankStart ? (slot1 - crankStart) / BigInt(CONSTANTS.SAMPLE_INTERVAL_SLOTS) + 1n : 0n;
      check("the crank ran once an interval, not once a slot", state && state.executed <= due + 1n, `${state?.executed} runs by slot ${slot1}, ${due} intervals due from ${crankStart}`);
      measured.crankRunsDue = { runs: Number(state?.executed ?? -1n), due: Number(due) };
    }
    if (fixing && crank) {
      const all = await until("the crank's samples", async () => (await fixN()) >= CONSTANTS.MIN_SAMPLES, (CONSTANTS.FIXING_WINDOW - 60) * 1000);
      check(`the crank alone took the ${CONSTANTS.MIN_SAMPLES} samples a fixing needs`, !all.timedOut, `${await fixN()} samples in ${Math.round((Date.now() - opened) / 1000)} s`);
    } else if (fixing) {
      // One post and one sample a transaction, 10 s apart.
      for (let i = 1; (await fixN()) < CONSTANTS.MIN_SAMPLES && Number(now()) < Number(expiry); i++) {
        const refused = await refusal(step(`Sample ${i}`, er, [await priceNow(FIXING_PRICE), program.sample({ slot: SLOT })], reporter));
        if (refused !== null) console.log(`      sample ${i} refused (error ${refused})`);
        await wait(CONSTANTS.SAMPLE_SPACING * 1000 + 200);
      }
      check(`the script took the ${CONSTANTS.MIN_SAMPLES} samples a fixing needs`, (await fixN()) >= CONSTANTS.MIN_SAMPLES, `${await fixN()} samples`);
    }
    if (stopPosting) await stopPosting();
    if (fixing) await wait(Math.max(0, Number(expiry) - Number(now()) + 2) * 1000);
  }
  if (fixing) {
    await step("Finalize", er, [program.finalize({ slot: SLOT })], keeper);
    await step("SettlePosition", er, [await program.settlePosition({ owner: user.address, index: 0 })], keeper);
    if (o.send) {
      const board = await read(er, program.board, decodeBoard);
      check("the fixing is the average of the samples", board?.quotes[SLOT].settlePrice === FIXING_PRICE, `${board?.quotes[SLOT].settlePrice} from ${board?.quotes[SLOT].fixN} samples`);
      // Struck at 150, fixed at 151: the holder gains 1/150 of the notional.
      settledCash = deposit + (notional * 1n * USDC) / PRICE;
      const after = await read(er, mine.user, decodeUser);
      check("settlement paid the payoff at the fixing", after?.cash === settledCash, `cash ${after?.cash}`);
    }
  }
}

// ---- 8. Checkpoint: user state reaches mainnet as one instant.
let payerBeforeCheckpoint = o.send ? await lamportsOn(er, p.checkpoint) : 0n;
await step("BeginCheckpoint", er, [program.beginCheckpoint({ keeper: keeper.address })], keeper);
for (const who of [user, lp]) await step("CheckpointUser", er, [await program.checkpointUser({ owner: who.address })], keeper);
await step("FinishCheckpoint (commits series, pool, checkpoint)", er, [await program.finishCheckpoint({ keeper: keeper.address })], keeper);
if (o.send) {
  const rollupId = (await read(er, p.checkpoint, decodeCheckpoint))?.completeId;
  const landed = await until("the checkpoint on L1", async () => (await read(l1, p.checkpoint, decodeCheckpoint))?.completeId === rollupId && rollupId > 0n);
  check("the checkpoint landed on L1", !landed.timedOut, `id ${rollupId} in ${landed.ms} ms`);
  measured.checkpointLandsMs = landed.ms;
  const pool = await read(l1, p.pool, decodePool);
  check("L1's pool shows the provider's capital and the fee it paid", pool?.escrow === 0n && pool?.shares > 0n, `cash ${pool?.cash}`);
  const record = await read(l1, mine.user, decodeUser);
  check("L1's copy of the user carries the checkpoint", record?.ckptId === rollupId && record?.ckptLimit === settledCash, `limit ${record?.ckptLimit}`);
  await wait(1_000);
  measured.checkpointTwoUsers = payerBeforeCheckpoint - (await lamportsOn(er, p.checkpoint));
}

// ---- 9. Withdraw. A user's first request of a checkpoint period commits
// the ticket with PayWithdrawal as its action; the checkpoint account pays.
const ata = await program.token(user.address);
const usdcBefore = o.send ? await tokenBalance(ata) : 0n;
const first = 100n * USDC;
const escrow = await actionEscrowPda(p.checkpoint);
const payerBeforeWithdrawal = o.send ? await lamportsOn(er, p.checkpoint) : 0n;
const escrowBefore = o.send ? await lamportsOn(l1, escrow) : 0n;
await step(`RequestWithdrawal ${first} atoms (first of the period: commit + action)`, er, [await program.requestWithdrawal({ owner: user.address, amount: first })], user);
let actionRan = false;
if (o.send) {
  const ticket = await until("the ticket on L1", async () => (await read(l1, mine.ticket, decodeTicket))?.requestedTotal === first);
  check("the ticket was committed to L1", !ticket.timedOut, `${ticket.ms} ms`);
  measured.withdrawalCommitLandsMs = ticket.ms;
  const paid = await until("the PayWithdrawal action", async () => (await tokenBalance(ata)) === usdcBefore + first, 30_000);
  actionRan = !paid.timedOut;
  check("the post-commit action paid the user on L1", actionRan, actionRan ? `${paid.ms} ms after the ticket` : "not yet: the manual retry below must pay");
  await wait(1_000);
  measured.withdrawalCommitWithAction = payerBeforeWithdrawal - (await lamportsOn(er, p.checkpoint));
  measured.actionEscrowSpent = escrowBefore - (await lamportsOn(l1, escrow));
  console.log(`      the commit and its action cost the checkpoint account ${measured.withdrawalCommitWithAction} lamports in the rollup; the action escrow on L1 changed by ${-measured.actionEscrowSpent}`);
}
// The retry of the action by hand: anyone may send it; it pays what is owed and nothing twice.
await step("PayWithdrawal by hand (the retry path)", l1, [await program.payWithdrawal({ owner: user.address })], admin);
if (o.send) {
  const receipt = await read(l1, mine.receipt, decodeReceipt);
  check("the retry paid nothing twice", (await tokenBalance(ata)) === usdcBefore + first && receipt?.paidTotal === first, `paid ${receipt?.paidTotal}`);
}

// ---- 10. The rest in the same period: six more requests, one of them for
// one atom at a time. None commits; the checkpoint account pays nothing.
const burst = 5n;
const rest = settledCash - first;
const payerBeforeBurst = o.send ? await lamportsOn(er, p.checkpoint) : 0n;
await step(`RequestWithdrawal ${rest - burst} atoms (same period: no commit)`, er, [await program.requestWithdrawal({ owner: user.address, amount: rest - burst })], user);
for (let i = 0n; i < burst; i++) {
  await step("RequestWithdrawal 1 atom (same period: no commit)", er, [await program.requestWithdrawal({ owner: user.address, amount: 1n })], user);
}
if (o.send) {
  await wait(3_000);
  const spent = payerBeforeBurst - (await lamportsOn(er, p.checkpoint));
  check("six more requests in the period cost the checkpoint account nothing", spent === 0n, `${spent} lamports`);
  check("and committed nothing: L1's ticket still shows the first request", (await read(l1, mine.ticket, decodeTicket))?.requestedTotal === first);
  const account = await read(er, mine.user, decodeUser);
  const waiting = CONSTANTS.USER_DIRTY | CONSTANTS.USER_TICKET_AHEAD;
  check("they were debited at once and wait for the next checkpoint", account?.cash === 0n && (account?.flags & waiting) === waiting, `cash ${account?.cash}, flags ${account?.flags}`);
}

// ---- 11. The next checkpoint commits the record and the ticket with it;
// then anyone's PayWithdrawal (the keeper's payout pass) pays the rest.
payerBeforeCheckpoint = o.send ? await lamportsOn(er, p.checkpoint) : 0n;
await step("BeginCheckpoint", er, [program.beginCheckpoint({ keeper: keeper.address })], keeper);
await step("CheckpointUser (commits the record and the ticket)", er, [await program.checkpointUser({ owner: user.address })], keeper);
await step("FinishCheckpoint", er, [await program.finishCheckpoint({ keeper: keeper.address })], keeper);
if (o.send) {
  const rollupId = (await read(er, p.checkpoint, decodeCheckpoint))?.completeId;
  const landed = await until("the second checkpoint on L1", async () => (await read(l1, p.checkpoint, decodeCheckpoint))?.completeId === rollupId);
  const ticket = await until("the ticket on L1", async () => (await read(l1, mine.ticket, decodeTicket))?.requestedTotal === settledCash);
  check("the checkpoint carried the waiting requests to L1's ticket", !landed.timedOut && !ticket.timedOut, `${settledCash} atoms in ${Math.max(landed.ms, ticket.ms)} ms`);
  // CheckpointUser commits the record and its ticket in one intent (commit_two): which L1 transactions wrote each.
  const writers = async (account) => (await l1.getSignaturesForAddress(account, { limit: 2 }).send()).map((x) => x.signature);
  const [userTxs, ticketTxs] = [await writers(mine.user), await writers(mine.ticket)];
  measured.recordAndTicketSameL1Tx = userTxs[0] === ticketTxs[0];
  console.log(`      last L1 transactions: record ${userTxs.join(", ")}; ticket ${ticketTxs.join(", ")}`);
  await wait(1_000);
  measured.checkpointUserWithTicket = payerBeforeCheckpoint - (await lamportsOn(er, p.checkpoint));
}
await step("PayWithdrawal (anyone: pays the rest)", l1, [await program.payWithdrawal({ owner: user.address })], admin);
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
measured.payerSpentInAll = payerStart - (await lamportsOn(er, p.checkpoint));
const plain = JSON.parse(JSON.stringify(measured, (_, v) => (typeof v === "bigint" ? Number(v) : v)));
console.log(`\nmeasured on the local rollup (lamports and ms): ${JSON.stringify(plain)}`);
if (o.out) writeFileSync(o.out, JSON.stringify({ l1: o.l1, er: o.er, program: program.program, fixing, crank, actionRan, measured: plain, steps, results }, null, 2));
console.log(`\n${results.length - failed.length} of ${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
