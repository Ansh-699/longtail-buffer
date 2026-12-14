# Buffer: what it costs to run

Three kinds of figure are on this page, and each is marked.

* **Devnet**: read from Solana devnet, the MagicBlock rollup `devnet-as` or the journey's reports on 14 Dec 2026.
* **Local**: measured on 10 and 11 Dec 2026 against MagicBlock's own software on one machine. Devnet's fees and timings differ.
* **Estimate** or **unknown**: said so where it applies.

Nothing here was measured on mainnet. Rent changes: ask the cluster with `getMinimumBalanceForRentExemption` instead of trusting a number on this page. `node deploy/cloudflare/verify.mjs` asks and prints the day's figures.

## Solana rent on devnet

Devnet, 14 Dec 2026. The cluster's minimum was `(size + 128) * 2,575` lamports for every size asked (0, 80, 96, 160, 165, 512, 640 and 8,208 bytes).

| Account | Bytes | Lamports | Paid by | Comes back |
| --- | --- | --- | --- | --- |
| Program data (`buffer.so`) | 135,573 | 349,430,075 | deployer | on close |
| Program | 36 | 422,300 | deployer | on close |
| Config | 640 | 1,977,600 | admin | no |
| Vault (token account) | 165 | 754,475 | admin | no |
| Checkpoint | 80 | 535,600, plus the fee float it carries into the rollup | admin | no |
| Pool | 160 | 741,600 | admin | no |
| SeriesTable | 8,208 | 21,465,200 | admin | no |
| Per user: Receipt 96, User 512, Ticket 80 | 688 | 576,800 + 1,648,000 + 535,600 = 2,760,400 | the relayer | at `CloseAccount`, to the relayer |
| Per user: the delegation program's two records and two metadata accounts, for the user account and the ticket | 99, 97, 96, 96 | 1,579,920 + 1,566,000 + 1,559,040 + 1,559,040 = 6,264,000 | the relayer | 125,040 came back, once (below) |
| A wallet's token account | 165 | 754,475 | the faucet, for a wallet that has none | to the wallet, if it closes the account |

The delegation program funds its four accounts at 6,960 lamports per byte, 2.7 times the cluster's minimum: each of the four holds exactly `(size + 128) * 6,960`.

## What the journey cost on devnet

Devnet, 14 Dec 2026. From the journey's two reports and from the transactions' own records (`getTransaction`). The links are in the README.

| What | Cost | Who paid |
| --- | --- | --- |
| A faucet grant to a wallet with no token account | 759,475 lamports: a 5,000 fee and 754,475 of rent. And 1,000 test USDC | the faucet |
| `OpenAccount` with a 200 USDC `Deposit` | 9,034,400 lamports: a 10,000 fee (two signatures), 2,760,400 of rent and 6,264,000 into the delegation program's accounts | the relayer |
| `Buy`, `RequestExit`, `RequestWithdrawal`, `ReleaseAccount` in the rollup | fee 0. The wallet held 0 lamports | nobody |
| `FillExit` in the rollup | fee 0 | nobody |
| The commit of a first withdrawal request, with its `PayWithdrawal` action | 6,000 lamports, moved from the checkpoint account inside the rollup. Seen twice: its rollup balance went 91,180,864, then 91,174,864, then 91,168,864 | the checkpoint account |
| The `PayWithdrawal` action's transaction on Solana | a 24,280 lamport fee, both times | the rollup's validator, `MAS1Dt9q…` |
| The undelegation of a released account on Solana | a 43,480 lamport fee | the rollup's validator |
| `CloseAccount` | a 10,000 fee. 2,760,400 of rent returned to the relayer | the relayer |
| A checkpoint of one changed user: `BeginCheckpoint`, `CheckpointUser`, `FinishCheckpoint`, four commits | 0 lamports. The keeper sent the three at 09:29:19 UTC, before the journey. Each had fee 0 and left the checkpoint account at 91,180,864, where it still stood an hour later | nobody |

**One open and close cost the relayer 6,158,960 lamports, about 0.0062 SOL.** Its balance went from 150,000,000 to 143,841,040 over run 1. That is 20,000 of fees and 6,138,960 that did not come back from the delegation program.

