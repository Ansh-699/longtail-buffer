<p align="center">
  <img src="docs/media/banner.jpg" alt="Buffer: lose less when SOL drops" width="860">
</p>

<h1 align="center">Buffer</h1>

<p align="center">
  <b>CoinGecko Long Tail · Consumer Apps track</b><br>
  A 30 day position on SOL or bitcoin: a cushion for the first drop and a cap on the gain.<br>
  Solana devnet and a MagicBlock rollup, priced by the CoinGecko API. Test tokens with no value.
</p>

<p align="center">
  <a href="https://buffer.ansht.in"><b>Live app</b> ↗</a> ·
  <a href="https://youtu.be/OvG2v-VmKko"><b>Demo video</b> ↗</a> ·
  <a href="docs/README.md"><b>Docs</b></a> ·
  <a href="https://buffer.ansht.in/docs">Docs on the site ↗</a> ·
  <a href="#how-it-works-in-short">How it works</a> ·
  <a href="#setup">Setup</a> ·
  <a href="#how-coingecko-api-is-used">CoinGecko</a> ·
  <a href="#how-solana-is-used">Solana</a>
</p>

Buffer sells a 30-day position on the price of SOL or bitcoin, settled in test USDC. At expiry the first 10% of a fall in SOL is absorbed. For bitcoin it is the first 5%. Beyond that the buyer loses what the asset loses, less those 10 or 5 points: the buffer is not a floor. Gains are paid up to a cap that is fixed at purchase. A pool of test USDC takes the other side of every position.

Nothing is charged at purchase. The cap on offer is lower than the cap the service's model calls fair, and that difference is how the pool is paid. Leaving early pays the model's value of the position less 0.5%, so buying and leaving at once returns less than was paid.

