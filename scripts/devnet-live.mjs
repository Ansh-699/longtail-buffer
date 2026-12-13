// Run against a dedicated test mint and a running bufferd. The daemon alone
// sets the price, quote and exit. Never pass the upgrade authority as --user.
import assert from "node:assert/strict";
import { newNonce } from "rollup-kit-web";
import { accountBytes, devnetOnly, rpcFor, send } from "rollup-kit-web/scripts";
import {
  CONSTANTS as C, decodeBoard, decodeConfig, decodePool, decodeReceipt, decodeSeriesTable, decodeTicket, decodeUser,
} from "../clients/buffer/src/index.ts";
import { scriptBanner, setup, signer, storedBoardNonce, USDC, waitFor, ZERO } from "./common.mjs";

const { o, program } = await setup();
scriptBanner(o, "Buffer live-price rehearsal on devnet");
const l1 = rpcFor(o.l1);
const er = rpcFor(o.er);
await devnetOnly(o, l1);
const user = await signer(o, "user");
const owner = user.address;
const p = program.pdas;
const mine = await program.user(owner);
const ata = await program.token(owner);
const capital = 12_000n * USDC;
const deposit = capital + 100n * USDC;
const notional = 50n * USDC;
const read = async (rpc, address, decode) => {
  const account = await accountBytes(rpc, address);
  return account && decode(account.data);
};
const balance = (address) => read(l1, address, (bytes) => new DataView(bytes.buffer, bytes.byteOffset).getBigUint64(64, true));
const step = async (rpc, label, ix) => send(o, rpc, label, [await ix], user);
const liveUser = () => read(er, mine.user, decodeUser);
const receipt = () => read(l1, mine.receipt, decodeReceipt);
let initial, vault;
if (!o.send) await program.useBoard(newNonce());
if (o.send) {
  assert.notEqual(o.validator, ZERO);
  assert.equal((await er.getIdentity().send()).identity, o.validator);
  const config = await read(l1, p.config, decodeConfig);
  assert.equal(config?.validator, o.validator);
  assert.equal(config.mint, o.mint);
  assert.equal(config.withdrawFee, 0n);
  assert.notEqual(config.admin, owner);
  assert.equal(await accountBytes(l1, mine.user), null, "use a fresh test wallet");
  initial = await balance(ata);
  vault = await balance(p.vault);
  assert(initial >= deposit && vault !== null, "fund the test wallet with 12100 test tokens");
  const nonce = await storedBoardNonce(er, program);
  assert(nonce, "initialize the rollup board first");
  await program.useBoard(nonce);
  assert.equal(await accountBytes(l1, program.board), null);
  await waitFor("reporter", async () => {
    const sol = (await read(er, program.board, decodeBoard))?.assets[0];
    return sol?.price > 0n && BigInt(Math.floor(Date.now() / 1000)) - sol.publishTime <= BigInt(C.MAX_PRICE_AGE);
  });
}
await step(l1, "OpenAccount", program.openAccount({ payer: owner, owner }));
await step(l1, "Deposit", program.deposit({ owner, amount: deposit }));
if (o.send) {
  for (const key of [mine.user, mine.ticket]) await waitFor("delegation", async () => (await accountBytes(er, key))?.owner === program.program);
  await waitFor("deposit", async () => (await read(er, mine.receipt, decodeReceipt))?.depositedTotal === deposit);
}
await step(er, "LpDeposit", program.lpDeposit({ owner, amount: capital }));
const tier = 1;
const quote = o.send ? await waitFor("live 10% SOL quote", async () => {
  const { series } = await read(er, p.series, decodeSeriesTable);
  const { quotes } = await read(er, program.board, decodeBoard);
  const now = BigInt(Math.floor(Date.now() / 1000));
  const slot = series.findIndex((s, i) => s.state === C.SERIES_OPEN && s.asset === 0 && s.buyUntil > now &&
    s.id === quotes[i].seriesId && quotes[i].capBps[tier] > 0 && now - quotes[i].quoteTime < BigInt(C.MAX_QUOTE_AGE));
  return slot >= 0 && { slot, minCapBps: quotes[slot].capBps[tier] };
}, 150_000) : { slot: 0, minCapBps: 1 };
await step(er, "Buy", program.buy({ owner, ...quote, tier, notional }));
if (o.send) assert.equal((await liveUser()).positions[0].state, C.POSITION_OPEN);
const minOut = notional * 95n / 100n;
await step(er, "RequestExit", program.requestExit({ owner, index: 0, minOut }));
let amount = 100n * USDC;
if (o.send) {
  const state = await waitFor("daemon exit", async () => {
    const current = await liveUser();
    return current.positions[0].state === C.POSITION_EMPTY && current;
  });
  assert(state.lpShares > 0n && state.cash >= deposit - capital - notional + minOut);
  amount = state.cash;
  console.log("PASS live quote, purchase and daemon fill above the minimum");
}
await step(er, "RequestWithdrawal", program.requestWithdrawal({ owner, amount }));
if (o.send) {
  await waitFor("committed ticket", async () => (await read(l1, mine.ticket, decodeTicket))?.requestedTotal === amount);
  await waitFor("L1 payout", async () => (await receipt())?.paidTotal === amount, 420_000);
}
await step(l1, "PayWithdrawal (retry)", program.payWithdrawal({ owner }));
if (o.send) {
  const pool = await read(er, p.pool, decodePool);
  assert.equal((await receipt()).paidTotal, amount);
  assert.equal(await balance(ata), initial - deposit + amount);
  assert.equal(await balance(p.vault), vault + deposit - amount);
  assert.equal(pool.locked, 0n);
  assert.equal(pool.escrow, 0n);
  assert.equal((await liveUser()).cash, 0n);
  assert.equal(await accountBytes(l1, program.board), null);
  console.log("PASS wallet, ticket, receipt and vault reconciled after retry. Board absent on L1.");
} else console.log("dry run complete: nothing was sent");
