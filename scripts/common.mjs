// Shared by the scripts here. Every script is a dry run unless given
// --send: it prints the instructions it would send and reads no key file.
// With --send it signs with the keypair files the user names.
import { address, generateKeyPairSigner } from "@solana/kit";
import { loadSigner, options } from "rollup-kit-web/scripts";

import { BufferProgram } from "../clients/buffer/src/index.ts";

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
