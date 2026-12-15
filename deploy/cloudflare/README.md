# Buffer on Cloudflare

[buffer.ansht.in](https://buffer.ansht.in) is one Worker, `longtail-buffer`. It serves eight prebuilt Next.js pages with their navigation payloads, and the server routes those pages call. Everything runs on Solana devnet with test tokens that have no value. Balances, positions and the pool are read from Solana and the MagicBlock rollup by the browser; the Worker holds no account data.

The Worker's code is in [`worker/`](../../worker): `index.ts` routes, `relayer.ts` and `relay.ts` are the relayer, `faucet.ts` the faucet, `reads.ts` the read-only routes. `next dev` and `next start` serve the same handlers through `app/api`.

## Routes

| Route | What it answers |
| --- | --- |
| `GET /`, `/buy/SOL`, `/buy/BTC`, `/how`, `/status`, `/earn`, `/positions`, `/docs` | a captured page, or its navigation payload |
| `GET /buy/sol`, `/buy/btc` in any other case, and `/buy` | 308 to the page as it is spelled, or to `/` |
| `GET /icon.svg`, `/favicon.ico` | the site's icon, an SVG |
| `GET /api/market` | spot prices and thirty days of history for SOL and BTC, from CoinGecko |
| `GET /api/chart/{SOL,BTC}` | one asset's daily points and volatility, from the same cache. 502 when CoinGecko gave no usable month, 503 without `COINGECKO_API_KEY` |
| `GET /api/config` | `{cluster, programId, mint, validator, l1Rpc, erRpc, relayer, faucet}`: public values only |
| `GET /api/service` | bufferd's `/status`, reduced to `market`, `quotes`, `feePayer`, `reporters`, `checkpoint`, `edgeBps` and `attribution`; never its log. 502 when the service did not answer, 503 when `BUFFERD_STATUS_URL` is not set |
| `GET /api/relay` | `{relayer, opensLeftToday, txLeftToday}` |
| `POST /api/relay` | body `{transaction}`: a wallet's signed open with deposit, deposit or close. The relayer co-signs as fee payer and sends it, and answers `{signature, kind}` |
| `POST /api/faucet` | body `{owner}`: 1,000 test USDC to a wallet that holds less |

Any other page address is a 404 with a short HTML page that links back to the home page, the two Buy pages and How it works. An unknown `/api` path is a 404 with a JSON sentence. A method a route does not take is 405. A POST body is at most 6,000 bytes. A POST from another site's page is refused with 403: the `Origin` header's host must be the `Host` the request was sent to, and its scheme the site's (the scheme is not compared on `localhost` and `127.0.0.1`). That protects a visitor's browser and limits nothing: a script sends any `Origin` it likes, or none.

An error is a JSON body `{error}` with one sentence. The statuses mean the same on every route:

| Status | Meaning |
| --- | --- |
| 400, 403 | the request is malformed, or is not one the route accepts |
| 401 | the request carries a login that is not a live one |
| 413 | the body is over 6,000 bytes |
| 404 | there is no such thing here: an unknown path or asset, or the faucet on a build that is not devnet with `NEXT_PUBLIC_ENABLE_FAUCET=1` |
| 429 | a limit is reached, or the wallet already holds 1,000 test USDC |
| 502 | someone else did not answer or refused: Solana refused the transaction, bufferd or CoinGecko did not answer |
| 503 | this deployment cannot do it now: the database, a key or `BUFFERD_STATUS_URL` is not set, the faucet is empty, or its limits could not be read |

## The relayer and the faucet

A visitor's wallet holds no SOL. The relayer pays the fee and the rent of three kinds of transaction and nothing else, checked byte for byte against what the app's client builds for the wallet that signed (`worker/relay.ts`):

- `OpenAccount` together with a first `Deposit` of at least 20 USDC. An open on its own is refused.
- `Deposit`.
- `CloseAccount`, alone in its transaction. The rent of the three accounts returns to whoever paid it at `OpenAccount`, which is the relayer.

The faucet sends one transaction that it pays and signs alone: it creates the wallet's token account if there is none and transfers 1,000 test USDC from its own token account. It is not the mint's authority and never mints, and it transfers no SOL. It refuses a wallet that already holds 1,000, and answers 503 "The faucet is empty." when its reserve is under one grant.

### The relayer's signature

Every limit protects the relayer's signature, so it leaves the Worker in two ways only: inside the transaction sent to the node, and in the answer for a row marked `sent`.

- The relayer signs once, on the request that has just reserved the row. A repeat of a transaction is never signed again.
- A row is marked `sent` once the node did not refuse the transaction: it accepted it, or no answer came. Such a row is never deleted, so a signature that was given out is always counted.
- A repeat of a transaction that is still with the node is answered 202 `{}`, with no signature. The page then watches Solana for the effect and does not sign again.
- A transaction the node refuses at preflight was forwarded nowhere. Its row is deleted, and no answer ever carried its signature, so it cannot be completed and landed by someone else once it would pass.

The signed transaction does go to the node at `L1_RPC_URL`. Whoever runs that node could land a transaction it reported as refused; use a provider you trust with that.

### Limits

The limits are rows in a D1 database (binding `DB`, schema in [`worker/migrations/0001_init.sql`](../../worker/migrations/0001_init.sql)). Each is enforced by one conditional `INSERT … SELECT … WHERE` that reserves a row before the key signs; a send the node refuses deletes the row. A relayed transaction's row is keyed by the SHA-256 of its message, so the same transaction sent again reserves nothing and, once it was sent, is answered with the same signature. A refusal is a 429 with a sentence.

| Variable | Default in the code | Hosted, in `wrangler.json` | What it caps |
| --- | --- | --- | --- |
| `RELAY_DAILY_OPENS` | 5 | 30 | new accounts per UTC day |
| `RELAY_OPENS_PER_WALLET` | 1 | 1 | open accounts a wallet holds at a time |
| `RELAY_DAILY_TX` | 200 | 200 | relayed transactions per UTC day, of every kind |
| `RELAY_TX_PER_WALLET_DAY` | 10 | 10 | relayed transactions per wallet per UTC day |
| `FAUCET_DAILY_GRANTS` | 10 | 40 | grants per UTC day; a wallet gets one a day |

`GET /api/relay` answers how many of the day's new accounts are left. The pages show that number beside "Open account and deposit" and before a wallet is connected, and say so plainly when it is 0.

A wallet's open account keeps its place until Solana no longer shows the wallet's receipt: the Worker reads it when the wallet asks to open again, once the earlier open is 150 seconds old or a close was relayed after it. A relayed transaction whose answer was lost, or whose request was cut off after the relayer signed, stays counted until the day ends.

### What a day can cost

Wallets are free to make, so the per-wallet limits only keep one visitor from taking the day. What bounds the spend is the daily limits. The figures below are Solana devnet's on 14 Dec 2026, asked of the cluster (`getMinimumBalanceForRentExemption`, and the lamports held by the one account open that day); `node verify.mjs` asks again and prints them with the limits in `wrangler.json`.

| | Lamports |
| --- | --- |
| One signature | 5,000 |
| A token account, 165 bytes | 754,475 |
| An open account's receipt, user account and ticket (96, 512 and 80 bytes) | 2,760,400 |
| The delegation program's two records and two metadata accounts for the user account and the ticket | 6,264,000 |
| An open account in all | 9,024,400 |

**The relayer**, per UTC day at the hosted limits (30 new accounts, 200 transactions), at most:

- 2,000,000 lamports of fees, spent for good: 200 transactions of two signatures. No transaction it accepts can carry a priority fee.
- 270,732,000 lamports of rent held in 30 new accounts, 9,024,400 each. With the 10,000 fee of its transaction, an open takes 9,034,400 lamports from the relayer up front. `CloseAccount` returns the 2,760,400 of the three accounts to the relayer, and nobody else can receive them. Of the 6,264,000 of the delegation records, 125,040 came back to the relayer when an account left the rollup and 6,138,960 stayed with the delegation program (one open and close observed on 14 Dec 2026; `docs/cost.md` links the transaction). So a closed account costs the relayer about 6,158,960 lamports for good, fees included, and a wallet that never closes its account keeps all 9,024,400 held.

That is 272,732,000 lamports, about 0.273 SOL, a day at most. If every account is closed again, 184,168,800 (30 times 6,138,960) stay with the delegation program and up to 2,000,000 are fees, so about 0.186 SOL of the day is gone for good and the rest returns. A visitor gains no SOL from the relayer, but can cost it this much.

**The faucet**, per UTC day at the hosted limit of 40 grants, at most 30,379,000 lamports, about 0.030 SOL, and 40,000 test USDC: each grant is one signature (5,000) and, for a wallet without a token account, that account's rent (754,475). The rent can be taken: a recipient can move the tokens out, close the token account and keep its 754,475 lamports, and do it again tomorrow or from another wallet today. Up to 30,179,000 lamports a day can leave the faucet this way. `FAUCET_DAILY_GRANTS` is the bound.

**What the two keys must hold.** On 14 Dec 2026 at 18:05 UTC both were refilled: the relayer holds 1.5 SOL (1,500,000,000 lamports) and the faucet 0.4 SOL and 400,000 test USDC. A day at the limits needs 0.273 SOL in the relayer, and 0.030 SOL and 40,000 test USDC in the faucet, so the limits above are covered for about five days in the relayer if every account opened is closed again, and for ten days in the faucet. A relayer that runs out refuses nothing by itself: the node refuses the transaction at preflight, and the visitor is told that Solana refused it while the page still counts sponsored accounts as left. So fund before raising the limit. For three full days at the limits: the relayer at 0.85 SOL, the faucet at 0.1 SOL and 120,000 test USDC (`docs/runbook.md`, "Devnet setup").

Without the database, `RELAYER_KEYPAIR_JSON` or `FAUCET_KEYPAIR_JSON`, the relayer and the faucet answer 503 with a sentence and every other route works. The Worker can therefore be deployed before they exist.

## Configuration

`devnet.env` holds the public values the pages are built with. `wrangler.json` repeats those the routes need as `vars`, with `BUFFERD_STATUS_URL` and the limits. Keep the two files in step: `verify.mjs` compares `/api/config` with `devnet.env`.

Secrets are set with `wrangler secret put <NAME> --config wrangler.json` and are never written in Wrangler configuration, public variables or generated assets:

| Secret | Use |
| --- | --- |
| `COINGECKO_API_KEY` | the Pro API key behind `/api/market` and `/api/chart` |
| `L1_RPC_URL` | where the relayer and the faucet read Solana and send. Without it they use the public `NEXT_PUBLIC_L1_RPC_URL` |
| `RELAYER_KEYPAIR_JSON` | the relayer's key, a `solana-keygen` JSON array |
| `FAUCET_KEYPAIR_JSON` | the faucet's key, a `solana-keygen` JSON array |

The database is created once and its id replaces the zeros in `wrangler.json`:

```sh
wrangler d1 create longtail-buffer
wrangler d1 migrations apply longtail-buffer --remote --config wrangler.json
```

## Market data

`/api/market` reads the `COINGECKO_API_KEY` secret for the Pro API and uses a fixed set of assets and endpoints. Browser headers and query parameters never reach CoinGecko.

- One `/simple/price` request retrieves SOL and BTC prices with source timestamps. The Worker caches the normalized prices for 75 seconds.
- Two `/coins/{id}/market_chart` requests return 30 days of hourly prices. The Worker keeps the annualized volatility estimate, last timestamp and one chart point per day for 30 minutes. It discards raw hourly prices. `/api/chart/{asset}` answers from this entry and makes no request of its own while it is warm.
- Concurrent requests in the same isolate share reads. Failures are cached for 20 seconds. Cache entries are local to an edge location, so traffic from additional locations can increase API usage. A continuously active location with warm caches uses approximately 1,250 successful provider requests per day. Monitor provider usage across all sites.
- A missing key or no usable quotes returns HTTP 503 with an empty market. Partial failures omit affected assets. HTTP responses to the browser use `Cache-Control: no-store`.

## Build

Install the pinned rollup-kit and app dependencies as described in the repository README. Run from this directory with Node 24, Python 3 and Wrangler available.

```sh
python3 prepare.py
wrangler deploy --config wrangler.json --dry-run
```

`prepare.py` builds the app with the values of `devnet.env` and nothing else from the caller's environment, and stops if the program id or the mint is missing or if `devnet.env` names anything that is not a `NEXT_PUBLIC_` setting. It runs the bundle checks, starts a temporary loopback server and captures every page and navigation payload into `public/`, with the icon. A page without the words "Solana devnet", or with "Practice mode", stops the build. The browser loads Manrope from the same Worker. Its SIL Open Font License is served at `/OFL.txt`.

To try the Worker on one machine, give `wrangler dev --local` a private dotenv file with the secrets and apply the migration to its local database:

```sh
wrangler d1 migrations apply longtail-buffer --local --config wrangler.json
WRANGLER_SEND_METRICS=false wrangler dev --local --config wrangler.json --ip 127.0.0.1 --port 8922 --env-file "$HOME/.config/longtail/buffer-worker.env"
```

## Publish and verify

Keep the `ASSETS` binding, `run_worker_first` and disabled HTML rewriting.

```sh
wrangler deploy --config wrangler.json
node verify.mjs https://buffer.ansht.in --read-only
node verify.mjs https://buffer.ansht.in
```

`verify.mjs` only asks: it sends no transaction and takes nothing from the faucet. Three of its requests are POSTs to routes that must refuse them with 405. It checks that every page carries the devnet notice and no practice mode, links its icon, and neither credits GeckoTerminal nor says "no fee or premium"; that an unknown address is a 404 page with a link home and `/buy/sol` is sent to `/buy/SOL`; that `/api/config` matches `devnet.env`, that `/api/service` shows a reporter that landed a price within 30 seconds, and that `GET /api/relay` names the relayer. With `--read-only` the relayer and the faucet are not judged, for a Worker deployed before its database and keys.
