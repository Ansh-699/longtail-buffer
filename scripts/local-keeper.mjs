// bufferd against a LOCAL Solana validator and a LOCAL MagicBlock rollup:
// its keeper, reporter and quoter run as they would in production while
// this script sets up the program and two wallets, then only watches. It
// sends no InitBoard, price, quote, listing, checkpoint or PayWithdrawal:
// bufferd must. Exit code 1 if any check fails. Refuses any endpoint that
// is not this machine.
//
// What it checks: the keeper tops the fee payer (the checkpoint account) up
// from mainnet, since nothing else does here; it creates the ephemeral
// board; the reporter posts prices to it; the keeper lists a series and the
// quoter quotes it (both need a volatility from CoinGecko's market_chart and
// pool capital); a user's withdrawals, the first committed with its payout
// action and the rest waiting for a checkpoint to commit their ticket, are
// carried by the keeper's checkpoint and paid by its payout pass. And a
// second user, who closed his USDC token account after depositing and then
// asked for his money back, costs the keeper nothing: a PayWithdrawal to an
// account that does not exist can never land, and one sent anyway lands as
// a failed transaction whose fee the keeper pays.
//
// bufferd reads CoinGecko, so its environment needs COINGECKO_PLAN and
// COINGECKO_API_KEY: the script will not start it on the keyless API, and
// prints neither. Build bufferd first, then as in local-e2e.mjs, with the
// key in the launcher's environment only:
//
//   cargo build -p bufferd
//   (set -a; . <file with COINGECKO_PLAN and COINGECKO_API_KEY>; set +a
//    LOCAL_ROLLUP_MINUTES=10 ../rollup-kit/scripts/local-rollup.sh "$ID=target/e2e/buffer.so@target/e2e/authority.json" -- \
//      node scripts/local-keeper.mjs --program "$ID" --authority target/e2e/authority.json \
//      --bufferd "${CARGO_TARGET_DIR:-target}/debug/bufferd" --send)
//
// Without --send it prints the setup's instructions and exits. Run on 11 Dec
// 2026: 15 of 15 (README, docs/cost.md); in round 5, with the user who
// closed his token account, 16 of 16 after round 5 (15 of 16 before the
// keeper's fix: 32 failed PayWithdrawal transactions in 326 s).
import { spawn } from "node:child_process";
import { getRandomValues } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createKeyPairSignerFromPrivateKeyBytes, generateKeyPairSigner, getAddressEncoder, lamports } from "@solana/kit";
import { instruction, rs, TOKEN_PROGRAM_ID, topUpRentPoolPda, transferInstruction, w } from "rollup-kit-web";
import { accountBytes, banner, CLUSTERS, createMint, customCode, fetchTx, loadSigner, mintTo, options, rpcFor, send } from "rollup-kit-web/scripts";

import { BufferProgram, CONSTANTS, decodeBoard, decodeCheckpoint, decodeReceipt, decodeSeriesTable, decodeTicket, decodeUser, USDC } from "../clients/buffer/src/index.ts";

/** The local rollup's identity (`rollup-kit/scripts/local-rollup.sh`). */
const LOCAL_VALIDATOR = "mAGicPQYBMvcYveUZA5F5UNNwyHvfYh5xkLS2Fr1mev";
/** bufferd's `PAYER_MIN_LAMPORTS` default (`services/bufferd/src/keeper.rs`). */
const PAYER_MIN_LAMPORTS = 50_000_000n;
const CHECKPOINT_IN_PROGRESS = 0x7004;
const SOL = 0;

