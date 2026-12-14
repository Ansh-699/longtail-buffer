// Devnet setup around a deployed program: SOL floats, the faucet's reserve
// of test USDC and the redeem delay. Solana devnet only: any cluster whose
// genesis hash is not devnet's is refused before anything is read or sent.
//
//   node scripts/devnet-setup.mjs \
//        --step fund --to <address>:<target SOL> [--to <address>:<target SOL> ...] \
//        --step reserve --faucet <address> [--amount 100000] \
//        --step roles --redeem-delay-s <seconds> \
//        [--program <id> --mint <test USDC mint>] [--l1 <rpc>] [--keypair <signer.json>] [--send]
//
// Give any of the three steps; they run in the order given. Each is safe to
// run again: it reads the chain first and sends only what is missing.
//
//   fund     Transfers SOL from the signer to each --to address, only up to
//            its target balance. An address already at its target gets nothing.
//   reserve  Creates the faucet's token account if it is missing and mints
//            test USDC into it up to --amount whole tokens (default 100000).
//            The signer must be the mint authority; the faucet never is.
//   roles    Reads the program's config and sends SetRoles with the redeem
//            delay asked for. SetRoles overwrites the guardian, both
//            reporters, the keeper, the treasury and all five settings at
//            once (programs/buffer/src/admin.rs, set_roles), so every other
//            field is sent back exactly as the config holds it. The signer
//            must be the admin. The config is printed before and after.
//
// There is no pool step: the pool is funded already.
//
// Without --send nothing is signed or sent and no key file is read. Given
// --program and --mint (or BUFFER_PROGRAM_ID and BUFFER_MINT) a dry run
// reads the public state and prints exactly what --send would send; without
// them it reads nothing and prints each instruction at its upper bound.
// With --send every transaction's signature is printed once it confirmed.
import { address, getAddressDecoder } from "@solana/kit";
import { ataPda, createAtaInstruction, mintToInstruction, TOKEN_PROGRAM_ID, transferInstruction, ZERO_ADDRESS } from "rollup-kit-web";
import { accountBytes, options, rpcFor, send } from "rollup-kit-web/scripts";

import { BufferProgram, decodeConfig } from "../clients/buffer/src/index.ts";
import { signer, waitFor } from "./common.mjs";

const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const STEPS = ["fund", "reserve", "roles"];
/** `MAX_REDEEM_DELAY` in programs/buffer/src/state.rs: SetRoles refuses more. */
const MAX_REDEEM_DELAY = 30 * 86_400;
/** What a transaction with one signature costs. */
const FEE = 5_000n;
/** The rent-exempt minimum of an account with no data: a transfer that leaves a new account under it fails. */
const RENT_FLOOR = 890_880n;

const argv = process.argv.slice(2);
const o = options({ program: process.env.BUFFER_PROGRAM_ID, mint: process.env.BUFFER_MINT, faucet: undefined, amount: "100000", "redeem-delay-s": undefined });
/** Every value of a repeated `--name value`. */
function all(name) {
  const values = [];
  argv.forEach((arg, i) => {
    if (arg !== `--${name}`) return;
    const value = argv[i + 1];
    if (!value || value.startsWith("--")) throw new Error(`--${name} needs a value`);
    values.push(value);
  });
  return values;
}
function key(name, text) {
  try {
    return address(text);
  } catch {
    throw new Error(`${name}: not an address: ${text}`);
  }
}
/** A decimal amount as whole atoms: `units("0.1", 9)` is 100000000n. No floats, no rounding. */
function units(name, text, decimals) {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (!match || (match[2]?.length ?? 0) > decimals) throw new Error(`${name}: not an amount with at most ${decimals} decimals: ${text}`);
  return BigInt(match[1]) * 10n ** BigInt(decimals) + BigInt((match[2] ?? "").padEnd(decimals, "0") || "0");
}
function shown(atoms, decimals) {
  const text = atoms.toString().padStart(decimals + 1, "0");
  const fraction = decimals ? text.slice(-decimals).replace(/0+$/, "") : "";
  return `${text.slice(0, text.length - decimals)}${fraction ? `.${fraction}` : ""}`;
}
const sol = (lamports) => `${shown(lamports, 9)} SOL`;

