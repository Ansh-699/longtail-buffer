/** Server-side configuration of the Worker routes. Secrets are read by name and never logged. */
import { address, createKeyPairSignerFromBytes, createSolanaRpc, type KeyPairSigner } from "@solana/kit";

import { BufferProgram } from "@/clients/buffer/src/index.ts";

export const need = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not configured`);
  return value;
};

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

/** A signer from a `solana-keygen` JSON array held in a secret. */
export const signerFrom = (name: string): Promise<KeyPairSigner> => createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(need(name)) as number[]));

export const l1 = () => createSolanaRpc(need("L1_RPC_URL"));

export const program = () =>
  BufferProgram.at(address(need("NEXT_PUBLIC_BUFFER_PROGRAM_ID")), address(need("NEXT_PUBLIC_BUFFER_MINT")), address(need("NEXT_PUBLIC_MAGICBLOCK_VALIDATOR")));

export const fromBase64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
export const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