const o = options({ program: process.env.BUFFER_PROGRAM_ID, authority: undefined, bufferd: `${process.env.CARGO_TARGET_DIR ?? "target"}/debug/bufferd`, http: "127.0.0.1:18787", out: "" });
o.l1 = CLUSTERS[o.get("l1") ?? "localnet"] ?? o.get("l1");
o.er = CLUSTERS[o.get("er") ?? "er-local"] ?? o.get("er");
const isLocal = (url) => /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(url);
if (!isLocal(o.l1) || !isLocal(o.er)) throw new Error(`local-keeper runs only against this machine, not ${o.l1} and ${o.er}`);
o.validator = LOCAL_VALIDATOR;
banner(o, "bufferd's keeper, reporter and quoter, local rollup");
if (o.send && !o.program) throw new Error("--program <the id buffer.so was built with> (or BUFFER_PROGRAM_ID)");
if (o.send && !o.authority) throw new Error("--authority <keypair file>: the upgrade authority the program was loaded with (<id>=<so>@<file>)");
if (o.send && !process.env.COINGECKO_PLAN) throw new Error("bufferd needs COINGECKO_PLAN and COINGECKO_API_KEY in its environment; it is not run on the keyless API");

const [l1, er] = [rpcFor(o.l1), rpcFor(o.er)];
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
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
const step = (name, rpc, instructions, payer, extra = []) => send(o, rpc, `${rpc === l1 ? "L1" : "ER"} ${name}`, instructions, payer, extra);
const read = async (rpc, account, decode) => {
  const a = await accountBytes(rpc, account);
  return a ? decode(a.data) : null;
};
const lamportsOn = async (rpc, account) => (await accountBytes(rpc, account))?.lamports ?? 0n;
const tokenBalance = async (account) => {
  const a = await accountBytes(l1, account);
  return a ? new DataView(a.data.buffer, a.data.byteOffset).getBigUint64(64, true) : null;
};
/** A fresh key bufferd can load: `solana-keygen`'s 64 bytes, never written to disk. */
async function serviceKey() {
  const seed = getRandomValues(new Uint8Array(32));
  const signer = await createKeyPairSignerFromPrivateKeyBytes(seed);
  return { signer, json: JSON.stringify([...seed, ...getAddressEncoder().encode(signer.address)]) };
}

// ---- wallets: fresh but the admin, the program's upgrade authority. The
// keeper and the reporter are bufferd's.
const [user, lp, dave] = await Promise.all([generateKeyPairSigner(), generateKeyPairSigner(), generateKeyPairSigner()]);
const [keeper, reporter] = await Promise.all([serviceKey(), serviceKey()]);
const admin = o.send ? await loadSigner(o.authority) : await generateKeyPairSigner();
if (o.send) {
  for (const wallet of [admin, keeper.signer, reporter.signer, user, lp, dave]) {
    const signature = await l1.requestAirdrop(wallet.address, lamports(10_000_000_000n)).send();
    await until("an airdrop", async () => (await l1.getSignatureStatuses([signature]).send()).value[0]?.confirmationStatus);
  }
}
const mint = await createMint(o, l1, admin, 6);
const program = await BufferProgram.at(o.program ?? "BufferProgram1111111111111111111111111111111", mint, LOCAL_VALIDATOR);
const p = program.pdas;
const mine = await program.user(user.address);
const ata = await program.token(user.address);

