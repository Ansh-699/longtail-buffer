// Production app, real client decoders and LiteSVM account bytes. No network or wallet needed.
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { chromium } from "playwright";

const site = "http://127.0.0.1:3926";
const fixture = JSON.parse(readFileSync(new URL("../clients/buffer/fixtures/buffer.json", import.meta.url)));
const { samples, pdas, layouts } = fixture;
let stale = false;
let broken = false;
let stall = false;
function account(key) {
  const name = Object.keys(pdas).find((name) => pdas[name] === key);
  if (!samples[name]) return null;
  const bytes = Buffer.from(samples[name].hex, "hex");
  const now = BigInt(Math.floor(Date.now() / 1000));
  if (name === "series") {
    for (const i of [0, 1]) {
      const offset = layouts.SeriesTable.fields.series + i * layouts.Series.size;
      const fields = layouts.Series.fields;
      bytes[offset + fields.state] = 1;
      bytes.writeBigInt64LE(now + 30n * 86400n, offset + fields.expiry);
      bytes.writeBigInt64LE(now + 86400n, offset + fields.buy_until);
    }
  }
  if (name === "board") {
    const fields = layouts.Board.fields;
    const published = stale ? now - 180n : now;
    bytes.writeBigInt64LE(published, fields.mark_time);
    for (const i of [0, 1]) {
      bytes.writeBigInt64LE(published, fields.assets + i * layouts.AssetPrice.size + 16);
      const at = fields.quotes + i * layouts.Quote.size;
      bytes.writeBigInt64LE(published, at + layouts.Quote.fields.quote_time);
      bytes.writeUInt16LE(i ? 610 : 975, at + layouts.Quote.fields.cap_bps + (i ? 0 : 2));
    }
  }
  return {
    owner: fixture.programId,
    data: [bytes.toString("base64"), "base64"],
    executable: false,
    lamports: 1_000_000,
    rentEpoch: 0,
  };
}

const browser = await chromium.launch({ channel: "chrome" });
try {
  for (const width of [1440, 375]) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, baseURL: site });
    page.setDefaultTimeout(10_000);
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.route("**/*", (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin === site) {
        if (url.pathname.startsWith("/api/chart/"))
          return route.fulfill({
            json: {
              points: [
                [0, 150],
                [1, 151],
              ],
            },
          });
        if (["/base", "/er"].includes(url.pathname)) {
          const { id, method, params } = request.postDataJSON();
          if (method === "getMultipleAccounts") {
            if (stall && url.pathname === "/er") {
              stall = false;
              // Leave this request unanswered. A new poll must recover without a page refresh.
              return;
            }
            if (broken) return route.fulfill({ status: 503, body: "No prices" });
            return route.fulfill({
              json: { id, jsonrpc: "2.0", result: { context: { slot: 1 }, value: params[0].map(account) } },
            });
          }
        } else if (request.method() === "GET") return route.continue();
      }
      errors.push("Unexpected request " + url.pathname);
      return route.abort();
    });
    await page.goto("/");
    const cap = page.getByText("+9.75%", { exact: true });
    await cap.waitFor();
    assert.equal(await page.locator('a[href="/buy/TSLA"]').count(), 0);
    await page.getByRole("button", { name: "BTC", exact: true }).click();
    await page.getByText("Cap +6.1%", { exact: true }).waitFor();
    await page.getByRole("link", { name: "Buy SOL with a buffer" }).click();
    await page.getByText("Cap +9.75%", { exact: true }).waitFor();
    assert(await page.getByRole("button", { name: "Buy SOL", exact: true }).isDisabled());
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    stale = true;
    await page.getByText("Waiting for a fresh price.", { exact: true }).first().waitFor();
    assert.equal(await page.getByRole("slider").count(), 0);
    await page.goto("/earn");
    await page.getByText(/Waiting for a current pool valuation/).waitFor();
    stale = false;
    await page.getByText(/Waiting for a current pool valuation/).waitFor({ state: "detached" });
    await page.goto("/");
    await cap.waitFor();
    broken = true;
    await page.getByText(/Quotes unavailable/).waitFor();
    assert.equal(await cap.count(), 0);
    broken = false;
    await cap.waitFor();
    if (width === 1440) {
      stall = true;
      await page.getByText(/Quotes unavailable/).waitFor({ timeout: 15_000 });
      assert.equal(await cap.count(), 0);
      await cap.waitFor();
    }
    await page.goto("/buy/TSLA");
    await page.getByText(/That asset is not listed/).waitFor();
    assert.equal(await page.getByRole("button", {name: /Open sample position|Buy TSLA/}).count(), 0);
    assert.deepEqual(errors, []);
    console.log("PASS configured quotes, valuation age, outage and recovery at " + width + "px");
    await page.close();
  }
} finally {
  await browser.close();
}
