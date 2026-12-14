import { afterEach, expect, it, vi } from "vitest";
import { history } from "../deploy/cloudflare/market.ts";

const now = 1_800_000_000_000;
const hour = 3_600_000;
const series = (r = .01): [number, number][] => Array.from({ length: 721 }, (_, i) =>
  [now - (720 - i) * hour, 100 * Math.exp(i % 2 ? r : 0)]);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
});

it("annualizes constant log returns like pricing::vol and returns only daily points", () => {
  const prices = series();
  const chart = history(prices, now)!;
  expect(chart.volBps).toBe(Math.round(100 * Math.sqrt(8760)));
  expect(chart.points).toEqual(prices.filter((_, i) => i % 24 === 0));
  expect(chart.through).toBe(now);
  const quiet = series(.002);
  const loud = series(.02);
  expect(history([...quiet.slice(0,553),...loud.slice(553)],now)!.volBps).toBe(Math.round(200 * Math.sqrt(8760)));
  expect(history([...quiet.slice(0,697),...loud.slice(697)],now)!.volBps).toBe(Math.round(160 * Math.sqrt(8760)));
});

it("rejects stale, incomplete, out-of-order, gapped and invalid market charts", () => {
  const prices = series();
  const invalid = series();
  invalid[5][1] = 0;
  for (const input of [series(0), prices.slice(30), series().reverse(),
    prices.filter((_, i) => i !== 100 && i !== 101), invalid]) {
    expect(history(input, now)).toBeNull();
  }
  expect(history(prices,now + 3*hour)).toBeNull();
  expect(history(prices,now - hour)).toBeNull();
});

it("keeps credentials at the fixed origin, merges requests and excludes stale or unavailable assets", async () => {
  const { quotes, chart } = await import("../deploy/cloudflare/market.ts");
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const api = vi.fn(async (url: string, init: RequestInit) => {
    if (url.includes("bitcoin/")) return new Response(null, {status: 503});
    if (url.includes("simple/price")) return Response.json({
      solana: {usd: 149.5830177, last_updated_at: now / 1000},
      bitcoin: {usd: 100_000, last_updated_at: now / 1000},
      secret: new Headers(init.headers).get("x-cg-pro-api-key"),
    });
    return Response.json({ prices: series() });
  });
  vi.stubGlobal("fetch",api);
  expect((await quotes()).status).toBe(503);
  expect(await chart("SOL")).toBeNull();
  expect(api).not.toHaveBeenCalled();
  const responses = await Promise.all([quotes("test-secret"),quotes("test-secret")]);
  const cached = await quotes("test-secret");
  // One spot request and one history per asset. Tesla is no longer asked for.
  expect(api).toHaveBeenCalledTimes(3);
  for (const [url, init] of api.mock.calls) {
    expect(url).toMatch(/^https:\/\/pro-api\.coingecko\.com\/api\/v3\//);
    expect(url).not.toContain("test-secret");
    expect(url).not.toContain("tesla");
    expect(new Headers(init.headers).get("x-cg-pro-api-key")).toBe("test-secret");
    expect(init.redirect).toBe("manual");
  }
  for (const response of [...responses,cached]) {
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const body = await response.json();
    expect(Object.keys(body.market)).toEqual(["SOL"]);
    expect(body.market.SOL.price).toBe(149_583_018);
    expect(body.attribution).toContain("CoinGecko");
    expect(JSON.stringify(body)).not.toContain("test-secret");
  }
  // The chart comes out of what the quotes already hold: no request of its own.
  const sol = await chart("sol", "test-secret");
  expect(sol).toEqual({ asset: "SOL", points: series().filter((_, i) => i % 24 === 0), volBps: Math.round(100 * Math.sqrt(8760)), attribution: "Data by CoinGecko API (https://www.coingecko.com/en/api)" });
  expect(await chart("BTC", "test-secret")).toBeNull();
  expect(await chart("TSLA", "test-secret")).toBeUndefined();
  expect(api).toHaveBeenCalledTimes(3);
  clock.mockReturnValue(now + 181_000);
  expect((await quotes("test-secret")).status).toBe(503);
  // New spot and retry of the failed BTC history only: the valid SOL history is still cached.
  expect(api).toHaveBeenCalledTimes(5);
});

it("answers the chart route from the cache, and only for listed assets", async () => {
  const { chartGet } = await import("./reads.ts");
  vi.spyOn(Date, "now").mockReturnValue(now);
  const api = vi.fn(async () => Response.json({ prices: series() }));
  vi.stubGlobal("fetch", api);
  const first = await chartGet("SOL", { COINGECKO_API_KEY: "test-secret" });
  expect(first.status).toBe(200);
  expect(first.headers.get("cache-control")).toBe("public, max-age=60, s-maxage=60");
  const body = await first.json();
  expect(body).toMatchObject({ asset: "SOL", volBps: Math.round(100 * Math.sqrt(8760)), attribution: "Data by CoinGecko API (https://www.coingecko.com/en/api)" });
  expect(body.points).toHaveLength(31);
  for (let i = 0; i < 5; i++) expect((await chartGet("SOL", { COINGECKO_API_KEY: "test-secret" })).status).toBe(200);
  expect(api).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(body)).not.toContain("test-secret");
  const unknown = await chartGet("TSLA", { COINGECKO_API_KEY: "test-secret" });
  expect([unknown.status, await unknown.json()]).toEqual([404, { error: "Unknown asset." }]);
  // Without a key this deployment cannot ask (503); with one, a provider that fails is the one that did not answer (502).
  const none = await chartGet("BTC", {});
  expect([none.status, await none.json()]).toEqual([503, { error: "Charts are not configured.", points: [] }]);
  expect(api).toHaveBeenCalledTimes(1);
  api.mockImplementation(async () => new Response(null, { status: 500 }));
  const away = await chartGet("BTC", { COINGECKO_API_KEY: "test-secret" });
  expect([away.status, await away.json()]).toEqual([502, { error: "No chart right now.", points: [] }]);
  expect(api).toHaveBeenCalledTimes(2);
});
