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
  const { quotes } = await import("../deploy/cloudflare/market.ts");
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const api = vi.fn(async (url: string, init: RequestInit) => {
    if (url.includes("tesla-xstock/")) return new Response(null, {status: 503});
    if (url.includes("simple/price")) return Response.json({
      solana: {usd: 149.5830177, last_updated_at: now / 1000},
      bitcoin: {usd: 100_000, last_updated_at: now / 1000 - 181},
      "tesla-xstock": {usd: 400, last_updated_at: now / 1000},
      secret: new Headers(init.headers).get("x-cg-pro-api-key"),
    });
    return Response.json({ prices: series() });
  });
  vi.stubGlobal("fetch",api);
  expect((await quotes()).status).toBe(503);
  expect(api).not.toHaveBeenCalled();
  const responses = await Promise.all([quotes("test-secret"),quotes("test-secret")]);
  const cached = await quotes("test-secret");
  expect(api).toHaveBeenCalledTimes(4);
  for (const [url, init] of api.mock.calls) {
    expect(url).toMatch(/^https:\/\/pro-api\.coingecko\.com\/api\/v3\//);
    expect(url).not.toContain("test-secret");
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
  clock.mockReturnValue(now + 181_000);
  expect((await quotes("test-secret")).status).toBe(503);
  // New spot and retry of failed TSLA only, both valid histories are still cached.
  expect(api).toHaveBeenCalledTimes(6);
});
