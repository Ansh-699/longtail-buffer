/**
 * The hackathon's attribution rule as a test: every page shows "Data by
 * CoinGecko API" (linked to the API page) and, because the board price can
 * come from the onchain endpoints, "On-chain data provided by
 * GeckoTerminal"; and so does every card on a page that shows a price, a
 * cap, a mark or a chart derived from CoinGecko data.
 *
 * Read from the source, so it runs without a server. `scripts/check-attribution.mjs`
 * checks the same in the HTML a running app serves.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = new URL("../../", import.meta.url).pathname;
const read = (path: string) => readFileSync(join(root, path), "utf8");

function pages(dir = "app"): string[] {
  return readdirSync(join(root, dir)).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(join(root, path)).isDirectory()) return pages(path);
    return name === "page.tsx" ? [path] : [];
  });
}

/** What a card shows that came from CoinGecko: a board price, a cap, a mark, a chart, the pool's value, the service's readings. */
const MARKET_DATA = /\bprice\.price\b|\bboard\b|<Sparkline|view\.value|\bnav\b|service\.data|capBps|\bcaps\b/;

/** The `<Card ...>...</Card>` blocks of a page (cards do not nest). */
function cards(source: string): string[] {
  const out: string[] = [];
  let at = source.indexOf("<Card");
  while (at >= 0) {
    const end = source.indexOf("</Card>", at);
    out.push(source.slice(at, end < 0 ? undefined : end));
    at = source.indexOf("<Card", at + 1);
  }
  return out;
}

describe("attribution", () => {
  it("names both sources and links them", () => {
    const ui = read("components/ui.tsx");
    expect(ui).toContain("Data by CoinGecko API");
    expect(ui).toContain('COINGECKO_API_URL = "https://www.coingecko.com/en/api"');
    expect(ui).toContain("On-chain data provided by GeckoTerminal");
    expect(ui).toContain('GECKOTERMINAL_URL = "https://www.geckoterminal.com"');
    // Every page's footer carries it.
    expect(ui).toMatch(/<footer>\s*<Attribution \/>/);
  });

  it("is on every page and on every card that shows market data", () => {
    const found = pages();
    expect(found.length).toBe(6);
    const missing: string[] = [];
    for (const page of found) {
      const source = read(page);
      if (!source.includes("<Shell")) missing.push(`${page}: not inside the Shell, so no footer`);
      cards(source).forEach((card, i) => {
        if (MARKET_DATA.test(card) && !card.includes("<Attribution")) missing.push(`${page}: card ${i + 1} shows market data without the attribution`);
      });
    }
    expect(missing).toEqual([]);
  });

  it("would catch a card that drops it", () => {
    const page = read("app/status/page.tsx");
    const stripped = page.replace("<Attribution />", "");
    const bad = cards(stripped).filter((card) => MARKET_DATA.test(card) && !card.includes("<Attribution"));
    expect(bad.length).toBe(1);
  });

  it("travels with the chart data the app proxies", () => {
    // The chart route answers from the market cache, which stamps what it returns.
    expect(read("deploy/cloudflare/market.ts")).toContain('"Data by CoinGecko API (https://www.coingecko.com/en/api)"');
  });
});
