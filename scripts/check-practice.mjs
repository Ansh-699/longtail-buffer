// Run against a build without a program ID or mint. Requires Playwright and Chrome.
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
const browser = await chromium.launch({ channel: "chrome" });
const baseURL = process.argv[2] ?? "http://127.0.0.1:3917";
const capture = process.env.CAPTURE_DIR;
if (capture) mkdirSync(capture, { recursive: true });
try {
  for (const width of [1440, 375]) {
    const page = await browser.newPage({ baseURL, viewport: { width, height: 900 } });
    page.setDefaultTimeout(10000);
    const errors = [];
    // Exercise deterministic market changes without provider credentials in CI.
    let mode = "fresh";
    const market = () => {
      const now = Date.now();
      const quote = (usd, volBps) => ({
        price: usd * 1e6, volBps, asOf: Math.floor(now / 1000) - (mode === "stale" ? 181 : 0),
        through: now, points: Array.from({length:31}, (_,i) => [now - (30-i)*86400000,
          usd * (i === 0 || i === 30 ? 1 : i === 16 ? .75 : .965 - .012 * Math.min(i,30-i) + .021 * Math.sin(i*2))]),
      });
      return { SOL: quote(mode === "rising" ? 170 : 150, 8000), BTC: quote(90000, 4500), TSLA: mode === "stockMissing" ? undefined : quote(400, 6000) };
    };
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.origin === new URL(baseURL).origin) {
        if (url.pathname === "/api/market") return route.fulfill({
          status: mode === "missing" ? 503 : 200, json: {market: mode === "missing" ? {} : market()},
        });
        return route.continue();
      }
      errors.push("External request in practice");
      return route.abort();
    });
    page.on("pageerror", (e) => errors.push(e.message));
    const shot = async (name) => {
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), name + " overflows");
      if (capture && width === 375 && name === "home") await page.screenshot({path: join(capture, "mobile.png"),fullPage:true});
      if (capture && width === 1440) await page.screenshot({ path: join(capture, name + ".png"), fullPage: true, animations:"disabled" });
    };
    await page.goto("/");
    // Wait for hydration and the first painted coin. The canvas is decorative,
    // and its frame loop should stop both on request and for reduced motion.
    await page.waitForFunction(() => {
      const canvas = document.querySelector(".sculpture canvas");
      return canvas?.getContext("2d")?.getImageData(canvas.width / 2, canvas.height / 4, 1, 1).data[3] > 0;
    });
    await page.locator(".quote").filter({hasText: "$150.00"}).waitFor();
    await page.evaluate(() => document.fonts.ready);
    await shot("home");
    const frame = () => page.locator(".sculpture canvas").evaluate(canvas => canvas.toDataURL());
    const waitFrames = () => page.evaluate(() => new Promise(done =>
      requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => done())))));
    await page.getByRole("button", { name: "Pause animation" }).click();
    await waitFrames();
    const paused = await frame();
    await waitFrames();
    assert.equal(await frame() === paused, true, "pause freezes the sculpture");
    const painted = await page.locator(".sculpture canvas").evaluate(canvas => new Promise(resolve => {
      const observer = new ResizeObserver(() => {
        observer.disconnect();
        resolve(canvas.getContext("2d").getImageData(canvas.width / 2, canvas.height / 4, 1, 1).data[3] > 0);
        canvas.style.removeProperty("width");
      });
      observer.observe(canvas);
      canvas.style.width = "80%";
    }));
    assert.ok(painted, "the paused coin is visible before the first paint after a resize");
    await page.getByRole("button", { name: "Play animation" }).click();
    await waitFrames();
    assert.equal(await frame() !== paused, true, "animation resumes");
    await page.emulateMedia({ reducedMotion: "reduce" });
    await waitFrames();
    const still = await frame();
    await waitFrames();
    assert.equal(await frame() === still, true, "reduced motion freezes the sculpture");
    await page.getByRole("button", { name: "BTC", exact: true }).click();
    await waitFrames();
    assert.equal(await frame() !== still, true, "asset changes still update a paused model");
    await page.getByRole("button", { name: "-5%", exact: true }).click();
    await page.getByText("With Buffer, you get $5.00 more than holding BTC.").waitFor();
    const btcFrame = await frame();
    await page.getByRole("button", { name: "TSLA", exact: true }).click();
    await waitFrames();
    assert.equal(await frame() !== btcFrame, true, "Tesla xStock has its own animated face");
    await page.getByText("With Buffer, you get $5.00 more than holding TSLA.").waitFor();
    await page.emulateMedia({ reducedMotion: "no-preference" });
    for (const [asset, downside] of [["SOL", "90.00"], ["BTC", "85.00"], ["TSLA", "90.00"]]) {
      await page.getByRole("link", { name: "Try " + asset + " with a buffer" }).click();
      const open = page.getByRole("button", { name: "Open sample position" });
      await open.waitFor();
      if (asset === "SOL") await shot("buy-sol");
      if (asset === "TSLA") {
        await page.getByText(/The price tracks the Tesla xStock token/).waitFor();
        await shot("buy-tsla");
      }
      const amount = page.getByLabel("Amount in test USDC");
      for (const invalid of ["10,00", "19.99", "1.2345678"]) {
        await amount.fill(invalid);
        assert.ok(await open.isDisabled());
      }
      await amount.fill("100");
      const budget = page.getByLabel("Maximum loss at expiry", {exact:false});
      await budget.fill("1");
      assert.ok(await open.isDisabled());
      await budget.fill(asset === "BTC" ? "47.50" : "45");
      assert.ok(await open.isDisabled());
      await page.getByRole("button",{name:"Use $50.00 within limit"}).click();
      assert.equal(await amount.inputValue(),"50.00");
      assert.ok(await open.isEnabled());
      await page.getByRole("button",{name:/Try -25%/}).click();
      assert.equal(await page.getByRole("slider").inputValue(),"-25");
      await page.getByRole("button",{name:/Try \+33%/}).click();
      assert.equal(await page.getByRole("slider").inputValue(),"33");
      if (asset === "SOL") await shot("loss-limit");
      await page.getByRole("button",{name:"-20%",exact:true}).click();
      await budget.fill("");
      await amount.fill("100");
      await open.click();
      assert.ok((await page.getByRole("status").filter({ hasText: "Estimated payout" }).innerText()).includes("$" + downside));
      const cap = parseFloat(await page.locator(".terms strong").last().innerText());
      assert.ok(cap >= 2);
      const upside = (100 + cap).toFixed(2);
      await page.getByRole("slider").press("End");
      await page.getByRole("button", { name: "Settle at this price" }).click();
      assert.ok((await page.getByRole("status").filter({ hasText: "Settled" }).innerText()).includes("$" + upside));
      assert.ok(await page.getByRole("slider").isDisabled());
      await page.getByRole("button", { name: "Try another amount" }).click();
      assert.ok(await open.isEnabled());
      await page.getByRole("link", { name: "Choose a different asset" }).click();
    }
    const click = (name) => page.getByRole("button", {name, exact:true}).click();
    const navigate = (name) => page.getByRole("navigation").getByRole("link", {name, exact:true}).click();
    await page.getByRole("link", {name:"Try SOL with a buffer"}).click();
    await click("Open sample position");
    await navigate("Positions");
    await click("Request early exit");
    const estimate = await page.getByText(/Estimated exit/).innerText();
    mode = "stale";
    await page.reload();
    await page.getByText(/Waiting for current prices/).waitFor();
    assert.ok(await page.getByRole("button", {name:"Fill exit"}).isDisabled());
    mode = "rising";
    await click("Retry");
    await page.getByText("Entry $150.00", {exact: false}).waitFor();
    await page.getByText("$170.00", {exact:true}).waitFor();
    assert.notEqual(await page.getByText(/Estimated exit/).innerText(),estimate);
    await page.getByRole("button", {name:"Cancel exit"}).waitFor();
    await shot("positions");
    await click("Cancel exit");
    await page.getByRole("link", {name:"Review payout"}).click();
    await page.getByRole("button", {name:"Settle at this price"}).waitFor();
    await navigate("Positions");
    await click("Request early exit");
    await click("Fill exit");
    await page.getByText("Exited SOL", {exact:true}).waitFor();
    const cash = await page.locator(".balance").innerText();
    await click("Deposit cash");
    assert.notEqual(await page.locator(".balance").innerText(),cash);
    await page.getByRole("radio",{name:"Withdraw"}).click();
    await click("Withdraw cash");
    assert.equal(await page.locator(".balance").innerText(),cash);
    await navigate("Earn");
    await click("Add to pool");
    await shot("earn");
    await click("Request redemption");
    await click("Skip the practice delay and redeem");
    assert.equal(await page.locator(".balance").innerText(),cash);
    await navigate("How it works");
    await page.getByLabel("Example underlying").waitFor();
    await shot("how");
    const table = page.getByRole("table", {name:"Payouts for the selected terms"});
    const down = table.getByRole("row", {name:/-8%/}).getByRole("cell").last();
    assert.equal(await down.innerText(), "$100.00");
    await page.getByRole("combobox", {name:"Buffer",exact:true}).selectOption("500");
    await down.getByText("$97.00").waitFor();
    await page.getByLabel("Example underlying").selectOption("TSLA");
    await page.getByText(/^Tesla xStock ·/).waitFor();
    await page.getByRole("slider",{name:/Annual volatility/}).press("Home");
    await page.getByText(/modeled cap is below/).waitFor();
    assert.equal(await table.count(),0);
    await navigate("Status");
    await page.getByText("Balanced",{exact:true}).waitFor();
    assert.equal(await page.locator(".headline").innerText(),"$12,000.00");
    await shot("status");
    await navigate("Positions");
    page.once("dialog", dialog => dialog.accept());
    await click("Reset practice");
    await page.reload();
    await page.getByText("Practice · $1,000.00").waitFor();
    assert.equal(await page.getByText("Exited SOL").count(),0);
    mode = "stockMissing";
    await page.goto("/");
    await page.getByText(/TSLA price unavailable or stale/).waitFor();
    await page.locator(".quote").filter({hasText: "$150.00"}).waitFor();
    await page.getByRole("link", { name:"Try TSLA with a buffer" }).click();
    assert.ok(await page.getByRole("button", {name:"Open sample position"}).isDisabled());
    mode = "fresh";
    await click("Retry");
    await click("Open sample position");
    await navigate("Positions");
    await page.getByText("Tesla xStock now").waitFor();
    await page.reload();
    await page.getByText(/Entry \$400.00/).waitFor();
    await click("Request early exit");
    await click("Fill exit");
    await page.getByText("Exited TSLA", {exact:true}).waitFor();
    await navigate("Status");
    await page.getByText("Balanced",{exact:true}).waitFor();
    mode = "missing";
    await page.goto("/buy/SOL");
    await page.getByText(/price unavailable or stale/).waitFor();
    const open = page.getByRole("button", {name:"Open sample position"});
    assert.ok(await open.isDisabled());
    assert.equal(await page.getByRole("slider").count(),0);
    mode = "fresh";
    await click("Retry");
    await page.getByRole("slider").waitFor();
    assert.ok(await open.isEnabled());
    assert.deepEqual(errors, []);
    await page.close();
    console.log("PASS practice on SOL, BTC and Tesla xStock at " + width + "px");
  }
} finally {
  await browser.close();
}
