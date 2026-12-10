/**
 * What the relayer agrees to pay for. It co-signs, as fee and rent payer,
 * only a transaction that is exactly what this app's client builds to open
 * the signed-in user's own account and to deposit into it. Anything else
 * is refused before the relayer's key is touched.
 *
 * Reading the transaction (and checking the user's signature really is
 * theirs) is the kit's `decodeRelayRequest`; the rules are this file's.
 */
import type { Address, Instruction } from "@solana/kit";
import { decodeRelayRequest, type RelayRequest } from "rollup-kit-web";

import { OPCODE, type BufferProgram } from "@/clients/buffer/src/index.ts";

export type RelayCheck = { ok: true; kind: "open" | "open+deposit" | "deposit" } | { ok: false; reason: string };

const refuse = (reason: string): RelayCheck => ({ ok: false, reason });
const same = (a: ArrayLike<number>, b: ArrayLike<number>) => a.length === b.length && Array.from(a).every((byte, i) => byte === b[i]);

/**
 * Checks a transaction the browser signed. `relayer` must be its fee
 * payer, `owner` (the wallet Privy says belongs to the caller) its only
 * other signer, with a valid signature, and its instructions must be
 * `OpenAccount`, `Deposit` or the two in that order, byte for byte as
 * `program` builds them for this relayer and owner.
 */
export async function checkRelayTransaction(wire: Uint8Array, program: BufferProgram, relayer: Address, owner: Address): Promise<RelayCheck> {
  let request: RelayRequest;
  try {
    request = await decodeRelayRequest(wire);
  } catch (error) {
    return refuse(/lookup tables/.test(String(error)) ? "Address lookup tables are not accepted." : "That is not a transaction.");
  }
  if (request.feePayer !== relayer) return refuse("The relayer is not the fee payer of this transaction.");
  if (request.signers.length !== 2 || request.signers[1] !== owner) return refuse("Only the relayer and your own wallet may sign.");
  if (!request.signed.includes(owner)) return refuse("Your wallet has not signed this transaction.");

  const opcodes = request.instructions.map((ix) => ix.data?.[0]);
  const kind = opcodes.length === 1 && opcodes[0] === OPCODE.OPEN_ACCOUNT ? "open" : opcodes.length === 1 && opcodes[0] === OPCODE.DEPOSIT ? "deposit" : opcodes.length === 2 && opcodes[0] === OPCODE.OPEN_ACCOUNT && opcodes[1] === OPCODE.DEPOSIT ? "open+deposit" : null;
  if (!kind) return refuse("Only opening your account and depositing are paid for.");

  for (const ix of request.instructions) {
    const data = ix.data ?? new Uint8Array();
    if (ix.programAddress !== program.program) return refuse("This is not the instruction the app builds for your account.");
    let expected: Instruction;
    if (data[0] === OPCODE.OPEN_ACCOUNT) {
      expected = await program.openAccount({ payer: relayer, owner });
    } else {
      if (data.length !== 9) return refuse("Malformed deposit.");
      const amount = new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(1, true);
      if (amount === 0n) return refuse("Nothing to deposit.");
      expected = await program.deposit({ owner, amount });
    }
    const given = (ix.accounts ?? []).map((meta) => meta.address);
    const wanted = (expected.accounts ?? []).map((meta) => meta.address);
    if (!same(data, expected.data ?? []) || given.length !== wanted.length || given.some((a, i) => a !== wanted[i])) {
      return refuse("This is not the instruction the app builds for your account.");
    }
  }
  return { ok: true, kind };
}
