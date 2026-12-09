/**
 * Devnet only: mints 1,000 test USDC to a wallet that holds less than
 * that, so the flow can be tried without funds. The faucet key is the test
 * mint's authority. Off unless `FAUCET_KEYPAIR_JSON` is set and the cluster
 * is not mainnet.
 *
 * Not run against a cluster: there were no keys.
 */
import {
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  partiallySignTransaction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
} from "@solana/kit";
import { ATA_PROGRAM_ID, Data, SYSTEM_PROGRAM_ID, TOKEN_PROGRAM_ID, ataPda, fetchAccounts, instruction, r, rs, w, ws } from "rollup-kit-web";

import { json, l1, need, signerFrom } from "@/worker/env.ts";

const GRANT = 1_000_000_000n;

export async function POST(request: Request) {
  if (process.env.NEXT_PUBLIC_CLUSTER === "mainnet" || !process.env.FAUCET_KEYPAIR_JSON) return json({ error: "There is no faucet on this cluster." }, 404);
  try {
    const body = (await request.json().catch(() => null)) as { owner?: unknown } | null;
    if (typeof body?.owner !== "string") return json({ error: "Name a wallet." }, 400);
    const owner = address(body.owner);
    const mint = address(need("NEXT_PUBLIC_BUFFER_MINT"));
    const faucet = await signerFrom("FAUCET_KEYPAIR_JSON");
    const rpc = l1();
    const token = await ataPda(owner, mint);
    const [held] = await fetchAccounts(rpc, [token]);
    const balance = held && held.data.length >= 72 ? new DataView(held.data.buffer, held.data.byteOffset).getBigUint64(64, true) : 0n;
    if (balance >= GRANT) return json({ error: "This wallet already holds test USDC." }, 429);

    const instructions = [
      // Associated token program, `CreateIdempotent`.
      instruction(ATA_PROGRAM_ID, new Data(1), [ws(faucet.address), w(token), r(owner), r(mint), r(SYSTEM_PROGRAM_ID), r(TOKEN_PROGRAM_ID)]),
      // Token program, `MintTo`.
      instruction(TOKEN_PROGRAM_ID, new Data(7).u64(GRANT), [w(mint), w(token), rs(faucet.address)]),
    ];
    const { value: blockhash } = await rpc.getLatestBlockhash().send();
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayer(faucet.address, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
      (m) => appendTransactionMessageInstructions(instructions, m),
    );
    const signed = await partiallySignTransaction([faucet.keyPair], compileTransaction(message));
    const signature = await rpc.sendTransaction(getBase64EncodedWireTransaction(signed), { encoding: "base64" }).send();
    return json({ signature, amount: GRANT.toString() });
  } catch (error) {
    console.error("faucet failed", error instanceof Error ? error.name : "error");
    return json({ error: "The faucet could not send. Try again." }, 502);
  }
}