// ---- what was asked, checked before anything is read
const steps = [...new Set(all("step"))];
for (const step of steps) {
  if (step === "pool") throw new Error("there is no pool step: the pool is funded already");
  if (!STEPS.includes(step)) throw new Error(`--step ${step}: no such step (${STEPS.join(", ")})`);
}
if (!steps.length) throw new Error(`nothing to do: give --step ${STEPS.join(", --step ")}`);
const has = (step) => steps.includes(step);

const targets = all("to").map((text) => {
  const at = text.lastIndexOf(":");
  if (at < 1) throw new Error(`--to takes <address>:<target SOL>, not ${text}`);
  const target = units(`--to ${text}`, text.slice(at + 1), 9);
  if (target === 0n) throw new Error(`--to ${text}: the target balance must be above 0`);
  return { to: key("--to", text.slice(0, at)), target };
});
if (has("fund") && !targets.length) throw new Error("--step fund needs --to <address>:<target SOL>, once per address");
if (!has("fund") && targets.length) throw new Error("--to is for --step fund");
if (new Set(targets.map((t) => t.to)).size !== targets.length) throw new Error("--to names an address twice");

if (has("reserve") && !o.faucet) throw new Error("--step reserve needs --faucet <address>");
if (!has("reserve") && (o.has("faucet") || o.has("amount"))) throw new Error("--faucet and --amount are for --step reserve");
const faucet = has("reserve") ? key("--faucet", o.faucet) : null;

let redeemDelayS = null;
if (has("roles")) {
  if (!/^\d+$/.test(o["redeem-delay-s"] ?? "")) throw new Error("--step roles needs --redeem-delay-s <whole seconds>");
  redeemDelayS = Number(o["redeem-delay-s"]);
  if (redeemDelayS > MAX_REDEEM_DELAY) throw new Error(`--redeem-delay-s: the program refuses more than ${MAX_REDEEM_DELAY}`);
} else if (o.has("redeem-delay-s")) throw new Error("--redeem-delay-s is for --step roles");

const named = Boolean(o.program && o.mint);
const needsProgram = has("reserve") || has("roles");
if (o.send && needsProgram && !named) throw new Error("--send needs --program and --mint (or BUFFER_PROGRAM_ID and BUFFER_MINT)");
/** Whether the chain is read: always when sending, and in a dry run of a named deployment. */
const online = o.send || named;
const program = await BufferProgram.at(key("--program", o.program ?? "BufferProgram1111111111111111111111111111111"), key("--mint", o.mint ?? "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"));
const l1 = rpcFor(o.l1);

// The origin only: an RPC URL may carry a credential in its path or query.
console.log(
  `Buffer devnet setup: ${steps.join(", ")}\n  L1 ${new URL(o.l1).origin}\n  program ${named ? program.program : "(placeholder)"}\n  mint ${named ? program.mint : "(placeholder)"}\n  ${
    o.send ? "SENDING" : online ? "dry run: public state is read, nothing is signed or sent; pass --send to act" : "dry run: nothing is read, signed or sent; name --program and --mint to preview against the chain, pass --send to act"
  }`,
);

if (online) {
  const genesis = await l1.getGenesisHash().send();
  if (genesis !== DEVNET_GENESIS) throw new Error(`refused: ${new URL(o.l1).origin} is not Solana devnet (genesis ${genesis})`);
}
// A throwaway key in a dry run: no key file is read.
const admin = await signer(o, "keypair", o.keypair);
if (o.send) console.log(`  signer ${admin.address}`);

const lamportsOf = async (account) => (await accountBytes(l1, account))?.lamports ?? 0n;
const u64 = (bytes, at) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigUint64(at, true);
const keyAt = (bytes, at) => getAddressDecoder().decode(bytes.subarray(at, at + 32));
const none = (account) => (account === ZERO_ADDRESS ? "unset" : account);

async function readConfig() {
  const account = await accountBytes(l1, program.pdas.config);
  if (!account) throw new Error(`no config at ${program.pdas.config}: is the program id right, and is it initialised?`);
  if (account.owner !== program.program) throw new Error(`${program.pdas.config} is owned by ${account.owner}, not the program`);
  return decodeConfig(account.data);
}
/** The program's config, read once; it must name the mint this run was given. */
let cached;
async function config() {
  if (!cached) {
    cached = await readConfig();
    if (cached.mint !== program.mint) throw new Error(`--mint ${program.mint} is not the program's mint ${cached.mint}`);
  }
  return cached;
}

