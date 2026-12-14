/**
 * What the server routes are configured with, and the few helpers they
 * share. The Cloudflare Worker passes its bindings; the Next.js routes pass
 * `process.env` (`local.ts`). Secrets are read by name and never logged or
 * returned.
 */
import { address, createKeyPairSignerFromBytes, type KeyPairSigner } from "@solana/kit";

import { BufferProgram } from "../clients/buffer/src/index.ts";

/** The few D1 methods used, so the Worker needs no types package. */
export interface D1 {
  prepare(sql: string): {
    bind(...values: unknown[]): { first<T>(): Promise<T | null>; all<T>(): Promise<{ results: T[] }>; run(): Promise<unknown> };
  };
}

export interface Env {
  /** D1: the relayer's and the faucet's limits (`migrations/0001_init.sql`). */
  DB?: D1;
  NEXT_PUBLIC_CLUSTER?: string;
  NEXT_PUBLIC_BUFFER_PROGRAM_ID?: string;
  NEXT_PUBLIC_BUFFER_MINT?: string;
  NEXT_PUBLIC_MAGICBLOCK_VALIDATOR?: string;
  NEXT_PUBLIC_L1_RPC_URL?: string;
  NEXT_PUBLIC_ER_RPC_URL?: string;
  NEXT_PUBLIC_ENABLE_FAUCET?: string;
  /** bufferd's `/status`, read by `/api/service`. */
  BUFFERD_STATUS_URL?: string;
  RELAY_DAILY_OPENS?: string;
  RELAY_OPENS_PER_WALLET?: string;
  RELAY_DAILY_TX?: string;
  RELAY_TX_PER_WALLET_DAY?: string;
  FAUCET_DAILY_GRANTS?: string;
  /** Secret: where the relayer and the faucet send. The public `NEXT_PUBLIC_L1_RPC_URL` is used without it. */
  L1_RPC_URL?: string;
  /** Secrets: `solana-keygen` JSON arrays of 64 bytes. */
  RELAYER_KEYPAIR_JSON?: string;
  FAUCET_KEYPAIR_JSON?: string;
  /** Secret. */
  COINGECKO_API_KEY?: string;
  /** Email login, off unless both are set. The second is a secret. */
  PRIVY_APP_ID?: string;
  PRIVY_APP_SECRET?: string;
}

const HEADERS = { "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Cache-Control": "no-store" };

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => Response.json(body, { status, headers: { ...HEADERS, ...headers } });
/** A refusal: a status and one sentence a visitor can read. */
export const fail = (status: number, error: string) => json({ error }, status);

/** A whole number of at least 0 from a variable, or `fallback` when it is unset or not one. */
export function setting(value: string | undefined, fallback: number): number {
  const number = Number(value);
  return value !== undefined && value.trim() !== "" && Number.isSafeInteger(number) && number >= 0 ? number : fallback;
}

/** A signer from a `solana-keygen` JSON array held in a secret; null when it is unset or is not a key. */
export async function signer(secret: string | undefined): Promise<KeyPairSigner | null> {
  if (!secret) return null;
  try {
    return await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(secret) as number[]));
  } catch {
    return null;
  }
}

/** Where transactions are sent and Solana is read. */
export const rpcUrl = (env: Env): string | null => env.L1_RPC_URL || env.NEXT_PUBLIC_L1_RPC_URL || null;

/** The program this deployment serves; null when it is not configured. */
export async function program(env: Env): Promise<BufferProgram | null> {
  if (!env.NEXT_PUBLIC_BUFFER_PROGRAM_ID || !env.NEXT_PUBLIC_BUFFER_MINT || !env.NEXT_PUBLIC_MAGICBLOCK_VALIDATOR) return null;
  try {
    return await BufferProgram.at(address(env.NEXT_PUBLIC_BUFFER_PROGRAM_ID), address(env.NEXT_PUBLIC_BUFFER_MINT), address(env.NEXT_PUBLIC_MAGICBLOCK_VALIDATOR));
  } catch {
    return null;
  }
}

/** One JSON-RPC call; throws when the node does not answer with a result. */
export async function call<T>(rpc: string, method: string, params: unknown[]): Promise<T> {
  const response = await fetch(rpc, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(10_000),
  });
  const answer = (await response.json()) as { result?: T; error?: { message?: string } };
  if (answer.result === undefined || answer.result === null) throw new Error(answer.error?.message ?? `${method} failed`);
  return answer.result;
}

/**
 * Sends a signed transaction with preflight, so one that would fail costs
 * its fee payer nothing. `refused` is the node's own answer; `accepted` is
 * false when no answer came, which may be after the node forwarded it.
 */
export async function send(rpc: string, signed: Uint8Array, signature: string): Promise<{ accepted: boolean; refused?: unknown }> {
  const sent = await fetch(rpc, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "sendTransaction", params: [toBase64(signed), { encoding: "base64", skipPreflight: false, preflightCommitment: "confirmed" }] }),
    signal: AbortSignal.timeout(20_000),
  }).catch(() => null);
  const answer = (await sent?.json().catch(() => null)) as { result?: unknown; error?: unknown } | null;
  if (answer?.error) return { accepted: false, refused: answer.error };
  return { accepted: answer?.result === signature };
}

export const fromBase64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
export const toBase64 = (bytes: Uint8Array) => btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""));

export const nowS = () => Math.floor(Date.now() / 1000);
/** The UTC date of unix second `now`: limits are per UTC day. */
export const dayOf = (now: number) => new Date(now * 1000).toISOString().slice(0, 10);

/** The largest body a POST may carry: a transaction is at most 1,232 bytes, 1,644 in base64. */
export const MAX_BODY = 6_000;

const LOOPBACK = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

/**
 * Whether a POST comes from one of the site's own pages, or from no page
 * at all (a request without an `Origin` is not a browser's). The page's
 * host is compared with the `Host` the request was sent to, not with the
 * URL the server reports: `next start -H 127.0.0.1` reports `localhost`
 * for a page opened at `127.0.0.1`. The scheme must match too, except on
 * this machine, where there is one.
 */
export function sameSite(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return true;
  let page: URL;
  try {
    page = new URL(origin);
  } catch {
    // `Origin: null`, as a sandboxed frame sends it.
    return false;
  }
  const here = new URL(request.url);
  const host = (request.headers.get("host") ?? here.host).toLowerCase();
  return page.host === host && (LOOPBACK.test(host) || page.protocol === here.protocol);
}

/**
 * The JSON object a POST carries, or the refusal to answer with. The
 * `Origin` check keeps other sites' pages from posting through a visitor's
 * browser; it is not what limits the relayer or the faucet, since a script
 * sends any `Origin` it likes.
 */
export async function posted(request: Request): Promise<Record<string, unknown> | Response> {
  if (!sameSite(request)) return fail(403, "Send this from the site.");
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY) return fail(413, "That request is too large.");
  const kept = new Uint8Array(MAX_BODY);
  let size = 0;
  const reader = request.body?.getReader();
  for (; reader; ) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.length > MAX_BODY) {
      await reader.cancel().catch(() => undefined);
      return fail(413, "That request is too large.");
    }
    kept.set(value, size);
    size += value.length;
  }
  try {
    const body: unknown = JSON.parse(new TextDecoder().decode(kept.subarray(0, size)));
    return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
