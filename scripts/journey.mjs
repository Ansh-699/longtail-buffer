// The whole visit against the hosted site, as a wallet's owner would make
// it: test USDC from the faucet, an account opened and funded through the
// relayer by a wallet holding no SOL, a 30-day SOL position bought and
// exited, the cash withdrawn to Solana and the account closed, its rent back
// with the relayer. It talks to the site's own endpoints and uses the site's
// own code: the client's builders and decoders (clients/buffer/src), the
// pages' reads and sends (features/buffer/chain.ts) and the pages' rules
// (features/buffer/model.ts).
//
//   node scripts/journey.mjs                                  # dry run: the plan; no network, no key
//   node scripts/journey.mjs --site https://buffer.ansht.in --wallet <keypair file> --send [--out <file.json>]
//   node scripts/journey.mjs --fresh --send                   # a key made in memory: the first visit of a wallet with 0 SOL
//
// The script never sends SOL to the wallet: the relayer pays on Solana and
// the rollup charges the wallet nothing.
//
// It starts from what it finds. An account that exists is not opened again:
// an open position is exited, an unpaid withdrawal is waited for, cash is
// withdrawn, an empty account is closed. So a run that ended PENDING is
// finished by running it again with the same --wallet.
//
// Two waits can outlast a run, both for a checkpoint (the service runs one
// every 6 hours, or 2 hours after the last when a payout waits for it):
//   * a payout larger than what was deposited since the last checkpoint;
//   * closing an account that bought: ReleaseAccount refuses an account the
//     next checkpoint still has to write, and a buy and its exit flag it.
// The script waits up to --payout-wait-s (default 600) for either, and not
// at all when the service says the checkpoint cannot run within that time.
// A key made by --fresh is gone when the run ends, so a fresh wallet does
// not buy (steps 3 and 4 are skipped) and its account closes in the same run.
//
// Exit codes: 0 PASS (or a dry run), 1 an assertion failed, 2 bad arguments,
// 3 BLOCKED (the service's fee payer is unfunded, or the relayer's day is
// used up: nothing was spent), 4 PENDING (a checkpoint is awaited; run again).
import { registerHooks } from "node:module";
import { writeFileSync } from "node:fs";
import { generateKeyPairSigner } from "@solana/kit";
import { ataPda, buildTransaction, confirmSignature, decodeRelayRequest, fetchAccounts, keyPairSigner, tryDecode } from "rollup-kit-web";
import { fetchTx, loadSigner } from "rollup-kit-web/scripts";

import { BUFFER_ERRORS, CONSTANTS, cashDue, decodeCheckpoint, decodeTicket, explain, lockAtoms, unpaid, USDC } from "../clients/buffer/src/index.ts";

const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const DEFAULT_SITE = "https://buffer.ansht.in";
export const GRANT = 1_000n * USDC;
export const DEPOSIT = 200n * USDC;
export const NOTIONAL = 20n * USDC;
/** As the pages: a service whose reporters landed nothing for this long is not responding. */
const REPORTER_SILENCE_S = 30;

export const STEPS = [
  "The site, its config, the service and the relayer",
  "Test USDC from the faucet",
  "Open the account and deposit 200, paid by the relayer",
  "Buy 20 of the 30-day SOL series",
  "Exit early, filled by the service",
  "Withdraw all cash to Solana",
  "Close the account; its rent returns to the relayer",
];

/** Ends the run with an exit code other than an assertion's 1: 2 usage, 3 BLOCKED, 4 PENDING. */
export class Stop extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
const usage = (message) => new Stop(2, `${message}\nusage: node scripts/journey.mjs [--site <https url>] [--wallet <keypair file> | --fresh] [--out <file.json>] [--payout-wait-s <seconds>] [--send]`);
function check(condition, message) {
  if (!condition) throw new Error(message);
}

/** The arguments, or a `Stop` with exit code 2. Nothing is read or opened here. */
export function parseArgs(argv) {
  const args = { site: DEFAULT_SITE, wallet: null, fresh: false, out: null, send: false, payoutWaitS: 600 };
  const valued = { "--site": "site", "--wallet": "wallet", "--out": "out", "--payout-wait-s": "payoutWaitS" };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--send") args.send = true;
    else if (arg === "--fresh") args.fresh = true;
    else if (arg in valued) {
      const value = argv[++i];
      if (value === undefined || value.startsWith("--")) throw usage(`${arg} needs a value`);
      args[valued[arg]] = value;
    } else throw usage(`unknown argument: ${arg}`);
  }
  let site;
  try {
    site = new URL(args.site);
  } catch {
    throw usage(`--site is not a URL: ${args.site}`);
  }
  const local = site.hostname === "localhost" || site.hostname === "127.0.0.1";
  if (site.protocol !== "https:" && !(local && site.protocol === "http:")) throw usage("--site must be https (http only for localhost)");
  if (site.pathname !== "/" || site.search || site.hash || site.username || site.password) throw usage("--site is the site's origin, with no path, query or credentials");
  args.site = site.origin;
  if (args.wallet && args.fresh) throw usage("give --wallet or --fresh, not both");
  if (args.send && !args.wallet && !args.fresh) throw usage("--send needs --wallet <keypair file> or --fresh");
  if (!/^\d+$/.test(String(args.payoutWaitS)) || Number(args.payoutWaitS) > 86_400) throw usage("--payout-wait-s is a whole number of seconds, at most 86400");
  args.payoutWaitS = Number(args.payoutWaitS);
  return args;
}

