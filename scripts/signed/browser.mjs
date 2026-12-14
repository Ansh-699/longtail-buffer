// Chrome, the configured Next app and its relay, and the compiled Solana program.
// The wallet is a Wallet Standard wallet registered in the page; it signs
// with a fresh key held by this script. The relayer runs with no login and
// knows the wallet by its signature. The market inputs and the service's
// report of itself are test doubles. With SIGN_IN=privy the email login is
// used instead, against stand-ins for Privy's hooks and issuer.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { generateKeyPairSigner, lamports } from "@solana/kit";
import { chromium } from "playwright";
import { createMintInstructions, instruction, keyPairSigner, MINT_SIZE, topUp, topUpRentPoolPda, rs, TOKEN_PROGRAM_ID, transferInstruction, w } from "rollup-kit-web";
import { accountBytes, createTokenAccount, fetchTx, loadSigner, mintTo, rpcFor, send } from "rollup-kit-web/scripts";
import { BufferProgram, CONSTANTS as C, decodeBoard, decodeCheckpoint, decodePool, decodeReceipt, decodeTicket, decodeUser, USDC } from "../../clients/buffer/src/index.ts";
import { initBoard, waitFor } from "../common.mjs";

const [, , dir, mode] = process.argv;
const rollup = mode === "rollup";
const privy = process.env.SIGN_IN === "privy";
const walletName = "Disposable signer";
const url = rollup ? "http://127.0.0.1:8899" : "http://127.0.0.1:18999";
const web = rollup ? "http://127.0.0.1:18987" : "http://127.0.0.1:18988";
// `next start` names itself localhost in the URL a route handler sees, and
// the relayer refuses a POST whose Origin differs from that. The browser
// therefore opens the same loopback server by that name.
const site = web.replace("127.0.0.1", "localhost");
const rpc = rpcFor(url);
const er = rollup ? rpcFor("http://127.0.0.1:7799") : rpc;
const [admin, relay, mint, id] = await Promise.all(["admin", "relay", "mint", "program"].map(name => loadSigner(`${dir}/${name}.json`)));
const p = await BufferProgram.at(id.address, mint.address, rollup ? "mAGicPQYBMvcYveUZA5F5UNNwyHvfYh5xkLS2Fr1mev" : undefined);
const [user, lp, reporter] = await Promise.all([1, 2, 3].map(() => generateKeyPairSigner()));
const owner = user.address;
const mine = await p.user(owner);
const ata = await p.token(owner);
const read = async (key, decode, bank = er) => decode((await accountBytes(bank, key)).data);
const position = () => read(mine.user, decodeUser);
const pool = () => read(p.pdas.pool, decodePool);
const balance = async key => BigInt((await rpc.getTokenAccountBalance(key, { commitment: "confirmed" }).send()).value.amount);
const options = { send: true };
const on = bank => (label, instructions, payer = admin, extra = [], log = console.log) => send(options, bank, label, instructions, payer, extra, log);
const step = on(er);
const baseStep = on(rpc);
const me = admin.address;
const settings = { protocolFeeBps: 10, exitSpreadBps: 50, utilMaxBps: 8000, withdrawFee: 0, redeemDelayS: 3 };
const deposit = 300n * USDC, seed = 2_000n * USDC;
const expiry = Math.floor(Date.now() / 86_400_000 + 30) * 86400 + 16 * 3600;
let offset = 0;
const stamp = () => Math.floor(Date.now() / 1000) - 1 + offset;
async function advance(seconds) {
  assert.equal(mode, "settle");
  const data = await (await fetch(url, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "surfnet_timeTravel", params: [{ absoluteTimestamp: seconds * 1000 }] }),
  })).json();
  assert(data.result, JSON.stringify(data.error));
  offset = seconds - Math.floor(Date.now() / 1000);
}
const price = (publishTime, amount = 150n) => p.postPrice({ reporter: reporter.address, asset: 0, price: amount * USDC, confidence: 0, publishTime, volBps: 8000, fwdBps: 0 });
if (rollup) {
  const signature = await rpc.requestAirdrop(me, lamports(10_000_000_000n)).send();
  await waitFor("local admin funding", async () => (await rpc.getSignatureStatuses([signature]).send()).value[0]?.confirmationStatus);
}
// Agave 4.2.1 reports a healthy RPC and the genesis balance at slot zero,
// but rejects the first debit until the validator starts producing slots.
if (mode === "agave") {
  await waitFor("finalized post-genesis admin funding", async () => {
    const { context, value } = await rpc.getBalance(me, { commitment: "finalized" }).send();
    return context.slot > 0n && value >= 5_000_000_000n;
  }, 60_000);
}
await baseStep("Fund fresh signers", [user, lp, relay, reporter].map(key => transferInstruction(me, key.address, 1_000_000_000n)));
const mintRent = await rpc.getMinimumBalanceForRentExemption(BigInt(MINT_SIZE)).send();
await baseStep("Create test USDC", createMintInstructions({ payer: me, mint: mint.address, authority: me, decimals: 6, lamports: mintRent }), admin, [mint]);
await mintTo(options, rpc, admin, mint.address, owner, deposit);
await mintTo(options, rpc, admin, mint.address, lp.address, seed);
await baseStep("Configure vault", [
  p.initConfig({ admin: me, settings }),
  p.setRoles({ admin: me, settings, newAdmin: me, guardian: me, reporters: [reporter.address, reporter.address], keeper: me, treasury: me }),
  p.setAsset({ admin: me, asset: 0, enabled: 1, settleSource: 0, maxCapBps: 3000, maxSeriesNotional: 100_000n * USDC }),
]);
await baseStep("Initialize pool and checkpoint", [await p.initSingletons({ admin: me })]);
if (rollup) {
  await waitFor("pool delegation", async () => (await accountBytes(er, p.pdas.pool))?.owner === p.program);
  await baseStep("Fund local rent pool", [transferInstruction(me, await topUpRentPoolPda(), 50_000_000n)]);
  await baseStep("Fund checkpoint payer", [await topUp(me, p.pdas.checkpoint, 200_000_000n)]);
  await waitFor("fee payer funding", async () => (await accountBytes(er, p.pdas.checkpoint))?.lamports >= 200_000_000n);
}
await initBoard(options, er, p, admin);
if (rollup) assert.equal(await accountBytes(rpc, p.board), null);
await baseStep("Open LP account", [await p.openAccount({ owner: lp.address, payer: lp.address }), await p.deposit({ owner: lp.address, amount: seed })], lp);
await step("List 30-day SOL", [p.listSeries({ keeper: me, slot: 0, asset: 0, expiry, buyUntil: expiry - C.FIXING_WINDOW, maxCapBps: 3000, maxNotional: 10_000n * USDC })]);

