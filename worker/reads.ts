/**
 * The read-only routes: what this deployment is (`/api/config`), what the
 * service reports (`/api/service`) and an asset's recent prices
 * (`/api/chart/{SOL,BTC}`). Nothing here holds or needs a key of its own.
 */
import { chart } from "../deploy/cloudflare/market.ts";
import { fail, json, signer, type Env } from "./env.ts";

/** `GET /api/config`: public values only. `relayer` and `faucet` are addresses, null where there is no key. */
export async function configGet(env: Env): Promise<Response> {
  const [relayer, faucet] = await Promise.all([signer(env.RELAYER_KEYPAIR_JSON), signer(env.FAUCET_KEYPAIR_JSON)]);
  return json({
    cluster: env.NEXT_PUBLIC_CLUSTER || null,
    programId: env.NEXT_PUBLIC_BUFFER_PROGRAM_ID || null,
    mint: env.NEXT_PUBLIC_BUFFER_MINT || null,
    validator: env.NEXT_PUBLIC_MAGICBLOCK_VALIDATOR || null,
    // The addresses the browser reads from, never the server's own `L1_RPC_URL`.
    l1Rpc: env.NEXT_PUBLIC_L1_RPC_URL || null,
    erRpc: env.NEXT_PUBLIC_ER_RPC_URL || null,
    relayer: relayer?.address ?? null,
    faucet: env.NEXT_PUBLIC_ENABLE_FAUCET === "1" ? (faucet?.address ?? null) : null,
  });
}

/** What `/api/service` passes on from bufferd's `/status`. Its log, its provider budget and its hedge stay on the server. */
const SERVICE_FIELDS = ["market", "quotes", "feePayer", "reporters", "checkpoint", "edgeBps", "attribution"] as const;

/** `GET /api/service`: the service's own report of itself, read on the visitor's behalf. 503 when no address is configured, 502 when the service did not answer. */
export async function serviceGet(env: Env): Promise<Response> {
  if (!env.BUFFERD_STATUS_URL) return fail(503, "The service's status is not configured.");
  const status = await fetch(env.BUFFERD_STATUS_URL, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(5_000) })
    .then((response) => (response.ok ? (response.json() as Promise<Record<string, unknown> | null>) : null))
    .catch(() => null);
  if (!status || typeof status !== "object" || Array.isArray(status)) return fail(502, "The service did not answer. Try again shortly.");
  return json(Object.fromEntries(SERVICE_FIELDS.filter((name) => name in status).map((name) => [name, status[name]])));
}

/** `GET /api/chart/{asset}`: daily points of the last thirty days and the volatility estimated from them. */
export async function chartGet(symbol: string, env: Env): Promise<Response> {
  const data = await chart(symbol, env.COINGECKO_API_KEY);
  if (data === undefined) return fail(404, "Unknown asset.");
  // 503: this deployment has no key to ask with. 502: the provider did not give a usable month.
  if (!data) return env.COINGECKO_API_KEY ? json({ error: "No chart right now.", points: [] }, 502) : json({ error: "Charts are not configured.", points: [] }, 503);
  return json(data, 200, { "Cache-Control": "public, max-age=60, s-maxage=60" });
}
