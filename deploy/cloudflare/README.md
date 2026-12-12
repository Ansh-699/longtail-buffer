# Buffer Cloudflare practice site

https://buffer.ansht.in

All seven practice pages serve their prebuilt HTML and Next.js navigation payloads. Practice balances, positions and pool shares stay in session storage. Reloading a tab preserves them. This build has no wallet signing, live data, settlement, API keys or blockchain access. The Worker accepts only GET and HEAD.

## Rebuild and verify locally

From this directory, use a trusted release directory containing `buffer-practice.zip` and `SHA256SUMS`. The checksum check runs before replacing the generated `public/` directory. Only the web assets are staged.

```sh
python3 prepare.py ../../../releases
WRANGLER_SEND_METRICS=false wrangler dev --local --config wrangler.json --ip 127.0.0.1 --port 8922
```

In a second terminal run `node verify.mjs` from the same directory. This uses the project’s Playwright installation and Google Chrome. It checks the practice flow at mobile width, direct links, same-origin requests and rejected writes.

Use `wrangler.json` for the custom domain. The only deployed files are the bundled `worker.mjs` and `public/` assets. Keep the `ASSETS` binding, `run_worker_first` and disabled HTML rewriting so the Worker handles navigation.


## Publish the preview

Run these commands from `deploy/cloudflare` after building and verifying the local site. Wrangler uses the authenticated Cloudflare account and provisions the custom domain with TLS. This Worker requires no secrets.

```sh
wrangler deploy --config wrangler.json --dry-run
wrangler deploy --config wrangler.json
node verify.mjs https://buffer.ansht.in
```
