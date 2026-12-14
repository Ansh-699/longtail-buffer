/**
 * What the relayer agrees to pay for. It co-signs, as fee and rent payer,
 * only a transaction that is exactly what this app's client builds to open
 * a wallet's own account, to deposit into it, or to close it (which sends
 * the rent back to the relayer). Anything else is refused before the
 * relayer's key is touched.
 *
 * Reading the transaction (and checking the wallet's signature really is
 * its own) is the kit's `decodeRelayRequest`; the rules are this file's.
 */
import type { Address, Instruction } from "@solana/kit";
import { decodeRelayRequest, type RelayRequest } from "rollup-kit-web";

import { OPCODE, type BufferProgram } from "../clients/buffer/src/index.ts";

export type RelayKind = "open" | "open+deposit" | "deposit" | "close";
export type RelayCheck = { ok: true; kind: RelayKind; owner: Address } | { ok: false; reason: string };

export interface RelayRules {
  /** Whether an account may be opened with no deposit in the same transaction. Default: yes. */
  bareOpen?: boolean;
  /** The least a deposit that comes with an `OpenAccount` may be, in atoms. Default: anything above zero. */
  minOpenDeposit?: bigint;
}

const refuse = (reason: string): RelayCheck => ({ ok: false, reason });
const same = (a: ArrayLike<number>, b: ArrayLike<number>) => a.length === b.length && Array.from(a).every((byte, i) => byte === b[i]);
const NOT_OURS = "This is not the instruction the app builds for your account.";

/**
 * Checks a transaction the browser signed. `relayer` must be its fee
 * payer and the owner its only other signer, with a valid signature. The
 * owner is `owner` when the caller is known some other way (a login), and
 * otherwise whoever signed: a wallet is then known by its signature alone.
 * Its instructions must be `OpenAccount`, `Deposit`, the two in that
 * order, or `CloseAccount` alone, byte for byte as `program` builds them
 * for this relayer and owner.
 */
export async function checkRelayTransaction(wire: Uint8Array, program: BufferProgram, relayer: Address, owner: Address | null, rules: RelayRules = {}): Promise<RelayCheck> {
  let request: RelayRequest;
  try {
    request = await decodeRelayRequest(wire);
  } catch (error) {
    return refuse(/lookup tables/.test(String(error)) ? "Address lookup tables are not accepted." : "That is not a transaction.");
  }
  if (request.feePayer !== relayer) return refuse("The relayer is not the fee payer of this transaction.");
  const signer = request.signers[1];
  if (request.signers.length !== 2 || (owner !== null && signer !== owner)) return refuse("Only the relayer and your own wallet may sign.");
  if (!request.signed.includes(signer)) return refuse("Your wallet has not signed this transaction.");

  const opcodes = request.instructions.map((ix) => ix.data?.[0]);
  const one = opcodes.length === 1 ? opcodes[0] : null;
  const kind: RelayKind | null =
    one === OPCODE.OPEN_ACCOUNT ? "open" : one === OPCODE.DEPOSIT ? "deposit" : one === OPCODE.CLOSE_ACCOUNT ? "close" : opcodes.length === 2 && opcodes[0] === OPCODE.OPEN_ACCOUNT && opcodes[1] === OPCODE.DEPOSIT ? "open+deposit" : null;
  if (!kind) return refuse("Only opening your account, depositing into it and closing it are paid for.");
  if (kind === "open" && rules.bareOpen === false) return refuse("Open your account together with a first deposit.");

  for (const ix of request.instructions) {
    const data = ix.data ?? new Uint8Array();
    if (ix.programAddress !== program.program) return refuse(NOT_OURS);
    let expected: Instruction;
    if (data[0] === OPCODE.OPEN_ACCOUNT) {
      expected = await program.openAccount({ payer: relayer, owner: signer });
    } else if (data[0] === OPCODE.CLOSE_ACCOUNT) {
      // The rent goes to whoever paid it at `OpenAccount`. The relayer pays only to get its own back.
      expected = await program.closeAccount({ owner: signer, rentRecipient: relayer });
    } else {
      if (data.length !== 9) return refuse("Malformed deposit.");
      const amount = new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(1, true);
      if (amount === 0n) return refuse("Nothing to deposit.");
      if (kind === "open+deposit" && amount < (rules.minOpenDeposit ?? 0n)) return refuse(`The first deposit is at least ${Number(rules.minOpenDeposit) / 1e6} USDC.`);
      expected = await program.deposit({ owner: signer, amount });
    }
    const given = (ix.accounts ?? []).map((meta) => meta.address);
    const wanted = (expected.accounts ?? []).map((meta) => meta.address);
    if (!same(data, expected.data ?? []) || given.length !== wanted.length || given.some((a, i) => a !== wanted[i])) return refuse(NOT_OURS);
  }
  return { ok: true, kind, owner: signer };
}
