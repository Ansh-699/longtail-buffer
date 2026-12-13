import { quotes } from "./market.ts";

// Buffer's captured Next.js pages include separate payloads for client navigation.
const pages = new Set(["/", "/buy/SOL", "/buy/BTC", "/buy/TSLA", "/how", "/status", "/earn", "/positions"]);
const policy = "default-src 'self'; base-uri 'none'; form-action 'self'; connect-src 'self'; frame-src 'none'; frame-ancestors 'none'; img-src 'self' data: blob:; font-src 'self' data:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; object-src 'none'";

export default {
  async fetch(request, env) {
    if (!["GET", "HEAD"].includes(request.method)) {
      return new Response(null, {status: 405, headers: {Allow: "GET, HEAD"}});
    }
    const url = new URL(request.url);
    let path;
    try {
      path = decodeURIComponent(url.pathname).replace(/\/$/, "") || "/";
    } catch {
      return new Response(null, {status: 400});
    }
    if (path === "/api/market") return quotes(env.COINGECKO_API_KEY);
    const page = pages.has(path);
    // A complete RSC payload cannot satisfy a Next.js segment prefetch.
    if (page && request.headers.has("next-router-segment-prefetch")) return new Response(null, {status: 204});
    const rsc = page && (request.headers.get("RSC") === "1" || url.searchParams.has("_rsc"));
    if (page) {
      url.pathname = (path === "/" ? "/index" : path) + (rsc ? ".rsc" : ".html");
    } else if (path === "/OFL.txt") {
      url.pathname = path;
    } else if (/^\/_next\/static\/[\w.\/\[\]-]+\.(js|css|woff2)$/.test(path) && !path.includes("..")) {
      // Match the asset binding’s canonical URL for Expo and Next.js chunk names.
      url.pathname = path.split("/").map(encodeURIComponent).join("/");
    } else {
      return new Response(null, {status: path === "/favicon.ico" ? 204 : 404});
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
  }
};
