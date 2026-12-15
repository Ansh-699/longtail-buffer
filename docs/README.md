# Buffer docs

Buffer sells a 30-day position on the price of SOL or bitcoin, settled in test USDC. At expiry the first 10% of a fall in SOL is absorbed, and the first 5% for bitcoin. Beyond that the buyer loses what the asset loses, less those 10 or 5 points: the buffer is not a floor. Gains are paid up to a cap that is fixed at purchase. A pool of test USDC takes the other side of every position.

**It runs on Solana devnet with test tokens that have no value.** Custody is on Solana. Trading is in a MagicBlock rollup (`devnet-as`). Every balance the site shows is read from those two.

| What | Where |
| --- | --- |
| Live site | [buffer.ansht.in](https://buffer.ansht.in) · [Buy SOL](https://buffer.ansht.in/buy/SOL) · [Positions](https://buffer.ansht.in/positions) · [Status](https://buffer.ansht.in/status) |
| Program | [`8ceWva1v3vLf9c6xCVaRfggi8nHaqp277f7ZAnJttcwn`](https://explorer.solana.com/address/8ceWva1v3vLf9c6xCVaRfggi8nHaqp277f7ZAnJttcwn?cluster=devnet) on Solana devnet |
| Service status | [`https://api.ansht.in/buffer/status`](https://api.ansht.in/buffer/status) and `/healthz` |
| Code | [github.com/Ansh-699/longtail-buffer](https://github.com/Ansh-699/longtail-buffer) |

This page is the map. The deeper documents are [architecture](architecture.md), [backtest](backtest.md), [cost](cost.md) and [runbook](runbook.md), and the Worker has its own [README](../deploy/cloudflare/README.md).

## Contents

1. [System overview](#system-overview)
2. [End to end](#end-to-end)
3. [On chain](#on-chain)
4. [CoinGecko usage](#coingecko-usage)
5. [Off-chain services](#off-chain-services)
6. [Guards and failure modes](#guards-and-failure-modes)
7. [Deployment and configuration](#deployment-and-configuration)
8. [Run it locally, tests and CI](#run-it-locally-tests-and-ci)
9. [Limits](#limits)
10. [Deeper docs](#deeper-docs)

## System overview

Five parts. The browser reads Solana and the rollup itself. The Worker serves the pages and does what a browser cannot do alone: pay a fee for a wallet with no SOL, hand out test USDC, and pass on read-only data. `bufferd` is the only writer of market data. The program holds the money on Solana and runs the trading in the rollup.

```mermaid
flowchart TB
  U["Wallet set to devnet"] -->|signs| B["Browser: the Buffer pages"]
  B -->|"pages and /api routes"| WK["Cloudflare Worker"]
  WK --- D1[("D1: daily limits")]
  WK -->|"30-day chart"| CG["CoinGecko API"]
  WK -->|"reads /status"| SVC["bufferd on a VM"]
  SVC -->|"price and chart"| CG
  WK -->|"co-signs open, deposit, close"| L
  B -->|"Buy, exit, withdraw"| ER
  SVC -->|"prices, caps, fills, checkpoints"| ER
  subgraph L["Solana devnet"]
    P["Program: Config, vault, Receipt"]
  end
  subgraph ER["MagicBlock rollup devnet-as"]
    R["User, Ticket, Pool, SeriesTable, Checkpoint"]
    BD["Board: prices, volatility, caps"]
  end
  P -->|"delegate"| R
  R -->|"checkpoint, payout"| P
```

| Part | Where | What it does |
| --- | --- | --- |
| Program `8ceW…ttcwn` | Solana devnet, with five account kinds delegated to the rollup | custody, positions, the pool, checkpoints, payouts |
| `bufferd`, the Rust service | a VM, behind `https://api.ansht.in/buffer` | posts CoinGecko prices every 4 s, quotes the caps, lists the daily 30-day SOL and BTC series, fills early exits, runs checkpoints |
| Worker `longtail-buffer` | Cloudflare, at buffer.ansht.in | serves the pages, the relayer, the faucet and the read-only routes |
| MagicBlock rollup | `https://devnet-as.magicblock.app`, validator `MAS1Dt9qreoRMQ14YQuhg8UTZMMzDdKhmkZMECCzk57` | buying, exits, the fixing, settlement and pool moves; no network fee for the wallet |
| Test USDC | mint `9NoBAm4WJ5zhJ4BYGXD9L3PuNmJh12Uqzwm2A5UZr129`, 6 decimals | the only money in the system. The faucet hands out 1,000 at a time |

## End to end

### The main user journey

What a visitor does, and which layer each step touches. The wallet needs no SOL: the relayer pays the Solana fee and rent, and the rollup charges no network fee. The same steps ran on 14 Dec 2026 against the live site from script wallets that held 0 SOL (README, "The journey on devnet").

```mermaid
sequenceDiagram
  autonumber
  actor U as Visitor
  participant S as Site and Worker
  participant L as Solana devnet
  participant E as Rollup
  participant D as bufferd
  U->>S: Get 1,000 test USDC
  S->>L: Faucet transfer
  U->>S: Open account and deposit
  S->>L: Relayer pays fee and rent
  L-->>E: User and Ticket delegated
  U->>E: Buy, no network fee
  Note over E: strike and cap fixed
  U->>E: Request exit
  D->>E: FillExit at model value
  U->>E: Request withdrawal
  E->>L: Commit with PayWithdrawal
  L-->>U: Test USDC to the wallet
  U->>E: Release account
  U->>S: Close account
  S->>L: Rent back to the relayer
```

Held to expiry instead of exited, a position settles by itself: the keeper samples the board price every 10 seconds over the last 30 minutes, `Finalize` averages at least 108 samples, and `SettlePosition` pays the payoff into the owner's cash in the rollup. No fixing has run on devnet yet.

### The data path: CoinGecko to the rollup and back to Solana

CoinGecko's numbers enter the system in one place, `bufferd`, and land in one rollup account, the board. Two numbers derived from them, a position's strike and cap, are copied into the owner's `User` account at `Buy`, and a checkpoint writes that account to Solana.

```mermaid
sequenceDiagram
  participant CG as CoinGecko
  participant D as bufferd
  participant BD as Board
  participant P as Program in rollup
  participant L as Solana
  loop every 30 s
    D->>CG: /simple/price
    CG-->>D: spot prices
  end
  loop every hour, per asset
    D->>CG: /coins/id/market_chart
    CG-->>D: 30 days, hourly
  end
  D->>BD: PostPrice every 4 s
  D->>BD: PostQuotes, caps
  Note over BD,P: Buy copies strike and cap
  D->>P: Checkpoint changed users
  P->>L: Commit users, series, pool
  Note over L: PayWithdrawal up to it
```

The board is an ephemeral account and cannot be committed, so prices, volatility and caps themselves never reach Solana. A position's strike and cap do, inside its `User` account, for as long as the position is open (README, "Where CoinGecko data ends up").

## On chain

### Program and addresses

| What | Address |
| --- | --- |
| Program | `8ceWva1v3vLf9c6xCVaRfggi8nHaqp277f7ZAnJttcwn` |
| Test USDC mint | `9NoBAm4WJ5zhJ4BYGXD9L3PuNmJh12Uqzwm2A5UZr129` |
| Rollup validator | `MAS1Dt9qreoRMQ14YQuhg8UTZMMzDdKhmkZMECCzk57` at `https://devnet-as.magicblock.app` |
| Admin and upgrade authority | `A5sV4PkkVM4gm3rejACvKFgxEMmj8ouGsffSKT5qYVc8` |
| Reporter (bufferd) | `7hdFmD2RxqCv2j32rwf4weW6Di75yCn3se5vVNFyGCef` |
| Keeper (bufferd) | `BsW1UiBLyxKK8TucxHDph7Z25JD29NAUUVtMjNrd8r5D` |
| Relayer (Worker) | `D6DGfBYdUYth6efDjZLheE6SSttiMZQ1gHygXwNFEogv` |
| Faucet (Worker) | `95xiSd95PiSN8PcHzzh52TpTUDpbtRi1eeCm98zpjW4P` |

The program is written in Rust with Pinocchio and rollup-kit (`programs/buffer/src/{lib,state,error,admin,custody,checkpoint,board,series,position,pool,payoff}.rs`). The TypeScript client in `clients/buffer` matches it byte for byte: `abi_fixtures.rs` writes one successful instruction of each of the 32 kinds from a LiteSVM run and `pnpm test` decodes them.

### Accounts

| Account | Seeds | Where | Bytes | Holds |
| --- | --- | --- | --- | --- |
| `Config` | `config` | Solana | 640 | admin, guardian, two reporters, keeper, treasury, mint, vault, validator, pause bits, fees, utilisation limit, redeem delay, 16 per-asset limits |
| vault | `vault` (authority `vault-authority`) | Solana | 165 | the USDC |
| `Receipt` | `receipt`, owner | Solana | 96 | deposited and paid totals, who paid the rent |
| `User` | `user`, owner | delegated | 512 | cash, checkpoint record, pool shares, redemption request, 8 inline positions |
| `Ticket` | `ticket`, owner | delegated | 80 | total withdrawals asked for, and the checkpoint period of the last commit paid for |
| `Checkpoint` | `checkpoint` | delegated | 80 | checkpoint state; the program's fee payer and sponsor in the rollup; the board's nonce |
| `Pool` | `pool` | delegated | 160 | free cash, locked, escrow, least liability, shares, fees owed |
| `SeriesTable` | `series` | delegated | 8,208 | 128 series: id, asset, state, cap limit, expiry, buy-until, open and largest notional, position count, crank nonce |
| `Board` | `board`, nonce | ephemeral | 6,816 | per asset: price, volatility, drift; per series: three caps, quote time, fixing sum and count, settlement price; the pool's mark |

The board is made at a random nonce that the checkpoint account keeps, so nobody can block its address by funding it on Solana first. An address someone funded is refused with `AddressTaken` and another nonce is tried ([architecture](architecture.md#addresses-nobody-can-block)).

### Instructions

| Op | Name | Layer | Signer | What it does |
| --- | --- | --- | --- | --- |
| 0, 1, 2, 31 | InitConfig, SetRoles, SetPause, SetAsset | Solana | admin (the guardian may add pause bits) | setup and limits |
| 3 | InitSingletons | Solana | admin | creates and delegates Checkpoint, Pool, SeriesTable |
| 4 | OpenAccount | Solana | payer, owner | creates Receipt, User, Ticket and delegates the last two; a relayer can pay |
| 5 | Deposit | Solana | owner | USDC to the vault; the rollup credits it lazily |
| 6 | InitBoard | rollup | keeper | creates the ephemeral board at a nonce |
| 7 | ListSeries | rollup | keeper | lists a series into a free slot |
| 8 | PostPrice | rollup | reporter | positive, confidence under 1%, newer, moves at most 0.5% plus 0.1% a second |
| 9 | PostQuotes | rollup | reporter | up to 32 series, each cap at most the series' limit |
| 10 | Buy | rollup | owner | strike from the board, cap from the quote, the pool locks the largest gain |
| 11, 12 | RequestExit, CancelExit | rollup | owner | sets or clears the position's minimum |
| 13 | FillExit | rollup | reporter | between the owner's minimum and the program's ceiling, at a fresh price |
| 14 | Sample | rollup | anyone (the keeper on devnet) | adds the board price to the fixing, 10 s apart |
| 15 | Finalize | rollup | anyone | at expiry with 108 samples, the average; still short 24 h later, fallback |
| 16 | SettlePosition | rollup | anyone | pays the payoff at the fixing, or the notional after a fallback |
| 17 | PostPoolMark | rollup | reporter | between the least and the most the pool can owe |
| 18, 19, 20 | LpDeposit, LpRequestRedeem, LpRedeem | rollup | owner | pool shares at net asset value; redeem after the delay |
| 21, 22, 23 | BeginCheckpoint, CheckpointUser, FinishCheckpoint | rollup | keeper, anyone, keeper | writes state back to Solana as one instant |
| 24 | RequestWithdrawal | rollup | owner | debits cash; the first request of a period commits the ticket with op 25 as its action |
| 25 | PayWithdrawal | Solana | anyone | pays up to what the last complete checkpoint vouches for; idempotent |
| 26 | ScheduleSample | rollup | keeper | a Hydra crank for the fixing; not used on devnet |
| 27, 28 | CollectFees, Donate | rollup | admin, owner | fees to the treasury; cash to the pool for no shares |
| 29, 30 | ReleaseAccount, CloseAccount | rollup, Solana | owner | undelegates an empty account, then closes it and returns the rent to whoever paid it |

The full table, the payoff arithmetic and the five invariants checked after every step of a seeded random walk are in [architecture](architecture.md#instructions).

### State that matters

A series moves through five states (`programs/buffer/src/state.rs`, transitions in `series.rs`). A slot is listed again once nobody holds it and it is settled, fell back, or is past buying.

```mermaid
stateDiagram-v2
  [*] --> Free
  Free --> Open: ListSeries
  Open --> Sampling: first Sample
  Sampling --> Settled: Finalize, 108 samples
  Open --> Fallback: 24 h past expiry
  Sampling --> Fallback: 24 h past expiry
  Settled --> Open: listed again
  Fallback --> Open: listed again
```

A position lives inline in its owner's `User` account (`programs/buffer/src/position.rs`).

```mermaid
stateDiagram-v2
  [*] --> Empty
  Empty --> Held: Buy
  Held --> ExitRequested: RequestExit
  ExitRequested --> Held: CancelExit
  ExitRequested --> Empty: FillExit or SettlePosition
  Held --> Empty: SettlePosition
```

`Held` is the code's `POSITION_OPEN`. Money moves only between a user's cash and the pool inside the rollup. It leaves the program only by `PayWithdrawal` and `CloseAccount`, to the owner's own token account.

## CoinGecko usage

CoinGecko is the only source of market data. Two programs call it, each with a Pro API key that stays on the server.

| Endpoint | Caller | Cadence | What it decides |
| --- | --- | --- | --- |
| `/simple/price` | `bufferd` (`services/bufferd/src/market.rs`) | every 30 s on the hosted service (`PRICE_POLL_S=30`), 10 s by default on a Pro key | the board price every buy is struck at, every exit is bounded by and every fixing samples |
| `/coins/{id}/market_chart`, 30 days hourly | `bufferd` | once per asset per hour | the volatility every cap is priced from: the largest of a 30-day weighted estimate, the 7-day realised volatility and 0.8 times the 24-hour one |
| `/coins/{id}/market_chart`, 30 days hourly | the Worker (`deploy/cloudflare/market.ts`) | kept as one point per day for 30 minutes | the sparkline and "What if a recent move repeats?" on the Buy page, through `/api/chart/{SOL,BTC}` |
| `/simple/price` | the Worker | cached 75 s | `/api/market`, a public route no page reads at present |
| `/onchain/networks/solana/tokens/multi/{addresses}`, CoinGecko's on-chain token prices | `bufferd`, optional, off on the hosted service | as the price poll | a cross-check: more than 1% from the spot price and nothing is posted |
| `/derivatives` | `bufferd`, optional, off on the hosted service | every hour | a forward drift in the cap |
| `CGSimplePrice` WebSocket | `bufferd` with `CG_STREAM=1`, off on the hosted service | live ticks | a tick price checked against REST |
| `/coins/{id}/market_chart?days=max&interval=daily` | `bufferd backtest` | once, by hand | which buffers are sold and at what edge ([backtest](backtest.md)) |

**Budget.** `bufferd` refuses to start a polling plan its key cannot carry. The hosted service makes 87,840 calls per 30 days, inside the 110,000 it allows itself (`CG_MONTHLY_BUDGET`). The Worker makes about 1,250 calls a day per warm edge location ([cost](cost.md#coingecko-calls)).

**Attribution.** Every page links "Data by CoinGecko API" in its footer and on every card that shows a price, a cap, a mark or a chart. `features/buffer/attribution.test.ts` fails when a page lacks it, and `scripts/check-attribution.mjs` checks the served HTML. The on-chain data credit is added beside it only while `/api/service` reports an on-chain price. The hosted service reads no on-chain price, so its pages carry no such credit.

**What is kept, and for how long.** CoinGecko's terms limit how long API data may be kept (a cache of up to 24 hours). This is what the deployment keeps, with no claim that it satisfies those terms:

| Where | What | For how long |
| --- | --- | --- |
| `bufferd`, in memory | each response reduced to a price or a volatility | until the next poll: 30 seconds for a price, an hour for a volatility. Nothing is written to disk |
| The Worker's cache | spot prices; one chart point a day and a volatility per asset | 75 seconds; 30 minutes |
| The board, an ephemeral rollup account | last price, volatility and drift per asset; caps, fixing samples and settlement price per series; the pool's mark | overwritten every few seconds; a settlement price until its slot is listed again |
| The rollup's ledger | every price post, with the price in its data | not set by this project; on 14 Dec 2026 posts 28.7 hours old were still returned |
| Each position, in the owner's `User` account, and on Solana after a checkpoint | its strike and its cap | as long as the position is open: up to 30 days plus the time to settle |

## Off-chain services

| Service | Runs | What it does | Status route |
| --- | --- | --- | --- |
| `bufferd` | a VM, systemd unit `longtail-bufferd` (`deploy/vm/longtail-bufferd.service`), at most 512 MB and half a core | `market` reads CoinGecko; the reporter posts prices; `quoter` prices caps, exit fills and the pool mark; `keeper` lists series, samples fixings, settles, runs checkpoints, tops up the fee account and retries payouts; `hedger` is off on devnet | `https://api.ansht.in/buffer/status` (everything the service knows of itself) and `/healthz` (503 once no price post has landed for 30 s) |
| Worker `longtail-buffer` | Cloudflare, buffer.ansht.in | serves the captured pages; the relayer co-signs a wallet's open with deposit, deposit or close after checking it byte for byte (`worker/relay.ts`); the faucet sends 1,000 test USDC from its own reserve (`worker/faucet.ts`); read-only routes (`worker/reads.ts`) | `GET /api/service` (part of bufferd's `/status`), `GET /api/relay` (accounts and transactions left today), `GET /api/config` (public addresses) |
| D1 `longtail-buffer` | Cloudflare | the relayer's and the faucet's daily limits, one row reserved by a conditional `INSERT` before a key signs (`worker/migrations/0001_init.sql`) | read through `GET /api/relay` |

The pages keep no state. The browser reads the rollup once a second and Solana every four seconds, and not at all while the tab is hidden (`features/buffer/use-buffer.ts`).

Limits a visitor can meet, per UTC day on the hosted Worker: 30 new accounts, 200 relayed transactions, 10 relayed transactions per wallet, 40 faucet grants. The pages show how many new accounts are left today ([Worker README](../deploy/cloudflare/README.md#limits)).

## Guards and failure modes

Nothing substitutes a price. When a guard trips, the program refuses and the pages say why.

```mermaid
flowchart TD
  A["CoinGecko quote"] --> B{"Under 2 minutes old?"}
  B -->|no| S["Reporter stops posting"]
  B -->|yes| C{"On-chain check within 1%?"}
  C -->|no| S
  C -->|"yes, or off"| P["PostPrice"]
  P --> M{"Move inside the cap?"}
  M -->|no| X["Post refused"]
  M -->|yes| K["Board price fresh"]
  DOWN["bufferd down"] --> T
  S --> T["Board price ages"]
  K --> Q{"Price over 10 s old?"}
  T --> Q
  Q -->|yes| N["Buy and fills refused"]
  Q -->|no| V{"Quote over 30 s old?"}
  V -->|yes| N
  V -->|no| OK["Buy lands"]
```

| What fails | What happens | What to do |
| --- | --- | --- |
| CoinGecko unreachable, or its quote older than 2 minutes | the reporter stops posting; within 10 s nothing can be bought or filled; `/healthz` answers 503 after 30 s; after 30 s the pages say the price service is not responding | nothing on chain; check `reporters[].status.stopped` on `/status` |
| `bufferd` stopped | the same as above; open positions are untouched | `journalctl -u longtail-bufferd` |
| Fee account cannot pay for the next checkpoint | no checkpoint is begun; `/status` shows `feePayer.paused`; pages show "Paused" and block buying, exits and withdrawals | the keeper tops it up; fund the keeper if `feePayer.warning` says it is short |
| Feed down through a whole fixing and a day after | `Finalize` moves the series to fallback and every position gets its notional back | bring the feed back within the day to let sampling complete late |
| Rollup restart drops the board | the keeper makes a new board at a fresh nonce; a settled series whose fixing is gone is sampled and finalised again before anyone is paid | none; seen on a local rollup only |
| Rollup reset to the last checkpoint | accounts return to their committed state; nothing is paid twice and a gain the reset undid is never paid | run a checkpoint |
| Post-commit `PayWithdrawal` dropped | anyone can send it again; the keeper retries with a growing wait | none |
| Relayer or faucet answers 503 | the database, a key or the RPC is missing, or the faucet's reserve is under one grant | refill or set the secret ([runbook](runbook.md#when-something-is-wrong)) |
| Relayer answers 429 | a daily limit is reached, or the wallet already has an account | limits reset at 00:00 UTC |

Not handled: a rollup reset that lands between the commits of one checkpoint.

## Deployment and configuration

```mermaid
flowchart TB
  DNS["buffer.ansht.in"] --> WK["Cloudflare Worker longtail-buffer"]
  WK --> CFB["ASSETS pages, D1 limits, Worker secrets"]
  WK -->|"BUFFERD_STATUS_URL"| CAD["VM: Caddy at api.ansht.in/buffer"]
  CAD --> UNIT["systemd longtail-bufferd on 127.0.0.1:8801"]
  UNIT --> ENV["/etc/longtail/buffer.env and key files"]
  WK -->|"L1_RPC_URL"| SOLRPC["Solana devnet RPC"]
  UNIT -->|"L1_RPC_URL"| SOLRPC
  UNIT -->|"ER_RPC_URL"| ERRPC["devnet-as.magicblock.app"]
  UNIT --> CGA["CoinGecko Pro API"]
  WK --> CGA
```

| Piece | Where it is defined |
| --- | --- |
| Worker routes, limits, secrets, build and publish | [`deploy/cloudflare/README.md`](../deploy/cloudflare/README.md), `deploy/cloudflare/wrangler.json`, `deploy/cloudflare/devnet.env` |
| `bufferd` unit, Caddy block, install script | `deploy/vm/longtail-bufferd.service`, `deploy/vm/Caddyfile.buffer`, `deploy/vm/install.sh`, steps in [runbook](runbook.md#install-on-the-vm) |
| `bufferd` settings other than its secrets | `deploy/vm/buffer.env.example` |

Every variable name is in [`.env.example`](../.env.example), with no values. Names and purpose only:

| Group | Names | Read by |
| --- | --- | --- |
| Market data | `COINGECKO_API_KEY`, `COINGECKO_PLAN`, `CG_PER_MINUTE`, `CG_MONTHLY_BUDGET`, `CG_STREAM`, `PRICE_POLL_S`, `SOURCE_MAX_AGE_S`, `POST_WHEN_AGE_S`, `POST_WHEN_MOVED_BPS`, `ONCHAIN_TOKEN_SOL`, `ONCHAIN_TOKEN_BTC` | `bufferd`; the Worker reads `COINGECKO_API_KEY` as a secret |
| Pricing | `QUOTE_EDGE_BPS`, `QUOTE_USE_FUNDING`, `HEDGER` | `bufferd` |
| The chain | `BUFFER_PROGRAM_ID`, `BUFFER_MINT`, `MAGICBLOCK_VALIDATOR`, `L1_RPC_URL`, `L1_SEND_URL`, `ER_RPC_URL` | `bufferd` and the scripts |
| Keys of the service | `REPORTER_KEYPAIR_FILE`, `KEEPER_KEYPAIR_FILE` (paths of files only their owner can read); `REPORTER_KEYPAIR_JSON`, `KEEPER_KEYPAIR_JSON` for tests | `bufferd` |
| Checkpoints and the fee account | `CHECKPOINT_EVERY_S`, `CHECKPOINT_SOONEST_S`, `PAYER_MIN_LAMPORTS`, `PAYER_TOPUP_LAMPORTS`, `KEEPER_RESERVE_LAMPORTS`, `HTTP_BIND` | `bufferd` |
| The site, public, set at build time | `NEXT_PUBLIC_CLUSTER`, `NEXT_PUBLIC_BUFFER_PROGRAM_ID`, `NEXT_PUBLIC_BUFFER_MINT`, `NEXT_PUBLIC_MAGICBLOCK_VALIDATOR`, `NEXT_PUBLIC_L1_RPC_URL`, `NEXT_PUBLIC_ER_RPC_URL`, `NEXT_PUBLIC_BUFFERD_STATUS_URL`, `NEXT_PUBLIC_ENABLE_FAUCET`, `NEXT_PUBLIC_PRIVY_APP_ID` | the Next.js build |
| The Worker's secrets | `RELAYER_KEYPAIR_JSON`, `FAUCET_KEYPAIR_JSON`, `COINGECKO_API_KEY`, `L1_RPC_URL`, `PRIVY_APP_SECRET` with `PRIVY_APP_ID` (email login, off) | the Worker |
| The Worker's variables | `BUFFERD_STATUS_URL`, `RELAY_DAILY_OPENS`, `RELAY_OPENS_PER_WALLET`, `RELAY_DAILY_TX`, `RELAY_TX_PER_WALLET_DAY`, `FAUCET_DAILY_GRANTS` | the Worker |
| Scripts | `KEYPAIR`, `VALIDATOR` | `scripts/*.mjs`; a key file is read only with `--send` |

**Build and publish the site** (from `deploy/cloudflare`, as its README says):

```sh
python3 prepare.py
wrangler deploy --config wrangler.json --dry-run
```

```sh
wrangler deploy --config wrangler.json
node verify.mjs https://buffer.ansht.in --read-only
node verify.mjs https://buffer.ansht.in
```

## Run it locally, tests and CI

A judge needs nothing installed to use the site. To run the checks, clone the two repositories side by side. `rollup-kit` is the shared library and must sit next to this repository.

```sh
git clone https://github.com/Ansh-699/longtail-rollup-kit.git rollup-kit
git clone https://github.com/Ansh-699/longtail-buffer.git buffer
git -C rollup-kit checkout "$(sed -n 's/^ *ref: //p' buffer/.github/workflows/ci.yml | head -1)"
(cd rollup-kit && pnpm install --frozen-lockfile)
cd buffer && pnpm install --frozen-lockfile
```

Needs Node 24.10 or later and pnpm 10. The Rust steps need Rust and the Solana CLI with `cargo-build-sbf` (CI installs Agave 4.2.1). The browser steps need Chrome.

**Look at the live deployment.** Read-only unless you pass `--send`.

```sh
node deploy/cloudflare/verify.mjs https://buffer.ansht.in
node scripts/journey.mjs
node scripts/journey.mjs --fresh --send
```

**Build and test, as CI does** (`.github/workflows/ci.yml`). CI does not run the journey's tests.

```sh
bash scripts/secret-scan.sh
cargo fmt --all --check
cargo test -p pricing -p bufferd

npm i -g @magicblock-labs/ephemeral-validator@2.0.3
cargo build-sbf --manifest-path programs/buffer/Cargo.toml --features bpf-entrypoint --sbf-out-dir target/deploy
REQUIRE_REAL_DLP=1 cargo test -p buffer --features runtime-tests

pnpm typecheck
pnpm test
node --test scripts/journey.test.mjs

set -a; . deploy/cloudflare/devnet.env; set +a
pnpm exec next build --webpack && bash scripts/check-bundle.sh
pnpm start -p 3917 &
for i in $(seq 30); do curl -fs http://127.0.0.1:3917/ >/dev/null && break; sleep 1; done
node scripts/check-attribution.mjs http://127.0.0.1:3917

pnpm test:quotes
bash scripts/signed/run.sh
```

**Dry runs.** Each prints every instruction it would send, reads no key and needs no network.

```sh
node scripts/init.mjs
node scripts/devnet-setup.mjs --step fund --to 11111111111111111111111111111111:0.1
node scripts/devnet-e2e.mjs
node scripts/devnet-live.mjs
node scripts/local-e2e.mjs
```

**With a CoinGecko key** (`COINGECKO_API_KEY`, `COINGECKO_PLAN=pro`) in the environment:

```sh
cargo test -p bufferd live -- --ignored --nocapture
cargo run -p bufferd -- backtest --asset solana --days max --from 2021-01-01 --buffers 5,10,20 --edges 0,35,100 --no-margin-too
```

**This docs page.** `python3 scripts/docs-page.py` renders every diagram on this page with mermaid-cli (through `npx`, in Chrome at `CHROME`, default `/usr/bin/google-chrome`) and writes the site's `/docs` page from this file into `app/docs/content.ts`. It needs python3's `markdown` module. Run it after editing this file, then build the site.

## Limits

* **Devnet and test tokens only.** The program is unaudited. A product like this is regulated in most places, and nothing here is an offer.
* **30-day series only**, SOL at a 10% buffer and bitcoin at a 5% buffer. The other buffers are posted with a cap of zero, which the program refuses to sell.
* **Caps come from the service's model**, inside bounds the program checks. It cannot check that the cap is fair.
* **The pool is unhedged on devnet.** The backtest's mean for an unhedged pool is a loss of 3.01% of notional per SOL position at a 10% buffer and 0.66% per bitcoin position at a 5% buffer.
* **One price source.** Someone who sees the market move first can buy on a stale strike.
* **Trust in the reporter.** A reporter key in the wrong hands can walk a price inside the program's move cap and cost the pool up to everything it has set aside, at most 80% of its capital.
* **Withdrawals can wait.** A first request in a checkpoint period is paid at once. Gains and repeat requests are paid after the next checkpoint, which the hosted service runs every 6 hours, or 2 hours after the last one when a payout is waiting.
* **Not verified:** a real Phantom, Solflare or Backpack extension used by a person; a phone; a position held to expiry on devnet (the first fixing window opens on 11 Jan 2027); pool redemptions on devnet; a paid commit; a rollup restart or reset on devnet; the email login.

## Deeper docs

| Document | What it covers |
| --- | --- |
| [README](../README.md) | the product, the journey on devnet with every transaction, what is not verified |
| [architecture](architecture.md) | accounts, the 32 instructions, the money arithmetic, invariants, checkpoints, the board and the data rule, bufferd's modules |
| [backtest](backtest.md) | the backtest method and commands, and the edge |
| [cost](cost.md) | rent, fees, what the journey cost, CoinGecko calls, the hedge |
| [runbook](runbook.md) | operating the hosted deployment, keys, what to do when something is wrong, rehearsing on a local rollup |
| [Worker README](../deploy/cloudflare/README.md) | the Worker's routes, error codes, relayer, limits, what a day can cost, build and publish |
