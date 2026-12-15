/**
 * The Worker `longtail-buffer`: the site's captured pages and its server
 * routes.
 *
 * | Route | |
 * | --- | --- |
 * | `GET /`, `/buy/SOL`, `/buy/BTC`, `/how`, `/status`, `/earn`, `/positions`, `/docs` | a captured page, or its navigation payload |
 * | `GET /buy/sol`, `/buy/btc` in any case, and `/buy` | a redirect to the page as it is spelled, or to the list |
 * | `GET /icon.svg`, `/favicon.ico` | the site's icon |
 * | any other path | a 404 page with links back |
 * | `GET /api/market` | spot prices and thirty days of history from CoinGecko |
 * | `GET /api/chart/{SOL,BTC}` | one asset's history, from the same cache |
 * | `GET /api/config` | the cluster, program, mint and addresses this deployment uses |
 * | `GET /api/service` | what bufferd reports of itself |
 * | `GET /api/relay` | the relayer's address and what is left of the day |
 * | `POST /api/relay` | a wallet's signed open, deposit or close; the relayer co-signs and sends it |
 * | `POST /api/faucet` | 1,000 test USDC to a wallet |
 *
 * Without the D1 database or the relayer's or the faucet's key, the relay
 * and the faucet answer 503 and everything else works.
 */
import { quotes } from "../deploy/cloudflare/market.ts";
import { fail, type Env } from "./env.ts";
import { faucetPost } from "./faucet.ts";
import { chartGet, configGet, serviceGet } from "./reads.ts";
import { relayGet, relayPost } from "./relayer.ts";

export interface WorkerEnv extends Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
}

// Buffer's captured Next.js pages include separate payloads for client navigation.
const pages = new Set(["/", "/buy/SOL", "/buy/BTC", "/how", "/status", "/earn", "/positions", "/docs"]);
// The browser reads Solana and the rollup itself; everything else is same-origin.
const policy =
  "default-src 'self'; base-uri 'none'; form-action 'self'; connect-src 'self' https://rpc.magicblock.app https://devnet-as.magicblock.app; frame-src 'none'; frame-ancestors 'none'; img-src 'self' data: blob:; font-src 'self' data:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; object-src 'none'";

const READ = ["GET", "HEAD"];

/**
 * What an address that names no page answers: a 404 a person can read,
 * with the way back. Self-contained: it asks for no script and no style
 * sheet. The devnet notice is the one every page carries.
 */
export const NOT_FOUND_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Page not found · Buffer</title>
<link rel="icon" href="/icon.svg" type="image/svg+xml">
<style>
body { margin:0; min-height:100vh; display:grid; place-items:center; background:#f4f9f7; color:#092d2e; font:16px/1.6 system-ui,sans-serif }
main { max-width:28rem; padding:2rem 1.5rem }
h1 { font-size:1.6rem; margin:0 0 .5rem }
a { color:#006e60; font-weight:650 }
ul { padding-left:1.1rem }
small { color:#496665 }
</style>
</head>
<body>
<main>
<h1>This page does not exist</h1>
<p>Buffer has no page at this address. It may be an old link, or a mistyped one.</p>
<ul>
<li><a href="/">Go to the Buffer home page</a></li>
<li><a href="/buy/SOL">Buy SOL</a> or <a href="/buy/BTC">buy bitcoin</a></li>
<li><a href="/how">How it works</a></li>
</ul>
<p><small>Solana devnet · test tokens with no value</small></p>
</main>
</body>
</html>
`;

function notFound(request: Request): Response {
  return new Response(request.method === "HEAD" ? null : NOT_FOUND_PAGE, {
    status: 404,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    },
  });
}
const refuseMethod = (allow: string) => new Response(null, { status: 405, headers: { Allow: allow } });

async function api(request: Request, env: WorkerEnv, path: string): Promise<Response> {
  const reading = READ.includes(request.method);
  if (path === "/api/relay") {
    if (request.method === "POST") return relayPost(request, env);
    return reading ? relayGet(env) : refuseMethod("GET, HEAD, POST");
  }
  if (path === "/api/faucet") return request.method === "POST" ? faucetPost(request, env) : refuseMethod("POST");
  const asset = /^\/api\/chart\/([A-Za-z]{1,8})$/.exec(path)?.[1];
  const read = path === "/api/market" ? () => quotes(env.COINGECKO_API_KEY) : path === "/api/config" ? () => configGet(env) : path === "/api/service" ? () => serviceGet(env) : asset ? () => chartGet(asset, env) : null;
  if (!reading) return refuseMethod("GET, HEAD");
  return read ? read() : fail(404, "Unknown resource.");
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const url = new URL(request.url);
    let path: string;
    try {
      path = decodeURIComponent(url.pathname).replace(/\/$/, "") || "/";
    } catch {
      return new Response(null, { status: 400 });
    }
    if (path === "/api" || path.startsWith("/api/")) {
      try {
        return await api(request, env, path);
      } catch {
        return fail(503, "The request could not be completed. Try again shortly.");
      }
    }
    if (!READ.includes(request.method)) return refuseMethod("GET, HEAD");
    // An asset typed in another case, and the list's old address: sent to the page as it is spelled.
    const typed = /^\/buy(?:\/([A-Za-z]{1,8}))?$/.exec(path);
    const spelled = typed ? (typed[1] ? `/buy/${typed[1].toUpperCase()}` : "/") : path;
    if (spelled !== path && pages.has(spelled)) return new Response(null, { status: 308, headers: { Location: spelled, "Cache-Control": "no-store" } });
    const page = pages.has(path);
    const icon = path === "/icon.svg" || path === "/favicon.ico";
    // A complete RSC payload cannot satisfy a Next.js segment prefetch.
    if (page && request.headers.has("next-router-segment-prefetch")) return new Response(null, { status: 204 });
    const rsc = page && (request.headers.get("RSC") === "1" || url.searchParams.has("_rsc"));
    if (page) {
      url.pathname = (path === "/" ? "/index" : path) + (rsc ? ".rsc" : ".html");
    } else if (path === "/OFL.txt") {
      url.pathname = path;
    } else if (icon) {
      url.pathname = "/icon.svg";
    } else if (/^\/_next\/static\/[\w.\/\[\]-]+\.(js|css|woff2)$/.test(path) && !path.includes("..")) {
      // Match the asset binding’s canonical URL for Expo and Next.js chunk names.
      url.pathname = path.split("/").map(encodeURIComponent).join("/");
    } else {
      return notFound(request);
    }
    url.search = "";
    const asset = await env.ASSETS.fetch(new Request(url, request));
    // A path that passes the patterns above and names no file is not found like any other.
    if (asset.status === 404) return notFound(request);
    if (!asset.ok && asset.status !== 304) return asset;
    const headers = new Headers(asset.headers);
    headers.set("Content-Security-Policy", policy);
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("Referrer-Policy", "no-referrer");
    if (page) {
      headers.set("Content-Type", (rsc ? "text/x-component" : "text/html") + "; charset=utf-8");
      headers.set("Cache-Control", "no-store, no-transform");
      headers.append("Vary", "RSC, Next-Router-State-Tree, Next-Router-Prefetch, Next-Router-Segment-Prefetch");
    } else if (icon) {
      headers.set("Content-Type", "image/svg+xml");
      headers.set("Cache-Control", "public, max-age=86400");
    } else {
      headers.set("Cache-Control", "public, max-age=31536000, immutable");
    }
    return new Response(asset.body, { status: asset.status, headers });
  },
};