async function fund() {
  console.log("\nfund: SOL from the signer, up to each target balance");
  const transfers = [];
  for (const { to, target } of targets) {
    if (to === admin.address) throw new Error(`--to ${to} is the signer itself`);
    if (!online) {
      console.log(`  ${to}: target ${sol(target)}; at most ${sol(target)} would be sent (the balance is not read)`);
      transfers.push({ to, target, need: target });
      continue;
    }
    const balance = await lamportsOf(to);
    const need = target > balance ? target - balance : 0n;
    console.log(`  ${to}: holds ${sol(balance)}, target ${sol(target)}: ${need ? `${sol(need)} to send` : "nothing to send"}`);
    if (need && balance === 0n && need < RENT_FLOOR) throw new Error(`${to} does not exist and ${sol(need)} is under the rent-exempt minimum (${sol(RENT_FLOOR)})`);
    if (need) transfers.push({ to, target, need });
  }
  if (!transfers.length) return console.log("  every address is at its target: nothing to send");
  const total = transfers.reduce((sum, t) => sum + t.need, 0n);
  if (o.send) {
    const held = await lamportsOf(admin.address);
    console.log(`  the signer holds ${sol(held)}; this sends ${sol(total)}`);
    // Refused here, before signing: the signer keeps its own rent and the fee.
    if (held < total + FEE + RENT_FLOOR) throw new Error(`the signer holds ${sol(held)}, short of ${sol(total)} plus the fee and its own rent: nothing sent`);
  }
  await send(o, l1, `fund ${transfers.length} address${transfers.length > 1 ? "es" : ""} with ${online ? "" : "at most "}${sol(total)}`, transfers.map((t) => transferInstruction(admin.address, t.to, t.need)), admin);
  if (!o.send) return;
  for (const { to, target } of transfers) {
    const balance = await waitFor(`the transfer to ${to}`, async () => {
      const now = await lamportsOf(to);
      return now >= target && now;
    });
    console.log(`  ${to}: now holds ${sol(balance)}`);
  }
}

async function reserve() {
  console.log("\nreserve: test USDC minted to the faucet's token account, up to the target");
  const ata = await ataPda(faucet, program.mint);
  if (!online) {
    const target = units("--amount", o.amount, 6);
    console.log(`  faucet ${faucet}, token account ${ata}\n  target ${shown(target, 6)} (6 decimals assumed); at most that would be minted (the balance is not read)`);
    if (target === 0n) throw new Error("--amount must be above 0");
    await send(o, l1, `token account of the faucet, then mint at most ${shown(target, 6)}`, [await createAtaInstruction(admin.address, faucet, program.mint), await mintToInstruction(program.mint, faucet, admin.address, target)], admin);
    return;
  }
  await config();
  const mint = await accountBytes(l1, program.mint);
  if (!mint) throw new Error(`no mint at ${program.mint}`);
  if (mint.owner !== TOKEN_PROGRAM_ID || mint.data.length !== 82 || mint.data[45] !== 1) throw new Error(`${program.mint} is not an initialised SPL Token mint`);
  const view = new DataView(mint.data.buffer, mint.data.byteOffset, mint.data.byteLength);
  const authority = view.getUint32(0, true) === 1 ? keyAt(mint.data, 4) : null;
  const decimals = mint.data[44];
  const target = units("--amount", o.amount, decimals);
  if (target === 0n) throw new Error("--amount must be above 0");
  console.log(`  mint ${program.mint}: ${decimals} decimals, supply ${shown(u64(mint.data, 36), decimals)}, mint authority ${authority ?? "none"}`);
  if (!authority) throw new Error("the mint has no mint authority: nothing can be minted");
  if (faucet === authority) throw new Error("--faucet is the mint authority: the faucet must hold tokens, never the authority");

  const read = async () => {
    const account = await accountBytes(l1, ata);
    if (!account) return null;
    if (account.owner !== TOKEN_PROGRAM_ID || account.data.length !== 165 || keyAt(account.data, 0) !== program.mint || keyAt(account.data, 32) !== faucet) {
      throw new Error(`${ata} is not the faucet's token account for this mint`);
    }
    return u64(account.data, 64);
  };
  const before = await read();
  const need = target > (before ?? 0n) ? target - (before ?? 0n) : 0n;
  console.log(`  faucet ${faucet}, token account ${ata}: ${before === null ? "missing" : `holds ${shown(before, decimals)}`}, target ${shown(target, decimals)}: ${need ? `${shown(need, decimals)} to mint` : "nothing to mint"}`);
  if (!need) return console.log("  the faucet is at its target: nothing to send");
  if (o.send && admin.address !== authority) throw new Error(`the signer is ${admin.address}, but only the mint authority ${authority} can mint: nothing sent`);
  if (!o.send) console.log(`  the signer must be the mint authority ${authority}`);
  // In a dry run the instructions name the authority that has to sign them.
  const by = o.send ? admin.address : authority;
  const instructions = [...(before === null ? [await createAtaInstruction(by, faucet, program.mint)] : []), await mintToInstruction(program.mint, faucet, by, need)];
  await send(o, l1, `${before === null ? "token account of the faucet, then " : ""}mint ${shown(need, decimals)} to the faucet`, instructions, admin);
  if (!o.send) return;
  const after = await waitFor("the minted balance", async () => {
    const now = await read();
    return now !== null && now >= target && now;
  });
  console.log(`  ${ata}: now holds ${shown(after, decimals)}`);
}

