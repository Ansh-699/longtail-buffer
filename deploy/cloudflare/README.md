# Buffer on Cloudflare

[buffer.ansht.in](https://buffer.ansht.in) serves eight prebuilt Next.js pages with navigation payloads. Practice balances, positions and pool shares stay in the browser tab. Prices and price history come from CoinGecko. The hosted build simulates settlement and has no wallet signing or blockchain access. The practice-only `/buy/TSLA` route gives Tesla xStock a 10% loss buffer and records the token’s quoted entry price. It never requests a stock or token transfer.

## Market data

The Worker accepts GET and HEAD only. Its `/api/market` route reads a server-side `COINGECKO_API_KEY` secret for the Pro API and uses a fixed set of assets and endpoints. Browser headers and query parameters never reach CoinGecko.

- One `/simple/price` request retrieves SOL, BTC and Tesla xStock prices with source timestamps. The Worker caches the normalized prices for 75 seconds.
- Three `/coins/{id}/market_chart` requests return 30 days of hourly prices. The Worker keeps the annualized volatility estimate, last timestamp and one chart point per day for 30 minutes. It discards raw hourly prices.
- Concurrent requests in the same isolate share reads. Failures are cached for 20 seconds. Cache entries are local to an edge location, so traffic from additional locations can increase API usage. A continuously active location with warm caches uses approximately 1,296 successful provider requests per day. Monitor provider usage across all sites.
- A missing key or no usable quotes returns HTTP 503 with an empty market. Partial failures omit affected assets. The browser polls once per minute, checks timestamps and disables affected trades until the feed recovers. HTTP responses to the browser use `Cache-Control: no-store`.
- The session journal stores the spot, source timestamp and volatility needed to replay a practice action. It expires 20 hours after the first action. The page checks expiry on load, periodically, when the tab becomes visible and before each action. Charts are excluded from the journal.

## Build and verify locally

Install the pinned rollup-kit and app dependencies as described in the repository README. Run the following commands from this directory with Node 24, Python 3 and Wrangler available. Use an external, private dotenv file with just `COINGECKO_API_KEY` for the Worker. The build itself needs no key.

```sh
python3 prepare.py
WRANGLER_SEND_METRICS=false wrangler dev --local --config wrangler.json --ip 127.0.0.1 --port 8922 --env-file "$HOME/.config/longtail/market.env"
```

Preparation clears public wallet and chain settings, runs the bundle checks and starts a temporary loopback server. It validates every practice page and navigation response before replacing the generated `public/` directory. The browser loads Manrope from the same Worker. Its SIL Open Font License is served at `/OFL.txt`.

In a second terminal run `node verify.mjs` from this directory. Playwright and Chrome check live same-origin quotes against the displayed SOL, BTC and Tesla xStock prices, modeled payouts, direct links, browser isolation and rejected writes. At least one asset must have an offer. If the TSLA feed is unavailable, verification checks the disabled order instead. Use `pnpm test:browser` from the repository root against a practice build running on port 3917 to exercise deterministic market changes and outages without provider credentials.

## Publish

Keep `market.ts` beside the `worker.mjs` entry so Wrangler bundles the data route. Keep the `ASSETS` binding, `run_worker_first` and disabled HTML rewriting. Supply the secret via the interactive prompt on initial setup or rotation. Never put its value in Wrangler configuration, public variables or generated assets.

```sh
wrangler deploy --config wrangler.json --dry-run
wrangler secret put COINGECKO_API_KEY --config wrangler.json
wrangler deploy --config wrangler.json
node verify.mjs https://buffer.ansht.in
```