/**
 * Where a run starts, from the accounts it finds. `receipt` is Solana's;
 * `user` and `ticket` are the rollup's (null while it has none); `released`
 * says both are back on Solana for `CloseAccount`. An account is never
 * opened or funded twice: whatever a former run left is carried to its end.
 */
export function resumePoint({ receipt, user, ticket, released }) {
  if (!receipt) return { at: "open", first: 1, why: "the wallet has no account" };
  if (released) return { at: "close", first: 6, why: "the account is released to Solana: only CloseAccount is left" };
  if (!user || !ticket) throw new Error("The account exists on Solana and the rollup does not show it.");
  if (user.lpShares > 0n) throw new Error("The account holds pool shares, which this journey never buys: redeem them on the site first.");
  if (user.positions.some((p) => p.state === CONSTANTS.POSITION_EXIT_REQUESTED)) return { at: "fill", first: 4, why: "an exit is requested and waits for the service" };
  if (user.positions.some((p) => p.state === CONSTANTS.POSITION_OPEN)) return { at: "exit", first: 4, why: "a position is open" };
  if (unpaid(receipt, ticket) > 0n) return { at: "payout", first: 5, why: "a withdrawal is requested and not paid yet" };
  const cash = cashDue(user, receipt, ticket);
  if (cash >= CONSTANTS.MIN_NOTIONAL) return { at: "buy", first: 3, why: "the account holds cash and no position" };
  if (cash > 0n) return { at: "withdraw", first: 5, why: "the account holds less than a position's minimum" };
  return { at: "close", first: 6, why: "the account is empty" };
}

/** What the pages make of `/api/service`, at the server's clock `now` (unix seconds). */
export function serviceView(status, now) {
  const landed = (status?.reporters ?? []).map((reporter) => reporter?.status?.lastLandedAt ?? 0).filter((at) => at > 0);
  const landedAt = landed.length ? Math.max(...landed) : null;
  return { now, landedAt, down: landedAt === null || now - landedAt > REPORTER_SILENCE_S, paused: status?.feePayer?.paused === true, checkpoint: status?.checkpoint ?? null };
}

/**
 * The earliest the service can run the checkpoint a payout (`"payout"`) or
 * an account that must be written clean before it closes (`"close"`) waits
 * for, in unix seconds; null when the service does not say. A waiting
 * payout brings one forward to `nextEarliestAt`; without one it is the
 * routine checkpoint.
 */
export function checkpointDue(checkpoint, what) {
  const { nextEarliestAt, nextRoutineAt, waiting } = checkpoint ?? {};
  if (!Number.isFinite(nextRoutineAt)) return null;
  return (what === "payout" || waiting === true) && Number.isFinite(nextEarliestAt) ? Math.min(nextEarliestAt, nextRoutineAt) : nextRoutineAt;
}

/** How long to wait for that checkpoint: nothing when it cannot run inside `budgetS`. */
export const waitBudget = (due, now, budgetS) => (due !== null && due - now > budgetS ? 0 : budgetS);

const utc = (seconds) => new Date(seconds * 1000).toISOString().replace(".000Z", "Z");
const usdc = (atoms) => `${(Number(atoms) / 1e6).toFixed(6).replace(/\.?0+$/, "")} USDC`;
const plain = (value) => JSON.stringify(value, (_, x) => (typeof x === "bigint" ? x.toString() : x), 2);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const toBase64 = (bytes) => Buffer.from(bytes).toString("base64");

/**
 * `read()` every `everyMs` until it answers something, or null after
 * `timeoutS`. A read that fails (a public RPC that times out) is tried
 * again; if the last one before the deadline failed, its error is thrown.
 */
async function until(read, timeoutS, everyMs = 2_000) {
  const deadline = Date.now() + timeoutS * 1000;
  for (;;) {
    let failure = null;
    try {
      const value = await read();
      if (value) return value;
    } catch (error) {
      if (error instanceof Stop) throw error;
      failure = error;
    }
    if (Date.now() >= deadline) {
      if (failure) throw failure;
      return null;
    }
    await sleep(everyMs);
  }
}

