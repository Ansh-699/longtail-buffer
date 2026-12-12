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
    await page.goto(origin, {waitUntil:"networkidle"});
    await link("Try SOL with a buffer");
    await click("Open sample position");
    await page.getByRole("slider").press("End");
    await click("Settle at this price");
    await page.getByRole('status').filter({hasText:/Settled.*111.20/}).waitFor();
    await link("Earn");
    await click("Add to pool");
    await click("Request redemption");
    await click("Skip the practice delay and redeem");
    await link("Status");
    await text("Balanced");
    assert.equal(await page.locator(".headline").innerText(),"$12,000.00");

    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    for(const [path, heading] of Object.entries({"/":"Choose your buffer","/buy/SOL":"Solana buffer","/buy/BTC":"Bitcoin buffer","/how":"How it works","/status":"Practice status","/positions":"Your positions","/earn":"Liquidity pool"})){
      await page.goto(origin+path);
      await page.getByRole("heading",{name:heading,exact:true}).waitFor();
      const payload=await page.request.get(origin+path,{headers:{RSC:"1"}});
      assert.equal(payload.status(),200);
      assert.match(payload.headers()["content-type"],/^text\/x-component/);
    }

    const segment = await page.request.get(origin+"/earn", {headers:{RSC:"1", "Next-Router-Segment-Prefetch":"/_tree"}});
    assert.equal(segment.status(), 204);
    assert.equal((await page.request.get(origin+"/.env")).status(),404);
    assert.equal((await page.request.post(origin+"/")).status(),405);
    assert.deepEqual(errors,[]);
    console.log("PASS",origin,"mobile practice, deep links, browser isolation");
} finally {
    if(errors.length) console.error(errors.slice(0,5));
    await browser.close();
}