// A temporary issuer and its public verification key exist only for this run.
// Only the email login reads them: a wallet needs no issuer.
const app = "local-buffer-signed-test";
const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const encode = o => Buffer.from(JSON.stringify(o)).toString("base64url");
function session(exp) {
  const claims = encode({ iss: "privy.io", sub: "did:privy:buffer-e2e", aud: app, exp });
  const payload = encode({ alg: "ES256" }) + "." + claims;
  return payload + "." + sign("sha256", Buffer.from(payload), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
}
const server = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", new URL(web).port], {
  cwd: dir + "/site", stdio: "inherit", env: {
    PATH: process.env.PATH, NEXT_TELEMETRY_DISABLED: "1", L1_RPC_URL: url,
    ...(privy ? { PRIVY_APP_ID: app, PRIVY_APP_SECRET: "test", TEST_OWNER: owner, TEST_JWK: JSON.stringify(publicKey.export({ format: "jwk" })) } : {}),
    RELAYER_KEYPAIR_JSON: readFileSync(dir + "/relay.json", "utf8"),
    NEXT_PUBLIC_BUFFER_PROGRAM_ID: p.program, NEXT_PUBLIC_BUFFER_MINT: p.mint, NEXT_PUBLIC_MAGICBLOCK_VALIDATOR: p.validator,
    NEXT_PUBLIC_CLUSTER: "devnet", NEXT_PUBLIC_ENABLE_FAUCET: "0",
  },
});
let browser, page;
try {
  await waitFor("relay startup", async () => {
    assert.equal(server.exitCode, null);
    const res = await fetch(web + "/api/relay").catch(() => null);
    return res?.ok && (await res.json()).relayer === relay.address;
  }, 15_000);
  // Bytes that pass the size checks and are no transaction.
  const relayed = (headers = {}) => fetch(web + "/api/relay", {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ transaction: "AAAA" }),
  });
  // An expired login, or any login where no Privy app is configured, is refused before anything is read.
  const expired = await relayed({ authorization: "Bearer " + session(1) });
  assert.equal(expired.status, 401);
  // With no login the wallet's signature is the proof, and these bytes carry none.
  const unsigned = await relayed();
  assert([400, 403].includes(unsigned.status), String(unsigned.status));
  assert.equal(typeof (await unsigned.json()).error, "string");
  console.log("PASS expired session and unsigned bytes refused");
  browser = await chromium.launch({ channel: "chrome" });
  page = await browser.newPage({ baseURL: site });
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  // The chart is decorative. No external prices belong on this local ledger.
  await page.route("**/api/chart/**", route => route.fulfill({ status: 503 }));
  // No bufferd runs here: this script posts the prices itself. Its report
  // says a post has just landed and the fee account is funded, stamped with
  // the same clock so the page's own clock does not matter.
  await page.route("**/api/service", route => {
    const now = Math.floor(Date.now() / 1000);
    return route.fulfill({
      headers: { date: new Date(now * 1000).toUTCString() },
      json: {
        feePayer: { paused: false, shortLamports: 0 },
        reporters: [{ asset: "SOL", status: { lastLandedAt: now } }],
        checkpoint: { finishedAt: now - 60, everyS: 21_600, soonestS: 7_200, nextRoutineAt: now + 21_540, nextEarliestAt: now + 7_140, waiting: false },
      },
    });
  });
  await page.addInitScript(({ owner, name }) => {
    // A fast clock must neither expire fresh quotes nor unlock early redemption.
    const now = Date.now;
    Date.now = () => now() + 600_000;
    if (!name) {
      // The Privy stand-ins read these.
      window.bufferTestOwner = owner;
      return;
    }
    // A Wallet Standard wallet with one account. Its key is not in the
    // page: every signature is asked of the test through bufferTestSign.
    const account = { address: owner, publicKey: new Uint8Array(32), chains: ["solana:devnet"], features: ["solana:signTransaction"] };
    const accounts = [account];
    const wallet = {
      version: "1.0.0", name, icon: "data:image/svg+xml;base64,", chains: ["solana:devnet"], accounts,
      features: {
        "standard:connect": { version: "1.0.0", connect: async () => ({ accounts }) },
        "standard:disconnect": { version: "1.0.0", disconnect: async () => undefined },
        "solana:signTransaction": {
          version: "1.0.0", supportedTransactionVersions: ["legacy", 0],
          signTransaction: (...inputs) => Promise.all(inputs.map(async ({ account: signer, transaction, chain }) => ({
            signedTransaction: Uint8Array.from(await window.bufferTestSign([...transaction], signer.address, chain)),
          }))),
        },
      },
    };
    // The Wallet Standard handshake, both ways round: announce the wallet
    // to an app that is already listening, and answer one that starts later.
    const register = api => api.register(wallet);
    window.addEventListener("wallet-standard:app-ready", event => register(event.detail));
    window.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: register }));
  }, { owner, name: privy ? null : walletName });
  await page.exposeFunction("bufferTestSession", () => session(stamp() + 300));
  let approvals = 0;
  const closeDestination = () => baseStep("Close destination", [instruction(TOKEN_PROGRAM_ID, Uint8Array.of(9), [w(ata), w(owner), rs(owner)])], user);
  let closeDuringApproval = false;
  await page.exposeFunction("bufferTestSign", async (bytes, address, chain) => {
    assert.equal(address, owner);
    assert.equal(chain, "solana:devnet");
    approvals++;
    if (closeDuringApproval) {
      closeDuringApproval = false;
      await closeDestination();
    }
    return [...await keyPairSigner(user).signTransaction(Uint8Array.from(bytes))];
  });
  const button = name => page.getByRole("button", { name, exact: typeof name === "string" });
  const signatures = new Set();
  async function act(name, bank = er) {
    const before = approvals;
    await button(name).click();
    const row = page.locator(".activity li").first();
    await page.waitForFunction(() => {
      const latest = document.querySelector(".activity li");
      return latest && latest.dataset.status !== "pending";
    });
    assert.equal(await row.getAttribute("data-status"), "ok", await row.innerText());
    assert.equal(approvals, before + 1);
    const signature = new URL(await row.locator("a").getAttribute("href")).pathname.split("/").at(-1);
    assert(!signatures.has(signature));
    signatures.add(signature);
    assert.equal((await bank.getSignatureStatuses([signature]).send()).value[0]?.err, null);
    console.log("PASS", name, signature);
  }
  await page.goto("/positions");
  await page.getByText("Solana devnet · test tokens with no value", { exact: true }).first().waitFor();
  await button("Connect wallet").click();
  await page.getByRole("dialog").waitFor();
  // The dialog lists the wallet the page registered; "Email" is on offer only with a Privy app.
  assert.equal(await button("Email").count(), privy ? 1 : 0);
  await button(privy ? "Email" : walletName).click();
  await button("Disconnect").waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem("buffer:wallet")), privy ? null : walletName);
  const transfer = page.getByLabel("Deposit from wallet in test USDC");
  await transfer.fill("301");
  assert(await button("Open account and deposit").isDisabled());
  await transfer.fill("250");
  await act("Open account and deposit", rpc);
  await button("Deposit test USDC").waitFor();
  assert.equal(await balance(ata), 50n * USDC);
  // An account holding cash cannot be closed, and the page says what to do first.
  await page.getByText(/Withdraw your cash first\./).waitFor();
  assert(await button("Close account").isDisabled());

  await page.goto("/earn");
  const add = page.getByLabel(/Add from your cash/);
  await page.getByText(/The first deposit leaves/).waitFor();
  await add.fill("1");
  await page.getByText("This deposit would receive no shares.").waitFor();
  assert(await button("Add to the pool").isDisabled());
  await step("Seed pool", [await p.lpDeposit({ owner: lp.address, amount: seed })], lp);
  await page.getByText(/The first deposit leaves/).waitFor({ state: "detached" });
  // Only an actionable quote may offer a top-up. Hold the next balance
  // refresh while the signed transaction confirms on the real ledger.
  await page.goto("/buy/sol");
  await page.getByLabel("Amount in test USDC").fill("300");
  const promptTopUp = /^Deposit 50\.00 test USDC from your wallet/;
  await page.getByText(/Waiting for a fresh price/).first().waitFor();
  assert.equal(await button(promptTopUp).count(), 0);
  await quote();
  await button(promptTopUp).waitFor();
  const hold = Promise.withResolvers();
  const delayed = async route => {
    const body = route.request().postDataJSON();
    if (body?.method === "getMultipleAccounts" && body.params[0].includes(mine.receipt))
      await hold.promise;
    await route.continue();
  };
  await page.route(url + "/", delayed);
  try {
    await act(promptTopUp, rpc);
    await page.getByText(/Deposit confirmed/).waitFor();
    assert.equal(await button(promptTopUp).count(), 0);
    assert(await button("Buy SOL").isDisabled());
    assert.equal(await balance(ata), 0n);
    assert.equal((await read(mine.receipt, decodeReceipt, rpc)).depositedTotal, deposit);
  } finally {
    hold.resolve();
    await page.unroute(url + "/", delayed);
  }
  await page.getByText(/Deposit confirmed/).waitFor({ state: "detached" });
  await page.locator("button.big:enabled").waitFor();
  console.log("PASS delayed balance refresh and one-time top-up");
  await page.goto("/earn");
  await add.fill("100");
  await act("Add to the pool");
  assert.equal((await position()).lpShares, 100n * USDC);
  await act(/^Request redemption/);
  assert.equal((await position()).lpRedeemShares, 100n * USDC);
  await page.getByText(/You can redeem in/).waitFor();
  if (mode === "settle") {
    await advance(Number((await position()).lpRedeemAt) + settings.redeemDelayS + C.REDEEM_WINDOW + 1);
    await page.getByText(/Your last request lapsed/).waitFor();
    assert.equal(await button(/^Redeem /).count(), 0);
    await assert.rejects(step("Reject expired request", [await p.lpRedeem({ owner })], user), { code: 0x7020 });
    await act(/^Request redemption/);
    await page.getByText(/You can redeem in/).waitFor();
    console.log("PASS expired redemption refused and replaced");
  }
  await act(/^Redeem \d/);
  assert.equal((await position()).lpShares, 0n);
  assert.equal((await position()).cash, deposit);

  async function quote() {
    const last = (await read(p.board, decodeBoard)).assets[0].publishTime;
    while (BigInt(stamp()) <= last) await wait(100);
    await step("Publish test price and cap", [price(stamp()), p.postQuotes({ reporter: reporter.address, quotes: [{ slot: 0, caps: [0, 1120, 0] }] })], reporter);
  }
  async function buy() {
    await page.goto("/buy/sol");
    await page.getByLabel("Amount in test USDC").fill("100");
    await quote();
    const maturity = page.locator("time[datetime]");
    await maturity.waitFor();
    assert.equal(await maturity.getAttribute("datetime"), new Date(expiry * 1000).toISOString());
    await act("Buy SOL");
    assert.equal((await position()).positions[0].state, C.POSITION_OPEN);
    assert.equal((await pool()).locked, 11_200_000n);
    assert.equal((await pool()).escrow, 100n * USDC);
  }
  await buy();
  await page.goto("/positions");
  // The purchase is in the account's history on the ledger, labelled by its opcode and linked.
  const bought = page.locator(".history li").filter({ hasText: "Buy" }).first();
  await bought.waitFor();
  assert.match(await bought.locator("a").getAttribute("href"), /^https:\/\/explorer\.solana\.com\/tx\/[1-9A-HJ-NP-Za-km-z]+\?cluster=custom&customUrl=/);
  await act(/^Exit now/);
  assert.equal((await position()).positions[0].state, C.POSITION_EXIT_REQUESTED);
  await act("Cancel");
  assert.equal((await position()).positions[0].state, C.POSITION_OPEN);
  await quote();
  await act(/^Exit now/);
  // Let the page see the request before it is filled, so it can say what became of the position.
  await page.getByText(/^Exit requested for at least/).waitFor();
  await step("Fill exit", [await p.fillExit({ reporter: reporter.address, owner, index: 0, value: 100n * USDC })], reporter);
  await page.getByText(/^Exit filled for at least \d/).waitFor();
  assert.equal((await position()).cash, deposit);
  assert.equal((await pool()).locked, 0n);

  let payout = deposit;
  if (mode === "settle") {
    await buy();
    // The second asset loses its feed entirely. Only the 24-hour fallback may return principal.
    await step("List BTC", [
      p.setAsset({ admin: me, asset: 1, enabled: 1, settleSource: 0, maxCapBps: 3000, maxSeriesNotional: 100_000n * USDC }),
      p.listSeries({ keeper: me, slot: 1, asset: 1, expiry, buyUntil: expiry - C.FIXING_WINDOW, maxCapBps: 3000, maxNotional: 10_000n * USDC }),
    ]);
    await page.goto("/buy/btc");
    await page.getByLabel("Amount in test USDC").fill("100");
    await step("Publish BTC test quote", [
      p.postPrice({ reporter: reporter.address, asset: 1, price: 80_000n * USDC, confidence: 0, publishTime: stamp(), volBps: 6000, fwdBps: 0 }),
      p.postQuotes({ reporter: reporter.address, quotes: [{ slot: 1, caps: [800, 0, 0] }] }),
    ], reporter);
    await act("Buy BTC");
    assert.equal((await position()).positions[1].bufferBps, 500);
    await page.goto("/positions");
    await advance(expiry - C.FIXING_WINDOW);
    await page.getByText(/settlement price is being sampled/).first().waitFor();
    assert.equal(await page.getByText(/^Sampling \d+ \/ 108 · /).count(), 2);
    assert.equal(await page.getByText("Expired", { exact: true }).count(), 0);
    assert.equal(await button(/^Exit now/).count(), 0);
    for (let i = 0; i < C.MIN_SAMPLES; i++) {
      const t = expiry - C.FIXING_WINDOW + (C.SAMPLE_SPACING + 2) * i + 1;
      await advance(t);
      await step("Fixing", [price(t, 151n), p.sample({ slot: 0 })], reporter, [], () => {});
    }
    await advance(expiry + 1);
    await page.getByText(/Expired. Settlement is pending/).first().waitFor();
    await step("Finalize and settle", [p.finalize({ slot: 0 }), await p.settlePosition({ owner, index: 0 })]);
    const fixing = (await read(p.board, decodeBoard)).quotes[0];
    assert.equal(fixing.fixN, C.MIN_SAMPLES);
    assert.equal(fixing.settlePrice, 151n * USDC);
    payout += 100n * USDC / 150n;
    assert.equal((await position()).cash, payout - 100n * USDC);
    await assert.rejects(step("Reject missing BTC fixing", [p.finalize({ slot: 1 })]), { code: 0x7017 });
    assert.equal((await pool()).escrow, 100n * USDC);
    await advance(expiry + C.FALLBACK_AFTER + 1);
    await step("Refund BTC after fallback", [p.finalize({ slot: 1 }), await p.settlePosition({ owner, index: 1 })]);
    assert.equal((await position()).cash, payout);
    assert.equal((await pool()).escrow, 0n);
    console.log("PASS", fixing.fixN, "signed samples and settlement", payout.toString());
  }
  const checkpoint = [p.beginCheckpoint({ keeper: me }), await p.checkpointUser({ owner }), await p.checkpointUser({ owner: lp.address }), await p.finishCheckpoint({ keeper: me })];
  if (rollup) {
    for (const ix of checkpoint) await step("Commit checkpoint", [ix]);
    const { completeId } = await read(p.pdas.checkpoint, decodeCheckpoint);
    assert(completeId > 0n);
    await waitFor("checkpoint commit", async () => (await read(p.pdas.checkpoint, decodeCheckpoint, rpc)).completeId === completeId);
    const committed = await read(mine.user, decodeUser, rpc);
    assert.equal(committed.ckptId, completeId);
    assert.equal(committed.ckptLimit, payout);
  } else await step("Checkpoint balances", checkpoint);
  await page.goto("/positions");
  await page.getByRole("radio", { name: "Withdraw" }).click();
  await page.getByLabel("Withdraw to wallet in test USDC").fill((Number(payout) / 1e6).toString());
  // On MagicBlock the payout is automatic. Close the empty destination
  // after the wallet precheck, before the request reaches the validator.
  closeDuringApproval = rollup;
  await act("Withdraw test USDC");
  assert.equal((await read(mine.ticket, decodeTicket)).requestedTotal, payout);
  if (rollup) {
    await waitFor("ticket commit", async () => (await read(mine.ticket, decodeTicket, rpc)).requestedTotal === payout);
    assert.equal(await accountBytes(rpc, ata), null);
    // No manual payout has been sent yet. Require an actual failed
    // instruction on the receipt, in addition to the unchanged balance.
    const failed = await waitFor("failed payout action", async () => {
      const history = await rpc.getSignaturesForAddress(mine.receipt, { limit: 10, commitment: "confirmed" }).send();
      for (const item of history) {
        const tx = await fetchTx(rpc, item.signature);
        if (tx?.meta?.logMessages?.some(line => line.startsWith(`Program ${p.program} failed`)))
          return item.signature;
      }
    }, 30_000);
    console.log("PASS committed withdrawal survived a failed Magic Action", failed);
  } else {
    assert.equal(await balance(ata), 0n);
    await closeDestination();
  }
  const pay = await p.payWithdrawal({ owner });
  await assert.rejects(baseStep("Pay missing destination", [pay], reporter), error => !!error.err?.InstructionError);
  assert.equal((await read(mine.receipt, decodeReceipt, rpc)).paidTotal, 0n);
  await page.getByText(/is still pending/).waitFor();
  assert.equal(await createTokenAccount(options, rpc, admin, owner, mint.address), ata);
  await baseStep("Pay withdrawal", [pay], lp);
  await baseStep("Retry from a different wallet", [pay], admin);
  assert.equal(await balance(ata), payout);
  assert.equal(await balance(p.pdas.vault), seed + deposit - payout);
  assert.equal((await read(mine.receipt, decodeReceipt, rpc)).paidTotal, payout);
  assert.equal((await position()).cash, 0n);
  // A reload reconnects the remembered wallet without a prompt.
  await page.reload();
  await page.getByText(mode === "settle" ? "300.67 test USDC" : "300.00 test USDC", { exact: true }).waitFor();
  await button("Disconnect").click();
  await button("Connect wallet").waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem("buffer:wallet")), null);
  assert.deepEqual(errors, []);
  console.log("PASS", mode, approvals, "browser signatures, wallet and vault conserved exactly");
} catch (e) {
  console.error(await page?.locator("body").innerText({ timeout: 2000 }).catch(() => ""));
  throw e;
} finally {
  await browser?.close();
  server.kill();
}
