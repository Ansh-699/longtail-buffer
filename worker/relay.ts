/**
 * What the relayer agrees to pay for. It co-signs, as fee and rent payer,
 * only a transaction that is exactly what this app's client builds to open
 * the signed-in user's own account and to deposit into it. Anything else
 * is refused before the relayer's key is touched.
 */
import { getCompiledTransactionMessageDecoder, getTransactionDecoder, type Address, type Instruction } from "@solana/kit";

import { OPCODE, type BufferProgram } from "@/clients/buffer/src/index.ts";

export type RelayCheck = { ok: true; kind: "open" | "open+deposit" | "deposit" } | { ok: false; reason: string };

const refuse = (reason: string): RelayCheck => ({ ok: false, reason });
const same = (a: ArrayLike<number>, b: ArrayLike<number>) => a.length === b.length && Array.from(a).every((byte, i) => byte === b[i]);

/**
 * Checks a transaction the browser signed. `relayer` must be its fee
 * payer, `owner` (the wallet Privy says belongs to the caller) its only
 * other signer, and its instructions must be `OpenAccount`, `Deposit` or
 * the two in that order, byte for byte as `program` builds them for this
 * relayer and owner.
 */
export async function checkRelayTransaction(wire: Uint8Array, program: BufferProgram, relayer: Address, owner: Address): Promise<RelayCheck> {
  let message: ReturnType<ReturnType<typeof getCompiledTransactionMessageDecoder>["decode"]>;
  let signatures: Record<string, Uint8Array | null>;
  try {
    const transaction = getTransactionDecoder().decode(wire);
    message = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
    signatures = transaction.signatures as Record<string, Uint8Array | null>;
  } catch {
    return refuse("That is not a transaction.");
  }
  if ("addressTableLookups" in message && (message.addressTableLookups?.length ?? 0) > 0) return refuse("Address lookup tables are not accepted.");
  const accounts = message.staticAccounts;
  if (accounts[0] !== relayer) return refuse("The relayer is not the fee payer of this transaction.");
  const signers = accounts.slice(0, message.header.numSignerAccounts);
  if (signers.length !== 2 || signers[1] !== owner) return refuse("Only the relayer and your own wallet may sign.");
  const signed = signatures[owner];
  if (!signed || signed.every((byte) => byte === 0)) return refuse("Your wallet has not signed this transaction.");

  const instructions = message.instructions;
  const opcodes = instructions.map((ix) => ix.data?.[0]);
  const kind = opcodes.length === 1 && opcodes[0] === OPCODE.OPEN_ACCOUNT ? "open" : opcodes.length === 1 && opcodes[0] === OPCODE.DEPOSIT ? "deposit" : opcodes.length === 2 && opcodes[0] === OPCODE.OPEN_ACCOUNT && opcodes[1] === OPCODE.DEPOSIT ? "open+deposit" : null;
  if (!kind) return refuse("Only opening your account and depositing are paid for.");

  for (const ix of instructions) {
    const data = ix.data ?? new Uint8Array();
    if (accounts[ix.programAddressIndex] !== program.program) return refuse("This is not the instruction the app builds for your account.");
    let expected: Instruction;
    if (data[0] === OPCODE.OPEN_ACCOUNT) {
      expected = await program.openAccount({ payer: relayer, owner });
    } else {
      if (data.length !== 9) return refuse("Malformed deposit.");
      const amount = new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(1, true);
      if (amount === 0n) return refuse("Nothing to deposit.");
      expected = await program.deposit({ owner, amount });
    }
    const given = (ix.accountIndices ?? []).map((index) => accounts[index]);
    const wanted = (expected.accounts ?? []).map((meta) => meta.address);
    if (!same(data, expected.data ?? []) || given.length !== wanted.length || given.some((a, i) => a !== wanted[i])) {
      return refuse("This is not the instruction the app builds for your account.");
    }
  }
  return { ok: true, kind };
}