export function plan(args) {
  const who = args.fresh ? "a key made in memory (0 SOL, never funded with SOL)" : args.wallet ? `the keypair file ${args.wallet} (not read in a dry run)` : "--wallet <keypair file> or --fresh";
  return [
    `Buffer journey against ${args.site}`,
    `  wallet: ${who}`,
    "  dry run: no network, no key. Pass --send to run it.",
    "",
    "0. GET /, /api/config, /api/service, /api/relay: the page says Solana devnet and not Practice; Solana's genesis hash is devnet's; the rollup's identity is the config's validator; a price post landed within 30 s; the fee payer is funded (else BLOCKED, exit 3).",
    `1. POST /api/faucet unless the wallet holds ${usdc(GRANT)}: the signature confirms; the token balance rises by exactly ${GRANT} atoms; the wallet's lamports do not change.`,
    `2. OpenAccount + Deposit ${usdc(DEPOSIT)}, signed by the wallet, POST /api/relay: the relayer is the fee payer; the receipt's depositedTotal rises by ${DEPOSIT}; the rollup owns the user account and the ticket within 90 s; cash rises by 200.`,
    `3. Buy ${usdc(NOTIONAL)} of the 30-day SOL series on the rollup at the quoted cap: the position has that series, strike and cap; the pool's locked capital rises. Nothing buyable: SKIP for 3 and 4.${args.fresh ? " A fresh wallet: SKIP (its account could not be closed before the key is gone)." : ""}`,
    "4. RequestExit at the page's exit floor: the service empties the position; cash rises by at least the floor; the FillExit signature is in the account's history.",
    `5. RequestWithdrawal of all cash: Solana's ticket shows it within 90 s; the receipt's paidTotal rises by it; the wallet's token balance and the vault move by exactly it; rollup cash is 0. A payout that waits for a checkpoint is waited for up to ${args.payoutWaitS} s, then PENDING (exit 4).`,
    "6. ReleaseAccount on the rollup, then a relayed CloseAccount: the receipt, the user account and the ticket are gone; the relayer gets their lamports less the fee. An account the next checkpoint still has to write: PENDING (exit 4); run again with the same --wallet.",
    "",
    "An account that already exists is carried on from where it stands: see the top of this file.",
    "dry run complete: nothing was read or sent",
  ].join("\n");
}

// ---------------------------------------------------------------- the run

