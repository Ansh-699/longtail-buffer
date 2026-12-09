# Buffer: runbook

For whoever runs `bufferd` and holds the admin and guardian keys. Nothing here has been exercised on a cluster yet; the cases come from the program's tests.

## Start

1. Deploy and initialise: `node scripts/deploy.mjs` prints the commands; `node scripts/init.mjs --send ...` runs the setup.
2. Fund the keeper and the reporter with a little SOL on both layers. The treasury wallet needs an account (`OpenAccount`) before `CollectFees`.
3. Fill the environment from `.env.example` and run `bufferd run`. It creates the board if there is none, and lists nothing until it has a volatility estimate (the first `market_chart` call) and the pool has capital.
4. `GET /status` shows the CoinGecko budget, each asset's price and volatility, each reporter's state, the hedge book and the last hundred log lines. `GET /healthz` answers 503 once no price post has landed for 30 seconds.

## Stop everything

The guardian can only add pause bits; the admin can clear them (`SetPause`).

| Bit | Stops | Does not stop |
| --- | --- | --- |
| 1 deposits | `Deposit` | everything else |
| 2 trading | `Buy`, pool deposits and redemptions | exits, the fixing, settlement, withdrawals |
| 4 withdrawals | `RequestWithdrawal`, `PayWithdrawal` | settlement |

Stopping `bufferd` stops price posts. Within ten seconds nothing can be bought or filled; open positions are untouched.

## When something is wrong

**No price posts (`reporters[].status.stopped` is set).** The reporter stops by itself when CoinGecko is unreachable, the reading is older than `SOURCE_MAX_AGE_S`, or two configured sources disagree by more than 1%. Nothing to do on chain. If the monthly budget is spent (`coingecko.refused` rising), raise `PRICE_POLL_S`.

**A series is in its fixing window and samples are not coming.** The keeper samples itself when the crank has been silent for 20 seconds, but it needs a fresh price. If the price feed is down through the whole window and for a day after, `Finalize` moves the series to fallback and every position gets its notional back. Bringing the feed back within that day lets sampling complete late.

**The rollup restarted and the board is gone.** The keeper recreates it on its next pass. Caps and the mark come back with the next quoter pass. A series the table shows as settled is sampled and finalised again before any of its positions can settle. Nothing is paid from a fixing that is not there.

**The rollup was reset to the last checkpoint.** Accounts are back at their committed state; tickets and receipts are current. Each account re-debits withdrawals it had already asked for the next time it is touched. Run a checkpoint (the keeper will, since accounts are flagged as they are touched). A user whose gain was undone by the reset and who had already asked to withdraw it is paid only what the checkpoint vouches for; their account may show negative cash until later gains or deposits cover it.

**A checkpoint is stuck open (`CheckpointInProgress` on every buy).** The keeper finishes an open checkpoint on its next pass. `FinishCheckpoint` is refused until every flagged account has been written with `CheckpointUser`, which anyone can send. If the keeper does not know an account (it lists accounts from the receipts on Solana), find it there and send `CheckpointUser` for it.

**A withdrawal was requested and nothing arrived.** Send `PayWithdrawal` for the owner (anyone can; the keeper retries every 10 seconds). If it pays nothing, the amount is a gain the last checkpoint does not cover yet: it is paid after the next one. If it fails with `CheckpointAhead`, a checkpoint is half committed; wait for it to finish.

**The keeper's commits fail.** The checkpoint account pays commit fees and sponsors the board and the cranks out of its own lamports in the rollup. Top it up (a delegated lamports transfer; `feed_kit::topup` has the instruction, not wired into `bufferd`).

**The pool cannot back new positions (`PoolUtilisation`, `PoolCash`).** Working as intended: locked capital is at the limit. More pool capital or expiring series free it.

## Keys

| Key | Can | Cannot |
| --- | --- | --- |
| admin | set roles, fees, limits and pause bits; collect fees | touch a user's cash or the vault |
| guardian | add pause bits | clear them |
| reporter | post prices, caps, the pool mark; fill exits | move a price faster than the cap, quote above a series' limit, fill outside the owner's minimum and the program's ceiling |
| keeper | list series, create the board and cranks, run checkpoints | list over a series people hold; finish a checkpoint with accounts unwritten |
| relayer (Worker) | pay for `OpenAccount` and `Deposit` of the signed-in user | sign anything else |

A stolen reporter key is the worst case. It cannot take the pool in one transaction, but inside the program's bounds it can walk a price over many posts, fill a colluding buyer's exit at up to half the position's lock above its payoff, and mark the pool's share price high or low for a colluding provider. Repeated, that drains the pool. If the reporter key is in doubt: the guardian pauses trading at once (that stops new positions and pool moves, so the loop has nothing new to work with; fills of exits already requested still go through), then the admin replaces the key with `SetRoles`.
