/**
 * The Worker `longtail-buffer`: the site's captured pages and its server
 * routes.
 *
 * | Route | |
 * | --- | --- |
 * | `GET /`, `/buy/SOL`, `/buy/BTC`, `/how`, `/status`, `/earn`, `/positions` | a captured page, or its navigation payload |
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
const pages = new Set(["/", "/buy/SOL", "/buy/BTC", "/how", "/status", "/earn", "/positions"]);
// The browser reads Solana and the rollup itself; everything else is same-origin.
const policy =
  "default-src 'self'; base-uri 'none'; form-action 'self'; connect-src 'self' https://rpc.magicblock.app https://devnet-as.magicblock.app; frame-src 'none'; frame-ancestors 'none'; img-src 'self' data: blob:; font-src 'self' data:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; object-src 'none'";

const READ = ["GET", "HEAD"];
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
    const page = pages.has(path);
    // A complete RSC payload cannot satisfy a Next.js segment prefetch.
    if (page && request.headers.has("next-router-segment-prefetch")) return new Response(null, { status: 204 });
    const rsc = page && (request.headers.get("RSC") === "1" || url.searchParams.has("_rsc"));
    if (page) {
      url.pathname = (path === "/" ? "/index" : path) + (rsc ? ".rsc" : ".html");
    } else if (path === "/OFL.txt") {
      url.pathname = path;
    } else if (/^\/_next\/static\/[\w.\/\[\]-]+\.(js|css|woff2)$/.test(path) && !path.includes("..")) {
      // Match the asset binding’s canonical URL for Expo and Next.js chunk names.
      url.pathname = path.split("/").map(encodeURIComponent).join("/");
    } else {
      return new Response(null, { status: path === "/favicon.ico" ? 204 : 404 });
    }
    url.search = "";
    const asset = await env.ASSETS.fetch(new Request(url, request));
    if (!asset.ok && asset.status !== 304) return asset;
    const headers = new Headers(asset.headers);
    headers.set("Content-Security-Policy", policy);
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("Referrer-Policy", "no-referrer");
    if (page) {
      headers.set("Content-Type", (rsc ? "text/x-component" : "text/html") + "; charset=utf-8");
      headers.set("Cache-Control", "no-store, no-transform");
      headers.append("Vary", "RSC, Next-Router-State-Tree, Next-Router-Prefetch, Next-Router-Segment-Prefetch");
    } else {
      headers.set("Cache-Control", "public, max-age=31536000, immutable");
    }
    return new Response(asset.body, { status: asset.status, headers });
  },
};
