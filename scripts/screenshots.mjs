// Takes the four README screenshots: headless Chrome, 1280 px wide, the
// whole page, no wallet connected. It only reads: every request is a GET
// or an account read of Solana devnet and the rollup made by the page.
//
//   node scripts/screenshots.mjs [origin] [--api <origin>]
//
// The origin defaults to https://buffer.ansht.in. `--api` is for a build
// that runs without the Worker's secrets (a local `next start`, or the
// Worker served on one machine): the page's own GETs of /api/service,
// /api/chart/* and /api/relay are then answered by that origin, so every
// figure in the picture is still the live deployment's. Say which was used
// in the caption under the pictures.
import { chromium } from "playwright";

const args = process.argv.slice(2);
const at = args.indexOf("--api");
const api = at >= 0 ? args[at + 1]?.replace(/\/$/, "") : null;
if (at >= 0 && !api) throw new Error("--api needs an origin");
const origin = (args.find((arg, i) => !arg.startsWith("--") && i !== at + 1) ?? "https://buffer.ansht.in").replace(/\/$/, "");
// Each page with the text that shows its figures have been read from the rollup or the service.
const SHOTS = [
  ["/", "home", /posted \d+ s ago/],
  ["/buy/SOL", "buy-sol", /posted \d+ s ago/],
  ["/earn", "earn", /[\d,]+\.\d\d test USDC/],
  ["/status", "status", /\d+ s ago/],
];
const out = new URL("../docs/screenshots/", import.meta.url);

const browser = await chromium.launch({ channel: "chrome" });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 }, baseURL: origin });
  if (api) {
    await page.route(/\/api\/(service|relay|chart\/[A-Z]+)$/, async (route) => {
      const request = route.request();
      if (request.method() !== "GET") return route.abort();
      const response = await fetch(api + new URL(request.url()).pathname, { signal: AbortSignal.timeout(20_000) });
      return route.fulfill({ status: response.status, headers: { "content-type": response.headers.get("content-type") ?? "application/json", date: response.headers.get("date") ?? new Date().toUTCString() }, body: Buffer.from(await response.arrayBuffer()) });
    });
  }
  for (const [path, name, loaded] of SHOTS) {
    await page.goto(path);
    await page.getByText(loaded).first().waitFor({ timeout: 30_000 });
    await page.waitForTimeout(2_500);
    await page.screenshot({ path: new URL(`${name}.png`, out).pathname, fullPage: true });
    console.log(`${new Date().toISOString()}  ${origin}${path} -> docs/screenshots/${name}.png`);
  }
} finally {
  await browser.close();
}
