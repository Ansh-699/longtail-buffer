/** Reads and writes: Solana for custody, the rollup for everything else. */
import { address, createDefaultRpcTransport, createSolanaRpcFromTransport, getAddressDecoder, getBase58Encoder, isJsonRpcPayload, signature as toSignature, type Address, type Instruction } from "@solana/kit";
import { buildTransaction, confirmSignature, execute, fetchAccounts, TOKEN_PROGRAM_ID, tryDecode, view, type Executed, type SigningWallet } from "rollup-kit-web";

import * as buffer from "@/clients/buffer/src/index.ts";
import { BUFFER_CONFIG, chain, configured } from "./config.ts";
import { opcodeLabel } from "./model.ts";

// A stalled read must release the poll loop. Leave transaction timeouts to execute().
const READS = new Set(["getMultipleAccounts", "getSignaturesForAddress", "getTransaction"]);
function rpc(url: string) {
  const send = createDefaultRpcTransport({ url });
  return createSolanaRpcFromTransport(request => {
    if (!isJsonRpcPayload(request.payload) || !READS.has(request.payload.method)) return send(request);
    const timeout = AbortSignal.timeout(8000);
    return send({ ...request, signal: request.signal ? AbortSignal.any([request.signal, timeout]) : timeout });
  });
}

export const l1 = rpc(BUFFER_CONFIG.l1Rpc);
export const er = rpc(BUFFER_CONFIG.erRpc);

let cached: Promise<buffer.BufferProgram> | null = null;
/** The instruction builders for the configured program. Throws until one is configured. */
export function program(): Promise<buffer.BufferProgram> {
  if (!configured()) return Promise.reject(new Error("Buffer is not deployed on this cluster yet."));
  cached ??= buffer.BufferProgram.at(address(BUFFER_CONFIG.programId), address(BUFFER_CONFIG.mint), address(BUFFER_CONFIG.validator));
  return cached;
}

/** What Solana holds for a wallet. */
export interface Base {
  /** USDC in the wallet, in atoms. */
  usdc: bigint;
  /** A valid, initialized USDC destination can have a zero balance. */
  payoutReady: boolean;
  receipt: buffer.Receipt | null;
  /** Roles, fees and limits; read on each poll. */
  config: buffer.Config | null;
  /**
   * `ReleaseAccount` has handed the user account and the ticket back to
   * Solana: nothing more can be done with them in the rollup, and
   * `CloseAccount` is what is left. Always false in local mode, where
   * there is no rollup to leave.
   */
  released: boolean;
}

/** The canonical address is requested by fetchBase. Check the SPL account
 * itself too, since closed or frozen accounts cannot receive a withdrawal. */
export function payoutBalance(token: { owner: string; data: Uint8Array } | null | undefined, mint: string, owner: string | null): bigint | null {
  if (!owner || token?.owner !== TOKEN_PROGRAM_ID || token.data.length !== 165 || token.data[108] !== 1) return null;
  const decoder = getAddressDecoder();
  const data = token.data;
  if (decoder.decode(data.slice(0, 32)) !== mint || decoder.decode(data.slice(32, 64)) !== owner) return null;
  return new DataView(data.buffer, data.byteOffset).getBigUint64(64, true);
}


export async function fetchBase(owner: string | null): Promise<Base> {
  const p = await program();
  const keys: string[] = [p.pdas.config];
  if (owner) {
    const user = await p.user(address(owner));
    keys.push(user.receipt, await p.token(address(owner)), user.user, user.ticket);
  }
  const [config, receipt, token, user, ticket] = await fetchAccounts(l1, keys);
  const balance = payoutBalance(token, p.mint, owner);
  return {
    usdc: balance ?? 0n,
    payoutReady: balance !== null,
    receipt: tryDecode(receipt, buffer.decodeReceipt),
    config: tryDecode(config, buffer.decodeConfig),
    // A delegated account is owned by the delegation program on Solana.
    released: p.rollup && !!receipt && user?.owner === p.program && ticket?.owner === p.program,
  };
}

/** What the rollup holds: the shared accounts and, with an owner, theirs. */
export interface Rollup {
  board: buffer.Board | null;
  table: buffer.SeriesTable | null;
  pool: buffer.Pool | null;
  user: buffer.User | null;
  ticket: buffer.Ticket | null;
  /** Clock::unix_timestamp from the same bank as this account snapshot. */
  chainTime: number | null;
  /** Monotonic time when this batch arrived, for aging quotes between reads. */
  observedAt: number;
}

export async function fetchRollup(owner: string | null): Promise<Rollup> {
  const p = await program();
  // The checkpoint account names the board (`["board", nonce]`); read the
  // one named last time beside it, and follow it when it moved.
  const keys: string[] = [p.pdas.checkpoint, p.board ?? p.pdas.checkpoint, p.pdas.series, p.pdas.pool, "SysvarC1ock11111111111111111111111111111111"];
  if (owner) {
    const user = await p.user(address(owner));
    keys.push(user.user, user.ticket);
  }
  const [checkpoint, named, table, pool, clock, user, ticket] = await fetchAccounts(er, keys);
  const observedAt = performance.now();
  let board = named;
  const nonce = tryDecode(checkpoint, buffer.decodeCheckpoint)?.boardNonce;
  if (!nonce?.some((byte) => byte !== 0)) {
    board = null;
  } else if ((await buffer.boardPda(p.program, nonce)) !== p.board) {
    [board] = await fetchAccounts(er, [await p.useBoard(nonce)]);
  }
  return {
    board: tryDecode(board, buffer.decodeBoard),
    table: tryDecode(table, buffer.decodeSeriesTable),
    pool: tryDecode(pool, buffer.decodePool),
    user: tryDecode(user, buffer.decodeUser),
    ticket: tryDecode(ticket, buffer.decodeTicket),
    observedAt,
    chainTime: tryDecode(clock, bytes => Number(view(bytes, 40).i64(32))),
  };
}

