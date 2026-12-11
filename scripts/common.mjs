// Shared by the scripts here. Every script is a dry run unless given
// --send: it prints the instructions it would send and reads no key file.
// With --send it signs with the keypair files the user names.
import { address, generateKeyPairSigner } from "@solana/kit";
import { withFreshNonce } from "rollup-kit-web";
import { accountBytes, loadSigner, options, send } from "rollup-kit-web/scripts";

import { BufferProgram, decodeCheckpoint, decodeSeriesTable } from "../clients/buffer/src/index.ts";

export const USDC = 1_000_000n;
export const ZERO = address("11111111111111111111111111111111");

/**
 * `--program`, `--mint` and the kit's options. In a dry run the program id
 * and mint default to placeholders so the script can be read end to end.
 */
export async function setup(spec = {}) {
  const o = options({ program: process.env.BUFFER_PROGRAM_ID, mint: process.env.BUFFER_MINT, ...spec });
  if (o.send && !(o.program && o.mint && o.validator)) throw new Error("--send needs --program, --mint and --validator (or BUFFER_PROGRAM_ID, BUFFER_MINT, VALIDATOR)");
  const program = await BufferProgram.at(
    address(o.program ?? "BufferProgram1111111111111111111111111111111"),
    address(o.mint ?? "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"),
    o.validator ? address(o.validator) : ZERO,
  );
  return { o, program };
}

/** The signer for `--<name> <keypair file>` when sending; a throwaway one in a dry run, so no key file is read. */
export async function signer(o, name, fallback) {
  if (!o.send) return generateKeyPairSigner();
  const path = o.get(name) ?? fallback;
  if (!path) throw new Error(`--send needs --${name} <keypair file>`);
  return loadSigner(path);
}

const set = (nonce) => (nonce?.some((byte) => byte !== 0) ? nonce : null);

/** The board nonce the checkpoint account keeps in the rollup; null while there is none. */
export async function storedBoardNonce(er, program) {
  const account = await accountBytes(er, program.pdas.checkpoint);
  return account ? set(decodeCheckpoint(account.data).boardNonce) : null;
}

/** The nonce series `slot` keeps for its crank; null while it has none. */
export async function storedCrankNonce(er, program, slot) {
  const account = await accountBytes(er, program.pdas.series);
  return account ? set(decodeSeriesTable(account.data).series[slot].crankNonce) : null;
}

/**
 * `make(nonce)` returns the instructions that create an account at `nonce`;
 * they are sent at a fresh nonce, and again at another while the address is
 * taken (someone funded it on Solana first: `AddressTaken`). Returns the
 * nonce of the last try.
 */
export async function atFreshNonce(o, rpc, label, make, signer) {
  let tried;
  await withFreshNonce(async (nonce) => {
    tried = nonce;
    return send(o, rpc, label, await make(nonce), signer, [], undefined, rpc);
  });
  return tried;
}

/**
 * `InitBoard` at a fresh nonce, then every builder names the board the
 * checkpoint account keeps (the nonce tried, in a dry run).
 */
export async function initBoard(o, er, program, keeper) {
  const current = o.send ? await storedBoardNonce(er, program) : null;
  const tried = await atFreshNonce(o, er, "InitBoard (rollup)", async (nonce) => [await program.initBoard({ keeper: keeper.address, nonce, current })], keeper);
  return program.useBoard((o.send && (await storedBoardNonce(er, program))) || tried);
}
