# Buffer

[Try Buffer](https://buffer.ansht.in) with live CoinGecko prices and practice balances. Simulate settlement, provide liquidity and check the pool accounting in the same tab. [Watch the coin flip between SOL and BTC · 6 seconds](docs/preview.mp4?raw=1) · [Cloudflare build and verification](deploy/cloudflare/README.md)

Buy SOL or bitcoin and the first part of any fall is not yours for 30 days. The upside is capped instead of charging a fee.

A Buffer position is a cash-settled agreement in USDC. Losses inside the buffer are absorbed; gains are paid up to a cap that is quoted live and fixed when you buy. The other side is a pool funded by liquidity providers, which sets aside each position's largest possible gain the moment it opens, so it can always pay. Trading runs in a MagicBlock ephemeral rollup; the USDC stays in a vault on Solana.

Built for the Consumer track of the CoinGecko Long Tail hackathon on one stack: a Pinocchio program, a Rust service, a MagicBlock rollup, Privy login, CoinGecko data. Shared plumbing comes from `rollup-kit` (a sibling repository, depended on by path).

**13 Dec 2026 · Consumer preview.** Run `pnpm dev` with the program ID and mint unset and a CoinGecko Pro API key supplied as the server environment variable `COINGECKO_API_KEY`. The browser requests `/api/market` every minute. Choose SOL, BTC or [Tesla xStock](https://buffer.ansht.in/buy/TSLA) to see its current spot price and 30-day history. Its modeled cap uses annualized volatility estimated from those hourly prices. Opening a position locks its entry price and cap. The slider sets a hypothetical price at expiry so you can compare the payout against holding the asset. Missing or stale quotes disable new positions for that asset.

Positions lets you deposit and withdraw practice cash, manage up to eight positions, request or cancel an exit and simulate settlement. Early exits and pool share values use the latest spot and volatility. Earn lets you supply and redeem shares. Status reconciles all $12,000 of practice capital. A session journal with the market inputs needed to replay those actions expires 20 hours after the first action. You can clear it sooner with Reset practice. Practice mode never requests a signature.

How it works includes a separate calculator for 7 and 30 days, three buffers, adjustable volatility and tokenized Tesla (Tesla xStock). It defaults to realized volatility when available. Moving the volatility slider substitutes your own assumption. The zero-drift model uses a 45 basis point budget and the service’s volatility stress band. A modeled cap below 2% produces no quote. Only the 30-day terms on the home page open practice positions. Tesla xStock uses a 10% buffer and the token’s own price feed. It has no on-chain listing, ownership rights or dividends in this simulation. The configured network and hedge backtest still support only SOL and BTC.

On a configured network, the Positions page opens the account on the first deposit, shows available wallet funds and pending withdrawals, and blocks paused or unaffordable transfers. For a devnet test mint only, set NEXT_PUBLIC_CLUSTER=devnet and NEXT_PUBLIC_ENABLE_FAUCET=1 with FAUCET_KEYPAIR_JSON on the server to enable the test-token button. Pool redemptions accept a percentage of the shares and show the expected payment before signing.

The hosted app uses practice balances. Live deposits and trading are disabled there. The configured app offers email login only and requests an embedded Solana wallet. Wallet creation is off in Privy, so orders and transfers stay disabled without a linked embedded wallet. The [local signed browser check](docs/runbook.md#check-the-browser-and-on-chain-receipts) uses disposable wallets and a local identity issuer. Real Privy signing still needs verification. The backtest supports only 30-day SOL at 10% and BTC at 5%, with a hedge. The hedger runs on paper. Do not use real funds.

[One-minute walkthrough](docs/buffer.mp4) · [English captions](docs/buffer.srt)

The earlier video shows SOL and bitcoin practice positions with synthesized narration. Screenshots and videos use earlier example quotes. The hosted app calculates its own quotes from the live feed.

| | |
| --- | --- |
| ![The home page](docs/screenshots/home.png) | ![Buying SOL](docs/screenshots/buy-sol.png) |
| Choose an example asset. | Review the sample SOL quote and payoff. |
| ![How it works](docs/screenshots/how.png) | ![Status](docs/screenshots/status.png) |
| Compare terms and review risk. | Check all practice balances and locked capital. |
| ![Positions](docs/screenshots/positions.png) | ![Pool](docs/screenshots/earn.png) |

Captured with Chrome against a local production build in practice mode. Browser tests supply deterministic market fixtures so captures contain no provider data. Run `CAPTURE_DIR=docs/screenshots pnpm test:browser` to refresh these images.

## Setup

Needs Rust, the Solana CLI with `cargo-build-sbf` (4.5.0 and platform-tools v1.57 were used), Node 24.10 or later and pnpm 10, and the `@magicblock-labs/ephemeral-validator` npm package installed globally for the delegation tests.

```sh
# rollup-kit must sit next to this repository, with its TypeScript built:
#   <dir>/rollup-kit   <dir>/buffer
(cd ../rollup-kit && pnpm install)
npm i -g @magicblock-labs/ephemeral-validator@2.0.3    # MagicBlock's real delegation program, for the tests

export CARGO_INCREMENTAL=0
export PATH="$HOME/.local/share/solana/install/active_release/bin:$PATH"
cp .env.example .env    # names only; fill what you use. Nothing below needs a value.

# The program and its tests
cargo build-sbf --manifest-path programs/buffer/Cargo.toml --features bpf-entrypoint --sbf-out-dir target/deploy
REQUIRE_REAL_DLP=1 cargo test -p buffer --features runtime-tests   # 22 unit + 113 on the built .so
cargo test -p pricing -p bufferd                                   # 23 + 63 (5 more need a key, below)

# The client, the app and its checks
pnpm install
pnpm test                 # 80 app, client and route checks plus 3 script checks
pnpm typecheck
pnpm build                # Next.js production build
pnpm start -p 3917 &      # then:
node scripts/check-attribution.mjs http://127.0.0.1:3917
pnpm test:browser          # Chrome with fixture quotes, no program or mint configured
bash scripts/signed/run.sh # Chrome, Next.js relay and local Agave validator
bash scripts/signed/run.sh settle  # Surfpool 1.7, expiry and fallback on a local clock
bash scripts/check-bundle.sh
bash scripts/secret-scan.sh

# Dry runs: print every instruction, read no key, need no network
node scripts/init.mjs
node scripts/devnet-e2e.mjs
node scripts/devnet-live.mjs
node scripts/local-e2e.mjs

# The whole path on a local MagicBlock rollup (about 8.7 GB free, 14.4 GB for the fixing; one run at a time): docs/runbook.md

# With a CoinGecko key (COINGECKO_API_KEY, COINGECKO_PLAN=pro) in the environment:
cargo test -p bufferd live -- --ignored --nocapture                # 4 REST tests and one live stream check
cargo run -p bufferd -- backtest --asset solana --days max --from 2021-01-01 --buffers 5,10,20 --edges 0,35,100 --no-margin-too
```

`docs/runbook.md` covers deploying and running; `docs/architecture.md` the accounts, the 32 instructions, the arithmetic and the invariants; `docs/backtest.md` the backtest and the edge; `docs/cost.md` rent, commits and the CoinGecko budget.

### Configured quote checks

Run `pnpm test:quotes` from a clean checkout with dependencies installed and Chrome available. This rebuilds the app with the public program, validator and mint from the ABI fixture, then starts a temporary server on loopback port 3926. Rebuild before returning to practice mode. Playwright supplies the account data and blocks external traffic. It checks the cap and payoff for both assets, stale marks, expired prices, unavailable RPC responses and a stalled request. A failed read clears the affected balances and quotes. The app polls again automatically. No wallet is connected.

## What is verified and what is not

| Claim | How it was checked (10–12 Dec 2026) |
| --- | --- |
| The program builds for SBF (125 KB) | `cargo build-sbf`, cargo-build-sbf 4.5.0, platform-tools v1.57 (Equinox pins 4.1.0 and v1.54; not tried) |
| Every instruction runs with its refusals, in local mode | `REQUIRE_REAL_DLP=1 cargo test -p buffer --features runtime-tests`: 135 passed, 113 of them LiteSVM tests on the built `.so` across custody, buy and settle, exit, pool and checkpoint, plus 22 unit tests |
| Nobody can block the board or the sample crank by funding an address first | Before round 5 both addresses were known in advance (`["board"]`; a crank seed of the slot and listing id), and a LiteSVM test showed a stranger's lamports there refusing `InitBoard` and `ScheduleSample` with `AddressTaken` on every try (0f67dad). Now each is made at a nonce the keeper picks, kept by its parent (the checkpoint account, the series): a funded nonce is refused and the next one makes the account (`runtime_rollup`), and every instruction finds the board through the checkpoint's nonce, whatever it is (`runtime_buy_settle`; mutations of each new line caught). On the local rollup see below |
| Only the program's upgrade authority can initialise it | `InitConfig` takes the program's ProgramData account and calls rollup-kit's `require_upgrade_authority` first (`runtime_custody`: another program's ProgramData, a non-loader account, another signer, the authority not signing and disabled upgrades are each refused, and nothing is created). On the local rollup a stranger's `InitConfig` is refused with `Unauthorized` before the authority's goes through |
| A pool redemption request cannot be kept as a standing exit | before the fix a request made 30 days earlier still redeemed (a failing test first); now a request can be completed for a day after its delay and then lapses (`RedeemExpired`). `runtime_pool` pins the month-old refusal and both edges of the window, and fails when the lapse is removed from the program (checked on 11 Dec 2026) |
| No instruction takes an account it should refuse | `runtime_substitution.rs`: every account slot of 30 of the 32 instructions (not the two one-time initialisers), filled in turn with every other account of the test world (another signer for a signature), the instruction's own other accounts included, is refused unless the slot is unread in local mode or the substitute holds the same role. Two mutations (no vault check in `Deposit`, no reporter check in `FillExit`) were each caught |
| Delegation on create works against MagicBlock's real delegation program | 3 of the 16 rollup-mode tests load `DELeGG...so` from the installed `@magicblock-labs/ephemeral-validator` 2.0.3 package; with `REQUIRE_REAL_DLP=1` a missing binary fails the run instead of skipping. The other rollup-mode tests (commits, the payout action, release, the ephemeral board, the sample crank) run against rollup-kit's mock Magic program and a recorder in Hydra's place, each recorded call compared with the official crate's serialisation |
| The whole path on MagicBlock's own rollup software, on this machine | `scripts/local-e2e.mjs` on rollup-kit's `scripts/local-rollup.sh`: a local `mb-test-validator` with MagicBlock's programs, the rollup (`ephemeral-validator` 2.0.3, 50 ms slots) and Hydra's `hydra-cranker`. On 11 Dec 2026, on `@solana/kit` 8.6.0: plain 30 of 30 checks, `--crank` with the crank runner 36 of 36, `--fixing` 33 of 33 and `--fixing --crank` 39 of 39. Delegation on create and the rollup picking the accounts up; the fee payer's top-up arriving 251 to 253 ms after the mainnet transaction; the ephemeral board (220,032 lamports); a buy refused with `CapBelowMin`, one bought and exited; checkpoints landing on mainnet in about 250 ms; the withdrawal commit and its payout action; `PayWithdrawal` by hand paying nothing twice; the vault holding exactly what is owed. Costs and timings in `docs/cost.md`. Round 5 (11 Dec 2026, the board and the crank at a nonce): plain 31 of 31, `--crank` 38 of 38, and `--crank --squat` 41 of 41, in which a stranger funded the board's and the crank's old fixed addresses and the address of the first nonce tried for each (refused with `AddressTaken`, the next nonce made each) and then their addresses once they existed (the board took a price and the crank its samples). Devnet is still untested |
| A series fixes, settles and pays a gain on the rollup | `--fixing` (11 Dec 2026): a second position (100 USDC, 10% buffer, struck at 150) through its whole 30-minute window. The script's 108 samples landed in 1 ms (median), none refused; `Finalize` at expiry made the fixing the average (151 USDC); `SettlePosition` paid the payoff (100.666666 USDC); the checkpoint carried it to mainnet and the user was paid 300.666666 USDC there, the vault left holding exactly what is still owed. With `--fixing --crank` Hydra alone took the samples (below) and the same settlement and payout followed. Before these runs `Finalize`, `SettlePosition` and a gain's payout had run only in LiteSVM  Not re-run at round 5's program: the launcher's disk guard refused `--fixing` three times (it asks 14.34 GB free for a 35-minute run and found 12.68 to 12.73 GB). At round 5 the fixing's sampling, `Finalize` and `SettlePosition` through the nonce'd board ran in LiteSVM, and the crank's first samples on the rollup (`--crank`) |
| One user cannot drain the fee payer with withdrawal requests | the round-2 review's finding, proved in LiteSVM before the fix (20 one-atom requests had the checkpoint account pay for 20 commits) and bounded: one paid withdrawal commit per user per checkpoint period (`runtime_rollup`, the property walk; two mutations caught). On the local rollup the first request's commit with its action cost the checkpoint account 6,000 lamports; six more in the period cost it 0 and committed nothing; the next checkpoint carried them and `PayWithdrawal` paid them, once |
| Hydra's crank samples the fixing on its own | on the local rollup with Hydra's crank runner. Before the fix Hydra ran the crank the moment it was created, 30 s before its window, got `OutsideWindow` ten times in about half a second and parked it for good: 0 samples. The crank now sends `Sample` in a quiet form that ends without a change when a sample is not due (`runtime_buy_settle`); with it Hydra took three samples within 19 s of the window opening, nobody else sending `Sample`, and the runs at a stale price afterwards did not park it. With rollup-kit's start slot (11 Dec 2026) the crank's first run is one interval after it is made (it used to run twice at once, and on a rollup at slot millions it would have spent every run in a burst before the window). Over a whole window (`--fixing --crank`): scheduled a minute early, it ran 180 times exactly 200 slots (10.0 s) apart, skipped quietly until the window opened, was never parked, and alone took the 108 samples in 1,070 s; its 225-byte account cost the checkpoint account 9,120 lamports and its runs nothing more  Round 5: the crank runs every 100 slots, half the sample spacing, and 744 times. At 200 slots, equal to the spacing, a LiteSVM test that plays Hydra's runs with nobody else sampling showed a window ending short of its 108 samples whenever slots were not exactly 50 ms: 85 to 105 at 25 to 48 ms (Hydra measured 44 ms locally), 90 at 100 ms; at 100 slots it fixes the series by expiry at every slot time from 25 to 100 ms. On the local rollup (`--crank`, 50 ms slots) the 258-byte crank ran once an interval from 100 slots after it was made and took three samples 19 to 22 s into the window |
| The money invariants hold over random histories | `runtime_property.rs`: eleven seeded walks of 300 steps over deposits, buys, exits, fixings, fallbacks, pool moves, fees, checkpoints, payouts from mainnet's copies (withdrawal requests that wait for a checkpoint included) and rollup resets, with a reporter and keeper that also attempt what they must not be able to do |
| An early exit pays no more than the payoff at purchase, up to half a lock after 15 days | `position.rs` unit tests and `runtime_exit.rs` (a fill above the ramp right after buying is refused; halfway through the ramp a quarter of the lock is the most). Three one-line mutations of the ramp (always half a lock, no recorded life, no upper clamp) were each caught |
| The exit ceiling does not cap honest exits, and the pool mark range is as tight as the program can check | `cargo test -p bufferd quoter`: Black-76 marks at 60 to 120% volatility, prices 30% either side, every age: never capped with volatility unchanged or higher; capped by under 6% of the lock after a quarter less volatility, under 30% after it halves, and only before the ramp ends; honest pool marks reach within 1% of both mark bounds (`docs/architecture.md`) |
| The TypeScript client matches the program byte for byte | `abi_fixtures.rs` writes one successful instruction of each of the 32 kinds, account bytes, layouts, constants and payoffs from a LiteSVM run; `pnpm test` rebuilds and decodes them, and the Rust test fails when the fixture is stale |
| The service's decisions | `cargo test -p bufferd` runs 63 offline tests covering the rollup destination check, risk limits, hedger, quoter (fair and quoted caps, the edge parameter), keeper (including the fee payer's top-up, which no longer sends another while one is still landing, and the checkpoint it brings forward for withdrawals waiting on their ticket: it used to leave them for the hourly one, then brought one forward on every 10 s pass for a one-atom request; now no sooner than five minutes after the last, each with a failing test first), market readings, backtest and its edge sweep |
| The keeper pays no fee for a payout that cannot land | Round 4's review suspected it; a keeper pass against a JSON-RPC stand-in showed it first: an owner owed 100 USDC with no USDC token account got a `PayWithdrawal` sent on every pass, and feed-kit sends with `skipPreflight`, so each lands as a failed transaction and costs its fee. On the local rollup (`local-keeper.mjs`, before the fix): 32 failed transactions of the keeper's in 326 s, 160,000 lamports. Now the keeper reads each owner's token account and sends nothing while withdrawals are paused or to one that is closed or frozen |
| `scripts/deploy.mjs` builds and tests what it deploys | Round 4's review suspected step 2; run as printed with a throwaway id it failed: the tests were built without the id and loaded the deployable binary at the placeholder, so all 112 LiteSVM tests were refused with `IncorrectProgramId`. Now step 1 builds into `target/release-<id>` and step 2 tests that binary built with the same id; run as printed: 133 passed |
| bufferd decodes every CoinGecko response it uses | `cargo test -p bufferd live -- --ignored` with a paid key: 4 REST tests and one live stream check, all passed. `simple/price` with update times; on-chain prices of wSOL and cbBTC within 1% of them; 30 days of hourly closes (721 bars) giving a volatility; the daily history back before 2021; SOL and BTC perpetuals in `/derivatives` (19 and 50) all carrying funding and open interest. The decoders are feed-kit's, which has its own live tests |
| The backtest on six years of data | `bufferd backtest` with the key, daily closes from 2021 for SOL and bitcoin, 30 day terms, buffers 5/10/20%, eight edges, margin on and off, 0% and 10% hedge funding: four calls. The table and a recommendation are in `docs/backtest.md`; only derived statistics are stored |
| The pricing maths | `cargo test -p pricing`: 22 tests and golden vectors the client's `mark.ts` reproduces |
| The app builds, serves, and attributes its data | `pnpm build` (Next 16.3.5, 9 routes; rebuilt on `@solana/kit` 8.6.0 on 11 Dec 2026, checks passed again); `next start` on a private port; `node scripts/check-attribution.mjs`: 25 checks passed (every page answers 200 and links "Data by CoinGecko API" and "On-chain data provided by GeckoTerminal"; the API routes refuse an unknown asset, a relay without a key or a login, and a faucet without a key). `features/buffer/attribution.test.ts` fails if a page, or a card that shows market data, lacks the attribution |
| No secret reaches the browser | `bash scripts/check-bundle.sh` after `pnpm build`, run twice: once built with no keys, once built with the CoinGecko key in the environment. Neither found a secret's name or a key-shaped string in the 190 client files, nor the key's value anywhere in the shipped build (`.next` without its cache). Turbopack had written the key's value into its local build cache (`.next/cache`, never served); the script deletes that cache when it finds a secret there, and it did |
| bufferd runs against the rollup | `scripts/local-keeper.mjs` on the local stack (11 Dec 2026), 15 of 15: the script only sets up and watches. bufferd's keeper topped the fee payer up from mainnet (250,000,000 lamports, in the rollup 754 ms after it started) and created the board; its reporter posted prices; after a pool deposit the keeper listed a 30-day SOL series and the quoter quoted it; the keeper checkpointed the provider; a user's first withdrawal was paid by its action, and the six requests after it, which wait for a checkpoint, were carried by the keeper's checkpoint and paid by its payout pass 19.3 s after the last of them (that keeper checkpointed on the next pass; re-run the same day with the five-minute floor, 15 of 15: the keeper's checkpoint came 300 s after the provider's and the waiting requests were paid 309.5 s after the last of them, with one top-up sent); `/status` showed the top-up and `/healthz` answered 200. CoinGecko's key was in the launcher's environment only  Round 5 (11 Dec 2026): 16 of 16 at f31c4dd, the keeper making the board at a nonce and the reporters finding it through the checkpoint account; a user who closed his USDC token account before asking for 50 USDC back cost the keeper no transaction in 326 s (before the fix: 32 failed `PayWithdrawal` transactions, 160,000 lamports) |
| The kit's additions are used, not copied | `Data.i32`, `decodeRelayRequest` and `coSign` (the relayer now checks the owner's signature cryptographically; a forged signature is refused, mutation-checked), feed-kit's `market_chart`, `derivatives`, `MarketChart` and `DerivativeTicker`. The local copies are deleted |

