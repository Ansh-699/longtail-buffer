// Fixed origin and paths. No client parameters or headers reach the provider.
const ids = { SOL: "solana", BTC: "bitcoin" };
const hour = 3_600_000;
type Bar = [number, number];
export type Quote = { price: number; asOf: number; volBps: number; through: number; points: Bar[] };
export type Market = Partial<Record<keyof typeof ids, Quote>>;

// Same hourly log-return estimates as pricing::vol::sigma_from_bars.
export function history(prices: Bar[], now: number) {
  if (!Array.isArray(prices) || prices.length < 700 || prices.length > 725) return null;
  const returns: number[] = [];
  for (const [i, bar] of prices.entries()) {
    if (!Array.isArray(bar) || !Number.isSafeInteger(bar[0]) || !Number.isFinite(bar[1]) || bar[1] <= 0) return null;
    if (i) {
      const period = bar[0] - prices[i-1][0];
      if (period <= 0 || period > 2.1 * hour) return null;
      returns.push(Math.log(bar[1] / prices[i-1][1]) ** 2);
    }
  }
  const through = prices.at(-1)![0];
  if (through > now + 60_000 || through < now - 2 * hour || through - prices[0][0] < 29 * 24 * hour || through - prices[0][0] > 31 * 24 * hour) return null;
  const annual = (n: number, decay = 1) => {
    let sum = 0, weight = 0;
    for (const square of returns.slice(-n)) {
      sum = sum * decay + square;
      weight = weight * decay + 1;
    }
    return Math.sqrt(8760 * sum / weight);
  };
  const volBps = Math.round(1e4 * Math.max(annual(720, 0.5 ** (1 / 240)), annual(168), .8 * annual(24)));
  if (!Number.isSafeInteger(volBps) || volBps <= 0) return null;
  // Keep one chart point per day. The hourly series never leaves the server.
  return { volBps, through, points: prices.filter((_, i) => (prices.length - 1 - i) % 24 === 0) };
}

const pending = new Map<string, Promise<unknown>>();
const local = new Map<string, { until: number; data: unknown }>();

async function cached<T>(name: string, ttl: number, read: () => Promise<T>): Promise<T | null> {
  const key = "https://buffer.ansht.in/internal/market-v1/" + name;
  const cache = (globalThis.caches as CacheStorage & { default?: Cache } | undefined)?.default;
  const previous = local.get(name);
  if (previous && previous.until > Date.now()) return previous.data as T | null;
  const running = pending.get(name);
  if (running) return running as Promise<T | null>;
  const task = (async () => {
    if (cache) {
      const hit = await cache.match(key);
      if (hit) return await hit.json() as T | null;
    }
    const data = await read().catch(() => null);
    const seconds = data == null ? 20 : ttl;
    if (cache) await cache.put(key, Response.json(data, { headers: { "cache-control": "public, max-age=" + seconds } }));
    else local.set(name, { data, until: Date.now() + seconds * 1000 });
    return data;
  })();
  pending.set(name, task);
  try { return await task; } finally { pending.delete(name); }
}

const attribution = "Data by CoinGecko API (https://www.coingecko.com/en/api)";

const read = async (key: string, path: string) => {
  const response = await fetch("https://pro-api.coingecko.com/api/v3/" + path, {
    headers: { "x-cg-pro-api-key": key, accept: "application/json" },
    redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw Error("Market unavailable");
  return response.json();
};

// Thirty days of one asset, kept for 30 minutes. `quotes` and `chart` share it.
const month = (symbol: keyof typeof ids, key: string) => cached(symbol, 1800, async () =>
  history((await read(key, "coins/" + ids[symbol] + "/market_chart?vs_currency=usd&days=30&interval=hourly&precision=full")).prices, Date.now())
);

export async function quotes(key?: string) {
  const market: Market = {};
  const reply = () => Response.json({ market, attribution }, {
    status: Object.keys(market).length ? 200 : 503, headers: { "Cache-Control": "no-store, no-transform" },
  });
  if (!key) return reply();
  const symbols = Object.keys(ids) as (keyof typeof ids)[];
  const spot = cached("spot", 75, async () => {
    const data = await read(key, "simple/price?ids=" + Object.values(ids).join(",") + "&vs_currencies=usd&include_last_updated_at=true&precision=full");
    return symbols.map(symbol => {
      const row = data?.[ids[symbol]];
      const price = Math.round(row?.usd * 1e6);
      return Number.isFinite(row?.usd) && Number.isSafeInteger(price) && price > 0 && Number.isSafeInteger(row?.last_updated_at)
        ? { price, asOf: row.last_updated_at } : null;
    });
  });
  await Promise.allSettled(symbols.map(async (symbol, i) => {
    const [spots, chart] = await Promise.all([spot, month(symbol, key)]);
    const row = spots?.[i];
    const now = Date.now();
    if (row && chart && chart.through >= now - 3 * hour && row.asOf * 1000 >= now - 180_000 && row.asOf * 1000 <= now + 30_000)
      market[symbol] = { ...row, ...chart };
  }));
  return reply();
}

// One asset's daily points and volatility, from the same 30-minute entry
// `quotes` fills: whichever route asks first reads the provider, once.
// Undefined for an asset that is not listed, null when there is no data.
export async function chart(symbol: string, key?: string) {
  const asset = (Object.keys(ids) as (keyof typeof ids)[]).find(name => name === symbol.toUpperCase());
  if (!asset) return undefined;
  const kept = key ? await month(asset, key) : null;
  return kept && kept.through >= Date.now() - 3 * hour ? { asset, points: kept.points, volBps: kept.volBps, attribution } : null;
}
