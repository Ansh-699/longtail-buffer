// Fetches every page of a running app and fails unless each one carries the
// CoinGecko and GeckoTerminal attribution, linked, in the HTML it serves.
// Also checks that the API routes answer as designed without keys.
//
//   pnpm build && pnpm start -p 3917 &
//   node scripts/check-attribution.mjs http://127.0.0.1:3917
//
// Exit code 1 on any failure.
const base = (process.argv[2] ?? "http://127.0.0.1:3917").replace(/\/$/, "");
const PAGES = ["/", "/buy/SOL", "/buy/BTC", "/buy/TSLA", "/positions", "/earn", "/how", "/status"];
const NEEDED = [
  ['href="https://www.coingecko.com/en/api"', "Data by CoinGecko API"],
  ['href="https://www.geckoterminal.com"', "On-chain data provided by GeckoTerminal"],
];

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
}

// The API routes: an unknown asset is refused; with no key configured the
// relayer says so instead of failing open, and there is no faucet.
const chart = await fetch(`${base}/api/chart/DOGE`);
report(chart.status === 404, `/api/chart/DOGE is refused (${chart.status})`);
const relay = await fetch(`${base}/api/relay`);
report(relay.status === 503, `/api/relay without a relayer key answers 503 (${relay.status})`);
const post = await fetch(`${base}/api/relay`, { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
report(post.status === 401, `/api/relay POST without a login answers 401 (${post.status})`);
const faucet = await fetch(`${base}/api/faucet`, { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
report(faucet.status === 404, `/api/faucet without a faucet key answers 404 (${faucet.status})`);

console.log(failed ? `\n${failed} checks failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
