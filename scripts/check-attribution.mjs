// Fetches every page of a running app and fails unless each one carries the
// CoinGecko attribution, linked, and the devnet notice, in the HTML it
// serves. GeckoTerminal is credited only while the service reports an
// on-chain price, which a page learns after it loads: the served HTML must
// not carry that credit. Also checks that the API routes answer as designed
// without keys. The build must name a program and a mint (any public
// devnet values): a build that names none renders one notice and no page.
//
//   pnpm build && pnpm start -p 3917 &
//   node scripts/check-attribution.mjs http://127.0.0.1:3917
//
// Exit code 1 on any failure.
const base = (process.argv[2] ?? "http://127.0.0.1:3917").replace(/\/$/, "");
const PAGES = ["/", "/buy/SOL", "/buy/BTC", "/positions", "/earn", "/how", "/status", "/docs"];
const NOTICE = "Solana devnet · test tokens with no value";
const NEEDED = [['href="https://www.coingecko.com/en/api"', "Data by CoinGecko API"]];

let failed = 0;
const report = (ok, what) => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}`);
};

for (const page of PAGES) {
  const response = await fetch(base + page);
  const html = await response.text();
  report(response.status === 200, `${page} answers 200 (${response.status}, ${html.length} bytes)`);
  for (const [href, text] of NEEDED) {
    // The link and its text, in one anchor.
    const linked = new RegExp(`<a[^>]*${href.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}[^>]*>${text}</a>`).test(html);
    report(linked, `${page} links "${text}"`);
  }
  report(!/GeckoTerminal|geckoterminal\.com/.test(html), `${page} does not credit GeckoTerminal for data it does not show`);
  report(html.includes(NOTICE), `${page} says "${NOTICE}"`);
  report(!/no fee or premium/i.test(html), `${page} does not say "no fee or premium"`);
  report(!/practice/i.test(html), `${page} does not mention a practice mode`);
}

// The API routes: an unknown asset is refused; with no key configured the
// relayer and the faucet say they are closed instead of failing open, and
// the public configuration names no relayer and no faucet.
const post = (path) => fetch(base + path, { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
const chart = await fetch(`${base}/api/chart/DOGE`);
report(chart.status === 404, `/api/chart/DOGE is refused (${chart.status})`);
const relay = await fetch(`${base}/api/relay`);
report(relay.status === 503, `/api/relay without a relayer key answers 503 (${relay.status})`);
const sent = await post("/api/relay");
report(sent.status === 503 && typeof (await sent.json()).error === "string", `/api/relay POST without a relayer key answers 503 with a sentence (${sent.status})`);
const faucet = await post("/api/faucet");
report([404, 503].includes(faucet.status), `/api/faucet without a faucet key answers 404 or 503 (${faucet.status})`);
const config = await fetch(`${base}/api/config`);
const named = config.ok ? await config.json() : {};
report(config.status === 200 && named.relayer === null && named.faucet === null && typeof named.programId === "string", `/api/config answers 200 and names no relayer or faucet without their keys (${config.status})`);
const service = await fetch(`${base}/api/service`);
report(service.status === 502 || service.status === 503, `/api/service without a service to ask answers 502 or 503 (${service.status})`);

console.log(failed ? `\n${failed} checks failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
