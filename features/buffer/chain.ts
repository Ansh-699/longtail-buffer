/** Reads and writes: Solana for custody, the rollup for everything else. */
import { address, createDefaultRpcTransport, createSolanaRpcFromTransport, isJsonRpcPayload, getAddressDecoder, type Address, type Instruction } from "@solana/kit";
import { buildTransaction, confirmSignature, execute, fetchAccounts, TOKEN_PROGRAM_ID, tryDecode, view, type Executed, type SigningWallet } from "rollup-kit-web";

import * as buffer from "@/clients/buffer/src/index.ts";
import { BUFFER_CONFIG, chain, configured } from "./config.ts";

// A stalled account read must release the poll loop. Leave transaction timeouts to execute().
function rpc(url: string) {
  const send = createDefaultRpcTransport({ url });
  return createSolanaRpcFromTransport(request => {
    if (!isJsonRpcPayload(request.payload) || request.payload.method !== "getMultipleAccounts") return send(request);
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
    keys.push(user.receipt, await p.token(address(owner)));
  }
  const [config, receipt, token] = await fetchAccounts(l1, keys);
  const balance = payoutBalance(token, p.mint, owner);
  return {
    usdc: balance ?? 0n,
    payoutReady: balance !== null,
    receipt: tryDecode(receipt, buffer.decodeReceipt),
    config: tryDecode(config, buffer.decodeConfig),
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

const explain = (failure: unknown) => buffer.explain(failure)?.message ?? null;

/** Sends rollup instructions signed and paid by the wallet. */
export function sendRollup(wallet: SigningWallet, instructions: readonly Instruction[]): Promise<Executed> {
  return execute(er, wallet, instructions, { chain: chain(), explain });
}

const toBase64 = (bytes: Uint8Array) => btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""));

let relayerCache: Address | null = null;
/** The relayer's address: it pays the fee and the rent of mainnet transactions. */
export async function relayer(): Promise<Address> {
  if (relayerCache) return relayerCache;
  const response = await fetch("/api/relay");
  if (!response.ok) throw new Error("The relayer is not available.");
  relayerCache = address(((await response.json()) as { relayer: string }).relayer);
  return relayerCache;
}

/**
 * Sends mainnet instructions through the relayer: the wallet signs a
 * transaction the relayer pays for, and the relayer adds its signature if
 * the transaction is one it accepts (this program's OpenAccount and
 * Deposit, for the signed-in user's own wallet).
 */
export async function sendRelayed(wallet: SigningWallet, token: string | null, build: (payer: Address) => Promise<Instruction[]>): Promise<Executed> {
  if (!wallet.address) throw new Error("The wallet is not ready to sign yet.");
  if (!token) throw new Error("Sign in again to continue.");
  const payer = await relayer();
  const started = performance.now();
  const unsigned = await buildTransaction(l1, payer, await build(payer));
  const signed = await wallet.signTransaction(unsigned, chain());
  const response = await fetch("/api/relay", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ transaction: toBase64(signed) }),
  });
  const body = (await response.json().catch(() => ({}))) as { signature?: string; error?: string };
  if (!response.ok || !body.signature) throw new Error(body.error ?? `The relayer refused the transaction (HTTP ${response.status}).`);
  return confirmSignature(l1, body.signature, { started, explain });
}