// ---- 1. Mainnet: what scripts/init.mjs sets up, without its first top-up
// of the fee payer, and two funded accounts.
const deposit = 300n * USDC;
const lpCash = 20_000n * USDC;
const daveCash = 50n * USDC;
/** bufferd lists a series only if the pool has room for at least 200 USDC of it: on SOL about a 48th of its value. */
const poolCapital = 12_000n * USDC;
if (o.send) {
  await mintTo(o, l1, admin, mint, user.address, deposit);
  await mintTo(o, l1, admin, mint, lp.address, lpCash);
  await mintTo(o, l1, admin, mint, dave.address, daveCash);
}
const settings = { protocolFeeBps: 10, exitSpreadBps: 50, utilMaxBps: 8_000, withdrawFee: 0n, redeemDelayS: 60 };
await step("InitConfig (rollup mode)", l1, [program.initConfig({ admin: admin.address, settings })], admin);
await step(
  "SetRoles (bufferd's keeper and reporter)",
  l1,
  [program.setRoles({ admin: admin.address, settings, newAdmin: admin.address, guardian: admin.address, reporters: [reporter.signer.address, reporter.signer.address], keeper: keeper.signer.address, treasury: admin.address })],
  admin,
);
await step("SetAsset SOL", l1, [program.setAsset({ admin: admin.address, asset: SOL, enabled: 1, settleSource: 0, maxCapBps: 3_000, maxSeriesNotional: 100_000n * USDC })], admin);
await step("InitSingletons (delegates checkpoint, pool, series)", l1, [await program.initSingletons({ admin: admin.address })], admin);
// A fresh local validator's shared rent pool is empty (devnet's is not).
await step("Fund the local rent pool", l1, [transferInstruction(admin.address, await topUpRentPoolPda(), 50_000_000)], admin);
for (const [who, amount, name] of [[user, deposit, "user"], [lp, lpCash, "provider"], [dave, daveCash, "dave"]]) {
  await step(`OpenAccount ${name}`, l1, [await program.openAccount({ payer: who.address, owner: who.address })], who);
  await step(`Deposit ${amount / USDC} USDC`, l1, [await program.deposit({ owner: who.address, amount })], who);
}
// Dave closes his now empty USDC token account (SPL Token CloseAccount, 9),
// the only account PayWithdrawal pays to.
const daveToken = await program.token(dave.address);
await step("dave closes his USDC token account", l1, [instruction(TOKEN_PROGRAM_ID, new Uint8Array([9]), [w(daveToken), w(dave.address), rs(dave.address)])], dave);
if (!o.send) {
  console.log("dry run complete: nothing was sent, bufferd not started");
  process.exit(0);
}
const seen = await until("the fee payer in the rollup", async () => (await accountBytes(er, p.checkpoint))?.owner === program.program);
const payerStart = await lamportsOn(er, p.checkpoint);
check("the fee payer starts under the keeper's floor", !seen.timedOut && payerStart < PAYER_MIN_LAMPORTS, `${payerStart} lamports in the rollup`);

// ---- 2. bufferd. Its environment is this one (CoinGecko's plan and key)
// plus the deployment; nothing of it is printed.
const [http, port] = [`http://${o.http}`, o.http];
const lines = [];
const started = Date.now();
const bufferd = spawn(o.bufferd, ["run"], {
  env: {
    ...process.env,
    BUFFER_PROGRAM_ID: program.program,
    BUFFER_MINT: mint,
    MAGICBLOCK_VALIDATOR: LOCAL_VALIDATOR,
    L1_RPC_URL: o.l1,
    ER_RPC_URL: o.er,
    REPORTER_KEYPAIR_JSON: reporter.json,
    KEEPER_KEYPAIR_JSON: keeper.json,
    HTTP_BIND: port,
  },
  stdio: ["ignore", "ignore", "pipe"],
});
let exited = null;
bufferd.on("exit", (code, signal) => (exited = { code, signal }));
process.on("exit", () => exited === null && bufferd.kill("SIGKILL"));
let partial = "";
bufferd.stderr.on("data", (chunk) => {
  const text = partial + chunk.toString();
  const parts = text.split("\n");
  partial = parts.pop();
  for (const line of parts) {
    lines.push({ ms: Date.now() - started, line });
    // The keeper's lines name its actions and signatures; the market and
    // hedger lines can carry CoinGecko prices, which are not printed.
    if (/^(keeper|quoter|reporters|bufferd):/.test(line)) console.log(`      bufferd| ${line}`);
  }
});
const alive = () => exited === null;

// ---- 3. The fee payer: below the floor, so the keeper tops it up.
const topped = await until("the keeper's top-up", async () => alive() && (await lamportsOn(er, p.checkpoint)) >= PAYER_MIN_LAMPORTS, 60_000);
check("the keeper topped the fee payer up from mainnet", !topped.timedOut, `${await lamportsOn(er, p.checkpoint)} lamports in the rollup, ${topped.ms} ms after bufferd started`);