Where the 6,264,000 went: the validator's [undelegation transaction](https://explorer.solana.com/tx/5zSJP2dhdppbqerfujqCX9HHHUbZBF6LpGsDzBqRUYZM88ms4nY7dYwnAGHPcN6hExPxzHrwN2KJE37dyYJdUotf?cluster=devnet) closed the four accounts. It sent 125,040 lamports to the relayer, 5,525,064 to `2fEeMzya69stmLS8NCLARpPwCvtnJ8kj9vYexXRc3TuM` and 613,896 to `7JrkjmZPprHwtuvtuGTXp9hwfGYFAQLnLeFM52kqAgXg`. Both of those are 8-byte accounts owned by the delegation program. This is one observation. The rule behind the split was not looked up.

Timings, from the same reports. A relayed Solana transaction confirmed in 1,979 to 2,930 ms. A rollup transaction confirmed in 160 to 418 ms. A faucet grant took 616 and 1,098 ms. The payout landed on Solana in the same second as its request in run 1 and one second after it in run 2. Run 1 took 23 seconds from the first request to the closed account.

The checkpoint is [this `FinishCheckpoint`](https://explorer.solana.com/tx/4EiWm9HC1XxNW3LtCWwM9vCz6dSQD7m2K89FQcR8SRLLRo9v1puAdHZFxGVFZeegsHMdaNNJeJzcKgsc4C2cP977?cluster=custom&customUrl=https%3A%2F%2Fdevnet-as.magicblock.app) (rollup transaction) and the two before it from the keeper.

**Not seen on devnet:** a commit that is charged. MagicBlock's plan says the first 25 commits per account are free and each one after costs 0.001 SOL. The free checkpoint above fits that and does not confirm the price.

## What a day can cost on devnet

**The relayer and the faucet.** [`deploy/cloudflare/README.md`](../deploy/cloudflare/README.md) has the limits and the arithmetic. At the hosted limits (30 new accounts and 40 faucet grants a UTC day) the relayer spends or holds at most 272,732,000 lamports a day (about 0.273 SOL) and the faucet at most 30,379,000 (about 0.030 SOL) and 40,000 test USDC. Of the relayer's 9,024,400 per account, 2,885,440 came back in the first close observed. The second close of 14 Dec, at 15:33:18 UTC, returned its 2,760,400 of rent as well.

On 14 Dec at 16:46 UTC the relayer held 128,522,640 lamports and the faucet 47,721,575 lamports and 97,000 test USDC: less than one day at the new limits. At 18:05 UTC they were refilled with `scripts/devnet-setup.mjs --step fund` and `--step reserve` (`docs/runbook.md`): the relayer to 1.5 SOL, the faucet to 0.4 SOL and 400,000 test USDC. Three full days at the limits need the relayer at 0.85 SOL and the faucet at 0.1 SOL and 120,000 test USDC.

**The checkpoint account**, which pays every commit in the rollup. It held 91,168,864 lamports in the rollup at 10:57 UTC.

* A withdrawal commit with its action: 6,000 lamports (devnet). A user can make the account pay for one per checkpoint period, whatever number of requests they send.
* A checkpoint commits each changed user, the series table, the pool and the checkpoint account. The keeper budgets 1,000,000 lamports for each committed account (`COMMIT_LAMPORTS` in `services/bufferd/src/keeper.rs`). At that price a checkpoint of `n` changed users costs `(n + 3) * 0.001` SOL. The checkpoint measured on devnet cost 0 (above), so this is an upper estimate.
* The hosted service runs a routine checkpoint every 6 hours while accounts changed, and one no sooner than 2 hours after the last when a payout waits. That is at most 12 a day. At the budget price the three shared accounts cost at most 0.036 SOL a day, plus 0.001 SOL per changed user per checkpoint.
* The keeper begins no checkpoint unless the account holds `(changed users + 3) * 1,000,000` lamports plus `PAYER_MIN_LAMPORTS` (20,000,000 on the hosted service). Below that the product pauses instead of freezing.
* The keeper tops the account up by `PAYER_TOPUP_LAMPORTS` (50,000,000) from its own Solana balance and keeps `KEEPER_RESERVE_LAMPORTS` (10,000,000) for its fees. It held 165,000,000 lamports on Solana on 14 Dec.

**The reporter** pays nothing: its posts and fills are rollup transactions with fee 0.

## Rollup accounts

* The board (6,816 bytes) and each sample crank (258 bytes) are ephemeral accounts paid by the checkpoint account at `(len + 60) * 32` lamports: 220,032 for the board, 10,176 a crank. Both **local**, exactly the formula. `InitSingletons` funds one board and 64 cranks (871,296 lamports). That is not enough to commit: a payer down to its rent cannot (seen with rollup-kit's counter on a local rollup), so `scripts/init.mjs` sends a first top-up of 0.25 SOL.
* On devnet `bufferd` schedules no crank, so it pays for none. The keeper sends each `Sample` itself as a rollup transaction.
* Only a user's first withdrawal request of a checkpoint period commits the ticket, with its payout action. Later ones that period ride the next checkpoint, which commits that user's ticket once more. So one user can have the checkpoint account pay for at most three commits per checkpoint period (the paid request, its record and its ticket). Before this bound each request was a commit, and one USDC in one-atom requests was a million of them.

## Measured on a local rollup (10 Dec 2026)

`scripts/local-e2e.mjs` on `rollup-kit/scripts/local-rollup.sh`: a local Solana validator with MagicBlock's programs (`mb-test-validator`), the rollup (`ephemeral-validator` 2.0.3, 50 ms slots) and, with `LOCAL_ROLLUP_CRANKER=1`, Hydra's crank runner. **Local** only. "Mainnet" in these tables is the local Solana validator.

| What | Measured |
| --- | --- |
| Top-up of the checkpoint account from mainnet (0.2 SOL, the kit's `topUp`) | in the rollup 251 to 253 ms after the mainnet transaction (five runs) |
| Board, ephemeral | 220,032 lamports from the checkpoint account, `(6,816 + 60) * 32` |
| Sample crank, ephemeral, owned by Hydra (`eHyd5...`) | 225 bytes, 9,120 lamports from the checkpoint account, `(225 + 60) * 32` |
| A checkpoint of two users (five commits: two users, the table, the pool, the checkpoint) | 0 lamports from the checkpoint account; the checkpoint on mainnet within 253 ms of `FinishCheckpoint` |
| A checkpoint of one user with its record and its ticket (five commits) | 0 lamports; mainnet's ticket within 251 to 761 ms |
| One withdrawal commit with its `PayWithdrawal` action | **6,000 lamports** from the checkpoint account; the ticket on mainnet 252 to 504 ms after the rollup transaction, and the user paid in the same poll |
| Six more withdrawal requests in the same checkpoint period (five of one atom) | 0 lamports, nothing committed: they waited for the next checkpoint (the bound in `RequestWithdrawal`) |
| Everything the checkpoint account spent in a plain run, from its top-up to the end | 226,032 lamports: the board and the one withdrawal commit with its action, nothing else; the ten plain commits cost nothing even counted at the end |
| Rollup transactions | fee 0, confirmed in 1 to 150 ms; mainnet transactions 5,000 lamports a signature |
| Hydra's crank | 10 Dec: fired every 200 slots (10.0 s), plus twice the moment it was created (the start slot 0 the kit then sent); three samples within 19 s of the window opening, with nobody else sending `Sample`. 11 Dec, with the kit's start slot: the first run 200 slots after the slot it was made in, then once an interval (below) |

Two things only the rollup showed. Without the bound, each `RequestWithdrawal` was one of those 6,000-lamport commits, so one USDC asked for an atom at a time could cost the checkpoint account 6,000 SOL; now a user can make it pay for at most three commits a checkpoint period. And Hydra retries a failed crank run at once and parks the crank for good after 10 failures in a row: a crank created 30 s before its fixing window was parked before the window opened (`OutsideWindow`), with 0 samples. The crank now sends `Sample` in a form that skips quietly whatever is not due; with it, the crank sampled on its own and survived the runs after the price went stale.

Devnet has confirmed two of these figures: fee 0 for a rollup transaction, and 6,000 lamports for a withdrawal commit with its action.

## The whole fixing on a local rollup (11 Dec 2026)

Round 4's program: the board at its old fixed address and the crank every 200 slots, 180 runs, 225 bytes. `scripts/local-e2e.mjs --fixing` takes a second position (100 USDC, 10% buffer, struck at 150) through its whole 30-minute fixing window on the same local stack: `Finalize`, `SettlePosition`, the checkpoint that carries the gain, and its payout on mainnet. **Local** only. No fixing has run on devnet: the first window opens on 11 Jan 2027 at 15:30 UTC.

| What | Measured |
| --- | --- |
| The script sampling (one `PostPrice` and one `Sample` a transaction, 10.2 s apart) | 108 samples, none refused; confirmed in 1 ms (median), 2 ms (95th percentile), 109 ms at most; fee 0 |
| `Finalize` at expiry, then `SettlePosition` | 2 ms and 107 ms, fee 0; the fixing was the average of the samples (151 USDC) and the payoff 100.666666 USDC |
| The checkpoint after settlement | on mainnet 1,015 ms after `FinishCheckpoint` (the next, a few seconds later, in 253 ms); the user's record carried the limit 300.666666 USDC |
| The gain paid out on mainnet | 100 USDC by the first request's action, the rest by `PayWithdrawal` after the next checkpoint: 300.666666 USDC in all, the vault left holding exactly the 1,999.333334 still owed |
| What the checkpoint account spent from its top-up to the end | 226,032 lamports, as in the plain run (the board and one withdrawal commit with its action) |
| Disk | the rollup's 8.1 GB, and the local Solana validator's ledger grew to 4.3 GB in the first 28 minutes (about 150 MB a minute); the run was given `LOCAL_ROLLUP_MINUTES=35` and had 17 GB free at the start |

With `--crank` and the crank runner the script sends no `Sample`: it schedules the crank a minute before the window and keeps the board price fresh.

| What | Measured |
| --- | --- |
| The crank's runs | made in rollup slots 832 to 836, first run at 1,035; 180 runs in all, every one exactly 200 slots after the last (10.0 s by the runner's clock), the last at 36,835; none failed, so none was retried and the crank was never parked |
| Its samples | the five runs before the window skipped quietly; from the window's opening every run sampled: 3 samples 20 s in, the 108 a fixing needs 1,070 s in, one a run |
| `Finalize` and `SettlePosition` | 109 ms and 1 ms; the same fixing (151 USDC from 108 samples) and payoff as the script's run |
| What the checkpoint account spent from its top-up to the end | 235,152 lamports: the plain run's 226,032 and the crank's 9,120 of rent; its 180 runs cost nothing more |
| Disk | the local Solana validator's ledger reached 4.7 GB in 32 minutes (about 150 MB a minute); free space fell to 1.95 GB at the lowest, from 14.9 GB at the start |

## Round 5 on a local rollup (11 Dec 2026)

The board and the sample crank at a nonce (the checkpoint account keeps the board's, the series its crank's), the crank every 100 slots for 744 runs, the keeper's payouts. **Local** only, with the program as it stood late on 11 Dec 2026.

| What | Measured |
| --- | --- |
| Plain run, `--crank`, `--crank --squat` | 31 of 31, 38 of 38, 41 of 41 checks |
| The board | at a nonce the script picked, 220,032 lamports from the checkpoint account as before; the checkpoint account keeps the nonce |
| The sample crank | 258 bytes (its `Sample` now names the checkpoint account too; 225 before), 10,176 lamports, `(258 + 60) * 32`; first run 100 slots after the slot it was made in; one run per interval (10 runs for 10 intervals due); three samples on its own 19 to 22 s after the window opened |
| What the checkpoint account spent in all | 226,032 lamports in the plain run, 236,208 with the crank (the plain run's and the crank's rent) |
| A stranger's lamports (`--squat`) | 1,000,000 lamports sent on Solana to the board's and the crank's old fixed addresses and to the address of the first nonce tried for each: the rollup showed a system account at each. `InitBoard` and `ScheduleSample` there were refused with `AddressTaken` (27402, 0x6B0A) before the Magic program or Hydra was asked, cost the checkpoint account nothing, and the next nonce made each. Funded again once they existed, the board (0 lamports and 6,816 bytes in the rollup) took a price and the crank (258 bytes) took its samples |
| Compute, LiteSVM (same kit, round 4's program built beside this one) | `InitBoard` 3,279 to 8,074 units in local mode and 4,151 to 8,724 in rollup mode (the bump search over `["board", nonce]`: the test nonce's bump is the fourth tried); `PostPrice` 1,021 to 1,283 and `Sample` 760 to 1,019 (they load the checkpoint account); `ScheduleSample` 1,016 to 1,300 in local mode, and 10,007 to 5,630 in rollup mode, where the crank's own bump search is luck of the seed |

## bufferd on a local rollup (11 Dec 2026)

`scripts/local-keeper.mjs`: bufferd's keeper, reporter and quoter against the same local stack, with nothing else sending their instructions. **Local** only, and with the checkpoint spacing of that date (hourly, five minutes at the soonest), which are still the code's defaults.

| What | Measured |
| --- | --- |
| The keeper's top-up of the checkpoint account, which started at 2,314,880 lamports in the rollup (under the 0.05 SOL floor) | 250,000,000 lamports with feed-kit's delegated lamports transfer, in the rollup 754 ms after bufferd started (its first pass) |
| The board | created by the keeper in the same pass; the reporter's first price 7.3 s later |
| A listing | the keeper's next pass after a 12,000 USDC pool deposit: a 30-day SOL series with 250 USDC of room (a 48th of the pool's value, the risk limit); the quoter's caps on the board within seconds |
| Withdrawals that wait for a checkpoint | paid on mainnet 19.3 s after the last request: the keeper's checkpoint on one pass, its payout pass on the next (passes are 10 s apart). That keeper brought a checkpoint forward on every pass; it now waits `CHECKPOINT_SOONEST_S` after the last one (re-run at 300 s, **local**: the checkpoint 300 s after the one before it, the requests paid 309.5 s after the last of them) |
| A payout that cannot land (round 5) | a user deposited 50 USDC, closed his USDC token account and asked for it back. Before the fix the keeper sent his `PayWithdrawal` every pass, and each landed as a failed transaction: 32 of them in 326 s, 160,000 lamports of the keeper's (about 0.04 SOL a day for one such account). After the fix: none in the same 326 s; the keeper reads each owner's token account and waits until it can take the payout |
| The board at a nonce (round 5) | made by the keeper in its first pass, 3 ms after the top-up showed; the reporters found it through the checkpoint account and posted the first price 4.3 s later. 16 of 16 checks |

## CoinGecko calls

`bufferd` refuses to start a polling plan its key cannot carry (`feed_kit::budget`). Calls per 30 days:

| Poll | Every | Calls |
| --- | --- | --- |
| `simple/price` for all assets in one call, on the hosted service (`PRICE_POLL_S=30`) | 30 s | 86,400 |
| `simple/price`, the default on a Pro key | 10 s | 259,200 |
| `coins/{id}/market_chart` (30 days, hourly), one per asset | 1 h | 1,440 |
| `/derivatives`, only with `QUOTE_USE_FUNDING=1` | 1 h | 720 |
| on-chain token prices, only with `ONCHAIN_TOKEN_*` set | as the price poll | as the price poll |

The hosted service uses the first and third rows: 87,840 calls per 30 days, inside the 110,000 it is allowed (`CG_MONTHLY_BUDGET` in `deploy/vm/buffer.env.example`). The default plan (rows two and three) uses 260,640. With the on-chain cross-check at the same 10 s the plan is 519,840 and the service will not start on a 500,000 key: set `PRICE_POLL_S=12` or slower.

With `CG_STREAM=1`, the 30 s REST check costs 86,400 calls per 30 days. Add 1,440 chart calls and an estimated 77,760 streaming credits for two prices and a heartbeat every ten seconds at 0.1 credits each. That totals **165,600** before the token cross-check or funding. The client charges actual frames to the same budget as REST. This is an estimate: the hosted service does not stream.

The site's Worker is a second consumer of the same kind of key and is not counted by the service's budget. A continuously active edge location with warm caches makes about 1,250 calls a day: one `simple/price` every 75 s and two `market_chart` calls every 30 minutes (`deploy/cloudflare/README.md`). Caches are per location, so more locations mean more calls.

On the keyless public API the service polls once a minute, which leaves the board price too old to buy on most of the time. It is enough to see the loops run and not for anything else.

## The hedge

Not a cost on devnet: the hosted service runs with `HEDGER=off`, so the pool is unhedged. With `HEDGER=paper` the hedger trades a paper venue and nothing is paid. A live hedge would need margin at a perp venue of roughly the pool's open notional times the average delta (0.4 to 0.5 of notional for a fresh book), and would pay that venue's fees and funding. The backtest charged 5 bps a trade and no funding.