### Hosted devnet rehearsal · 13 December 2026

[Program 8ceWva1v3vLf9c6xCVaRfggi8nHaqp277f7ZAnJttcwn](https://explorer.solana.com/address/8ceWva1v3vLf9c6xCVaRfggi8nHaqp277f7ZAnJttcwn?cluster=devnet) passed 134 deployment-specific checks. Its downloaded binary matched the tested build. On MagicBlock devnet-as, `bufferd` posted live CoinGecko data and quoted the SOL series. A fresh wallet [deposited 12,100 test tokens](https://explorer.solana.com/tx/2SHKjXNsa9VaogJiTjkvRAd7BygdCzQKhFc46H5a93kC8XnH1RUKfaZP54kG99iEhwwmrg5UAuWmTKQoWRdfiLxS?cluster=devnet), supplied 12,000 to the pool, bought 50 with a 10% buffer and exited early. The [payout](https://explorer.solana.com/tx/WX7AfzRi2YRYiadrshcguV35UcxdR12UDhK2VbW8wfb9nCLAZi7X9Ye753bZJDJMTZCq22E7zjJT3C9uzYdM5Zv?cluster=devnet) returned 98.925299 test tokens. A [retry](https://explorer.solana.com/tx/3Q6B2hzyHdH7D3mbgoZKoBRbYw82RgsV2VFfnoLgnRH3LyVQikhYdsbLtiH1ubDEoJYrxfqPGL38KK6W96GZyjHU?cluster=devnet) left that balance unchanged. The ephemeral board was absent on Solana before and after the trade. The daemon ran for this rehearsal only. The public website stays in practice mode.

Still unverified

* Hosted expiry sampling, settlement after 30 days, paid commits beyond the free allowance and a validator restart.
* The funding interval: `/derivatives` reports a funding rate per interval of each venue and does not say how long the interval is. The quoter's drift assumes 8 hours (it is off unless `QUOTE_USE_FUNDING=1`, and the backtest priced without it).
* Privy: the login, the embedded wallet signing without a prompt, the relayer's token check (written from the documented token format) and its lookup of the user's wallet.
* A hosted browser connected to a funded devnet deployment. Both local browser commands generate fresh program IDs. The default program build still uses a placeholder.

## How CoinGecko API is used

CoinGecko is the only source of market data. The hosted practice site uses the same-origin [market endpoint](deploy/cloudflare/market.ts). It fetches USD prices with source timestamps from `/simple/price` and 30 days of hourly data from `/coins/{id}/market_chart`. The server reduces each chart to daily points and calculates the largest of a 30-day exponentially weighted estimate, a seven-day realized estimate and 80% of the last day’s realized volatility. The browser excludes spot quotes over three minutes old and histories over three hours old. No price is substituted when the feed fails. See the [Worker instructions](deploy/cloudflare/README.md) for cache limits and verification.

On a configured network, the Rust service and the app use the following sources.

| Data | Endpoint | Used for |
| --- | --- | --- |
| Optional live quotes | `CGSimplePrice` WebSocket with `CG_STREAM=1` | tick price checked against REST, and against the configured token feed when present |
| Spot price, every 10 s (30 s with streaming) | `/simple/price` | the board price every buy is struck at, every exit is bounded by and every fixing samples |
| 30 days of hourly prices, hourly | `/coins/{id}/market_chart` | the volatility every cap is priced from (the largest of a 30 day weighted, a 7 day and a 24 hour estimate, plus a margin) |
| On-chain token price, optional | `/onchain/networks/solana/tokens/multi/{addresses}` (GeckoTerminal) | a cross-check, or the posted price when configured: more than 1% from the spot price and nothing is posted |
| Perpetual funding, optional | `/derivatives` | the forward drift in the cap |
| 30 days of prices for the chart | `/coins/{id}/market_chart` through the app's proxy | the sparkline, cached 60 s |
| Daily history since 2021 | `/coins/{id}/market_chart?days=max&interval=daily` | `bufferd backtest`, which decided what is on offer and at what edge |

The terms forbid keeping API data beyond a 24 hour cache. The Rust service reduces responses in memory and posts values to one ephemeral rollup account (the board) that is overwritten every few seconds and cannot be committed to Solana. Solana holds only the product's own outcomes. Service calls run inside a per-minute and monthly budget that refuses to start a polling plan the key cannot carry (`docs/cost.md`). Test fixtures keep the real shape of a response with invented values. Every page links "Data by CoinGecko API" and "On-chain data provided by GeckoTerminal". Practice quotes use only the CoinGecko API.

The backtest (`docs/backtest.md`) set the product's limits. An unhedged pool lost in every case, so the pool is hedged. The gap between the fair cap and the quoted cap is mostly the volatility margin, not the edge: SOL 10% has a median fair cap of 17.0% and quotes 10.5% at the default 35 bps edge, 11.8% at no edge at all. The edge is now one parameter (`QUOTE_EDGE_BPS`), the status endpoint shows the fair cap beside each quoted cap, and the recommendation is 50 bps with the margin kept.

Before a mainnet launch, settling money on CoinGecko prices needs either a written agreement or a second source (the `settle_source` byte per asset is there for that).

## How Solana is used

* **Custody on Solana.** `Config`, the USDC vault and each user's `Receipt` never leave Solana. Only `Deposit` moves USDC in, and only `PayWithdrawal` and `CloseAccount` move it out, to the owner's own token account.
* **Trading in the rollup.** `User`, `Ticket`, `Pool`, `SeriesTable` and `Checkpoint` are created on Solana and delegated in the same instruction. Buying, exits, the fixing, settlement and pool moves happen in the rollup with no prompt and no fee for the user.
* **Checkpoints.** State returns to Solana as one instant: each changed user, then the series table, the pool, and the checkpoint account last. Solana pays a withdrawal only up to what a complete checkpoint vouches for, so a rollup reset can neither pay twice nor pay a gain it undid.
* **A post-commit action.** `RequestWithdrawal` commits the ticket with `PayWithdrawal` as its action, for a user's first request of a checkpoint period: the checkpoint account pays for the commit, so later requests that period wait for the next checkpoint, which commits the ticket, and are paid then. The action is not atomic with the commit, so the payout is permissionless and idempotent and the keeper retries it.
* **A delegated fee payer.** The checkpoint account pays every commit in the rollup. `scripts/init.mjs` tops it up once after creating it, and the keeper keeps it above a floor from mainnet with MagicBlock's delegated lamports transfer; `/status` shows its rollup balance.
* **A Hydra crank** samples the settlement price every 10 seconds through the last 30 minutes of a series, running every 5 seconds so a run skipped as too soon is followed within 5; anyone can send the same instruction if it does not. Hydra parks a crank after 10 failed runs in a row, so the crank's `Sample` skips quietly whatever is not due.
* **An ephemeral account** holds all market data (above).
* **Addresses nobody can block.** The rollup creates the board and each crank itself, and anyone who funds such an address on Solana first stops it (the rollup then refuses to create there). So each is made at a nonce the keeper picks at random, kept by the account that pays for it (the checkpoint account keeps the board's, the series its crank's), and everything finds them through it; a nonce someone funded is refused (`AddressTaken`) and the keeper tries another.
* **A relayer** (a Worker route) pays the fee and rent of a new user's `OpenAccount` and `Deposit`, and nothing else.

## Built from 1 Dec 2026

Everything in this repository was written in the hackathon window: the first commit is from 9 Dec 2026 and the last from 11 Dec 2026 (`git log`). That covers the program, the pricing crate, the service, the TypeScript client, the app, the Worker routes, the scripts, the tests and the docs. On 10 Dec: the backtest reproduced with a key and the edge table, the explicit edge and fair caps on the status endpoint, the fee payer's top-up, the exit ramp, the live CoinGecko tests, `scripts/local-e2e.mjs`, the attribution and the bundle checks; then the runs on a local MagicBlock rollup and what they led to (the bound on withdrawal commits, the crank's quiet `Sample`). On 11 Dec: rollup-kit's round 4 adopted (the crank's first run one interval out, one commit intent for a record and its ticket, refusal codes from the kit), `InitConfig` only by the upgrade authority, redemption requests that lapse, `@solana/kit` 8.6.0, the whole fixing on the local rollup, and the keeper's checkpoint for withdrawals waiting on their ticket; then rollup-kit's round 5: the board and the sample crank at a nonce nobody can know in advance, and three fixes round 4's review suspected (the keeper's fee for payouts that cannot land, `deploy.mjs` testing a binary other than the one it deploys, the crank interval equal to the sample spacing).

