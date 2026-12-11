# Buffer: what it costs to run

Nothing here was measured on devnet or mainnet. Rent figures are the standard rent-exempt minimum, `(size + 128) * 6,960` lamports. The rollup figures marked **local** were measured on 10 and 11 Dec 2026 against MagicBlock's own software on one machine (below); everything else is marked as an estimate or as unknown.

## Solana rent

| Account | Bytes | Rent (SOL) | Paid by | Comes back |
| --- | --- | --- | --- | --- |
| Program (`buffer.so`, 124 KB) | ~124,000 | about 0.87 | deployer | on close |
| Config | 640 | 0.00535 | admin | no |
| Vault (token account) | 165 | 0.00204 | admin | no |
| Checkpoint | 80 | 0.00145, plus 0.00087 it takes into the rollup | admin | no |
| Pool | 160 | 0.00200 | admin | no |
| SeriesTable | 8,208 | 0.05802 | admin | no |
| Per user: Receipt 96, User 512, Ticket 80 | 688 | 0.00746 in all | the relayer | at `CloseAccount`, to the relayer |

Each delegated account also gets a delegation record and metadata account under MagicBlock's delegation program. Their sizes were not measured; in rollup-kit's counter test against the real delegation program binary an `Init` that creates two small accounts and delegates one cost under 0.02 SOL in all.

So a new user costs the relayer roughly 0.01 SOL of refundable rent plus two transaction fees. The relayer pays it only for the signed-in user's own wallet, and the program refuses to open an account twice.

## Rollup

* The board (6,816 bytes) and each sample crank (225 bytes) are ephemeral accounts paid by the checkpoint account at `(len + 60) * 32` lamports: 220,032 for the board, 9,120 a crank (both **local**, exactly the formula). `InitSingletons` funds one board and the cranks of a long while. That is not enough to commit: a payer down to its rent cannot (seen with rollup-kit's counter on a local rollup), so `scripts/init.mjs` sends a first top-up of 0.25 SOL and the keeper tops the checkpoint account up whenever its rollup balance falls under 0.05 SOL (`PAYER_MIN_LAMPORTS`, `PAYER_TOPUP_LAMPORTS`).
* Commits. MagicBlock's first 25 commits per account are free, then 0.001 SOL each (from the plan; not checked). A checkpoint commits each changed user, the series table, the pool and the checkpoint account. The keeper checkpoints hourly while accounts changed, and when a payout is waiting no sooner than five minutes after the last (`CHECKPOINT_SOONEST` in `services/bufferd/src/keeper.rs`; a second withdrawal request in a period is enough to make one wait, so users can bring forward at most 12 an hour, 288 a day). A busy day without waiting payouts is 24 checkpoints: about 0.072 SOL a day for the three shared accounts once their free commits are used, plus 0.001 per changed user per checkpoint and 0.001 per withdrawal commit once that user's 25 are used. Only a user's first withdrawal request of a checkpoint period commits the ticket (with its payout action); later ones that period ride the next checkpoint, which commits that user's ticket once more. So one user can have the checkpoint account pay for at most three commits per checkpoint period (the paid request, its record and its ticket), however many requests it sends; before this bound each request was a commit, and one USDC in one-atom requests was a million of them.
* The post-commit action (`PayWithdrawal`). **Local:** a commit with its action cost the checkpoint account 6,000 lamports in the rollup, and the action escrow on mainnet (`["balance", checkpoint, 255]` under the delegation program) was never created or touched. Plain commits cost it nothing locally (below). What devnet charges for either is not known.

## Measured on a local rollup (10 Dec 2026)

`scripts/local-e2e.mjs` on `rollup-kit/scripts/local-rollup.sh`: a local Solana validator with MagicBlock's programs (`mb-test-validator`), the rollup (`ephemeral-validator` 2.0.3, 50 ms slots) and, with `LOCAL_ROLLUP_CRANKER=1`, Hydra's crank runner. Local only: devnet's fees, latencies and free allowances will differ.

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

## The whole fixing on a local rollup (11 Dec 2026)

`scripts/local-e2e.mjs --fixing` takes a second position (100 USDC, 10% buffer, struck at 150) through its whole 30-minute fixing window on the same local stack: `Finalize`, `SettlePosition`, the checkpoint that carries the gain, and its payout on mainnet. **Local** only.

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

## bufferd on a local rollup (11 Dec 2026)

`scripts/local-keeper.mjs`: bufferd's keeper, reporter and quoter against the same local stack, with nothing else sending their instructions. **Local** only.

| What | Measured |
| --- | --- |
| The keeper's top-up of the checkpoint account, which started at 2,314,880 lamports in the rollup (under the 0.05 SOL floor) | 250,000,000 lamports with feed-kit's delegated lamports transfer, in the rollup 754 ms after bufferd started (its first pass) |
| The board | created by the keeper in the same pass; the reporter's first price 7.3 s later |
| A listing | the keeper's next pass after a 12,000 USDC pool deposit: a 30-day SOL series with 250 USDC of room (a 48th of the pool's value, the risk limit); the quoter's caps on the board within seconds |
| Withdrawals that wait for a checkpoint | paid on mainnet 19.3 s after the last request: the keeper's checkpoint on one pass, its payout pass on the next (passes are 10 s apart). That keeper brought a checkpoint forward on every pass; it now waits until five minutes after the last one (re-run, **local**: the checkpoint 300 s after the one before it, the requests paid 309.5 s after the last of them) |

## CoinGecko calls

`bufferd` refuses to start a polling plan its key cannot carry (`feed_kit::budget`). On the Analyst plan (500 a minute, 500,000 a month):

| Poll | Every | Calls a month |
| --- | --- | --- |
| `simple/price` for all assets in one call | 10 s | 259,200 |
| `coins/{id}/market_chart` (30 days, hourly), one per asset | 1 h | 1,440 |
| `/derivatives`, only with `QUOTE_USE_FUNDING=1` | 1 h | 720 |
| on-chain token prices, only with `ONCHAIN_TOKEN_*` set | 10 s | 259,200 |

The default (the first two rows) uses 260,640. With the on-chain cross-check at the same 10 s the plan is 519,840 and the service will not start: set `PRICE_POLL_S=12` or slower. The web app's chart proxy adds one call per asset per minute at most (60 s cache): up to 86,400 a month for two assets under constant traffic. That is a second consumer of the same key and is not counted by the service's budget.

On the keyless public API the service polls once a minute, which leaves the board price too old to buy on most of the time. It is enough to see the loops run and not for anything else.

## The hedge

Not a cost of this repository yet: the hedger trades a paper venue. A live hedge needs margin at a perp venue of roughly the pool's open notional times the average delta (0.4 to 0.5 of notional for a fresh book), and pays that venue's fees and funding. The backtest charged 5 bps a trade and no funding.
