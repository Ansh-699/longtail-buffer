// Production app, real client decoders and LiteSVM account bytes. No network or wallet needed.
// Every page must say it is on Solana devnet with test tokens, read the
// board from the RPC, follow the service's own report of itself, and ask
// for no Privy code when the build names no Privy app.
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { getAddressDecoder, getAddressEncoder } from "@solana/kit";

const site = "http://127.0.0.1:3926";
const fixture = JSON.parse(readFileSync(new URL("../clients/buffer/fixtures/buffer.json", import.meta.url)));
const { samples, pdas, layouts } = fixture;
let stale = false;
let broken = false;
let stall = false;
// What /api/service reports: "ok", "paused" (the fee account is unfunded),
// "silent" (no price post landed for a minute) or "down" (no answer).
let service = "ok";
// Whether ReleaseAccount has handed the viewer's account back to Solana.
let released = false;
// What GET /api/relay says is left of the day's sponsored accounts.
let opensLeft = 5;
// Whether the service reports an on-chain (GeckoTerminal) price. The hosted one does not.
let onchain = false;
const NEEDS = "To try it you need a Solana wallet set to devnet: the Phantom, Solflare or Backpack extension on a computer. On a phone, open this page inside the wallet app’s browser (not yet tried). The wallet needs no SOL. Test USDC comes from the faucet on the Positions page.";
const NONE_LEFT = "No sponsored accounts are left today. The count resets at 00:00 UTC. Until then you can still read every page and use the payout calculator. Accounts that are already open are not affected.";
const GECKOTERMINAL = "On-chain data provided by GeckoTerminal";
const DELEGATION_PROGRAM = "DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh";
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const owner = fixture.inputs.owner;
// Whoever paid the rent of the fixture's account stands in for the sponsor.
const sponsor = getAddressDecoder().decode(Buffer.from(samples.receipt.hex, "hex").subarray(layouts.Receipt.fields.payer, layouts.Receipt.fields.payer + 32));
const NOTICE = "Solana devnet · test tokens with no value";
const PAUSED = "Paused: the service's fee account is unfunded. Buying, exits and withdrawals resume when it is topped up.";
const scripts = new Set();
const FAUCET_REFUSAL = "This wallet has had today's test USDC. Come back after 00:00 UTC.";
// 64 zero bytes in base58: a well-formed signature that names nothing real.
const HISTORY = "1".repeat(64);
function serviceReply(route) {
  if (service === "down") return route.fulfill({ status: 502, json: { error: "The service did not answer. Try again shortly." } });
  const now = Math.floor(Date.now() / 1000);
  return route.fulfill({
    headers: { date: new Date(now * 1000).toUTCString() },
    json: {
      market: [{ asset: "SOL", price: 150, onchainPrice: onchain ? 150.2 : null }, { asset: "BTC", price: 46_000, onchainPrice: null }],
      feePayer: { paused: service === "paused", shortLamports: service === "paused" ? 1_000_000 : 0, rollupLamports: 24_000_000 },
      reporters: [{ asset: "SOL", status: { lastLandedAt: service === "silent" ? now - 60 : now - 1 } }],
      checkpoint: { finishedAt: now - 600, everyS: 21_600, soonestS: 7_200, nextRoutineAt: now + 21_000, nextEarliestAt: now + 6_600, waiting: false },
      attribution: "Data by CoinGecko API (https://www.coingecko.com/en/api)",
    },
  });
}
function account(key, path) {
  const name = Object.keys(pdas).find((name) => pdas[name] === key);
  if (name === "ata") {
    // The viewer's token account: 500 test USDC, initialized.
    const data = Buffer.alloc(165);
    data.set(getAddressEncoder().encode(fixture.inputs.mint), 0);
    data.set(getAddressEncoder().encode(owner), 32);
    data.writeBigUInt64LE(500_000_000n, 64);
    data[108] = 1;
    return { owner: TOKEN_PROGRAM, data: [data.toString("base64"), "base64"], executable: false, lamports: 2_039_280, rentEpoch: 0 };
  }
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
    // A third series, listed a day ago: still open on chain, and past its buying window.
    const offset = layouts.SeriesTable.fields.series + 2 * layouts.Series.size;
    bytes[offset + layouts.Series.fields.state] = 1;
    bytes.writeBigInt64LE(now + 29n * 86400n, offset + layouts.Series.fields.expiry);
    bytes.writeBigInt64LE(now - 60n, offset + layouts.Series.fields.buy_until);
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
    // On Solana a delegated account belongs to the delegation program until it is released.
    owner: path === "/base" && ["user", "ticket"].includes(name) && !released ? DELEGATION_PROGRAM : fixture.programId,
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
    page.on("response", (response) => {
      if (response.request().resourceType() === "script") scripts.add(response.url());
    });
    // The words every page carries, and the ones none may.
    const devnet = async () => {
      await page.getByText(NOTICE, { exact: true }).first().waitFor();
      assert.equal(await page.getByText(NOTICE, { exact: true }).count(), 2, "the notice and the footer");
      assert.equal(await page.getByText(/practice/i).count(), 0);
      assert.equal(await page.getByRole("button", { name: "Sign in" }).count(), 0);
    };
    await page.route("**/*", (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin === site) {
        if (url.pathname === "/api/service") return serviceReply(route);
        if (url.pathname === "/api/relay" && request.method() === "GET")
          return route.fulfill({ json: { relayer: sponsor, opensLeftToday: opensLeft, txLeftToday: 200 } });
        // The faucet's refusal, to be shown as the server wrote it.
        if (url.pathname === "/api/faucet" && request.method() === "POST")
          return route.fulfill({ status: 429, json: { error: FAUCET_REFUSAL } });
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
              json: { id, jsonrpc: "2.0", result: { context: { slot: 1 }, value: params[0].map((key) => account(key, url.pathname)) } },
            });
          }
          // The rollup's history of the viewer's account: one purchase.
          if (url.pathname === "/er" && method === "getSignaturesForAddress" && params[0] === pdas.user) {
            assert.equal(params[1].limit, 15);
            return route.fulfill({ json: { id, jsonrpc: "2.0", result: [{ signature: HISTORY, slot: 5, err: null, memo: null, blockTime: 1_797_000_000, confirmationStatus: "finalized" }] } });
          }
          if (url.pathname === "/er" && method === "getTransaction" && params[0] === HISTORY) {
            return route.fulfill({ json: { id, jsonrpc: "2.0", result: {
              slot: 5, blockTime: 1_797_000_000, version: 0, meta: null,
              transaction: { signatures: [HISTORY], message: {
                accountKeys: [owner, pdas.user, fixture.programId], recentBlockhash: fixture.inputs.mint,
                header: { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 1 },
                // Base58 "B" is the single byte 10, the opcode of Buy.
                instructions: [{ programIdIndex: 2, accounts: [0, 1], data: "B", stackHeight: null }],
              } },
            } } });
          }
        } else if (request.method() === "GET") return route.continue();
      }
      errors.push("Unexpected request " + url.pathname);
      return route.abort();
    });
    await page.goto("/");
    const cap = page.getByText("+9.75%", { exact: true });
    await cap.waitFor();
    await devnet();
    // Before "Connect wallet" is pressed: what a visitor needs, and how many sponsored accounts are left today.
    await page.getByText(NEEDS + " 5 sponsored accounts left today. The count resets at 00:00 UTC.", { exact: true }).waitFor();
    // No on-chain price in the service's report: CoinGecko is credited, GeckoTerminal is not.
    assert((await page.getByText("Data by CoinGecko API", { exact: true }).count()) >= 2);
    assert.equal(await page.getByText(GECKOTERMINAL).count(), 0);
    // The simulator's $100 is hypothetical and keeps its dollar sign.
    await page.getByText("What happens to $100?", { exact: true }).waitFor();
    assert.deepEqual(await page.locator('a[href^="/buy/"]').evaluateAll((links) => links.map((link) => link.getAttribute("href"))), ["/buy/SOL", "/buy/BTC"]);
    // No wallet is installed in this browser: the dialog says which to get.
    await page.getByRole("button", { name: "Connect wallet", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByText("No Solana wallet extension was found in this browser. Install Phantom, Solflare or Backpack, set it to Solana devnet, then reload this page.", { exact: true }).waitFor();
    await dialog.getByText(/^Where the devnet switch is\. Phantom: /).waitFor();
    await dialog.getByText("On a phone, open this page in the browser inside the wallet’s app. That path has not been tried yet.", { exact: true }).waitFor();
    assert.equal(await page.getByRole("button", { name: "Email", exact: true }).count(), 0);
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await page.getByRole("dialog").waitFor({ state: "hidden" });
    assert.equal(await page.evaluate(() => Object.keys(sessionStorage).length + Object.keys(localStorage).length), 0);
    await page.getByRole("button", { name: "BTC", exact: true }).click();
    await page.getByText("Cap +6.1%", { exact: true }).waitFor();
    await page.getByRole("link", { name: "Buy SOL with a buffer" }).click();
    await page.getByText("Cap +9.75%", { exact: true }).waitFor();
    assert(await page.getByRole("button", { name: "Buy SOL", exact: true }).isDisabled());
    // The buffer is said as what it absorbs, never as a floor, and the worked outcomes beside it agree.
    await page.getByText("The first 10% of a fall is absorbed. Beyond that you lose what the asset loses, less 10 points.", { exact: true }).waitFor();
    assert.equal(await page.getByText(/Protected to/).count(), 0);
    await page.locator(".promise").getByText("Loss buffer", { exact: true }).locator("xpath=..").getByText("10%", { exact: true }).waitFor();
    assert.deepEqual(await page.locator(".outcomes li").allInnerTexts().then((rows) => rows.map((row) => row.replace(/\s+/g, " "))),
      ["If it falls 5% you get 100.00 test USDC", "If it falls 20% you get 90.00 test USDC", "If it rises 14.63% you get 109.75 test USDC"]);
    await page.getByText("Loss if SOL falls to zero", { exact: true }).locator("xpath=..").getByText("90.00 test USDC", { exact: true }).waitFor();
    // What buying costs, with the exit spread the config publishes (50 bps in the fixture).
    await page.getByText(/^Nothing is charged when you buy\. The cap you are offered is lower than the cap the service’s model calls fair, and that difference is how the pool is paid\. Leaving early pays the model’s value of the position less (0\.5%|the exit spread), so buying and leaving at once returns less than you paid\.$/).waitFor();
    await page.getByLabel("Amount in test USDC").waitFor();
    // A visitor who lands here first reads what is needed under "Connect a wallet to buy."
    await page.getByText("Connect a wallet to buy.", { exact: true }).waitFor();
    await page.getByText(NEEDS, { exact: false }).waitFor();
    await page.getByText(/^Price posted \d+ s ago by the service; the source quote can be up to 2 minutes old\.$/).waitFor();
    await devnet();
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    stale = true;
    await page.getByText("Waiting for a fresh price.", { exact: true }).first().waitFor();
    assert.equal(await page.getByRole("slider").count(), 0);
    await page.goto("/earn");
    await page.getByText(/Waiting for a current pool valuation/).waitFor();
    stale = false;
    await page.getByText(/Waiting for a current pool valuation/).waitFor({ state: "detached" });
    // Test tokens are written as test USDC, never with a dollar sign; no wallet is not a fault.
    await page.getByText("Value (model-priced)", { exact: true }).locator("xpath=..").getByText(/^[\d,]+\.\d\d test USDC$/).waitFor();
    await page.getByText("Your share", { exact: true }).locator("xpath=..").getByText("Connect a wallet to see your share", { exact: true }).waitFor();
    assert.equal(await page.locator(".card").filter({ hasText: "Value (model-priced)" }).getByText(/\$|Unavailable/).count(), 0);
    await page.getByText("On devnet the pool is unhedged. Unhedged, the model expects it to lose about 3% per position on average. Test tokens only.", { exact: true }).waitFor();
    await devnet();
    // The service's own report decides the banner on every page.
    assert.equal(await page.locator(".banner").count(), 0);
    for (const [state, banner] of [["paused", PAUSED], ["silent", /^The price service is not responding/], ["down", /^The price service is not responding/]]) {
      service = state;
      for (const path of ["/", "/positions", "/status"]) {
        await page.goto(path);
        await page.locator(".banner").filter({ hasText: banner }).waitFor();
        await devnet();
      }
    }
    service = "ok";
    await page.goto("/status");
    // A series past its buying window is not called open.
    await page.getByRole("cell", { name: "buying closed", exact: true }).waitFor();
    assert.equal(await page.getByRole("cell", { name: "open", exact: true }).count(), 2);
    await page.getByText("Value (model-priced)", { exact: true }).locator("xpath=..").getByText(/^[\d,]+\.\d\d test USDC$/).waitFor();
    // Once the service reports an on-chain price, GeckoTerminal is credited beside CoinGecko.
    assert.equal(await page.getByText(GECKOTERMINAL).count(), 0);
    onchain = true;
    await page.reload();
    await page.getByRole("link", { name: GECKOTERMINAL, exact: true }).first().waitFor();
    onchain = false;
    await page.goto("/how");
    await page.getByText("Connect a Solana wallet set to devnet.", { exact: false }).waitFor();
    await devnet();
    assert.equal(await page.locator(".banner").count(), 0);
    // The explainer says what a visitor needs and how a position is paid for, and its chart says it is an example.
    await page.getByText(NEEDS, { exact: false }).waitFor();
    await page.getByText("Example: compare a $100 position at the model’s cap", { exact: true }).waitFor();
    await page.getByText(/^The cap limits your gains in exchange for the buffer\. Nothing is charged when you buy\. .* Leaving early pays the model’s value of the position less 0\.5%, so buying and leaving at once returns less than you paid\.$/).waitFor();
    assert.equal(await page.getByText(/no fee or premium/i).count(), 0);
    assert.equal(await page.getByText(GECKOTERMINAL).count(), 0);
    // With none of the day's sponsored accounts left, the page says so before a wallet is connected, and what is still possible.
    opensLeft = 0;
    await page.goto("/positions");
    await page.getByText(NEEDS + " " + NONE_LEFT, { exact: true }).waitFor();
    opensLeft = 5;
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
    await page.goto("/buy/DOGE");
    await page.getByText(/That asset is not listed/).waitFor();
    assert.equal(await page.getByRole("button", { name: /^Buy / }).count(), 0);

    // A Wallet Standard wallet for the account in the fixture. Nothing is
    // signed here: its signing function fails, and no step may reach it.
    await page.addInitScript((address) => {
      const accounts = [{ address, publicKey: new Uint8Array(32), chains: ["solana:devnet"], features: ["solana:signTransaction"] }];
      const wallet = {
        version: "1.0.0", name: "Fixture wallet", icon: "data:image/svg+xml;base64,", chains: ["solana:devnet"], accounts,
        features: {
          "standard:connect": { version: "1.0.0", connect: async () => ({ accounts }) },
          "standard:disconnect": { version: "1.0.0", disconnect: async () => undefined },
          "solana:signTransaction": { version: "1.0.0", signTransaction: async () => { throw new Error("This check signs nothing."); } },
        },
      };
      const register = (api) => api.register(wallet);
      window.addEventListener("wallet-standard:app-ready", (event) => register(event.detail));
      window.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: register }));
    }, owner);
    const button = (name) => page.getByRole("button", { name, exact: typeof name === "string" });
    await page.goto("/positions");
    await button("Connect wallet").click();
    await button("Fixture wallet").click();
    await page.getByText(owner.slice(0, 4) + "…" + owner.slice(-4), { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => JSON.stringify([Object.entries(localStorage), Object.keys(sessionStorage)])), JSON.stringify([[["buffer:wallet", "Fixture wallet"]], []]));
    // The account's positions, cash and history are what the RPC holds.
    const held = page.locator(".card h2").filter({ hasText: /^SOL · [\d,]+\.\d\d test USDC$/ });
    await held.nth(1).waitFor();
    assert.equal(await held.count(), 2);
    await page.getByText("Wallet", { exact: true }).locator("xpath=..").getByText("500.00 test USDC", { exact: true }).waitFor();
    // No balance of test tokens carries a dollar sign: the header, the cash card, the positions.
    assert.equal(await page.locator(".who").getByText(/\$/).count(), 0);
    assert.equal(await page.locator(".card").filter({ hasText: "Available" }).getByText(/\$/).count(), 0);
    // A connected wallet is not told again what it needs.
    assert.equal(await page.getByText(NEEDS, { exact: false }).count(), 0);
    const bought = page.locator(".history li");
    await bought.filter({ hasText: "Buy" }).waitFor();
    assert.equal(await bought.count(), 1);
    assert.equal(await bought.locator("a").getAttribute("href"), "https://explorer.solana.com/tx/" + HISTORY + "?cluster=custom&customUrl=" + encodeURIComponent(site + "/er"));
    // An account with positions cannot be closed, and the page says what to do first.
    await page.getByText(/Exit or settle every position first\./).waitFor();
    assert(await button("Close account").isDisabled());
    // Under 1,000 test USDC the faucet is on offer, and its refusal is shown as written.
    await button("Get 1,000 test USDC").click();
    await page.getByText(FAUCET_REFUSAL, { exact: true }).waitFor();
    // A deposit within the wallet's balance can be sent, unless the service is paused.
    await page.getByLabel("Deposit from wallet in test USDC").fill("25");
    await button("Deposit test USDC").and(page.locator(":enabled")).waitFor();
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    service = "paused";
    await page.reload();
    // The remembered wallet reconnects without a prompt.
    await button("Disconnect").waitFor();
    await page.locator(".banner").filter({ hasText: PAUSED }).waitFor();
    await page.getByLabel("Deposit from wallet in test USDC").fill("25");
    assert(await button("Deposit test USDC").isDisabled());
    // Once the rollup has handed the account back, only closing is left.
    service = "ok";
    released = true;
    await page.reload();
    await button("Finish closing account").and(page.locator(":enabled")).waitFor();
    await page.getByText(/This account has left the rollup and can only be closed\./).waitFor();
    released = false;
    await button("Close account").waitFor();
    await button("Disconnect").click();
    await button("Connect wallet").waitFor();
    assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
    assert.deepEqual(errors, []);
    console.log("PASS devnet notice, quotes, valuation age, service banners, outage, recovery and a connected wallet at " + width + "px");
    await page.close();
  }
  // The build names no Privy app, so no page may have asked for Privy's code.
  assert(scripts.size > 0);
  for (const url of scripts) {
    assert(!(await (await fetch(url)).text()).includes("auth.privy.io"), "Privy code was requested: " + url);
  }
  console.log("PASS no Privy code in the " + scripts.size + " scripts the pages requested");
} finally {
  await browser.close();
}