It builds on two things: `rollup-kit`, written in the same window for all five Long Tail products, and Equinox v2, the author's earlier perpetuals engine on the same stack (not new), from which the custody, checkpoint and close logic were adapted.

## Layout

```
programs/buffer/     src/{lib,state,error,admin,custody,checkpoint,board,series,position,pool,payoff}.rs
                     tests/{common,runtime_custody,runtime_buy_settle,runtime_exit,runtime_pool,
                            runtime_checkpoint,runtime_property,runtime_rollup,runtime_substitution,
                            abi_fixtures}.rs
crates/pricing/      Black-76, volatility, the cap solver, marks; fixtures/golden.json
services/bufferd/    src/{main,service,risk,market,quoter,keeper,hedger,chain,backtest,live}.rs  deploy/bufferd.service
clients/buffer/      src/{constants,pda,accounts,instructions,errors,mark}.ts  fixtures/buffer.json  test/
features/buffer/     config, chain, signer, use-buffer, model (+ tests, the attribution check)
components/          app-providers (Privy), ui (the attribution)
app/                 /, /buy/[asset], /positions, /earn, /how, /status, api/{relay,chart/[asset],market,faucet}
worker/              relay and Privy token checks (+ test), env
scripts/             init, devnet-e2e, local-e2e, deploy (prints commands), check-attribution, check-bundle, secret-scan
docs/                architecture, backtest, cost, runbook, screenshots/
```

