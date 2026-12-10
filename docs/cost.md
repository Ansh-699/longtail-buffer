# Buffer: what it costs to run

Nothing here was measured on a cluster. Rent figures are the standard rent-exempt minimum, `(size + 128) * 6,960` lamports; everything else is marked as an estimate or as unknown.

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

* The board (6,816 bytes) and each sample crank (256 bytes) are ephemeral accounts paid by the checkpoint account at `(len + 60) * 32` lamports: 220,032 for the board, 10,112 a crank. `InitSingletons` funds one board and 64 cranks. That is not enough to commit: a payer down to its rent cannot (seen with rollup-kit's counter on a local rollup), so `scripts/init.mjs` sends a first top-up of 0.25 SOL and the keeper tops the checkpoint account up whenever its rollup balance falls under 0.05 SOL (`PAYER_MIN_LAMPORTS`, `PAYER_TOPUP_LAMPORTS`).
* Commits. MagicBlock's first 25 commits per account are free, then 0.001 SOL each (from the plan; not checked). A checkpoint commits each changed user, the series table, the pool and the checkpoint account. The keeper checkpoints at most hourly and only while accounts changed, or at once when a payout is waiting, so a busy day is 24 checkpoints: about 0.072 SOL a day for the three shared accounts once their free commits are used, plus 0.001 per changed user per checkpoint and 0.001 per withdrawal commit once that user's 25 are used. Only a user's first withdrawal request of a checkpoint period commits the ticket (with its payout action); later ones that period ride the next checkpoint, which commits that user's ticket once more. So one user can have the checkpoint account pay for at most three commits per checkpoint period (the paid request, its record and its ticket), however many requests it sends; before this bound each request was a commit, and one USDC in one-atom requests was a million of them.
* The post-commit action (`PayWithdrawal`) is paid from the checkpoint account's action escrow. How that escrow is funded and what an action costs is not known yet.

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
