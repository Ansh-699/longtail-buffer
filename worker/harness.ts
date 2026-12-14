/**
 * For the tests: the Worker with everything behind it faked in memory. D1
 * is SQLite with the real migration, Solana's RPC is a function. Nothing
 * here touches a network or holds a key that exists anywhere else.
 */
import type { DatabaseSync } from "node:sqlite";
import {
  address,
  appendTransactionMessageInstructions,
  blockhash,
  compileTransaction,
  createKeyPairSignerFromBytes,
  createTransactionMessage,
  getAddressDecoder,
  getSignatureFromTransaction,
  getTransactionDecoder,
  getTransactionEncoder,
  partiallySignTransaction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Instruction,
  type KeyPairSigner,
} from "@solana/kit";
import { TOKEN_PROGRAM_ID, ataPda, decodeRelayRequest } from "rollup-kit-web";
import { vi } from "vitest";

import { BufferProgram, OPCODE } from "../clients/buffer/src/index.ts";
import type { D1 } from "./env.ts";
import worker, { type WorkerEnv } from "./index.ts";
import { memoryDb } from "./local.ts";

export const PROGRAM = address("7dLnSpDarHNuit4jbi4SxXijMfKgZohXXa28C5sbyLXR");
export const MINT = address("8qbHbw2BbbTHBW1sbeqakYXVKRQM8Ne7pLK7m6CVfeR");
export const VALIDATOR = address("US517G5965aydkZ46HS38QLi7UQiSojurfbQfKCELFx");
export const DEVNET = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
export const site = "https://buffer.ansht.in";
export const l1 = "https://rpc.example/secret-path";
export const status = "https://api.example/buffer/status";
/** Noon UTC: nothing in a test crosses midnight unless it moves the clock. */
export const NOON = Date.UTC(2026, 11, 14, 12);
export const USDC = 1_000_000n;

/** A fresh key in the `solana-keygen` format, as a secret holds it. */
export async function secretKey(): Promise<string> {
  const pair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  return JSON.stringify([...Buffer.from(jwk.d!, "base64url"), ...Buffer.from(jwk.x!, "base64url")]);
}

export interface Sent {
  signature: string;
  feePayer: Address;
  signers: Address[];
  instructions: Instruction[];
}

export interface Harness {
  env: WorkerEnv;
  raw: DatabaseSync;
  program: BufferProgram;
  relayer: Address;
  faucet: Address;
  /** Solana as the Worker sees it. */
  chain: {
    genesis: string;
    /** Receipts that exist: a wallet's open account. A landed open adds one, a landed close removes it. */
    receipts: Set<string>;
    /** Token accounts and what they hold, in atoms. */
    tokens: Map<string, bigint>;
    /** How many of the next sends the node refuses at preflight, and with what (a program error unless set). */
    refuse: number;
    refusal: unknown;
    /** While set, a send waits here before the node answers: the request is "being sent". */
    gate: Promise<void> | null;
    /** The node forwards the transaction but the answer is lost. */
    lose: boolean;
    down: boolean;
    sent: Sent[];
    /** Every method asked of the node, in order. */
    asked: string[];
  };
  /** What bufferd's `/status` answers; null when it is away. */
  service: { body: unknown } | null;
  /** A transaction the relayer pays for, signed by `owner`, as the body the site posts. Each call is a new transaction. */
  body(owner: KeyPairSigner, instructions: Instruction[]): Promise<string>;
  open(owner: KeyPairSigner, amount?: bigint): Promise<string>;
  deposit(owner: KeyPairSigner, amount?: bigint): Promise<string>;
  close(owner: KeyPairSigner): Promise<string>;
  fetch(path: string, init?: RequestInit, env?: WorkerEnv): Promise<Response>;
  relay(body: string, headers?: Record<string, string>): Promise<Response>;
  grant(owner: string, env?: WorkerEnv): Promise<Response>;
  rows(): { owner: string; kind: string; day: string; signature: string | null; sent: number }[];
  /** Holds every send at the node until the returned function is called. */
  hold(): () => void;
  /** Resolves once `count` sends have reached the node. */
  sending(count: number): Promise<void>;
  grants(): { owner: string; day: string; signature: string | null }[];
  done(): void;
}