/** Sends `who`'s withdrawal request, again while a checkpoint is open (the app says "try again"). */
async function request(label, amount, who = user) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await step(label, er, [await program.requestWithdrawal({ owner: who.address, amount })], who);
    } catch (error) {
      if (customCode(error) !== CHECKPOINT_IN_PROGRESS || attempt >= 40) throw error;
      await wait(250);
    }
  }
}

// ---- 4. The board, at the nonce the checkpoint account keeps, and its prices.
const board = await until(
  "the board",
  async () => {
    const nonce = alive() && (await read(er, p.checkpoint, decodeCheckpoint))?.boardNonce;
    return nonce?.some((byte) => byte !== 0) && (await accountBytes(er, await program.useBoard(nonce)))?.owner === program.program;
  },
  60_000,
);
check("the keeper created the ephemeral board at a nonce the checkpoint account keeps", !board.timedOut && (await accountBytes(l1, program.board)) === null, `${program.board}, ${board.ms} ms after the top-up`);
const priced = await until("a SOL price", async () => (await read(er, program.board, decodeBoard))?.assets[SOL].price > 0n, 90_000);
check("the reporter posted a SOL price to the board", !priced.timedOut, `${priced.ms} ms after the board`);

// Dave asks for his 50 USDC: the first request of the period commits with
// its payout action, which cannot pay him. From here on mainnet owes him.
await request(`RequestWithdrawal ${daveCash} atoms (dave, no token account)`, daveCash, dave);
const daveAsked = Date.now();

// ---- 5. Pool capital, so the keeper can list; the quoter then quotes.
await step(`LpDeposit ${poolCapital / USDC}`, er, [await program.lpDeposit({ owner: lp.address, amount: poolCapital })], lp);
const listing = await until(
  "a listing",
  async () => {
    const table = await read(er, p.series, decodeSeriesTable);
    const slot = table?.series.findIndex((s) => s.state === CONSTANTS.SERIES_OPEN && s.asset === SOL) ?? -1;
    return slot >= 0 ? { slot, series: table.series[slot] } : null;
  },
  90_000,
);
check("the keeper listed a SOL series", !listing.timedOut, listing.value ? `slot ${listing.value.slot}, expiry ${listing.value.series.expiry}, buy until ${listing.value.series.buyUntil}` : "");
if (listing.value) {
  const { slot, series } = listing.value;
  const quote = await until(
    "its quote",
    async () => {
      const q = (await read(er, program.board, decodeBoard))?.quotes[slot];
      return q && q.seriesId === series.id && q.capBps.some((cap) => cap > 0) ? q : null;
    },
    60_000,
  );
  // Persist timing only. Live market-derived caps stay on the ephemeral board.
  check("the quoter quoted it", !quote.timedOut, `${quote.ms} ms`);
}

// ---- 6. Withdrawals. The keeper's first checkpoint (the provider's pool
// deposit made the account dirty, and none has run yet) is let land first.
const first = await until("the keeper's first checkpoint on L1", async () => (await read(l1, p.checkpoint, decodeCheckpoint))?.completeId >= 1n, 60_000);
check("the keeper ran a checkpoint for the provider's deposit", !first.timedOut, `${first.ms} ms`);
const firstAsk = 100n * USDC;
await request(`RequestWithdrawal ${firstAsk} atoms (first of the period: commit + action)`, firstAsk);
const actionPaid = await until("the action's payout", async () => (await tokenBalance(ata)) === firstAsk, 30_000);
check("the first request's action paid it on L1", !actionPaid.timedOut, `${actionPaid.ms} ms`);
const burst = 5n;
await request(`RequestWithdrawal ${deposit - firstAsk - burst} atoms (same period: waits for a checkpoint)`, deposit - firstAsk - burst);
for (let i = 0n; i < burst; i++) await request("RequestWithdrawal 1 atom (same period)", 1n);
const asked = Date.now();
const account = await read(er, mine.user, decodeUser);
const waiting = CONSTANTS.USER_DIRTY | CONSTANTS.USER_TICKET_AHEAD;
check("the later requests wait for a checkpoint", (account?.flags & waiting) === waiting && (await read(l1, mine.ticket, decodeTicket))?.requestedTotal === firstAsk, `flags ${account?.flags}`);

