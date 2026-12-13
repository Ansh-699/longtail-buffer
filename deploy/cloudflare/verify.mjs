import { chromium } from "playwright";
import assert from "node:assert/strict";
// Speed Brain can decline speculative requests for pages marked no-store.
const refusedPrefetch = r => r.status() === 503 && r.headers()["cf-speculation-refused"] !== undefined
    && r.request().headers()["sec-purpose"] === "prefetch";
const origin = process.argv[2] || "http://127.0.0.1:8922";
const browser = await chromium.launch({channel:"chrome"});
const errors = [];
try {
    const page = await browser.newPage({viewport:{width:390,height:850}, serviceWorkers:"block"});
    page.setDefaultTimeout(60000);
    page.on("pageerror",e=>errors.push(e.message));
    page.on("console",m=>{ if(m.type()==="error")errors.push(m.text()) });
    page.on("response",r=>{if(r.status()>=400 && !refusedPrefetch(r))errors.push(r.url())});
    await page.route("**/*",r=>{
      if(new URL(r.request().url()).origin===origin) return r.continue();
      errors.push("Unexpected external URL: "+r.request().url());
      return r.abort();
    });
    const click=name=>page.getByRole("button",{name,exact:true}).click();
    const link=name=>page.getByRole("link",{name,exact:true}).click();
    const text=name=>page.getByText(name,{exact:true}).waitFor();
    const feed = page.waitForResponse(origin + "/api/market");
    await page.goto(origin, {waitUntil:"networkidle"});
    const response = await feed;
    assert.equal(response.status(), 200);
    assert.match(response.headers()["cache-control"], /no-store/);
    const body = await response.text();
    assert.doesNotMatch(body, /x-cg-pro-api-key|COINGECKO_API_KEY|CG-[A-Za-z0-9]{20}/i);
    const {market, attribution} = JSON.parse(body);
    assert.match(attribution, /CoinGecko/);
    let traded = false;
    for (const symbol of ["SOL","BTC","TSLA"]) {
      const tick = market[symbol];
      if (!tick && symbol === "TSLA") {
        await link("Try TSLA with a buffer");
        await page.getByText(/TSLA price unavailable or stale/).waitFor();
        assert.ok(await page.getByRole("button", {name:"Open sample position"}).isDisabled());
        assert.equal(await page.getByRole("slider").count(), 0);
        console.log("Tesla xStock quote unavailable. Verified disabled practice order.");
        await link("Buy");
        continue;
      }
      assert.ok(tick && tick.volBps > 0 && tick.price > 0 && tick.points.length >= 29, symbol + " needs valid pricing history");
      const age = Date.now() - tick.asOf * 1000;
      assert.ok(age >= -30_000 && age <= 180_000 && tick.through >= Date.now() - 10_800_000, symbol + " must be fresh");
      const spot = "$" + (tick.price / 1e6).toLocaleString("en-US", {minimumFractionDigits:2, maximumFractionDigits:2});
      await page.getByRole("link", {name:"Try " + symbol + " with a buffer"}).getByText(spot,{exact:true}).waitFor();
      await link("Try " + symbol + " with a buffer");
      await page.locator("svg.spark path").waitFor();
      const cap = parseFloat(await page.locator(".terms strong").last().innerText());
      if (!Number.isFinite(cap)) {
        assert.ok(await page.getByRole("button", {name:"Open sample position"}).isDisabled());
        await page.getByText(/modeled cap is below/).waitFor();
      } else {
        assert.ok(cap >= 2);
        const prices = tick.points.map(p => p[1]);
        const moves = prices.flatMap((p,i) => prices.slice(0,i).map(v => (p/v - 1) * 100));
        for (const m of [Math.min(0,...moves),Math.max(0,...moves)]) {
          if (Math.abs(m) < .005) continue;
          const node = page.locator(".swings button").filter({hasText:(m>0?"+":"")+m.toFixed(2)+"%"});
          if (Math.abs(Math.round(m)) > 100) assert.ok(await node.isDisabled());
          else {
            await node.click();
            assert.equal(Number(await page.getByRole("slider").inputValue()),Math.round(m) || 0);
          }
        }
        const budget = page.getByLabel("Maximum loss at expiry", {exact:false});
        await budget.fill(symbol === "BTC" ? "47.50" : "45");
        assert.ok(await page.getByRole("button",{name:"Open sample position"}).isDisabled());
        await page.getByRole("button",{name:"Use $50.00 within limit"}).click();
        const amount = page.getByLabel("Amount in test USDC");
        assert.equal(await amount.inputValue(),"50.00");
        await budget.fill("");
        await amount.fill("100");
        await click("Open sample position");
        await page.getByText("Estimated value",{exact:false}).waitFor();
        await page.getByRole("slider").press("End");
        await click("Settle at this price");
        const paid = page.getByRole("status").filter({hasText:"Settled"}).locator("strong");
        assert.equal(await paid.innerText(), "$" + (100 + cap).toFixed(2));
        console.log("Verified", symbol, "market quote and practice payout");
        traded = true;
      }
      await link("Buy");
    }
    assert.ok(traded, "At least one valid offer is needed to verify settlement.");
    await link("Earn");
    await click("Add to pool");
    await click("Request redemption");
    await click("Skip the practice delay and redeem");
    await link("Status");
    await text("Balanced");
    assert.equal(await page.locator(".headline").innerText(),"$12,000.00");

    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    for(const [path, heading] of Object.entries({"/":"Choose your buffer","/buy/SOL":"Solana buffer","/buy/BTC":"Bitcoin buffer","/buy/TSLA":"Tesla xStock buffer","/how":"How it works","/status":"Practice status","/positions":"Your positions","/earn":"Liquidity pool"})){
      await page.goto(origin+path);
      await page.getByRole("heading",{name:heading,exact:true}).waitFor();
      await page.locator(".marketNotice").getByText(/As of/).waitFor();
      assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth), path + " overflow");
      const payload=await page.request.get(origin+path,{headers:{RSC:"1"}});
      assert.equal(payload.status(),200);
      assert.match(payload.headers()["content-type"],/^text\/x-component/);
    }

    const segment = await page.request.get(origin+"/earn", {headers:{RSC:"1", "Next-Router-Segment-Prefetch":"/_tree"}});
    assert.equal(segment.status(), 204);
    assert.equal((await page.request.get(origin+"/.env")).status(),404);
    assert.equal((await page.request.post(origin+"/")).status(),405);
    assert.equal((await page.request.post(origin+"/api/market")).status(),405);
    assert.deepEqual(errors,[]);
    console.log("PASS",origin,"CoinGecko feed, modeled terms, mobile practice, deep links, browser isolation");
} finally {
    if(errors.length) console.error(errors.slice(0,5));
    await browser.close();
}