/** A token account's bytes: the amount sits after the mint and the owner. */
const tokenAccount = (amount: bigint) => {
  const data = new Uint8Array(165);
  new DataView(data.buffer).setBigUint64(64, amount, true);
  return Buffer.from(data).toString("base64");
};

export async function harness(vars: Partial<WorkerEnv> = {}): Promise<Harness> {
  vi.useFakeTimers({ toFake: ["Date"], now: NOON });
  const memory = memoryDb();
  if (!memory) throw new Error("no SQLite in this runtime");
  const { raw } = memory;
  // Every statement waits its turn, as D1's do: requests made together run
  // interleaved, so a limit that counted first and inserted later would fail.
  const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
  const db: D1 = {
    prepare: (sql) => ({
      bind: (...values) => {
        const bound = memory.db.prepare(sql).bind(...values);
        return {
          first: async <T>() => (await turn(), bound.first<T>()),
          all: async <T>() => (await turn(), bound.all<T>()),
          run: async () => (await turn(), bound.run()),
        };
      },
    }),
  };
  const [relayerSecret, faucetSecret] = [await secretKey(), await secretKey()];
  const relayer = (await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(relayerSecret)))).address;
  const faucet = (await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(faucetSecret)))).address;
  const program = await BufferProgram.at(PROGRAM, MINT, VALIDATOR);

  const chain: Harness["chain"] = { genesis: DEVNET, receipts: new Set(), tokens: new Map([[await ataPda(faucet, MINT), 100_000n * USDC]]), refuse: 0, refusal: null, gate: null, lose: false, down: false, sent: [], asked: [] };
  const h = { service: { body: {} } as Harness["service"] };
  vi.stubGlobal("fetch", async (url: string, options: RequestInit = {}) => {
    if (url === status) {
      if (!h.service) throw new TypeError("connection refused");
      return Response.json(h.service.body);
    }
    if (url !== l1) throw new Error("unexpected request to " + url);
    // No login and no key ever goes to the chain's RPC.
    if (new Headers(options.headers).get("authorization")) throw new Error("a token was sent to the RPC");
    if (chain.down) throw new TypeError("connection refused");
    const { method, params } = JSON.parse(String(options.body));
    chain.asked.push(method);
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: 1, result });
    if (method === "getGenesisHash") return reply(chain.genesis);
    if (method === "getLatestBlockhash") return reply({ context: { slot: 1 }, value: { blockhash: "4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi", lastValidBlockHeight: 150 } });
    if (method === "getAccountInfo") return reply({ context: { slot: 1 }, value: chain.receipts.has(params[0]) ? { lamports: 1, owner: PROGRAM, data: ["", "base64"], executable: false } : null });
    if (method === "getMultipleAccounts") {
      return reply({ context: { slot: 1 }, value: (params[0] as string[]).map((key) => (chain.tokens.has(key) ? { lamports: 1, owner: TOKEN_PROGRAM_ID, data: [tokenAccount(chain.tokens.get(key)!), "base64"] } : null)) });
    }
    if (method !== "sendTransaction") throw new Error("unexpected RPC method " + method);
    // Preflight on, at the commitment the browser took its blockhash at.
    if (JSON.stringify(params[1]) !== JSON.stringify({ encoding: "base64", skipPreflight: false, preflightCommitment: "confirmed" })) throw new Error("unexpected send options");
    if (chain.gate) await chain.gate;
    if (chain.refuse > 0) {
      chain.refuse--;
      return Response.json({ jsonrpc: "2.0", id: 1, error: chain.refusal ?? { code: -32002, message: "Transaction simulation failed: Error processing Instruction 0: custom program error: 0x7009", data: { err: { InstructionError: [0, { Custom: 0x7009 }] } } } });
    }
    const wire = Buffer.from(params[0], "base64");
    const request = await decodeRelayRequest(wire);
    // Fully signed, or the node would not take it.
    if (request.signed.length !== request.signers.length) throw new Error("an unsigned transaction was sent");
    const signature = getSignatureFromTransaction(getTransactionDecoder().decode(wire));
    chain.sent.push({ signature, feePayer: request.feePayer, signers: request.signers, instructions: request.instructions });
    for (const ix of request.instructions) {
      const accounts = (ix.accounts ?? []).map((meta) => meta.address);
      if (ix.programAddress === PROGRAM && ix.data?.[0] === OPCODE.OPEN_ACCOUNT) chain.receipts.add(accounts[3]);
      if (ix.programAddress === PROGRAM && ix.data?.[0] === OPCODE.CLOSE_ACCOUNT) chain.receipts.delete(accounts[2]);
      if (ix.programAddress === TOKEN_PROGRAM_ID && ix.data?.[0] === 3) {
        const amount = new DataView(Uint8Array.from(ix.data).buffer).getBigUint64(1, true);
        chain.tokens.set(accounts[0], (chain.tokens.get(accounts[0]) ?? 0n) - amount);
        chain.tokens.set(accounts[1], (chain.tokens.get(accounts[1]) ?? 0n) + amount);
      }
    }
    if (chain.lose) throw new TypeError("connection reset");
    return reply(signature);
  });

  const env = {
    ASSETS: { fetch: async (request: Request) => new Response(new URL(request.url).pathname) },
    DB: db,
    NEXT_PUBLIC_CLUSTER: "devnet",
    NEXT_PUBLIC_BUFFER_PROGRAM_ID: PROGRAM,
    NEXT_PUBLIC_BUFFER_MINT: MINT,
    NEXT_PUBLIC_MAGICBLOCK_VALIDATOR: VALIDATOR,
    NEXT_PUBLIC_L1_RPC_URL: "https://rpc.magicblock.app/devnet",
    NEXT_PUBLIC_ER_RPC_URL: "https://devnet-as.magicblock.app",
    NEXT_PUBLIC_ENABLE_FAUCET: "1",
    BUFFERD_STATUS_URL: status,
    L1_RPC_URL: l1,
    RELAYER_KEYPAIR_JSON: relayerSecret,
    FAUCET_KEYPAIR_JSON: faucetSecret,
    ...vars,
  } as WorkerEnv;

  let made = 0;
  const body = async (owner: KeyPairSigner, instructions: Instruction[]) => {
    // A blockhash of its own makes each call another transaction.
    const recent = blockhash(getAddressDecoder().decode(new Uint8Array(32).fill(++made)));
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayer(relayer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: recent, lastValidBlockHeight: 1n }, m),
      (m) => appendTransactionMessageInstructions(instructions, m),
    );
    const signed = await partiallySignTransaction([owner.keyPair], compileTransaction(message));
    return JSON.stringify({ transaction: Buffer.from(getTransactionEncoder().encode(signed)).toString("base64") });
  };
  const fetch = (path: string, init: RequestInit = {}, use: WorkerEnv = env) => worker.fetch(new Request(site + path, init), use);
  const post = (path: string, text: string, headers: Record<string, string> = {}, use: WorkerEnv = env) =>
    fetch(path, { method: "POST", headers: { "content-type": "application/json", origin: site, ...headers }, body: text }, use);
  return Object.assign(h, {
    env, raw, program, relayer, faucet, chain, body, fetch,
    open: async (owner: KeyPairSigner, amount = 20n * USDC) => body(owner, [await program.openAccount({ payer: relayer, owner: owner.address }), await program.deposit({ owner: owner.address, amount })]),
    deposit: async (owner: KeyPairSigner, amount = 50n * USDC) => body(owner, [await program.deposit({ owner: owner.address, amount })]),
    close: async (owner: KeyPairSigner) => body(owner, [await program.closeAccount({ owner: owner.address, rentRecipient: relayer })]),
    relay: (text: string, headers: Record<string, string> = {}) => post("/api/relay", text, headers),
    grant: (owner: string, use: WorkerEnv = env) => post("/api/faucet", JSON.stringify({ owner }), {}, use),
    rows: () => raw.prepare("SELECT owner, kind, day, signature, sent FROM relays ORDER BY created_at, rowid").all() as ReturnType<Harness["rows"]>,
    hold: () => {
      let release = () => {};
      chain.gate = new Promise<void>((resolve) => (release = resolve));
      return () => {
        chain.gate = null;
        release();
      };
    },
    sending: async (count: number) => {
      while (chain.asked.filter((method) => method === "sendTransaction").length < count) await turn();
    },
    grants: () => raw.prepare("SELECT owner, day, signature FROM grants ORDER BY created_at, owner").all() as ReturnType<Harness["grants"]>,
    done: () => {
      vi.unstubAllGlobals();
      vi.useRealTimers();
      if (raw.isOpen) raw.close();
    },
  });
}

export const error = async (response: Response) => ((await response.json()) as { error: string }).error;
