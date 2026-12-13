// Copied into a disposable loopback-only Next build by build.sh.
export async function identityFetch(input: string, init?: RequestInit) {
  const base = "https://auth.privy.io/api/v1/";
  const app = "local-buffer-signed-test";
  if (input === base + "apps/" + app + "/jwks.json") {
    return Response.json({ keys: [JSON.parse(process.env.TEST_JWK!)] });
  }
  const headers = new Headers(init?.headers);
  if (input === base + "users/" + encodeURIComponent("did:privy:buffer-e2e") &&
      headers.get("authorization") === "Basic " + btoa(app + ":" + process.env.PRIVY_APP_SECRET) &&
      headers.get("privy-app-id") === app) {
    return Response.json({ linked_accounts: [{
      type: "wallet", wallet_client_type: "privy", chain_type: "solana", address: process.env.TEST_OWNER,
    }] });
  }
  return new Response(null, { status: 403 });
}