const settingsOf = (c) => ({ protocolFeeBps: c.protocolFeeBps, exitSpreadBps: c.exitSpreadBps, utilMaxBps: c.utilMaxBps, withdrawFee: c.withdrawFee, redeemDelayS: c.redeemDelayS });
function print(title, c) {
  console.log(
    `  ${title}\n    admin ${c.admin}\n    guardian ${none(c.guardian)}\n    reporters[0] ${none(c.reporters[0])}\n    reporters[1] ${none(c.reporters[1])}\n    keeper ${none(c.keeper)}\n    treasury ${none(c.treasury)}\n    protocolFeeBps ${c.protocolFeeBps}  exitSpreadBps ${c.exitSpreadBps}  utilMaxBps ${c.utilMaxBps}  withdrawFee ${c.withdrawFee}  redeemDelayS ${c.redeemDelayS}`,
  );
}
/** Every field SetRoles writes, as one comparable line. */
const written = (c) => [c.admin, c.guardian, ...c.reporters, c.keeper, c.treasury, ...Object.values(settingsOf(c))].join(" ");

async function roles() {
  console.log(`\nroles: SetRoles with redeemDelayS ${redeemDelayS}, every other field as the config holds it`);
  let before;
  if (online) before = await config();
  else {
    console.log("  placeholder program: the config is not read; assuming the signer in every role and the settings scripts/init.mjs starts with");
    const me = admin.address;
    before = { admin: me, guardian: me, reporters: [me, ZERO_ADDRESS], keeper: me, treasury: me, protocolFeeBps: 10, exitSpreadBps: 50, utilMaxBps: 8_000, withdrawFee: 0n, redeemDelayS: 86_400 };
  }
  print(`config before (${program.pdas.config})`, before);
  const after = { ...before, redeemDelayS };
  // At the placeholder the config above is assumed, so the instruction is shown whatever it holds.
  if (online && written(before) === written(after)) return console.log(`  redeemDelayS is ${redeemDelayS} already: nothing to send`);
  if (o.send && admin.address !== before.admin) throw new Error(`the signer is ${admin.address}, but only the admin ${before.admin} can set roles: nothing sent`);
  // newAdmin zero keeps the admin. In a dry run the instruction names the admin that has to sign it.
  const ix = program.setRoles({ admin: o.send ? admin.address : before.admin, newAdmin: ZERO_ADDRESS, guardian: after.guardian, reporters: after.reporters, keeper: after.keeper, treasury: after.treasury, settings: settingsOf(after) });
  await send(o, l1, "SetRoles", [ix], admin);
  if (!o.send) return print("config after (what SetRoles would write)", after);
  // A confirmed write can take a moment to reach the node that answers the read.
  let now = await readConfig();
  for (let i = 0; i < 40 && written(now) !== written(after); i++) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    now = await readConfig();
  }
  print("config after", now);
  if (written(now) !== written(after)) throw new Error("the config does not hold what SetRoles sent");
}

const run = { fund, reserve, roles };
for (const step of steps) await run[step]();
console.log(o.send ? "\ndone" : "\ndry run complete: nothing was sent");