// ---- 7. Nothing more from this script: the keeper's checkpoint commits the
// ticket, its payout pass pays the rest.
// bufferd brings a checkpoint forward no sooner than five minutes after the
// last (CHECKPOINT_SOONEST), and the provider's checkpoint just ran.
const paid = await until("the keeper's payout", async () => (await tokenBalance(ata)) === deposit, (300 + 90) * 1_000);
check("the keeper's checkpoint carried the waiting requests and its payout pass paid them", !paid.timedOut, `${await tokenBalance(ata)} of ${deposit} atoms on L1, ${Date.now() - asked} ms after the last request`);
const receipt = await read(l1, mine.receipt, decodeReceipt);
const ticket = await read(l1, mine.ticket, decodeTicket);
check("L1's ticket and receipt agree with what was paid", ticket?.requestedTotal === deposit && receipt?.paidTotal === deposit, `ticket ${ticket?.requestedTotal}, paid ${receipt?.paidTotal}`);
check("the vault holds exactly what is still owed: the provider's, and dave's", (await tokenBalance(p.vault)) === lpCash + daveCash, `${await tokenBalance(p.vault)} of ${lpCash + daveCash}`);

// ---- 8. Dave: the keeper may not pay a fee every pass for his payout.
const daveReceipt = (await program.user(dave.address)).receipt;
let [failedByKeeper, feesByKeeper] = [0, 0n];
for (const x of (await l1.getSignaturesForAddress(daveReceipt, { limit: 1000 }).send()).filter((x) => x.err)) {
  const tx = await fetchTx(l1, x.signature);
  if (tx?.transaction.message.accountKeys[0] === keeper.signer.address) {
    failedByKeeper += 1;
    feesByKeeper += BigInt(tx.meta.fee);
  }
}
check(
  "the keeper sent no PayWithdrawal for an owner whose token account is gone",
  failedByKeeper === 0 && (await tokenBalance(daveToken)) === null,
  `${failedByKeeper} failed transactions of the keeper's, ${feesByKeeper} lamports in fees, over the ${Math.round((Date.now() - daveAsked) / 1000)} s since dave asked`,
);

// ---- 9. What bufferd says about itself.
const status = await fetch(`${http}/status`)
  .then((r) => r.json())
  .catch(() => null);
check("/status shows the fee payer and its last top-up", status?.feePayer?.lastTopUp?.signature && status.feePayer.rollupLamports >= Number(PAYER_MIN_LAMPORTS), `${status?.feePayer?.rollupLamports} lamports`);
const health = await fetch(`${http}/healthz`).catch(() => null);
check("/healthz answers 200 while price posts land", health?.status === 200, `${health?.status}`);
check("bufferd ran throughout", alive(), exited ? `exited ${JSON.stringify(exited)}` : "");

bufferd.kill("SIGINT");
await until("bufferd to stop", async () => !alive(), 10_000);
if (alive()) bufferd.kill("SIGKILL");
const keeperLines = lines.filter((x) => x.line.startsWith("keeper:"));
const failed = results.filter((x) => !x.pass);
if (o.out) writeFileSync(o.out, JSON.stringify({ l1: o.l1, er: o.er, program: program.program, keeperLines, results }, null, 2));
console.log(`\n${keeperLines.length} keeper lines, ${lines.length} in all from bufferd`);
console.log(`${results.length - failed.length} of ${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