## Risks

* This is a structured product sold to retail, which is regulated in most places. It is a devnet preview and not an offer.
* The program is unaudited.
* The reporter is trusted inside on-chain bounds. An exit may be filled above the payoff at the current price by a time-value allowance that is nothing at purchase and half the position's lock after 15 days, and the pool's share price may be marked anywhere between the least and the most the pool can owe. A reporter key in the wrong hands also posts the prices: inside the move cap (0.5% plus 0.1% a second) it can raise a price by a position's cap in under a minute and fill a colluding buyer's exit at the whole lock, or hold the raised price through a fixing so every position settles at its cap. So it can cost the pool up to everything locked, at most 80% of its capital with the default limit; working with a provider, it can misprice deposits and redemptions inside the mark range. The program cannot check either more tightly without a second price source or a volatility it would have to trust the same reporter for; the answer is operational (a key in a TEE or a threshold signer, monitoring the posted mark against an independent one, the guardian's pause).
* REST prices can be a minute behind the market: someone who sees the market move first can buy at a stale strike. The optional WebSocket reduces latency but shares a provider with REST. An independent settlement source is still required before a real launch.
* The pool only works hedged, and the hedge here is a paper venue behind a trait. Even hedged, the backtested result at the default edge is +0.96% of notional a position on SOL 10% and +0.52% on bitcoin 5% before funding on the hedge (+0.60% and +0.09% under a 10% funding stress), against single positions that lost 8% to 16% on gap days.
* A rollup reset between the commits of one checkpoint is not handled (see the architecture document).

### Private CI

GitHub Actions checks out [rollup-kit](https://github.com/Ansh-699/rollup-kit) as a sibling directory at `be1a8d137b97467d72805eb9e292a1bfe6c7ac2d`. The repository secret `ROLLUP_KIT_SSH_KEY` holds a dedicated read-only key. To reproduce locally, clone the kit beside this project, check out the pinned revision and run `pnpm install --frozen-lockfile` in the kit first.
