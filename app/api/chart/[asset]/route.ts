/**
 * Thirty days of hourly prices for the sparkline, proxied from CoinGecko so
 * the key stays on the server. Cached for 60 seconds at the edge and never
 * stored: each response is passed through and dropped.
 */
import { assetBySymbol } from "@/features/buffer/config.ts";
import { json } from "@/worker/env.ts";

export async function GET(_request: Request, { params }: { params: Promise<{ asset: string }> }) {
  const asset = assetBySymbol((await params).asset);
  if (!asset) return json({ error: "Unknown asset." }, 404);
  const key = process.env.COINGECKO_API_KEY;
  const pro = process.env.COINGECKO_PLAN === "pro";
  const base = pro ? "https://pro-api.coingecko.com/api/v3" : "https://api.coingecko.com/api/v3";
  const headers: Record<string, string> = { accept: "application/json", "user-agent": "buffer-web/0.1" };
  if (key) headers[`x-cg-${pro ? "pro" : "demo"}-api-key`] = key;
  const response = await fetch(`${base}/coins/${asset.coingeckoId}/market_chart?vs_currency=usd&days=30`, { headers });
  if (!response.ok) return json({ error: "No chart right now.", points: [] }, 502);
  const body = (await response.json()) as { prices?: [number, number][] };
  const points = (body.prices ?? []).filter(([, price]) => Number.isFinite(price) && price > 0);
  return json({ asset: asset.symbol, points, attribution: "Data by CoinGecko API (https://www.coingecko.com/en/api)" }, 200, { "cache-control": "public, max-age=60, s-maxage=60" });
}
