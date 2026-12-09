/**
 * The relayer: pays the fee and the rent of a new user's first
 * transactions, so an email login with an empty wallet can open an account
 * and deposit with one signature.
 *
 * `GET` returns the relayer's address (the fee payer the browser builds
 * with). `POST { transaction }` with a Privy access token co-signs and
 * sends a transaction that `worker/relay.ts` accepts.
 *
 * Not run against Privy or a cluster: there were no keys.
 */
import { address, getBase64EncodedWireTransaction, getTransactionDecoder, partiallySignTransaction } from "@solana/kit";

import { fromBase64, json, l1, need, program, signerFrom } from "@/worker/env.ts";
import { embeddedSolanaWallet, verifyAccessToken, type Jwk } from "@/worker/privy.ts";
import { checkRelayTransaction } from "@/worker/relay.ts";

export async function GET() {
  try {
    return json({ relayer: (await signerFrom("RELAYER_KEYPAIR_JSON")).address });
  } catch {
    return json({ error: "The relayer is not configured." }, 503);
  }
}

/** The caller's embedded Solana wallet, or `null` when the token is not a live one of this app. */
async function callerWallet(request: Request): Promise<string | null> {
  const token = /^Bearer (.+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!token) return null;
  const appId = need("PRIVY_APP_ID");
  const keys = (await (await fetch(`https://auth.privy.io/api/v1/apps/${appId}/jwks.json`)).json()) as { keys?: Jwk[] };
  const did = await verifyAccessToken(token, keys.keys ?? [], appId, Math.floor(Date.now() / 1000));
  if (!did) return null;
  const user = await fetch(`https://auth.privy.io/api/v1/users/${encodeURIComponent(did)}`, {
    headers: { authorization: `Basic ${btoa(`${appId}:${need("PRIVY_APP_SECRET")}`)}`, "privy-app-id": appId },
  });
  return user.ok ? embeddedSolanaWallet(await user.json()) : null;
}

export async function POST(request: Request) {
  try {
    const owner = await callerWallet(request);
    if (!owner) return json({ error: "Sign in again to continue." }, 401);
    const body = (await request.json().catch(() => null)) as { transaction?: unknown } | null;
    if (typeof body?.transaction !== "string" || body.transaction.length > 4_000) return json({ error: "Send one transaction." }, 400);
    const wire = fromBase64(body.transaction);

    const relayer = await signerFrom("RELAYER_KEYPAIR_JSON");
    const checked = await checkRelayTransaction(wire, await program(), relayer.address, address(owner));
    if (!checked.ok) return json({ error: checked.reason }, 403);

    // One open per user needs no ledger here: the wallet is the caller's own
    // (Privy says so), and the program refuses to open its account twice.
    const signed = await partiallySignTransaction([relayer.keyPair], getTransactionDecoder().decode(wire));
    const signature = await l1()
      .sendTransaction(getBase64EncodedWireTransaction(signed), { encoding: "base64", skipPreflight: false, preflightCommitment: "confirmed" })
      .send();
    return json({ signature, kind: checked.kind });
  } catch (error) {
    // Never the secret, never the RPC address: only that it failed.
    console.error("relay failed", error instanceof Error ? error.name : "error");
    return json({ error: "The relayer could not send the transaction. Try again." }, 502);
  }
}