/** One transaction that touched the viewer's account in the rollup. */
export interface ChainEvent {
  signature: string;
  /** Unix seconds; `null` when the rollup did not say. */
  time: number | null;
  failed: boolean;
  /** What it did, from the program's opcodes in it. */
  label: string;
}

// A landed transaction never changes, so each is read once.
const described = new Map<string, string>();

/** This program's transactions among the last 15 the rollup lists for `owner`'s account, newest first. */
export async function fetchActivity(owner: string): Promise<ChainEvent[]> {
  const p = await program();
  const { user } = await p.user(address(owner));
  const history = await er.getSignaturesForAddress(user, { limit: 15, commitment: "confirmed" }).send();
  const out: ChainEvent[] = [];
  // One at a time: the public endpoint limits bursts.
  for (const item of history) {
    let label = described.get(item.signature);
    if (label === undefined) {
      const found = await er.getTransaction(toSignature(item.signature), { encoding: "json", maxSupportedTransactionVersion: 0, commitment: "confirmed" }).send().catch(() => null);
      if (found) {
        const { accountKeys, instructions } = found.transaction.message;
        const opcodes = instructions.filter((ix) => accountKeys[ix.programIdIndex] === p.program).map((ix) => getBase58Encoder().encode(ix.data)[0]);
        // The rollup's validator names an account in a bookkeeping transaction of its own the first time anything
        // reads it, and again at checkpoints. Those carry no instruction of this program: they are not listed.
        label = opcodes.length ? opcodeLabel(opcodes.filter((code) => code !== undefined)) : "";
        described.set(item.signature, label);
      }
    }
    if (label === "") continue;
    out.push({ signature: item.signature, time: item.blockTime === null ? null : Number(item.blockTime), failed: item.err !== null, label: label ?? "Transaction" });
  }
  return out;
}

const explain = (failure: unknown) => buffer.explain(failure)?.message ?? null;

/** Sends rollup instructions signed and paid by the wallet. */
export function sendRollup(wallet: SigningWallet, instructions: readonly Instruction[]): Promise<Executed> {
  return execute(er, wallet, instructions, { chain: chain(), explain });
}

const toBase64 = (bytes: Uint8Array) => btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""));

/** What `GET /api/relay` answers: who pays, and how many new accounts it will still pay for this UTC day. */
export interface Sponsor {
  relayer: Address;
  opensLeftToday: number | null;
}

let relayerCache: Address | null = null;
/** Asks the relayer who it is and what is left of the day. A read: nothing is signed or spent. */
export async function sponsor(): Promise<Sponsor> {
  const response = await fetch("/api/relay");
  if (!response.ok) throw new Error("The relayer is not available.");
  const body = (await response.json()) as { relayer: string; opensLeftToday?: unknown };
  relayerCache = address(body.relayer);
  return { relayer: relayerCache, opensLeftToday: typeof body.opensLeftToday === "number" ? body.opensLeftToday : null };
}

/** The relayer's address: it pays the fee and the rent of the Solana transactions it accepts. */
export const relayer = async (): Promise<Address> => relayerCache ?? (await sponsor()).relayer;

/**
 * Sends Solana instructions through the relayer: the wallet signs a
 * transaction the relayer pays for, and the relayer adds its signature if
 * the transaction is one it accepts for that wallet (open and deposit, a
 * deposit, or closing the account). A browser wallet's signature is its
 * proof; `token` is the access token of an email login, sent only when
 * there is one. A refusal's sentence is shown as the relayer wrote it.
 */
export async function sendRelayed(wallet: SigningWallet, token: string | null, build: (payer: Address) => Promise<Instruction[]>): Promise<Executed> {
  if (!wallet.address) throw new Error("The wallet is not ready to sign yet.");
  const payer = await relayer();
  const started = performance.now();
  const unsigned = await buildTransaction(l1, payer, await build(payer));
  const signed = await wallet.signTransaction(unsigned, chain());
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetch("/api/relay", {
    method: "POST",
    headers,
    body: JSON.stringify({ transaction: toBase64(signed) }),
  });
  const body = (await response.json().catch(() => ({}))) as { signature?: string; error?: string };
  // 202 without a signature: an identical transaction is still being sent by an earlier request.
  if (response.status === 202 && !body.signature) throw new Error("This transaction is already being sent. Wait a minute and check your account before signing again.");
  if (!response.ok || !body.signature) throw new Error(body.error ?? `The relayer refused the transaction (HTTP ${response.status}).`);
  return confirmSignature(l1, body.signature, { started, explain });
}