**It runs on Solana devnet with test tokens that have no value.** [buffer.ansht.in](https://buffer.ansht.in) reads and writes program [`8ceWva1v3vLf9c6xCVaRfggi8nHaqp277f7ZAnJttcwn`](https://explorer.solana.com/address/8ceWva1v3vLf9c6xCVaRfggi8nHaqp277f7ZAnJttcwn?cluster=devnet). Custody is on Solana. Trading is in a MagicBlock rollup (`devnet-as`). Every balance the site shows is read from those two.

[Open the site](https://buffer.ansht.in) · [Buy SOL](https://buffer.ansht.in/buy/SOL) · [Status](https://buffer.ansht.in/status) · [The journey on devnet](#the-journey-on-devnet-14-dec-2026) · [What is not verified](#what-is-not-verified)

Docs: [docs/README.md](docs/README.md), the docs hub with the system, the end-to-end flow, the program, CoinGecko usage and the deployment as diagrams.

## How it works, in short

1. **Price.** A service on a VM reads SOL and bitcoin from CoinGecko's `/simple/price` every 30 seconds and posts the price to a board in the MagicBlock rollup. Once an hour it reads 30 days of hourly prices from `/coins/{id}/market_chart`, and their volatility sets each cap.
2. **Deposit.** The wallet signs one transaction that opens an account and deposits test USDC into the program's vault on Solana devnet. A relayer in the site's Worker pays the fee and the rent, so the wallet needs no SOL.
3. **Buy.** Positions and the pool are delegated to the rollup, where a buy is struck at the posted price and pays no network fee. A price over 10 seconds old blocks buying.
4. **Exit or expire.** Leaving early fills at the model's value less 0.5%. At expiry the first 10% of a fall in SOL is absorbed (5% for bitcoin), and gains are paid up to the cap fixed at purchase.
5. **Withdraw.** Checkpoints bring the state back to Solana, and a withdrawal is paid there to the wallet's own token account.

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

More diagrams, covering the user journey, the data path, the program and the deployment, are in [the docs hub](docs/README.md) and on the site at https://buffer.ansht.in/docs.

## What a visitor can do today

What a visitor needs: a desktop browser with a Solana wallet extension (Phantom, Solflare or Backpack) set to devnet. The wallet needs no SOL. Test USDC comes from the site's faucet. The home page, How it works and the Connect dialog say so before the wallet is asked for anything.

1. **Connect a wallet.** The site lists the Wallet Standard wallets installed in the browser. The dialog says where each wallet keeps its devnet switch.
2. **Get test USDC and deposit.** On [Positions](https://buffer.ansht.in/positions), "Get 1,000 test USDC" asks the faucet. "Open account and deposit" then takes one signature. A relayer in the site's Worker pays the Solana fee and the rent of the account. The first deposit is at least 20 test USDC. The page shows how many sponsored accounts are left today before the wallet signs.
3. **Buy.** On [Buy](https://buffer.ansht.in), choose SOL (10% buffer) or bitcoin (5% buffer) and an amount of 20 test USDC or more. The wallet signs in the rollup, which charges no network fee. The cap on the page is the cap of the position once the purchase lands.
4. **Exit, withdraw, close.** On Positions, "Exit now" asks for an early exit, which the service fills at its model's value less a 0.5% spread. "Withdraw" sends the cash to the wallet on Solana. "Close account" returns the rent of the account to the relayer.

These four steps ran on 14 Dec 2026 against the live site from script wallets that held 0 SOL ([below](#the-journey-on-devnet-14-dec-2026)). Nobody has yet done them with a real Phantom, Solflare or Backpack extension. On a phone the only possible path is the browser inside a wallet's app, and nobody has tried it.

Limits a visitor can meet, all per UTC day: 30 new accounts, 40 faucet grants, 10 relayed transactions per wallet. The pages show how many new accounts are left today. When none is left they say so, and that reading the pages and the payout calculator still work until the count resets at 00:00 UTC. One new series per asset is listed at 16:05 UTC and can be bought until 16:00 UTC the next day, so nothing is buyable between 16:00 and 16:05 UTC, and the pages say when the next one comes.

| Choose an asset | Size a position |
| --- | --- |
| ![Home page with posted SOL and BTC prices and their caps](docs/screenshots/home.png) | ![Buy SOL page with the payoff chart, the cap and the amount](docs/screenshots/buy-sol.png) |

| The pool | Status |
| --- | --- |
| ![Earn page with the pool's value and what a provider is exposed to](docs/screenshots/earn.png) | ![Status page with the price board, the listed series, the pool and the service](docs/screenshots/status.png) |

Captured from the live site, https://buffer.ansht.in, on 14 Dec 2026 at 23:19 UTC with headless Chrome, 1280 px wide, no wallet connected, by `node scripts/screenshots.mjs`. The pages read the prices, caps, series and pool from Solana devnet and the rollup themselves.

## What is running

| Part | Where | What it does |
| --- | --- | --- |
| Program `8ceW…ttcwn` | Solana devnet, with five account kinds delegated to the rollup | custody, positions, the pool, checkpoints, payouts |
| `bufferd`, the Rust service | a VM, behind `https://api.ansht.in/buffer` | posts CoinGecko prices every 4 s, quotes the caps, lists the daily 30-day SOL and BTC series, fills early exits, runs checkpoints |
| Worker `longtail-buffer` | Cloudflare, at buffer.ansht.in | serves the pages, the relayer, the faucet and the read-only routes. [`deploy/cloudflare/README.md`](deploy/cloudflare/README.md) lists the routes, the limits and what a day can cost |

The test USDC mint is `9NoBAm4WJ5zhJ4BYGXD9L3PuNmJh12Uqzwm2A5UZr129`. On 14 Dec 2026 at 10:57 UTC the pool held 12,001.43 test USDC against 12,000 shares, with nothing set aside for open positions.

### Deployed state, 14 Dec 2026

Read from the live system on 14 Dec 2026, with public requests only. The Worker was deployed at 23:09 UTC (the operator's record), and the four readings of 23:19 UTC were taken after that:

* 23:19 UTC, `GET /api/service`: prices and caps are posted for six series. For the SOL series on sale the cap was 8.5% against a fair cap of 14.2%. For the bitcoin series on sale it was 15.1% against a fair cap of at least 20%: the service cuts that figure off at the series' limit, which is 20% for bitcoin. No on-chain price is reported for either asset. Each Buy page showed the same two figures in one line under its pricing note, read in headless Chrome in the same minute.
* 23:19 UTC, `GET /api/relay`: 26 of the day's 30 new accounts were left, and 194 of its 200 relayed transactions.
* 23:19 UTC, the program's config on devnet: exit spread 0.5%, protocol fee 0.1% (paid by the pool), withdrawal fee 0, redeem delay 120 seconds.
* 23:19 UTC, balances: the relayer `D6DGfBYd…FEogv` held 1,490,965,600 lamports. The faucet `95xiSd95…jW4P` held 399,240,525 lamports and 399,000 test USDC. Both had been refilled at 18:05 UTC ([`docs/cost.md`](docs/cost.md)).
* 17:00 UTC: the second close of the day, at 15:33:18 UTC, returned 2,750,400 lamports to the relayer (2,760,400 of rent less a 10,000 fee).

## The journey on devnet, 14 Dec 2026

[`scripts/journey.mjs`](scripts/journey.mjs) makes the visit a wallet's owner would make. It calls the site's faucet and relayer, builds every transaction with the site's own client code, and checks each result on chain. It never sends SOL to the wallet. Two runs, both against https://buffer.ansht.in.

**Run 1: a fresh wallet holding 0 SOL.** Wallet `A837KPM2MVvXb8gJqHFeAUGgwYqPemx6URPYPGcnhGDG`, a key made in memory. 10:37:35 to 10:37:58 UTC. Result: PASS, 5 of 5 steps. The wallet held 0 lamports before and after. A fresh wallet does not buy: an account that traded can be closed only after the next checkpoint, and this key is gone when the run ends.

| Step | Layer | Signed by | Result | Transaction |
| --- | --- | --- | --- | --- |
| Faucet grant | Solana | the faucet | 1,000 test USDC in the wallet | [wpU9fp1J…](https://explorer.solana.com/tx/wpU9fp1JpT4x1zxrz5KLjoQCAw5LKLABahEGzAK26DoEGzDu45YUZTVEknSe1KgoqF37cUUL7K9jV6pHUkg12bS?cluster=devnet) |
| Open account and deposit 200 | Solana | the wallet; the relayer pays | the relayer paid 9,034,400 lamports, 10,000 of it fees | [5sY8BkUm…](https://explorer.solana.com/tx/5sY8BkUmhq564c8iEmQpm1LRKm6WcvtvoUmEjigw5DZBPd4djy7DZpQ3tRQZZYWtPNGoXrMs2vhHsr2Wr3XoQS2M?cluster=devnet) |
| Request withdrawal of 200 | rollup | the wallet | fee 0 | [2gUYqDHQ…](https://explorer.solana.com/tx/2gUYqDHQdZuqTuu5xMhc1GuentjQ1sb5Wsz9cvLrwfSh8MVy22gLvaiCDpTbiUxFmJwG1jntN6tsGjvEu3V6K3aZ?cluster=custom&customUrl=https%3A%2F%2Fdevnet-as.magicblock.app) (rollup transaction) |
| Withdrawal paid | Solana | the rollup's validator, as the request's post-commit action | 200 test USDC back in the wallet, in the same second | [4E89PxQD…](https://explorer.solana.com/tx/4E89PxQDuAFeZKqHsRNTuzJ8Fnjg2LU5a9EoXFXRwHVFqarPzJkg3sVCrQX3X8aGNpugpM6WCjjV64Tdg9kt8uTg?cluster=devnet) |
| Release account | rollup | the wallet | the empty account leaves the rollup | [3ZBDfR1r…](https://explorer.solana.com/tx/3ZBDfR1rdcXrWc8b95Mn8nLLYkyoujzHQhYmGbZ88ghQLrecnURMXFHYTLgucUMzL5T2Q1ee6p7pgKo2uQgJ15FS?cluster=custom&customUrl=https%3A%2F%2Fdevnet-as.magicblock.app) (rollup transaction) |
| Close account | Solana | the wallet; the relayer pays | the three accounts' 2,760,400 lamports of rent back to the relayer, less a 10,000 fee | [3Jfo8ezD…](https://explorer.solana.com/tx/3Jfo8ezD8W2iTYzJtf4g8MSGpEVAm7AjRdqFQ4FyNqcdRw7Y6JXCCtbwie4Wu9dDHVsBrHZSzQutCH686TvnM7AT?cluster=devnet) |

**Run 2: a persistent test wallet.** Wallet `6rv3ZFYavNpxBs3GV3ryR2ZT3UL6dzFLhDMrdRfQ5mkw`, also holding 0 SOL. 10:38:16 to 10:38:46 UTC. Result: every step up to the withdrawal passed in that run. The account had bought, so it could be closed only after the next checkpoint. The service ran that checkpoint at 15:29:23 UTC, and a second run of the same script closed the account at 15:33 UTC: PASS.

| Step | Layer | Signed by | Result | Transaction |
| --- | --- | --- | --- | --- |
| Faucet grant | Solana | the faucet | 1,000 test USDC in the wallet | [3gpyphai…](https://explorer.solana.com/tx/3gpyphaiyf1A8EG7B4V3LZTyLPGC6XEhPx4eyGU1RCLxqW49ivwAndzqAYtZiRWAqHGEJ9o83rQUBggqFGPPTGE3?cluster=devnet) |
| Open account and deposit 200 | Solana | the wallet; the relayer pays | cash 200 test USDC in the rollup | [PY1QLZbP…](https://explorer.solana.com/tx/PY1QLZbPgNnFaeX57uCVSXUjFBGR4EovHyjbBzVwVdVHJ7WqvqZRmPjA9Bxfi8UgT2BaNxvyiKYfHTwLag96P3T?cluster=devnet) |
| Buy 20 of the 30-day SOL series | rollup | the wallet | series 3, struck at $57.29, cap 870 bps as quoted. The pool set aside 1.74 test USDC | [2qP3mqZm…](https://explorer.solana.com/tx/2qP3mqZmvHuxUxaGancUVeG8JSXY4UrVPb2MSiYTUKkMR9CzCRUwSPA5L4ipE2LAeRjo99C3aY4p2KPqbbq4UQSv?cluster=custom&customUrl=https%3A%2F%2Fdevnet-as.magicblock.app) (rollup transaction) |
| Request exit | rollup | the wallet | least acceptable 19.477635 test USDC | [Rjy79GNa…](https://explorer.solana.com/tx/Rjy79GNaFFUj3KZG6YAU4UDoxYAiP5CXY9b4u21vz4k1ZSeQcME22ajFer2zaAitijw2hDxRPnsZGggLTbqTYBJ?cluster=custom&customUrl=https%3A%2F%2Fdevnet-as.magicblock.app) (rollup transaction) |
| Exit filled | rollup | the service's reporter key | paid 19.575513 test USDC | [55zRZHp8…](https://explorer.solana.com/tx/55zRZHp8aYSkzhgeGbowiNrXjFfXoxSjU8vp3JZbzRT3cD94cYA4R4oyAmpRgygZANsee1aWukQvPzVtaLgfro9T?cluster=custom&customUrl=https%3A%2F%2Fdevnet-as.magicblock.app) (rollup transaction) |
| Request withdrawal of 199.575513 | rollup | the wallet | fee 0 | [2BxzWVUn…](https://explorer.solana.com/tx/2BxzWVUn6PRoZwDG7NXK3epWCm7MLhVktQkP5AxLSiqfXABE6eXHx4YkFTutZa3zKkbMbzVaUBVkQUXsi3hWe6pR?cluster=custom&customUrl=https%3A%2F%2Fdevnet-as.magicblock.app) (rollup transaction) |
| Withdrawal paid | Solana | the rollup's validator, as the request's post-commit action | 199.575513 test USDC in the wallet, which then held 999.575513 | [3HLosSrg…](https://explorer.solana.com/tx/3HLosSrgtKH6sqYmiRMxdPgtroDsz9me9NhFiMNAkDgvYhYUDj2PGPtRGvEnEcXnV42fMSgYsGNyMZjwSCejbX7e?cluster=devnet) |
| Release account (second run, 15:33 UTC) | rollup | the wallet | the account leaves the rollup | [3VQKLxEZ…](https://explorer.solana.com/tx/3VQKLxEZqCb5pNFdA4e3Gj7vfNp3CdmtZ77HVYnEkPnmbjWpEytvh4Gf4ndajvaRshVAxbcKxV6Ryr96GUFMaYB6?cluster=custom&customUrl=https%3A%2F%2Fdevnet-as.magicblock.app) |
| Close account (second run) | Solana | the wallet; the relayer pays | the three accounts' rent, 2,760,400 lamports, back with the relayer less the 10,000 fee | [4setvLEq…](https://explorer.solana.com/tx/4setvLEqJynaHWgxH2fXJKjDBi83DHrpPL8WcyHLNqPGgEETCYGmgZUYJWE8eCFQjvawb3GZZfFWPWb5LQYuaoGb?cluster=devnet) |

The exit paid 19.58 for a position bought three seconds earlier for 20. That is how an early exit is priced. The service fills it at its model's value of the position less the 0.5% exit spread, and the model values a new position below its price because the quoted cap is below the fair one. At 10:55 UTC the service quoted 8.7% for that series against a fair cap of 14.4%.

A rollup link opens Solana Explorer pointed at the rollup's RPC, the way the site and the script link it. Explorer first asks "Connect to an unknown RPC server?" and names `devnet-as.magicblock.app`. That is MagicBlock's public devnet rollup endpoint. Press Connect and the transaction loads. The devnet links need no such step. [`docs/cost.md`](docs/cost.md) has what each transaction cost.

On 14 Dec 2026 at 23:12 UTC, about three minutes after the Worker was deployed at 23:09 UTC, `node deploy/cloudflare/verify.mjs https://buffer.ansht.in` passed its 87 read-only checks of the pages, the routes, the service and the relayer. In the first minutes after a deployment a page or a script can answer 500 once; a run on 14 Dec at 20:42 UTC failed one check that way.

### Earlier on devnet, 13 Dec 2026

A funded rehearsal ran `scripts/devnet-live.mjs` against the same program with `bufferd` started by hand. A fresh wallet [deposited 12,100 test tokens](https://explorer.solana.com/tx/2SHKjXNsa9VaogJiTjkvRAd7BygdCzQKhFc46H5a93kC8XnH1RUKfaZP54kG99iEhwwmrg5UAuWmTKQoWRdfiLxS?cluster=devnet), supplied 12,000 to the pool, bought 50 with a 10% buffer and exited early. The [payout](https://explorer.solana.com/tx/WX7AfzRi2YRYiadrshcguV35UcxdR12UDhK2VbW8wfb9nCLAZi7X9Ye753bZJDJMTZCq22E7zjJT3C9uzYdM5Zv?cluster=devnet) returned 98.925299 test tokens, and a [retry](https://explorer.solana.com/tx/3Q6B2hzyHdH7D3mbgoZKoBRbYw82RgsV2VFfnoLgnRH3LyVQikhYdsbLtiH1ubDEoJYrxfqPGL38KK6W96GZyjHU?cluster=devnet) left that balance unchanged. The downloaded program binary matched the tested build. Those 12,000 are the pool the site shows today.

## What is not verified

* **A real wallet extension.** Phantom, Solflare and Backpack have not been tried by a person. What has run: script wallets through the site's endpoints (above), and a stand-in Wallet Standard wallet in headless Chrome against a local ledger (`scripts/signed/run.sh`). A wallet may warn about a rollup transaction, because it checks it against Solana, where the account is delegated. Whether any of the three does is not known. The menu paths the Connect dialog gives for each wallet's devnet switch were written without the wallets at hand and have not been checked against their current versions.
* **A phone.** The site finds wallets through the Wallet Standard registry only, so a phone browser without a wallet inside it finds none. The dialog suggests the browser inside a wallet's app. That has not been tried on any phone.
* **A position held to expiry on devnet.** No series has reached its fixing yet. The first fixing window opens on 11 Jan 2027 at 15:30 UTC, for the two series listed on 13 Dec, which hold no positions. The first series a visitor could have bought on this site fixes on 12 Jan 2027 from 15:30 UTC. Sampling, `Finalize` and `SettlePosition` have run only on local ledgers and a local rollup.
* **Pool redemptions on devnet.** `LpDeposit` ran on devnet on 13 Dec. `LpRequestRedeem` and `LpRedeem` have run only locally.
* **A paid commit.** The checkpoint `bufferd` ran on devnet on 14 Dec at 09:29 UTC cost the fee account nothing. MagicBlock's plan charges 0.001 SOL a commit after 25 free ones per account. No commit of this deployment has been charged that yet, so the price is unconfirmed.
* **A rollup restart or reset on devnet.**
* **Email login.** The code path for Privy exists and is off on the hosted site. It has run only against stand-ins.
* **The setup below from a clean clone at this commit.** Its build and test commands are the ones CI runs, plus the journey's tests, which CI does not run. The setup was not re-run for this document.

## Known limits

* **30-day series only**, SOL at a 10% buffer and bitcoin at a 5% buffer. The other buffers are posted with a cap of zero, which the program refuses to sell.
* **Caps come from the service's model**, inside bounds the program checks. `bufferd` prices a cap with Black-76 from a volatility estimated on 30 days of hourly CoinGecko prices, and one reporter key posts it. The program refuses a cap above the series' limit (30% for SOL, 20% for bitcoin), a buy on a price older than 10 seconds, and a buy on a quote older than 30 seconds. It cannot check that the cap is fair.
* **The pool is unhedged on devnet.** The Earn page says: "On devnet the pool is unhedged. Unhedged, the model expects it to lose about 3% per position on average. Test tokens only." The figure is the backtest's mean for an unhedged pool: a loss of 3.01% of notional per SOL position at a 10% buffer and 0.66% per bitcoin position at a 5% buffer (`services/bufferd/src/risk.rs`).
* **One price source.** The hosted service polls CoinGecko's REST price every 30 seconds and posts while the quote is under 2 minutes old. Someone who sees the market move first can buy on a stale strike.
* **Withdrawals can wait.** A first request in a checkpoint period is paid at once. Gains and repeat requests are paid after the next checkpoint. The hosted service runs one every 6 hours, or 2 hours after the last one when a payout is waiting.
* **An unfunded fee account pauses the product.** The checkpoint account pays for every commit in the rollup. When it cannot cover the next checkpoint, none is begun, the pages show "Paused", and buying, exits and withdrawals wait until it is topped up.
* **Opening an account costs the relayer SOL that does not come back.** An open costs it 9,034,400 lamports. 10,000 are fees, 2,760,400 return at the close, and 125,040 returned when the account left the rollup. The remaining 6,138,960 went to the delegation program. Two closes have been observed on 14 Dec, and each returned the 2,760,400 of rent. The 125,040 was read for the first only (`docs/cost.md`).
* **Trust in the reporter.** A reporter key in the wrong hands can walk a price inside the program's move cap and cost the pool up to everything it has set aside, at most 80% of its capital. `docs/architecture.md` has the bounds and why they are not tighter.
* **Not handled:** a rollup reset that lands between the commits of one checkpoint.
* **Not a mainnet product.** The program is unaudited. A product like this is regulated in most places, and nothing here is an offer. Settling real money on CoinGecko prices would need a written agreement or a second source.

## Setup

A judge needs nothing installed to use the site. To run the checks, clone the two repositories side by side. `rollup-kit` is the shared library and must sit next to this repository.

The `git -C rollup-kit checkout` line checks the kit out at the commit CI pins.

```sh
git clone https://github.com/Ansh-699/rollup-kit.git rollup-kit
git clone https://github.com/Ansh-699/buffer.git buffer
git -C rollup-kit checkout "$(sed -n 's/^ *ref: //p' buffer/.github/workflows/ci.yml | head -1)"
(cd rollup-kit && pnpm install --frozen-lockfile)
cd buffer && pnpm install --frozen-lockfile
```

Needs Node 24.10 or later and pnpm 10. The Rust steps need Rust and the Solana CLI with `cargo-build-sbf` (CI installs Agave 4.2.1). The browser steps need Chrome. Nothing needs a key or a `.env` file until the last block.

**Look at the live deployment.** Read-only unless you pass `--send`.

* `verify.mjs` checks the pages, the routes, the service and the relayer. Three of its requests are POSTs to routes that refuse them with 405. Nothing is signed or spent.
* `journey.mjs` with no flags prints the journey's plan. It needs no network and no key.
* `journey.mjs --fresh --send` repeats run 1 above, with a new key made in memory.

```sh
node deploy/cloudflare/verify.mjs https://buffer.ansht.in
node scripts/journey.mjs
node scripts/journey.mjs --fresh --send
```

The last command spends one of the day's 30 new accounts and one of its 40 faucet grants, which visitors share. It exits 3 and spends nothing when the day's allowance is used up.

**Build and test, as CI does** (`.github/workflows/ci.yml`). CI does not run the journey's tests.

* The `npm i -g` line installs MagicBlock's delegation program, for the delegation tests. Then `cargo build-sbf` builds the program and `cargo test -p buffer` runs every instruction in LiteSVM against the built `.so`.
* `pnpm test` runs the client, app model, relayer and faucet tests. `node --test scripts/journey.test.mjs` runs 12 tests of the journey's own rules, with no network. CI does not run it.
* `next build` builds the site with the public devnet values. The `for` loop waits up to 30 s for it to answer. `check-attribution.mjs` sends POSTs: run it against your own build only.
* `pnpm test:quotes` runs Chrome against fixture RPC for quotes, stale data and the service banners. `scripts/signed/run.sh` has Chrome sign deposits, pool moves, exits and withdrawals on a local Agave validator.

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

A site built this way reads the devnet deployment. Its relayer and faucet answer 503 until you give them keys of your own, and `/api/service` needs `BUFFERD_STATUS_URL` (below).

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

[`docs/runbook.md`](docs/runbook.md) covers operating the hosted deployment and rehearsing on a local rollup. [`docs/architecture.md`](docs/architecture.md) has the accounts, the 32 instructions, the arithmetic and the invariants. [`docs/backtest.md`](docs/backtest.md) has the backtest and the edge. [`docs/cost.md`](docs/cost.md) has rent, fees and the CoinGecko budget.

### Configuration: `.env.example`

[`.env.example`](.env.example) lists every name, with no values except two switches set to 0 (`CG_STREAM`, `NEXT_PUBLIC_ENABLE_FAUCET`). `.env`, `.env.*` and `.dev.vars` are gitignored, and `scripts/secret-scan.sh` fails on any of them in the tree.

| Group | Names | Who reads them |
| --- | --- | --- |
| Market data | `COINGECKO_API_KEY`, `COINGECKO_PLAN`, `CG_PER_MINUTE`, `CG_MONTHLY_BUDGET`, `CG_STREAM`, `PRICE_POLL_S`, `SOURCE_MAX_AGE_S`, `POST_WHEN_AGE_S`, `POST_WHEN_MOVED_BPS`, `ONCHAIN_TOKEN_SOL`, `ONCHAIN_TOKEN_BTC` | `bufferd`. The Worker reads `COINGECKO_API_KEY` as a secret |
| Pricing | `QUOTE_EDGE_BPS`, `QUOTE_USE_FUNDING`, `HEDGER` | `bufferd` |
| The chain | `BUFFER_PROGRAM_ID`, `BUFFER_MINT`, `MAGICBLOCK_VALIDATOR`, `L1_RPC_URL`, `L1_SEND_URL`, `ER_RPC_URL` | `bufferd` and the scripts |
| Keys of the service | `REPORTER_KEYPAIR_FILE`, `KEEPER_KEYPAIR_FILE` (paths of files only their owner can read). `REPORTER_KEYPAIR_JSON` and `KEEPER_KEYPAIR_JSON` are for tests | `bufferd` |
| Checkpoints and the fee account | `CHECKPOINT_EVERY_S`, `CHECKPOINT_SOONEST_S`, `PAYER_MIN_LAMPORTS`, `PAYER_TOPUP_LAMPORTS`, `KEEPER_RESERVE_LAMPORTS`, `HTTP_BIND` | `bufferd` |
| The site, public, set at build time | `NEXT_PUBLIC_CLUSTER`, `NEXT_PUBLIC_BUFFER_PROGRAM_ID`, `NEXT_PUBLIC_BUFFER_MINT`, `NEXT_PUBLIC_MAGICBLOCK_VALIDATOR`, `NEXT_PUBLIC_L1_RPC_URL`, `NEXT_PUBLIC_ER_RPC_URL`, `NEXT_PUBLIC_BUFFERD_STATUS_URL`, `NEXT_PUBLIC_ENABLE_FAUCET`, `NEXT_PUBLIC_PRIVY_APP_ID` | the Next.js build. The hosted values are in `deploy/cloudflare/devnet.env` |
| The Worker's secrets | `RELAYER_KEYPAIR_JSON`, `FAUCET_KEYPAIR_JSON`, `COINGECKO_API_KEY`, `L1_RPC_URL`, and `PRIVY_APP_SECRET` with `PRIVY_APP_ID` for the email login that is off | the Worker, and `next dev` or `next start` on one machine |
| The Worker's variables | `BUFFERD_STATUS_URL`, `RELAY_DAILY_OPENS`, `RELAY_OPENS_PER_WALLET`, `RELAY_DAILY_TX`, `RELAY_TX_PER_WALLET_DAY`, `FAUCET_DAILY_GRANTS` | the Worker. The hosted values are in `deploy/cloudflare/wrangler.json` |
| Scripts | `KEYPAIR`, `VALIDATOR` | `scripts/*.mjs`. A key file is read only with `--send` |

The values the hosted `bufferd` runs with, other than its secrets, are in [`deploy/vm/buffer.env.example`](deploy/vm/buffer.env.example).

## How CoinGecko API is used

CoinGecko is the only source of market data. Two programs call it, each with a Pro API key that stays on the server.

**`bufferd`** (`services/bufferd/src/market.rs`, through rollup-kit's `feed-kit`):

| Data | Endpoint | Used for |
| --- | --- | --- |
| Spot price of SOL and bitcoin, one call every 30 s on the hosted service (10 s by default on a Pro key) | `/simple/price` | the board price every buy is struck at, every exit is bounded by and every fixing samples |
| 30 days of hourly prices, one call per asset per hour | `/coins/{id}/market_chart` | the volatility every cap is priced from: the largest of a 30-day weighted estimate, the 7-day realised volatility and 0.8 times the 24-hour one. The cap must hold a margin either side of it (`crates/pricing/src/vol.rs` and `crates/pricing/src/cap.rs`) |
| On-chain token price, optional, off on the hosted service | `/onchain/networks/solana/tokens/multi/{addresses}` (GeckoTerminal) | a cross-check. More than 1% from the spot price and nothing is posted |
| Perpetual funding, optional, off on the hosted service | `/derivatives` | a forward drift in the cap |
| Live ticks, optional, off on the hosted service | `CGSimplePrice` WebSocket with `CG_STREAM=1` | a tick price checked against REST |
| Daily history since 2021 | `/coins/{id}/market_chart?days=max&interval=daily` | `bufferd backtest`, which decided which buffers are sold and at what edge |

**The site's Worker** (`deploy/cloudflare/market.ts`):

| Data | Endpoint | Used for |
| --- | --- | --- |
| 30 days of hourly prices, kept as one point per day for 30 minutes | `/coins/{id}/market_chart` | the sparkline and "What if a recent move repeats?" on the Buy page, through `/api/chart/{SOL,BTC}` |
| Spot price, cached 75 s | `/simple/price` | `/api/market`, a public route no page reads at present |

What a visitor sees of it: the price on every page is the one `bufferd` posted to the rollup, with its age ("posted 5 s ago by the service; the source quote can be up to 2 minutes old"). The cap is the model's price for that volatility. When CoinGecko is unreachable or its quote is older than 2 minutes, the reporter stops posting, the program refuses buys on the stale price within 10 seconds, and the pages say so. No price is substituted.

### Where CoinGecko data ends up, and for how long

CoinGecko's terms limit how long API data may be kept (a cache of up to 24 hours). This is what the deployment keeps, said without a claim that it satisfies those terms:

| Where | What | For how long |
| --- | --- | --- |
| `bufferd`, in memory | each response, reduced to a price or a volatility | until the next poll replaces it: 30 seconds for a price, an hour for a volatility. Nothing is written to disk |
| The Worker's cache | spot prices; one chart point a day and a volatility figure per asset | 75 seconds; 30 minutes |
| The board, one ephemeral rollup account | the last posted price, volatility and drift per asset; per series the caps, the fixing's samples and the settlement price; the pool's mark | prices and caps are overwritten every few seconds. A settlement price stays until its slot is listed again. The board cannot be committed to Solana |
| The rollup's ledger | every price post is a rollup transaction with the price in its data | not set by this project. On 14 Dec 2026 at 17:00 UTC the rollup's RPC still returned this program's transactions of 13 Dec 12:20 UTC, 28.7 hours old, with their data |
| Each position, inside the owner's `User` account | its strike (the board price when it was bought) and its cap (from the model, which is fed CoinGecko's volatility) | as the position's terms for as long as it is open: up to 30 days, plus the time until it settles |
| Solana | a checkpoint writes each changed `User` account whole, so the strike and cap of every position that account holds at that moment | until a later checkpoint writes the account without that position, or the account is closed. Solana's own transaction history is not in this project's hands |

So two CoinGecko-derived numbers per open position, its strike and its cap, reach Solana at the next checkpoint and can stay there for the position's 30 days, and price posts outlive 24 hours in the rollup's ledger. Amounts worked out from them reach Solana too: what the pool sets aside for a position, and every payout. No raw API response is written to a chain or to disk. A version with real money would need CoinGecko's written agreement for this, or a second source to strike and settle on (see [Known limits](#known-limits)).

The service's calls run inside a per-minute and monthly budget that refuses to start a polling plan the key cannot carry (`docs/cost.md`). Test fixtures keep the shape of a response with invented values.

### Attribution

Every page links "Data by CoinGecko API" on its data cards and in its footer. The hosted service fetches nothing from CoinGecko's on-chain (GeckoTerminal) endpoints, so the hosted pages show no GeckoTerminal data and do not credit GeckoTerminal. The page adds "On-chain data provided by GeckoTerminal" beside the CoinGecko line only while `/api/service` reports an on-chain price, which happens when someone runs `bufferd` with `ONCHAIN_TOKEN_SOL` or `ONCHAIN_TOKEN_BTC` set. `features/buffer/attribution.test.ts` fails when a page, or a data card in a page's own file, lacks the CoinGecko line or when the GeckoTerminal credit is shown without that report, and `scripts/check-attribution.mjs` checks the served HTML.

## How Solana is used

* **Custody on Solana.** `Config`, the USDC vault and each wallet's `Receipt` never leave Solana. Only `Deposit` moves USDC in. Only `PayWithdrawal` and `CloseAccount` move it out, to the owner's own token account.
* **Trading in the rollup.** `User`, `Ticket`, `Pool`, `SeriesTable` and `Checkpoint` are created on Solana and delegated to the MagicBlock rollup in the same instruction. Buying, exits, the fixing, settlement and pool moves happen there. The wallet signs each one and pays no network fee: the rollup accepts a fee payer with no lamports.
* **A relayer for the Solana side.** A wallet with no SOL could not pay for `OpenAccount`, `Deposit` or `CloseAccount`. The Worker co-signs exactly those three as fee and rent payer, after checking the transaction byte for byte against what the site's client builds for the wallet that signed (`worker/relay.ts`). Limits are rows in a D1 database, reserved before the key signs (`worker/relayer.ts`).
* **Checkpoints.** State returns to Solana as one instant: each changed user, then the series table, the pool, and the checkpoint account last. Solana pays a withdrawal only up to what a complete checkpoint vouches for, so a rollup reset can neither pay twice nor pay a gain it undid.
* **A post-commit action.** A wallet's first `RequestWithdrawal` of a checkpoint period commits its ticket with `PayWithdrawal` as the commit's action. On 14 Dec both journey payouts landed on Solana within one second of the request. The action is not atomic with the commit, so the payout is permissionless and idempotent and the keeper retries it.
* **A delegated fee payer.** The checkpoint account pays for every commit in the rollup. The keeper tops it up from Solana, and begins no checkpoint the account could not pay to its end.
* **An ephemeral account**, the board, holds the market data the service posts. A position's own strike and cap are kept in its `User` account, which checkpoints write to Solana ([above](#where-coingecko-data-ends-up-and-for-how-long)).
* **Addresses nobody can block.** The rollup creates the board itself, and anyone who funds its address on Solana first would stop that. So the board is made at a random nonce that the checkpoint account keeps, and a nonce someone funded is refused and another tried.
* **The fixing.** The settlement price is the average of the board price sampled every 10 seconds over the last 30 minutes, and needs at least 108 samples. The service's keeper sends each `Sample` itself. The program can also schedule a Hydra crank for it, which ran on a local rollup and is not used on devnet: its run count was sized for slower slots (`services/bufferd/src/keeper.rs`). No fixing has run on devnet yet.

## Built from 1 Dec 2026

Everything in this repository was written inside the build window. Work began on 9 Dec 2026. The public repository is published as snapshots of a private one, so its own history starts on 13 Dec 2026 and does not show the daily commits before that. The work covers the Pinocchio program, the pricing crate, `bufferd`, the TypeScript client, the site and its Worker, and the scripts.

It builds on two things. `rollup-kit` was written in the same window for all five Long Tail products. Equinox v2, the author's perpetuals engine on the same stack, was built earlier in the same hackathon window, from 3 Dec 2026: the custody, checkpoint and close logic were adapted from it.

History: until 14 Dec 2026 the hosted site was a practice simulator with made-up balances, and for a day it offered a practice-only Tesla xStock asset. Both were removed on 14 Dec, when the site became the devnet product described here. The service has no Tesla listing and never had one.

## Checks on local ledgers, 10 to 13 Dec 2026

These ran before the devnet deployment, on LiteSVM, a local Solana validator and a local MagicBlock rollup. The counts are the counts of those dates. The program has not changed since 11 Dec.

| Claim | How it was checked |
| --- | --- |
| The program builds for SBF (135,528 bytes) | `cargo build-sbf`, cargo-build-sbf 4.5.0, platform-tools v1.57 |
| Every instruction runs with its refusals, in local mode | `REQUIRE_REAL_DLP=1 cargo test -p buffer --features runtime-tests`: 135 passed, 113 of them LiteSVM tests on the built `.so` across custody, buy and settle, exit, pool and checkpoint, plus 22 unit tests |
| Nobody can block the board or the sample crank by funding an address first | Before round 5 both addresses were known in advance, and a LiteSVM test showed a stranger's lamports there refusing `InitBoard` and `ScheduleSample` with `AddressTaken` on every try. Now each is made at a nonce the keeper picks, kept by its parent: a funded nonce is refused and the next one makes the account (`runtime_rollup`), and every instruction finds the board through the checkpoint's nonce (`runtime_buy_settle`; mutations of each new line caught) |
| Only the program's upgrade authority can initialise it | `InitConfig` takes the program's ProgramData account and calls rollup-kit's `require_upgrade_authority` first (`runtime_custody`: another program's ProgramData, a non-loader account, another signer, the authority not signing and disabled upgrades are each refused, and nothing is created) |
| A pool redemption request cannot be kept as a standing exit | Before the fix a request made 30 days earlier still redeemed (a failing test first). Now a request can be completed for a day after its delay and then lapses (`RedeemExpired`). `runtime_pool` pins the month-old refusal and both edges of the window |
| No instruction takes an account it should refuse | `runtime_substitution.rs`: every account slot of 30 of the 32 instructions, filled in turn with every other account of the test world, is refused unless the slot is unread in local mode or the substitute holds the same role. Two mutations (no vault check in `Deposit`, no reporter check in `FillExit`) were each caught |
| Delegation on create works against MagicBlock's real delegation program | 3 of the 16 rollup-mode tests load `DELeGG...so` from the installed `@magicblock-labs/ephemeral-validator` 2.0.3 package. With `REQUIRE_REAL_DLP=1` a missing binary fails the run instead of skipping. The other rollup-mode tests run against rollup-kit's mock Magic program and a recorder in Hydra's place |
| The whole path on MagicBlock's own rollup software, on one machine | `scripts/local-e2e.mjs` on rollup-kit's `scripts/local-rollup.sh` (11 Dec, `@solana/kit` 8.6.0): plain 31 of 31 checks, `--crank` 38 of 38, `--crank --squat` 41 of 41. Delegation on create, the fee payer's top-up, the ephemeral board, a buy refused with `CapBelowMin`, one bought and exited, checkpoints, the withdrawal commit and its payout action, `PayWithdrawal` by hand paying nothing twice, the vault holding exactly what is owed. Costs and timings in `docs/cost.md` |
| A series fixes, settles and pays a gain on the rollup | `--fixing` (11 Dec): a 100 USDC position through its whole 30-minute window. 108 samples, none refused. `Finalize` made the fixing the average (151 USDC). `SettlePosition` paid 100.666666 USDC. The checkpoint carried it to the local Solana validator and the user was paid 300.666666 USDC there, the vault left holding exactly what was still owed |
| One user cannot drain the fee payer with withdrawal requests | Proved in LiteSVM before the fix (20 one-atom requests had the checkpoint account pay for 20 commits) and bounded: one paid withdrawal commit per user per checkpoint period (`runtime_rollup`, the property walk; two mutations caught). On the local rollup the first request cost the checkpoint account 6,000 lamports and six more in the period cost it 0 |
| Hydra's crank can sample a fixing on its own | On the local rollup with Hydra's crank runner (`--fixing --crank`): scheduled a minute early, it ran once an interval, skipped quietly until the window opened, was never parked, and alone took the 108 samples. `bufferd` does not schedule it on devnet |
| The money invariants hold over random histories | `runtime_property.rs`: eleven seeded walks of 300 steps over deposits, buys, exits, fixings, fallbacks, pool moves, fees, checkpoints, payouts and rollup resets, with a reporter and keeper that also attempt what they must not be able to do |
| An early exit pays no more than the payoff at purchase, up to half a lock after 15 days | `position.rs` unit tests and `runtime_exit.rs`. Three one-line mutations of the ramp were each caught |
| The exit ceiling does not cap honest exits, and the pool mark range is as tight as the program can check | `cargo test -p bufferd quoter`: Black-76 marks at 60 to 120% volatility, prices 30% either side, every age (`docs/architecture.md`) |
| The TypeScript client matches the program byte for byte | `abi_fixtures.rs` writes one successful instruction of each of the 32 kinds, account bytes, layouts, constants and payoffs from a LiteSVM run. `pnpm test` rebuilds and decodes them, and the Rust test fails when the fixture is stale |
| The keeper pays no fee for a payout that cannot land | A keeper pass against a JSON-RPC stand-in showed it first: an owner with no USDC token account got a `PayWithdrawal` sent on every pass. On the local rollup before the fix: 32 failed transactions in 326 s, 160,000 lamports. Now the keeper reads each owner's token account and sends nothing while withdrawals are paused or to one that is closed or frozen |
| `scripts/deploy.mjs` builds and tests what it deploys | Run as printed with a throwaway id: step 1 builds into `target/release-<id>` and step 2 tests that binary built with the same id |
| `bufferd` decodes every CoinGecko response it uses | `cargo test -p bufferd live -- --ignored` with a paid key: 4 REST tests and one live stream check, all passed |
| The backtest on six years of data | `bufferd backtest` with the key, daily closes from 2021 for SOL and bitcoin. See [method and commands](docs/backtest.md) |
| The pricing maths | `cargo test -p pricing`: 22 tests and golden vectors the client's `mark.ts` reproduces |
| No secret reaches the browser | `bash scripts/check-bundle.sh` after a build, run with and without the CoinGecko key in the environment. Neither run found a secret's name or a key-shaped string in the client files, nor the key's value anywhere in the shipped build |
| `bufferd` runs against a local rollup | `scripts/local-keeper.mjs` (11 Dec), 16 of 16: the keeper topped the fee payer up and created the board, the reporter posted prices, the keeper listed a 30-day SOL series and the quoter quoted it, checkpoints ran, and withdrawals that waited for a checkpoint were paid after it |

## Layout

```
programs/buffer/     src/{lib,state,error,admin,custody,checkpoint,board,series,position,pool,payoff}.rs
                     tests/{common/mod,runtime_custody,runtime_buy_settle,runtime_exit,runtime_pool,
                            runtime_checkpoint,runtime_property,runtime_rollup,runtime_substitution,
                            abi_fixtures}.rs
crates/pricing/      Black-76, volatility, the cap solver, marks; fixtures/golden.json
services/bufferd/    src/{main,service,risk,market,quoter,keeper,hedger,chain,backtest,live}.rs
clients/buffer/      src/{constants,pda,accounts,instructions,errors,mark}.ts  fixtures/buffer.json  test/
app/                 /, /buy/[asset], /positions, /earn, /how, /status, api/{relay,faucet,config,service,chart/[asset],market}, icon.svg
components/          wallet-provider and wallet-dialog (Wallet Standard), service-provider, ui (the attribution), payoff
features/buffer/     config, chain, use-buffer, model (+ tests, the attribution check)
lib/                 standard-wallets
worker/              index (routes, the 404 page), relayer, relay (its rules), faucet, reads, env, migrations/ (+ tests)
deploy/cloudflare/   wrangler.json, devnet.env, prepare.py, verify.mjs, market.ts, README.md
deploy/vm/           the systemd unit, env names, Caddy block and install script for the hosted bufferd
scripts/             journey, init, devnet-setup, devnet-e2e, devnet-live, local-e2e, local-keeper, deploy (prints commands),
                     signed/ (the browser check), check-attribution, check-bundle, check-quotes, screenshots, secret-scan
docs/                architecture, backtest, cost, runbook, screenshots/
```

### Private CI

GitHub Actions checks out [rollup-kit](https://github.com/Ansh-699/rollup-kit) as a sibling directory at the commit `ref:` names in `.github/workflows/ci.yml`. The repository secret `ROLLUP_KIT_SSH_KEY` holds a dedicated read-only key. To reproduce locally, clone the kit beside this project, check out that commit and run `pnpm install --frozen-lockfile` in the kit first.
