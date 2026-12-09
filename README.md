# Buffer

Buy SOL or bitcoin and the first part of any fall is not yours for 30 days. The upside is capped instead of charging a fee.

A Buffer position is a cash-settled agreement in USDC. Losses inside the buffer are absorbed; gains are paid up to a cap that is quoted live and fixed when you buy. The other side is a pool funded by liquidity providers, which sets aside each position's largest possible gain the moment it opens, so it can always pay. Trading runs in a MagicBlock ephemeral rollup; the USDC stays in a vault on Solana.

Built for the Consumer track of the CoinGecko Long Tail hackathon on one stack: a Pinocchio program, a Rust service, a MagicBlock rollup, Privy login, CoinGecko data. Shared plumbing comes from `rollup-kit` (a sibling repository, depended on by path).

**State on 9 Dec 2026: nothing is deployed.** There were no keys, so nothing here has touched devnet, mainnet, Privy or a paid CoinGecko plan. Everything below marked verified was proven by a command on this machine.

## What is verified and what is not

| Claim | How it was checked |
| --- | --- |
| The program builds for SBF (124 KB) | `cargo build-sbf`, cargo-build-sbf 4.5.0, platform-tools v1.57 (Equinox pins 4.1.0 and v1.54; not tried) |
| Every instruction runs with its refusals, in local mode | `cargo test -p buffer --features runtime-tests`: 82 LiteSVM tests on the built `.so` across custody, buy and settle, exit, pool and checkpoint, plus 21 unit tests |
| The money invariants hold over random histories | `runtime_property.rs`: three seeded walks of 300 steps over deposits, buys, exits, fixings, fallbacks, pool moves, fees, checkpoints, payouts from mainnet's copies and rollup resets, with a reporter and keeper that also attempt what they must not be able to do. 18 one-line mutations of the program were each caught by it |
| Rollup mode is well formed | `runtime_rollup.rs`, 13 tests: delegation on create against the real delegation program binary (a July 2026 build from MagicBlock's validator repository) and rollup-kit's mock; the board, commits, the payout action, release and undelegate against rollup-kit's mock Magic program, each recorded call compared with the official crate's serialisation; the sample crank against a recorder in Hydra's place |
| The TypeScript client matches the program byte for byte | `abi_fixtures.rs` writes one successful instruction of each of the 32 kinds, account bytes, layouts and payoffs from a LiteSVM run; `pnpm test` rebuilds and decodes them. The Rust test fails when the fixture is stale |
| The service's decisions | `cargo test -p bufferd`: 49 tests of the risk limits, hedger, quoter, keeper, market readings and backtest; its instruction encoders are rebuilt from the same fixtures |
| The pricing maths | `cargo test -p pricing`: 21 tests and golden vectors the client's `mark.ts` reproduces |
| The app compiles and serves | `tsc --noEmit`; `next build` (9 routes); `next start` answered 200 on every page and the API routes refused as designed. 13 vitest tests of the view model and the relayer's checks |

Not verified, because it needs devnet, a key or a browser:

* Everything a real rollup does: that delegations are picked up, commits land, the payout action runs, the ephemeral board exists and what it costs, the Hydra crank firing. The mocks only record what was sent.
* `bufferd run` against a cluster. `service.rs` compiles and is glue around tested functions; it has never read an account or sent a transaction.
* CoinGecko on a paid plan: the on-chain token endpoints and `/derivatives` (the funding rate is assumed to be per 8 hours). `bufferd backtest` ran once against the keyless API (90 days of hourly SOL prices, 9 Dec 2026: 21 positions, 10 of 31 days not quotable, median cap 2.4% at 60% volatility), which shows the command works and nothing more: the window is far too short. The M0 numbers in `risk.rs` come from the main session's run on six years of daily data.
* Privy: the login, the embedded wallet signing without a prompt, the relayer's token check (written from the documented token format) and its lookup of the user's wallet.
* The app in a browser, the vinext build for Workers (not installed), and both scripts with `--send`.
* A deployable program id: the program builds with a placeholder address nobody holds a key for.

## Setup

```sh
export CARGO_TARGET_DIR=<shared target directory>     # optional
export CARGO_INCREMENTAL=0
export PATH="$HOME/.local/share/solana/install/active_release/bin:$PATH"

# rollup-kit must sit next to this repository, with its TypeScript built:
(cd ../rollup-kit && pnpm install)

# The program and its tests
cargo build-sbf --manifest-path programs/buffer/Cargo.toml --features bpf-entrypoint --sbf-out-dir target/deploy
cargo test -p buffer --features runtime-tests      # 21 unit + 97 on the built .so
cargo test -p pricing                              # 21 + 1 golden
cargo test -p bufferd                              # 49
cargo check -p bufferd

# The client, the app model and the relayer
pnpm install
pnpm test                                          # 59
pnpm typecheck
pnpm build                                         # next build
bash scripts/secret-scan.sh

# After changing a layout, an error or an instruction
pnpm generate:fixtures

# Dry runs: print every instruction, read no key, need no network
node scripts/init.mjs
node scripts/devnet-e2e.mjs

# The backtest (one keyless CoinGecko call, or a file of the same shape)
cargo run -p bufferd -- backtest --asset solana --days 90 --term 30 --buffer 10 [--hedge-hours 1]
```

Configuration is by environment variable; `.env.example` lists the names. Deploying is described by `node scripts/deploy.mjs` and done by a person.

## How Solana is used

* **Custody on Solana.** `Config`, the USDC vault and each user's `Receipt` never leave Solana. Only `Deposit` moves USDC in, and only `PayWithdrawal` and `CloseAccount` move it out, to the owner's own token account.
* **Trading in the rollup.** `User`, `Ticket`, `Pool`, `SeriesTable` and `Checkpoint` are created on Solana and delegated in the same instruction. Buying, exits, the fixing, settlement and pool moves happen in the rollup with no prompt and no fee for the user.
* **Checkpoints.** State returns to Solana as one instant: each changed user, then the series table, the pool, and the checkpoint account last. Solana pays a withdrawal only up to what a complete checkpoint vouches for, so a rollup reset can neither pay twice nor pay a gain it undid.
* **A post-commit action.** `RequestWithdrawal` commits the ticket with `PayWithdrawal` as its action. The action is not atomic with the commit, so the payout is permissionless and idempotent and the keeper retries it.
* **A Hydra crank** samples the settlement price every 10 seconds through the last 30 minutes of a series; anyone can send the same instruction if it does not.
* **An ephemeral account** holds all market data (below).
* **A relayer** (a Worker route) pays the fee and rent of a new user's `OpenAccount` and `Deposit`, and nothing else.

`docs/architecture.md` has the accounts, the 32 instructions, the arithmetic and the invariants.

## How CoinGecko API is used

CoinGecko is the only source of market data, and the product does not work without it.

| Data | Endpoint | Used for |
| --- | --- | --- |
| Spot price, every 10 s | `/simple/price` | the board price every buy is struck at, every exit is bounded by and every fixing samples |
| 30 days of hourly prices, hourly | `/coins/{id}/market_chart` | the volatility every cap is priced from (the largest of a 30 day weighted, a 7 day and a 24 hour estimate, plus a margin) |
| On-chain token price, optional | `/onchain/networks/solana/tokens/multi/{addresses}` | a cross-check: more than 1% from the spot price and nothing is posted |
| Perpetual funding, optional | `/derivatives` | the forward drift in the cap |
| 30 days of prices for the chart | `/coins/{id}/market_chart` through the app's proxy | the sparkline, cached 60 s |
| Daily or hourly history | `/coins/{id}/market_chart` | `bufferd backtest`, the test that decided what is on offer |

The terms forbid keeping API data beyond a 24 hour cache. So: responses are reduced to a few numbers in memory and dropped, nothing is written to disk, and what is posted on chain goes into one ephemeral rollup account (the board) that is overwritten every few seconds and cannot be committed to Solana. Solana holds only the product's own outcomes. Calls run inside a per-minute and monthly budget that refuses to start a polling plan the key cannot carry (`docs/cost.md`). The app and the service's status endpoint say "Powered by CoinGecko" wherever the data shows.

The first-gate backtest on real CoinGecko daily closes (2021 to November 2026) set the product's limits, in `services/bufferd/src/risk.rs`: an unhedged pool lost on every case, so the pool is hedged; only buffers on which the hedged pool made money are sold (SOL 10%, bitcoin 5%); and open size per asset is held to what the worst backtested day may cost.

Before a mainnet launch, settling money on CoinGecko prices needs either a written agreement or a second source (the `settle_source` byte per asset is there for that).

## Layout

```
programs/buffer/     src/{lib,state,error,admin,custody,checkpoint,board,series,position,pool,payoff}.rs
                     tests/{common,runtime_custody,runtime_buy_settle,runtime_exit,runtime_pool,
                            runtime_checkpoint,runtime_property,runtime_rollup,abi_fixtures}.rs
crates/pricing/      Black-76, volatility, the cap solver, marks; fixtures/golden.json
services/bufferd/    src/{main,service,risk,market,quoter,keeper,hedger,chain,backtest}.rs  deploy/bufferd.service
clients/buffer/      src/{constants,pda,accounts,instructions,errors,mark}.ts  fixtures/buffer.json  test/
features/buffer/     config, chain, signer, use-buffer, model (+ test)
components/          app-providers (Privy), ui
app/                 /, /buy/[asset], /positions, /earn, /how, /status, api/{relay,chart/[asset],faucet}
worker/              relay and Privy token checks (+ test), env
scripts/             init, devnet-e2e, deploy (prints commands), secret-scan
docs/                architecture, cost, runbook
```

## Risks

* This is a structured product sold to retail, which is regulated in most places. It is a devnet preview and not an offer.
* The program is unaudited.
* The reporter is trusted inside on-chain bounds, and the bounds are wide. An exit may be filled up to the payoff at the current price plus half the position's lock, and the pool's share price may be marked anywhere between the least and the most the pool can owe. A reporter key in the wrong hands, working with a buyer or a provider, could take half a lock per position, again and again, until someone pauses trading. The program cannot price an option on chain to tighten this; it needs an operational answer (a key in a TEE or a threshold signer, a rate limit on fills) before real money.
* REST prices can be a minute behind the market: someone who sees the market move first can buy at a stale strike. A WebSocket feed and a second settlement source are the fix, and neither is built.
* The pool only works hedged, and the hedge here is a paper venue. Even hedged, the backtested edge is about 0.3% per position against single-position losses of 9% to 32% on gap days.
* A rollup reset between the commits of one checkpoint is not handled (see the architecture document).
