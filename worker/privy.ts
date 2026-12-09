/**
 * Who is calling: verifies a Privy access token (an ES256 JWT) against the
 * app's published keys with WebCrypto, so the Worker needs no SDK.
 *
 * Not run against Privy: written from the documented token format (issuer
 * `privy.io`, audience the app id, subject the user's DID).
 */
export interface Jwk extends JsonWebKey {
  kid?: string;
}

const decode = (part: string): Uint8Array => {
  const text = atob(part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "="));
  return Uint8Array.from(text, (c) => c.charCodeAt(0));
};
const json = (part: string): Record<string, unknown> => JSON.parse(new TextDecoder().decode(decode(part)));

/** The user's DID if `token` is a live access token of app `appId` signed by one of `keys`; otherwise `null`. */
export async function verifyAccessToken(token: string, keys: readonly Jwk[], appId: string, nowSeconds: number): Promise<string | null> {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const header = json(parts[0]);
    const claims = json(parts[1]);
    if (header.alg !== "ES256") return null;
    const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (claims.iss !== "privy.io" || !audience.includes(appId)) return null;
    if (typeof claims.exp !== "number" || claims.exp <= nowSeconds) return null;
    if (typeof claims.sub !== "string" || claims.sub.length === 0) return null;
    const candidates = keys.filter((key) => !header.kid || !key.kid || key.kid === header.kid);
    const signed = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
    for (const jwk of candidates) {
      const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
      if (await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, decode(parts[2]), signed)) return claims.sub;
    }
    return null;
  } catch {
    return null;
  }
}

/** The address of the user's Privy embedded Solana wallet, from the user object of Privy's REST API. */
export function embeddedSolanaWallet(user: unknown): string | null {
  const linked = (user as { linked_accounts?: unknown[] } | null)?.linked_accounts;
  if (!Array.isArray(linked)) return null;
  for (const entry of linked as Record<string, unknown>[]) {
    if (entry?.type === "wallet" && entry.chain_type === "solana" && entry.wallet_client_type === "privy" && typeof entry.address === "string") return entry.address;
  }
  return null;
}