async function journey(args, run) {
  const { site } = args;
  // A parse error would quote the file: say only that it could not be read.
  const wallet = args.fresh ? await generateKeyPairSigner() : await loadSigner(args.wallet).catch(() => null);
  check(wallet, `${args.wallet} is not a readable solana-keygen keypair file`);
  const owner = wallet.address;
  const signing = keyPairSigner(wallet);
  run.wallet = owner;
  run.finish = async () => null;
  console.log(`Buffer journey against ${site}\n  wallet ${owner}${args.fresh ? " (made in memory)" : ""}\n  SENDING`);

  const get = async (path) => {
    const response = await fetch(new URL(path, site), { headers: { accept: path.startsWith("/api/") ? "application/json" : "text/html" }, signal: AbortSignal.timeout(20_000) });
    return { response, body: path.startsWith("/api/") ? await response.json().catch(() => null) : await response.text() };
  };
  const post = async (path, body) => {
    const response = await fetch(new URL(path, site), { method: "POST", headers: { "content-type": "application/json", origin: site }, body: JSON.stringify(body), signal: AbortSignal.timeout(40_000) });
    return { response, body: (await response.json().catch(() => null)) ?? {} };
  };
  /** The service as the pages read it, at the server's own clock. */
  const service = async () => {
    const { response, body } = await get("/api/service");
    check(response.ok && body, `/api/service answered ${response.status}${body?.error ? `: ${body.error}` : ""}`);
    const stamped = Date.parse(response.headers.get("date") ?? "");
    return serviceView(body, Math.floor((Number.isFinite(stamped) ? stamped : Date.now()) / 1000));
  };

  let step = -1;
  const begin = (n) => {
    step = n;
    run.steps[n] = { step: n, title: STEPS[n], status: "RUNNING" };
    console.log(`\n${n}. ${STEPS[n]}`);
  };
  const end = (status = "PASS", note) => {
    Object.assign(run.steps[step], { status, ...(note ? { note } : {}) });
    console.log(`  ${status}${note ? `: ${note}` : ""}`);
  };
  const skip = (n, status, note) => {
    run.steps[n] = { step: n, title: STEPS[n], status, note };
    console.log(`\n${n}. ${STEPS[n]}\n  ${status}: ${note}`);
  };

  // ---- 0
  begin(0);
  const page = await get("/");
  check(page.response.ok, `GET / answered ${page.response.status}`);
  check(page.body.includes("Solana devnet"), 'the page does not say "Solana devnet"');
  check(!page.body.includes("Practice"), 'the page says "Practice"');
  const config = (await get("/api/config")).body;
  check(config && config.cluster === "devnet", `/api/config does not name devnet: ${plain(config)}`);
  for (const name of ["programId", "mint", "validator", "l1Rpc", "erRpc", "relayer"]) check(typeof config[name] === "string" && config[name], `/api/config has no ${name}`);

  // The site's own modules, configured as its build is: features/buffer/config.ts reads these when it loads.
  Object.assign(process.env, {
    NEXT_PUBLIC_CLUSTER: config.cluster, NEXT_PUBLIC_BUFFER_PROGRAM_ID: config.programId, NEXT_PUBLIC_BUFFER_MINT: config.mint,
    NEXT_PUBLIC_MAGICBLOCK_VALIDATOR: config.validator, NEXT_PUBLIC_L1_RPC_URL: config.l1Rpc, NEXT_PUBLIC_ER_RPC_URL: config.erRpc,
  });
  const root = new URL("../", import.meta.url);
  registerHooks({ resolve: (specifier, context, next) => next(specifier.startsWith("@/") ? new URL(specifier.slice(2), root).href : specifier, context) });
  const chain = await import("../features/buffer/chain.ts");
  const model = await import("../features/buffer/model.ts");
  const { explorerTx } = await import("../features/buffer/config.ts");
  const { l1, er } = chain;
  const p = await chain.program();
  const mine = await p.user(owner);
  const token = await p.token(owner);
  const relayer = config.relayer;

  const record = (label, rollup, executed, by = "wallet") => {
    const line = { label, layer: rollup ? "Rollup" : "Solana", ms: executed.ms ?? null, signature: executed.signature, by, url: explorerTx(executed.signature, rollup) };
    run.transactions.push(line);
    console.log(`  ${label} | ${line.layer} | ${line.ms === null ? "-" : `${line.ms} ms`} | ${line.signature} | ${line.url}`);
  };
  const tokens = (account, holder) => chain.payoutBalance(account, p.mint, holder) ?? 0n;
  const lamportsOn = async (rpc, key) => (await fetchAccounts(rpc, [key]))[0]?.lamports ?? 0n;
  /** The lamports and test USDC of everyone a run can move. */
  const balances = async () => {
    const faucetToken = config.faucet ? await ataPda(config.faucet, p.mint) : null;
    const [w, wt, r, f, ft, vault] = await fetchAccounts(l1, [owner, token, relayer, config.faucet ?? relayer, faucetToken ?? relayer, p.pdas.vault]);
    return {
      wallet: { lamports: w?.lamports ?? 0n, usdc: tokens(wt, owner) },
      relayer: { lamports: r?.lamports ?? 0n },
      faucet: config.faucet ? { lamports: f?.lamports ?? 0n, usdc: tokens(ft, config.faucet) } : null,
      feeAccount: { address: p.pdas.checkpoint, rollupLamports: await lamportsOn(er, p.pdas.checkpoint) },
      vault: { usdc: vault ? new DataView(vault.data.buffer, vault.data.byteOffset).getBigUint64(64, true) : 0n },
    };
  };
  run.finish = balances;
  /** Solana and the rollup, as the pages read them, and the cash the pages show. */
  const read = () =>
    until(async () => {
      const [base, rollup] = [await chain.fetchBase(owner), await chain.fetchRollup(owner)];
      const cash = base.receipt && rollup.user && rollup.ticket ? cashDue(rollup.user, base.receipt, rollup.ticket) : null;
      return { base, rollup, cash, now: rollup.chainTime ?? Math.floor(Date.now() / 1000) };
    }, 20);
  /** A rollup transaction the wallet signs and pays (nothing: the rollup charges no fee). Tried again while a checkpoint is open. */
  const onRollup = async (label, build) => {
    for (let tries = 0; ; tries++) {
      try {
        const executed = await chain.sendRollup(signing, [await build()]);
        record(label, true, executed);
        return executed;
      } catch (error) {
        if (tries >= 12 || error?.message !== BUFFER_ERRORS[0x7004].message) throw error;
        await sleep(5_000);
      }
    }
  };
  /** What a transaction did to an account's lamports and to a token account, from its own record. */
  const effect = async (signature, lamportsOf, ...tokenAccounts) => {
    const tx = await fetchTx(l1, signature);
    check(tx?.meta, `Solana has no record of ${signature}`);
    // A version 0 transaction's accounts: its own, then the ones its lookup tables load.
    const keys = [...tx.transaction.message.accountKeys, ...(tx.meta.loadedAddresses?.writable ?? []), ...(tx.meta.loadedAddresses?.readonly ?? [])];
    const at = keys.indexOf(lamportsOf);
    const held = (list, key) => BigInt(list?.find((entry) => keys[entry.accountIndex] === key)?.uiTokenAmount.amount ?? 0);
    return {
      feePayer: keys[0], fee: BigInt(tx.meta.fee), keys,
      lamports: at < 0 ? 0n : BigInt(tx.meta.postBalances[at]) - BigInt(tx.meta.preBalances[at]),
      tokens: tokenAccounts.map((key) => held(tx.meta.postTokenBalances, key) - held(tx.meta.preTokenBalances, key)),
    };
  };
  /** Signs a transaction the relayer pays for and has the site co-sign and send it; confirmed on Solana whatever the answer. */
  const relayed = async (label, kind, instructions) => {
    const started = performance.now();
    const signed = await signing.signTransaction(await buildTransaction(l1, relayer, instructions));
    check((await decodeRelayRequest(signed)).feePayer === relayer, `${label}: the relayer is not the fee payer of what was built`);
    const { response, body } = await post("/api/relay", { transaction: toBase64(signed) });
    // A limit of the day, said before the relayer signed: nothing was spent.
    if (response.status === 429) throw new Stop(3, `BLOCKED: the relayer: ${body.error ?? "over its limits"}`);
    check((response.status === 200 || response.status === 202) && body.signature, `${label}: the relayer answered ${response.status}: ${body.error ?? "no signature"}`);
    check(body.kind === kind, `${label}: the relayer took it for "${body.kind}", not "${kind}"`);
    const executed = await confirmSignature(l1, body.signature, { started, timeoutMs: 90_000, explain: (failure) => explain(failure)?.message ?? null });
    record(`${label}${response.status === 202 ? " (answered 202, confirmed here)" : ""}`, false, executed, "wallet, paid by the relayer");
    const done = await effect(body.signature, relayer);
    check(done.feePayer === relayer, `${label}: the fee payer on Solana is ${done.feePayer}, not the relayer`);
    return done;
  };

  check((await l1.getGenesisHash().send()) === DEVNET_GENESIS, `${new URL(config.l1Rpc).origin} is not Solana devnet`);
  const identity = (await er.getIdentity().send()).identity;
  check(identity === config.validator, `the rollup's identity is ${identity}, not the config's validator ${config.validator}`);
  let state = await read();
  check(state.base.config, "Solana has no config for this program");
  check(state.base.config.validator === config.validator && state.base.config.mint === config.mint, "the program's config names another validator or mint than /api/config");
  const landed = await until(async () => {
    const view = await service();
    if (view.paused) throw new Stop(3, "BLOCKED: fee payer unfunded");
    return !view.down && view;
  }, 20, 4_000);
  check(landed, `no price post landed within ${REPORTER_SILENCE_S} s`);
  const relay = await get("/api/relay");
  check(relay.response.ok && relay.body?.relayer === relayer, `/api/relay answered ${relay.response.status}, or names another relayer than /api/config`);
  run.balances.start = await balances();
  if (args.fresh) check(run.balances.start.wallet.lamports === 0n && !state.base.receipt, "a fresh wallet holds lamports or an account");
  // A delegated account takes a moment to show in the rollup after a former run's deposit.
  if (state.base.receipt && !state.base.released && !(state.rollup.user && state.rollup.ticket)) {
    state = (await until(async () => {
      const now = await read();
      return now.rollup.user && now.rollup.ticket && now;
    }, 90)) ?? state;
  }
  const start = resumePoint({ receipt: state.base.receipt, user: state.rollup.user, ticket: state.rollup.ticket, released: state.base.released });
  end("PASS", `price posted ${landed.now - landed.landedAt} s ago; starting at step ${start.first}: ${start.why}`);
  for (let n = 1; n < start.first; n++) skip(n, "DONE EARLIER", "found done on chain");

  // ---- 1
  if (start.at === "open") {
    begin(1);
    const before = run.balances.start.wallet;
    if (before.usdc >= GRANT) end("SKIP", `the wallet holds ${usdc(before.usdc)}`);
    else {
      const { response, body } = await post("/api/faucet", { owner });
      if (!response.ok && before.usdc >= DEPOSIT) end("SKIP", `the faucet answered ${response.status} (${body.error ?? "no reason"}); the wallet holds ${usdc(before.usdc)}, enough to go on`);
      else {
        if (response.status === 429) throw new Stop(3, `BLOCKED: the faucet: ${body.error ?? "over its limits"}`);
        check(response.ok && body.signature, `the faucet answered ${response.status}: ${body.error ?? "no signature"}`);
        check(body.amount === GRANT.toString(), `the faucet says it sent ${body.amount}, not ${GRANT}`);
        record("Faucet grant", false, await confirmSignature(l1, body.signature, { timeoutMs: 90_000 }), "faucet");
        const after = await until(async () => {
          const now = (await balances()).wallet;
          return now.usdc !== before.usdc && now;
        }, 30);
        check(after && after.usdc - before.usdc === GRANT, `the token balance rose by ${after ? after.usdc - before.usdc : 0n}, not ${GRANT}`);
        check(after.lamports === before.lamports, `the wallet's lamports changed from ${before.lamports} to ${after.lamports}`);
        end("PASS", `${usdc(after.usdc)} in the wallet, ${after.lamports} lamports`);
      }
    }
  }

  // ---- 2
  let opened = null;
  if (start.at === "open") {
    begin(2);
    if (relay.body.opensLeftToday < 1 || relay.body.txLeftToday < 2) throw new Stop(3, `BLOCKED: the relayer has ${relay.body.opensLeftToday} new accounts and ${relay.body.txLeftToday} transactions left today`);
    opened = await relayed("Open account and deposit", "open+deposit", [await p.openAccount({ payer: relayer, owner }), await p.deposit({ owner, amount: DEPOSIT })]);
    check(await until(async () => (await chain.fetchBase(owner)).receipt?.depositedTotal === DEPOSIT, 60), `the receipt's depositedTotal did not rise by ${DEPOSIT}`);
    const owned = await until(async () => (await fetchAccounts(er, [mine.user, mine.ticket])).every((account) => account?.owner === p.program), 90);
    check(owned, "the rollup does not own the user account and the ticket after 90 s");
    state = await until(async () => {
      const now = await read();
      return now.cash === DEPOSIT && now;
    }, 30);
    check(state, `cash did not rise by ${usdc(DEPOSIT)}`);
    end("PASS", `the relayer paid ${-opened.lamports} lamports (fee ${opened.fee}); cash ${usdc(state.cash)}`);
  }

  // ---- 3
  const tier = CONSTANTS.BUFFER_TIERS.indexOf(model.BUFFERS.SOL);
  let bought = false;
  if (start.at === "open" || start.at === "buy") {
    if (args.fresh) {
      skip(3, "SKIP", "a fresh wallet does not buy: an account that bought closes only after the next checkpoint, and this key is gone by then");
      skip(4, "SKIP", "no position");
    } else {
      begin(3);
      let why = "No series is open for buying right now.";
      let absent = 0;
      const offered = await until(async () => {
        const now = await read();
        const listing = model.listingFor(model.buyable(now.rollup.table, now.rollup.board, 0, now.now), 30);
        const quoted = model.offer(listing, now.rollup.board, tier, now.now);
        if (quoted.ok) {
          const refusal = now.rollup.pool ? model.capacity(NOTIONAL, quoted.capBps, listing.series, now.rollup.pool, now.base.config) : "The pool could not be read.";
          if (!refusal) return { now, listing, quoted };
          why = refusal;
        } else why = quoted.reason;
        // A series that is not listed will not appear by waiting (three reads agree); a price or a quote a few seconds old will.
        absent = why.startsWith("No series") ? absent + 1 : 0;
        return absent >= 3 ? { skip: true } : null;
      }, 60);
      if (!offered || offered.skip) {
        end("SKIP", `nothing buyable (${why})`);
        skip(4, "SKIP", "nothing buyable");
      } else {
        const { now: before, listing, quoted } = offered;
        if ((await service()).paused) throw new Stop(3, "BLOCKED: fee payer unfunded");
        const minCapBps = model.minCap(quoted.capBps);
        await onRollup("Buy", () => p.buy({ owner, slot: quoted.slot, tier, notional: NOTIONAL, minCapBps }));
        state = await read();
        const position = state.rollup.user?.positions.find((held) => held.state === CONSTANTS.POSITION_OPEN && held.seriesId === listing.series.id);
        check(position, `no open position in series ${listing.series.id} after the buy`);
        check(position.slot === quoted.slot && position.notional === NOTIONAL && position.bufferBps === quoted.bufferBps, `the position is not the one bought: ${plain(position)}`);
        check(position.capBps >= minCapBps && position.capBps <= listing.series.maxCapBps, `the position's cap is ${position.capBps} bps; ${quoted.capBps} was quoted`);
        const price = state.rollup.board.assets[0].price;
        check(position.strike > 0n && (position.strike > price ? position.strike - price : price - position.strike) * 200n <= price, `the strike ${position.strike} is not the board's price (${price} now)`);
        check(state.rollup.pool.locked > before.rollup.pool.locked, "the pool's locked capital did not rise");
        bought = true;
        end("PASS", `series ${position.seriesId}, strike ${position.strike}, cap ${position.capBps} bps (quoted ${quoted.capBps}); pool locked +${state.rollup.pool.locked - before.rollup.pool.locked} (this position locks ${lockAtoms(NOTIONAL, position.capBps)})`);
      }
    }
  }

  // ---- 4
  if (bought || start.at === "exit" || start.at === "fill") {
    begin(4);
    state = await read();
    // The journey holds one position; whatever a former run left is exited too.
    const held = state.rollup.user.positions.map((position, index) => ({ position, index })).filter(({ position }) => position.state !== CONSTANTS.POSITION_EMPTY);
    const notes = [];
    for (const { position, index } of held) {
      const cashBefore = (await read()).cash;
      let floor = position.minOut;
      if (position.state === CONSTANTS.POSITION_OPEN) {
        floor = await until(async () => {
          const now = await read();
          const view = model.positionView(now.rollup.user.positions[index], index, now.rollup.table, now.rollup.board, now.now);
          return view && model.exitFloor(view, now.base.config.exitSpreadBps);
        }, 60);
        check(floor, "the page would offer no exit: no fresh price, or the series is in its fixing");
        await onRollup("Request exit", () => p.requestExit({ owner, index, minOut: floor }));
      }
      state = await until(async () => {
        const now = await read();
        return now.rollup.user.positions[index].state === CONSTANTS.POSITION_EMPTY && now;
      }, 180);
      check(state, "the service did not fill the exit within 180 s");
      check(state.cash - cashBefore >= floor, `cash rose by ${state.cash - cashBefore}, under the floor ${floor}`);
      const known = new Set(run.transactions.map((line) => line.signature));
      const fill = await until(async () => (await chain.fetchActivity(owner)).find((event) => !event.failed && event.label.includes("Exit filled") && !known.has(event.signature)), 30, 5_000);
      check(fill, "no FillExit in the account's history");
      record("Exit filled", true, { signature: fill.signature }, "service");
      notes.push(`floor ${usdc(floor)}, paid ${usdc(state.cash - cashBefore)}`);
    }
    end("PASS", notes.join("; "));
  }

  /** Waits for `ready()`, for as long as the checkpoint it needs can come inside the budget; else PENDING. */
  const awaitCheckpoint = async (what, ready) => {
    const view = await service();
    const due = checkpointDue(view.checkpoint, what);
    const seconds = waitBudget(due, view.now, args.payoutWaitS);
    console.log(`  the ${what} needs a checkpoint: ${due === null ? "the service does not say when" : due <= view.now ? "it may run now" : `it cannot run before ${utc(due)}`}; waiting ${seconds} s`);
    const value = seconds ? await until(ready, seconds, 5_000) : null;
    if (value) return value;
    const after = due === null ? "the next checkpoint" : utc(Math.max(due, view.now));
    const lost = args.fresh ? " The key was in memory only: this wallet cannot finish it." : ` Run again with the same --wallet after ${after}.`;
    throw new Stop(4, `PENDING: ${what} due after ${after}.${lost}`);
  };

  // ---- 5
  state = await read();
  const owed = state.base.receipt && state.rollup.ticket ? unpaid(state.base.receipt, state.rollup.ticket) : 0n;
  if (state.base.receipt && !state.base.released && ((state.cash ?? 0n) > 0n || owed > 0n)) {
    begin(5);
    check(state.base.payoutReady, "the wallet has no USDC token account to be paid into");
    const fee = state.base.config.withdrawFee;
    const amount = owed > 0n ? owed : state.cash - fee;
    check(amount > 0n, `cash ${state.cash} does not cover the withdrawal fee ${fee}`);
    const paidBefore = state.base.receipt.paidTotal;
    const seen = new Set((await l1.getSignaturesForAddress(mine.receipt, { limit: 50, commitment: "confirmed" }).send()).map((item) => item.signature));
    const walletBefore = state.base.usdc;
    if (owed === 0n) {
      const l1Ticket = async () => tryDecode((await fetchAccounts(l1, [mine.ticket]))[0], decodeTicket)?.requestedTotal ?? 0n;
      const committed = await l1Ticket();
      // The first request of a checkpoint period is committed at once; a later one travels with the next checkpoint.
      const period = (tryDecode((await fetchAccounts(er, [p.pdas.checkpoint]))[0], decodeCheckpoint)?.completeId ?? 0n) + 1n;
      const atOnce = state.rollup.ticket.paidPeriod !== period;
      await onRollup("Request withdrawal", () => p.requestWithdrawal({ owner, amount }));
      if (atOnce) check(await until(async () => (await l1Ticket()) === committed + amount, 90), `Solana's ticket did not rise by ${amount} within 90 s`);
      else console.log("  a second request in this checkpoint period: the ticket reaches Solana with the next checkpoint");
    } else console.log(`  ${usdc(owed)} was requested by a former run and is not paid yet`);
    const paid = async () => {
      const base = await chain.fetchBase(owner);
      return base.receipt.paidTotal >= paidBefore + amount && base;
    };
    // Paid by the commit's own action within seconds when the last checkpoint and the deposits since cover it.
    const base = (await until(paid, 45, 3_000)) ?? (await awaitCheckpoint("payout", paid));
    check(base.receipt.paidTotal === paidBefore + amount, `paidTotal rose by ${base.receipt.paidTotal - paidBefore}, not ${amount}`);
    // The service's payouts, from the receipt's history: together they move the amount out of the vault and into the wallet.
    const payouts = async () => {
      const found = { lines: [], toWallet: 0n, fromVault: 0n };
      // Oldest first.
      for (const item of [...(await l1.getSignaturesForAddress(mine.receipt, { limit: 50, commitment: "confirmed" }).send())].reverse()) {
        if (item.err !== null || seen.has(item.signature)) continue;
        const moved = await effect(item.signature, owner, token, p.pdas.vault);
        if (moved.tokens[0] <= 0n) continue;
        found.lines.push(item.signature);
        found.toWallet += moved.tokens[0];
        found.fromVault -= moved.tokens[1];
      }
      return found;
    };
    // The history can trail the account by a moment.
    const moved = (await until(async () => {
      const found = await payouts();
      return found.toWallet === amount && found;
    }, 30, 5_000)) ?? (await payouts());
    for (const signature of moved.lines) record("Withdrawal paid", false, { signature }, "service");
    check(moved.toWallet === amount && moved.fromVault === amount, `the payouts moved ${moved.toWallet} into the wallet and ${moved.fromVault} out of the vault, not ${amount} each`);
    state = await until(async () => {
      const now = await read();
      return now.base.usdc === walletBefore + amount && now;
    }, 30);
    check(state, `the wallet's token balance did not rise by exactly ${amount}`);
    // All of it was asked for by this run; what a former run left may be less than all.
    if (owed === 0n) check(state.cash === 0n, `rollup cash is ${state.cash}, not 0`);
    end("PASS", `${usdc(amount)} paid; the wallet holds ${usdc(state.base.usdc)}`);
  } else if (start.first <= 5 && state.base.receipt) skip(5, "SKIP", "no cash to withdraw");

  // ---- 6
  begin(6);
  state = await read();
  const receipt = state.base.receipt;
  check(receipt, "there is no account to close");
  check(receipt.payer === relayer, `the rent of this account was paid by ${receipt.payer}, not this site's relayer: it cannot be closed from here`);
  if (!state.base.released) {
    const blocked = async () => {
      const now = await read();
      return model.closeBlocked(now.rollup.user, now.base.receipt, now.rollup.ticket, now.cash);
    };
    let reason = await blocked();
    if (reason?.includes("checkpoint")) {
      await awaitCheckpoint("close", async () => !(await blocked()));
      reason = null;
    }
    check(!reason, `the account cannot be closed: ${reason}`);
    await onRollup("Release account", () => p.releaseAccount({ owner }));
    check(await until(async () => (await chain.fetchBase(owner)).released, 120), "Solana did not receive the account from the rollup within 120 s");
  }
  const three = [mine.receipt, mine.user, mine.ticket];
  const rent = (await fetchAccounts(l1, three)).reduce((sum, account) => sum + (account?.lamports ?? 0n), 0n);
  // What the relayer paid to open it: this run's own step 2, or the oldest transaction of the receipt.
  if (!opened) {
    const oldest = (await l1.getSignaturesForAddress(mine.receipt, { limit: 100, commitment: "confirmed" }).send()).filter((item) => item.err === null).at(-1);
    opened = oldest ? await effect(oldest.signature, relayer).catch(() => null) : null;
    if (opened?.feePayer !== relayer) opened = null;
  }
  const closed = await relayed("Close account", "close", [await p.closeAccount({ owner, rentRecipient: receipt.payer })]);
  check(await until(async () => (await fetchAccounts(l1, three)).every((account) => account === null), 60), "the receipt, the user account or the ticket is still on Solana");
  check(closed.lamports === rent - closed.fee, `the relayer's lamports rose by ${closed.lamports}, not the accounts' ${rent} less the fee ${closed.fee}`);
  const paidAtOpen = opened ? `${-opened.lamports} at the open (fee ${opened.fee})` : "an amount this run could not find";
  end("PASS", `the relayer paid ${paidAtOpen} and got ${closed.lamports} back at the close (the three accounts' ${rent} less the fee ${closed.fee})`);
  run.rent = { paidAtOpen: opened ? -opened.lamports : null, openFee: opened?.fee ?? null, returnedAtClose: closed.lamports, closeFee: closed.fee, accounts: rent };
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exit(error.code ?? 1);
  }
  if (!args.send) return console.log(plan(args));

  const run = { site: args.site, wallet: null, fresh: args.fresh, startedAt: new Date().toISOString(), result: null, exitCode: 0, message: null, steps: [], transactions: [], balances: { start: null, end: null }, rent: null };
  try {
    await journey(args, run);
    const ran = run.steps.filter((entry) => entry?.status === "PASS").length;
    const others = run.steps.filter((entry) => entry && entry.status !== "PASS").map((entry) => `step ${entry.step} ${entry.status}: ${entry.note}`);
    run.result = "PASS";
    run.message = `PASS ${ran}/${ran}${others.length ? ` (${others.join("; ")})` : ""}`;
  } catch (error) {
    run.exitCode = error instanceof Stop ? error.code : 1;
    run.result = run.exitCode === 3 ? "BLOCKED" : run.exitCode === 4 ? "PENDING" : "FAIL";
    const at = run.steps.findLast((entry) => entry?.status === "RUNNING");
    if (at) at.status = run.result;
    run.message = run.result === "FAIL" ? `FAIL at step ${at?.step ?? 0} (${at?.title ?? "start"}): ${error?.message ?? error}` : error.message;
  }
  // Whatever the outcome: what everyone holds now.
  run.balances.end = await run.finish?.().catch(() => null);
  delete run.finish;
  run.steps = run.steps.filter(Boolean);
  run.finishedAt = new Date().toISOString();
  console.log(`\n${run.message}`);
  if (args.out) {
    writeFileSync(args.out, `${plain(run)}\n`);
    console.log(`written to ${args.out}`);
  }
  process.exit(run.exitCode);
}

if (import.meta.main) await main();
