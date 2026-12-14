# Buffer: architecture

A position is a cash-settled agreement in USDC on the price of one asset over one term. Losses inside the buffer (5, 10 or 20%) are absorbed; beyond it the holder loses what the asset loses, less the buffer. Gains are paid up to a cap fixed when the position opens. Nothing is charged at purchase: `Buy` moves the notional into escrow and the pool pays the protocol fee. The price is in the cap, which the service quotes below the cap its model calls fair (by the pool's edge, the protocol fee and a volatility margin), and an early exit is filled at the model's value less the exit spread (0.5% on devnet). The other side is a pool that moves the position's largest possible gain out of its free cash the moment the position opens, so it can always pay.

```
Browser (a Wallet Standard wallet: Phantom, Solflare, Backpack)
   |-- reads ------> Solana and the rollup, directly, by RPC
   |-- Worker -----> /api/relay: co-signs OpenAccount + Deposit, Deposit, CloseAccount as fee and rent payer
   |                 /api/faucet: 1,000 test USDC from the faucet's own reserve
   |                 /api/service, /api/chart, /api/config: read-only
   |                 Solana:  Config, vault, Receipt                      never delegated
   '-- rollup -----> User, Ticket, Pool, SeriesTable, Checkpoint  delegated, committed at checkpoints
                     (a User keeps each open position's strike and cap)
                     Board: prices, volatility, caps, fixing      ephemeral, can never be committed
bufferd (Rust, on a VM): market -> reporter | quoter | keeper | sampler | /status
Magic Action: commit of a Ticket -> PayWithdrawal on Solana
```

This is the deployment on Solana devnet and MagicBlock `devnet-as` since 14 Dec 2026. The wallet signs every rollup transaction itself and pays no network fee there. The hedger exists in `bufferd` and is off on devnet.

## Accounts

| Account | Seeds | Where | Bytes | Holds |
| --- | --- | --- | --- | --- |
| `Config` | `config` | Solana | 640 | admin, guardian, two reporters, keeper, treasury, mint, vault, validator, pause bits, fees, utilisation limit, redeem delay, 16 per-asset limits |
| vault | `vault` (authority `vault-authority`) | Solana | 165 | the USDC |
| `Receipt` | `receipt`, owner | Solana | 96 | deposited and paid totals, who paid the rent |
| `User` | `user`, owner | delegated | 512 | cash, checkpoint record, pool shares, redemption request, 8 inline positions |
| `Ticket` | `ticket`, owner | delegated | 80 | total withdrawals asked for, and the checkpoint period of the last commit the checkpoint account paid for; committed by a user's first request of each period, and by the next checkpoint when later requests wait |
| `Checkpoint` | `checkpoint` | delegated | 80 | checkpoint state; the program's fee payer and sponsor in the rollup; the board's nonce |
| `Pool` | `pool` | delegated | 160 | free cash, locked, escrow, least liability, shares, fees owed |
| `SeriesTable` | `series` | delegated | 8,208 | 128 series: id, asset, state, cap limit, expiry, buy-until, open and largest notional, position count, its crank's nonce |
| `Board` | `board`, nonce | ephemeral | 6,816 | per asset: price slot, volatility, drift; per series slot: three caps, quote time, fixing sum and count, settlement price; the pool's liability mark |

One table instead of a hundred series accounts means one delegation and one commit, under the 10,240 byte limit. In local mode (validator all zeros) nothing is delegated, the board is an ordinary program account and nothing is committed, which is how LiteSVM runs every instruction.

### Addresses nobody can block

The rollup creates two kinds of account itself: the board (an ephemeral account) and each sample crank (Hydra's). Anyone can stop it creating an account whose address they can work out in advance: they send lamports to it on Solana (about 0.001 SOL), the rollup then shows a system account there, and the Magic program and Hydra refuse to create over it for as long as the lamports stay (rollup-kit's Spike 4). Until round 5 both addresses were known in advance (`["board"]`, and a crank seed of the slot and the listing id), and a LiteSVM test showed both blocked for good. Now, as rollup-kit prescribes:

* `InitBoard` takes a nonce (8 random bytes; zeros refused), makes the board at `["board", nonce]`, and the checkpoint account keeps the nonce (`board_nonce`): the account that sponsors the board, which the same rollup transaction writes. Every instruction that reads the board takes the checkpoint account and derives the board from its nonce.
* `ScheduleSample` takes a nonce; the crank's seed is `"buffer-sample", slot, id` with the nonce in its last 8 bytes, and the series keeps it (`crank_nonce`).
* An address someone funded is refused with `AddressTaken` (0x6B0A) before anything is created, and the keeper (or a script) sends again at a fresh nonce. Once the account exists, funding its address changes nothing.
* After a rollup restart that drops the board, the checkpoint account still names it; `InitBoard` then makes a new one at a fresh nonce (the old one is public). While the board it names exists, `InitBoard` does nothing.

What it costs: 8 bytes of instruction data in each creating call; one more account (the checkpoint, read-only) in `PostPrice`, `PostQuotes`, `PostPoolMark`, `ListSeries`, `Sample` and `Finalize`, and so 33 more bytes in the crank (258, was 225); the bump search over the new seeds when the board and the crank are made.

## Instructions

| Op | Name | Layer | Signer | What it does |
| --- | --- | --- | --- | --- |
| 0, 1, 2, 31 | InitConfig, SetRoles, SetPause, SetAsset | Solana | admin (guardian may add pause bits) | setup and limits. `InitConfig` takes the program's ProgramData account and only its upgrade authority may sign it (rollup-kit's `require_upgrade_authority`): any other signer could init a fresh deploy first and own its config |
| 3 | InitSingletons | Solana | admin | creates and delegates Checkpoint, Pool, SeriesTable; the checkpoint takes 871,296 lamports along for the board and the cranks |
| 4 | OpenAccount | Solana | payer, owner | creates Receipt, User, Ticket; delegates the last two; a relayer can pay |
| 5 | Deposit | Solana | owner | USDC to the vault; raises the receipt. The rollup credits it lazily |
| 6 | InitBoard | rollup | keeper | creates the ephemeral board at a nonce, sponsored by the checkpoint account, which keeps the nonce; does nothing while the board it names exists |
| 7 | ListSeries | rollup | keeper | into a free slot, or one nobody holds that is finalised or past buying |
| 8 | PostPrice | rollup | reporter | rollup-kit's `check_post`: positive, confidence under 1%, newer, at most 0.5% plus 0.1% a second |
| 9 | PostQuotes | rollup | reporter | up to 32 series, each cap at most the series' limit |
| 10 | Buy | rollup | owner | below |
| 11, 12 | RequestExit, CancelExit | rollup | owner | sets or clears the position's minimum |
| 13 | FillExit | rollup | reporter | between the owner's minimum and the program's ceiling, at a fresh price |
| 14 | Sample | rollup | anyone: the keeper on devnet, or the crank | adds the board price to the fixing: from the window, 10 s apart, price at most 10 s old; after expiry only while short, and never once a series never fixed is 24 h past expiry. The crank's form (`SAMPLE_QUIET` after the slot) ends without a change where the plain form refuses for timing, because Hydra parks a crank after 10 failed runs in a row |
| 15 | Finalize | rollup | anyone | at expiry with 108 samples: the average. Still short 24 h later: the series falls back |
| 16 | SettlePosition | rollup | anyone | pays the payoff at the fixing, or the notional if the series fell back |
| 17 | PostPoolMark | rollup | reporter | between the least and the most the pool can owe |
| 18, 19, 20 | LpDeposit, LpRequestRedeem, LpRedeem | rollup | owner | shares at net asset value; redeem after the delay and within a day of it (`REDEEM_WINDOW`; then the request lapses and asking again restarts the delay), from free cash, inside the utilisation limit |
| 21, 22, 23 | BeginCheckpoint, CheckpointUser, FinishCheckpoint | rollup | keeper, anyone, keeper | below |
| 24 | RequestWithdrawal | rollup | owner | debits cash, raises the ticket; a user's first request of a checkpoint period commits it with op 25 as its action, later ones that period flag the account so the next checkpoint commits it |
| 25 | PayWithdrawal | Solana | anyone | pays `min(ticket, checkpoint cap) - paid` to the owner's own token account; idempotent |
| 26 | ScheduleSample | rollup | keeper | a Hydra crank at a nonce the series keeps, one a listing: `Sample(slot, SAMPLE_QUIET)` every 100 slots (5 s of 50 ms slots, half the sample spacing, so a run skipped as too soon is followed within 5 s), 744 runs, enough to reach expiry from a minute before the window on slots twice as fast as 50 ms; the first run 100 slots after it is made (from slot 0 Hydra would run it once a slot to catch up and spend every run before the window). Its authority is the checkpoint account; nothing cancels it. `bufferd` does not send this instruction: see "The fixing on devnet" below |
| 27, 28 | CollectFees, Donate | rollup | admin, owner | fees to the treasury's account; cash to the pool for no shares |
| 29, 30 | ReleaseAccount, CloseAccount | rollup, Solana | owner | commit and undelegate an empty account that no checkpoint still has to write; close it and return the rent of its three accounts to whoever paid it at `OpenAccount` |

## The money

```
payoff, with q = settle / strike, b the buffer, c the cap (integers, ONE = 1e9, rounds down):
  q >= 1 + c     notional * (1 + c)
  1 <= q         notional * q
  1 - b <= q     notional
  otherwise      notional * (q + b)

Buy:    lock = ceil(notional * c);  fee = notional * protocol_fee (paid by the pool)
        user.cash -= notional;  pool.escrow += notional
        pool.cash -= lock + fee;  pool.locked += lock;  pool.fees_owed += fee
        requires: series open and before buy_until, price <= 10 s old, quote <= 30 s old and of this listing,
                  cap >= the user's minimum, notional >= 20 USDC and fits the series,
                  pool.cash >= lock + fee, locked <= util_max * (cash + locked)
Close:  user.cash += payout;  pool.cash += notional + lock - payout;  escrow and locked released
        payout = payoff at the fixing | notional (fallback) | the fill value (early exit)
Exit ceiling: min(payoff at the board price + lock / 2 * min(1, age / 15 days), notional + lock)
        age = now - purchase, from the position's `life` (expiry - purchase time, in its pad bytes)
NAV = cash + locked + escrow - liability, liability = the board's mark held in [min_liability, locked + escrow]
```

Invariants, checked after every step of a seeded random walk (`tests/runtime_property.rs`):

1. `locked`, `escrow` and `min_liability` equal the sums over open positions, and no position is paid more than its notional plus its lock.
2. The pool's free cash is never negative.
3. The vault holds exactly every user's claim plus the pool's cash, locked capital, escrow and fees owed. No claim is negative; nobody is paid more than they asked for.
4. Nothing the reporter or the keeper posts moves money, and what they may move (an exit fill, the share price) stays inside the program's bounds.
5. A series that fell back pays every position its notional exactly.

## Checkpoints and payouts

User and pool state reach Solana only as one instant. `BeginCheckpoint` stops every instruction that moves cash between a user and the pool. `CheckpointUser` writes each changed account's withdrawal limit (`withdrawals debited + cash`) and commits it. `FinishCheckpoint` commits the series table, the pool, and the checkpoint account last. `PayWithdrawal` trusts a user's record only when a checkpoint with an id at least as high has landed, and pays only up to that record's limit plus deposits made since. So:

* Money a user deposited is withdrawable at once. A gain is paid after the next checkpoint.
* The checkpoint account pays for every commit, so it pays for one withdrawal commit (with its action) per user per checkpoint period. A user asking for one atom at a time could otherwise make it pay a commit each time and drain it, then the keeper that tops it up. Later requests in the period are debited at once, flag the account (`USER_TICKET_AHEAD`, with `USER_DIRTY`), and `CheckpointUser` commits the ticket with the record, both in one commit intent (rollup-kit's `commit_two`: one commit fee, not two); once the checkpoint lands, anyone's `PayWithdrawal` pays them.
* A rollup reset returns every account to its last committed state. A ticket's committed copy holds every request Solana can pay, so the account re-debits what was already asked for and nothing is paid twice; a gain the reset undid is never paid, and a request still waiting for its checkpoint is undone with the rest.
* The post-commit action is not atomic with its commit. `PayWithdrawal` reads only committed state and is idempotent, so anyone can send it again.

Not covered: a reset that lands between the `CheckpointUser` commits and the `FinishCheckpoint` commits of one checkpoint restores users ahead of the pool. Solana refuses to pay those records (`CheckpointAhead`), but the rollup would restart from mixed state. Equinox v2 has the same window; closing it needs the rollup to restore from the last complete checkpoint only.

### When the keeper runs one

The rule is in `services/bufferd/src/keeper.rs` (`schedule`, `checkpoint`, `payer_short`). It reads only the checkpoint account's `finished_at`, so a restart of the service changes nothing.

* A routine checkpoint runs `CHECKPOINT_EVERY_S` after the last one finished, if any account changed. The hosted service uses 6 hours. The default is 1 hour.
* When someone waits for a payout the last checkpoint does not cover, one is brought forward, no sooner than `CHECKPOINT_SOONEST_S` after the last. The hosted service uses 2 hours. The default is 5 minutes. Users decide when a payout waits, so this spacing bounds what they can make the fee account spend.
* None is begun unless the checkpoint account holds `(changed accounts + 3) * 1,000,000` lamports plus `PAYER_MIN_LAMPORTS` in the rollup. `BeginCheckpoint` stops every buy, exit and withdrawal until `FinishCheckpoint`, and the finish commits. A checkpoint begun by a payer that cannot pay would stay open and freeze the product. Not begun, `/status` reports `feePayer.paused` with the shortfall, and the pages block new actions and say why.
* One that is already open is brought to its end whatever the payer holds.

`/status` gives `checkpoint.nextRoutineAt` and `checkpoint.nextEarliestAt`. The Positions page shows them beside a withdrawal and beside "Close account", which needs a checkpoint after the account last traded.

### The fixing on devnet

The program can have Hydra sample a fixing (`ScheduleSample`, op 26), and that ran alone through a whole window on a local rollup. `bufferd` does not use it. The crank's 744 runs every 100 slots were sized for slots of 25 to 50 ms and would be spent in about 12 minutes on a rollup with 10 ms slots (`services/bufferd/src/keeper.rs`). The service's sampler loop sends `Sample` itself for every series inside its window, one each `SAMPLE_SPACING` (10 s), and checks 2 seconds later that it landed. On 14 Dec 2026 the four listed series had no crank: their `crank_nonce` is zero.

No fixing has run on devnet. The first window opens on 11 Jan 2027 at 15:30 UTC.

## The site and its Worker

The pages hold no state of their own. Every balance, position and series is read by the browser from Solana and from the rollup (`features/buffer/chain.ts`), once a second for the rollup and every four seconds for Solana, and not at all while the tab is hidden (`features/buffer/use-buffer.ts`). The only thing kept in the browser is the name of the wallet last picked (`lib/standard-wallets.ts`).

The Worker (`worker/`) adds what a browser cannot do alone. Its routes, limits and costs are in `deploy/cloudflare/README.md`.

* **The relayer** (`worker/relayer.ts`, rules in `worker/relay.ts`). A wallet holding no SOL signs a Solana transaction whose fee payer is the relayer. The relayer co-signs it only if it is exactly an `OpenAccount` with a first `Deposit` of at least 20 USDC, a `Deposit`, or a `CloseAccount`, as the client builds them for the wallet that signed. A wallet is known by its signature. There is no login.
* **Limits in D1** (`worker/migrations/0001_init.sql`). One conditional `INSERT` reserves a row before the key signs, so simultaneous requests cannot spend the same allowance. A row is keyed by the SHA-256 of the transaction's message. A send the node refuses at preflight deletes its row. A row that was sent is never deleted and its transaction is never signed again.
* **The faucet** (`worker/faucet.ts`). One transaction, paid and signed by the faucet alone: it creates the wallet's token account if there is none and transfers 1,000 test USDC from its own reserve. It is not the mint's authority.
* **Read-only routes** (`worker/reads.ts`, `deploy/cloudflare/market.ts`). `/api/service` passes on part of bufferd's `/status`. `/api/chart/{SOL,BTC}` serves one point a day of CoinGecko history from a 30-minute cache. `/api/config` names the program, the mint and the addresses.

Closing is two steps for the wallet (`closeAccount` in `features/buffer/use-buffer.ts`): `ReleaseAccount` in the rollup, then a relayed `CloseAccount` on Solana once the account is back. The relayer pays for the second only when the rent returns to it.

## The board and the data rule

What the service posts from CoinGecko data (prices, volatility, drift, the caps on offer, fixing samples, settlement prices, the pool mark) lives in the board. In the rollup the board is an ephemeral account, which cannot be committed, so the board itself never reaches Solana.

Two numbers derived from that data do leave the board. `Buy` copies the board price into the position as its `strike` and the quoted cap as its `cap_bps` (`programs/buffer/src/position.rs`), because they are the position's terms. A position sits inline in its owner's `User` account for as long as it is open: up to 30 days, plus the time until it settles. `CheckpointUser` commits the whole `User` account, so every checkpoint that writes that user puts the strike and cap of each position it then holds on Solana, where they stay until a later checkpoint writes the account without that position or the account is closed. The amounts worked out from them are committed too: the pool's `locked` (each position's notional times its cap) and every payout.

The rollup's ledger keeps more than the board does. Every `PostPrice` is a rollup transaction with the price in its data, and this project does not decide how long the rollup keeps its ledger: on 14 Dec 2026 at 17:00 UTC the rollup's RPC still returned this program's transactions of 13 Dec 12:20 UTC, 28.7 hours old, with their data.

No raw API response is written to a chain or to disk, and the comment on `Board` in `programs/buffer/src/state.rs` ("none of it ever reaches mainnet") is true of the board only. Whether keeping a position's strike and cap for its term fits CoinGecko's terms is not claimed here. A version with real money would need CoinGecko's written agreement for it, or a second source to strike and settle on.

Because the board can vanish (a rollup restart), nothing depends on it surviving: each board entry carries the id of the listing it belongs to and counts as empty for any other; a settled series whose fixing is gone is sampled and finalised again before anyone is paid; a series that was fixed once never falls back.

The reporter is trusted only inside bounds the program checks: a price may move 0.5% plus 0.1% a second (10% at most), a cap may not exceed the series' limit, an exit fill may not exceed the ceiling above or undercut the owner's minimum, and the pool mark must lie between the least and the most the pool can owe.

Why those two bounds and not tighter (measured in `services/bufferd/src/quoter.rs` tests, against Black-76 marks from the pricing crate at 60 to 120% volatility, the caps the quoter would post, prices 30% either side and every age):

* **Exit fills.** A fresh position is worth no more than its payoff at the board price unless volatility has fallen since the purchase, so the time-value allowance starts at nothing and reaches half the lock after 15 days. The ramp stops a buy and an immediate exit at an unchanged price from taking half a lock, but it bounds only the allowance on top of the payoff at the board price, and the reporter posts that price too. Inside the move cap (0.5% plus 0.1% a second, 10% a post) it can raise a price by a position's cap in well under a minute (18 one-second posts for an 11.2% cap, `runtime_exit.rs`) and then fill a colluding buyer's exit at everything held for the position, or hold a raised price through a fixing so every position of the asset settles at its cap. A compromised reporter key can therefore cost the pool up to everything it has locked, at most `util_max_bps` of its capital (80% in `scripts/init.mjs`); only a second price source or operational controls bound that. Honest fills are never capped while volatility is unchanged or higher; after a quarter less volatility they are capped by under 6% of the lock, and after volatility halves at once by under 30% of the lock, only before the ramp ends (the request then stays open, or settles at expiry). Late in a position's life an honest mark sits over a quarter of the lock above the payoff, so half a lock is not slack.
* **The pool mark.** Without a volatility the program can bound a position's value only by its floor (the buffer) and everything held for it; honest marks reach within 1% of both. A tighter check needs the reporter's own volatility, so it would check nothing. The remaining exposure is operational: a reporter key that marks the pool wrong while a colluding provider deposits or redeems. Redemptions wait `redeem_delay_s`, lapse a day after that (`REDEEM_WINDOW`) so the delay cannot be served once and then used as a standing exit, and are paid from free cash only; the guardian's pause stops pool moves.

## bufferd

| Module | Decides | Tested on |
| --- | --- | --- |
| `risk` | which buffers are sold and how much may be open per asset, from the M0 backtest numbers | the table itself |
| `market` | the price reading (cross-checked when an on-chain source is configured), the board's volatility, funding drift | synthetic closes, a hand-written `/derivatives` sample |
| `quoter` | caps for the tiers on offer, exit fills inside the program's own ceiling, the pool mark | the pricing crate |
| `keeper` | listing, the fixing's samples, settlement, when a checkpoint runs and whether the fee account can pay for it, the top-up, payout retries (only ones that can land: none while withdrawals are paused or to a token account that is closed or frozen, which would fail and cost a fee) and the wait between retries | constructed account states, and a keeper pass against a JSON-RPC stand-in |
| `hedger` | the perp position that offsets the book, the rebalance band, the paper venue, what the pool is owed. Runs only with `HEDGER=paper`; off on devnet | constructed books and price paths |
| `chain` | addresses, account reads, instruction encoders | the client fixtures, byte for byte |
| `service` | the loops around all of it, the key files, `/status` | `scripts/local-keeper.mjs` on a local rollup (11 Dec 2026). On devnet since 14 Dec 2026: it posted prices and quotes, listed series 3 and 4, filled an exit and finished a checkpoint. Not yet seen there: a fixing, a settlement, a top-up, a payout retry |

The service loads its two keys from files only their owner can read (`REPORTER_KEYPAIR_FILE`, `KEEPER_KEYPAIR_FILE`, through feed-kit's `Keypair::for_role`). What it sends to Solana is checked by the RPC first, because a failed transaction there still pays its fee. What it sends to the rollup is not: fees there are zero.

What M0 changed (see `06-m0-findings.md` in the design folder and `services/bufferd/src/risk.rs`):

* An unhedged pool lost on every case, so the hedger is a real module, not a log line. It computes the target from the Black-76 deltas of every open position, trades a venue behind a trait when the gap is worth more than 25 dollars and 5% of the target, and keeps a ledger of what the pool is owed, which a live venue would pay through `Donate`. Only the paper venue exists; with it nothing is donated, because paper profit is not money.
* On devnet the hedger is off (`HEDGER=off`) and the pool is unhedged. The M0 table in `services/bufferd/src/risk.rs` puts an unhedged pool's mean result at a loss of 3.01% of notional per SOL position at a 10% buffer and 0.66% per bitcoin position at a 5% buffer. The Earn page says so. The pool holds test tokens only.
* Only buffers on which the hedged pool made money are quoted: SOL at 10% and bitcoin at 5%. Every other tier is posted with a cap of zero, which `Buy` refuses.
* Open notional per asset is limited so that a repeat of the worst backtested day costs about a tenth of the pool: 31% of the pool's value on SOL (worst position -32%), 111% on bitcoin (-9%). A new series takes at most two thirtieths of that.
* A series is listed only if the quoter has a cap of at least 2% for it and the pool has room for it. Only 30 day terms were backtested, so only those are listed.

## Where this differs from the design file

* `Config` is 640 bytes (a treasury key and reserved space), not 512; the board is 6,816 bytes with `fix_sum` as `u64` and a `series_id` per entry.
* The board is at `["board", nonce]`, not `["board"]`, and the crank's seed ends with a nonce (above).
* The pool's liability mark lives on the board, not in the pool: it is derived from market data and must not be committed.
* `SetAsset` is its own opcode (31).
* The fixing needs no legacy `ScheduleTask`: the program's crank is Hydra, through the official crate. On devnet the service samples itself and schedules no crank (above).
* Sign-in is a Wallet Standard browser wallet, and the relayer knows a wallet by its signature. The design's email login with an embedded wallet (Privy) is in the code and off on the hosted site.
* The service's endpoints are `/status` and `/healthz` (feed-kit's router), not `/v1/status`.
* The Pro REST default polls every 10 s and reposts after 4 s. With CG_STREAM=1 the reporter uses a live CoinGecko tick, polls REST every 30 s for comparison and defaults to a 1 s repost interval. A missing or stale tick, a missing configured price, or a deviation over 1% stops posting. The oldest input bounds freshness. Both paths use the same provider. Minute bars and tokenized stocks remain outside this release.
* The hedger is not a shadow log (M0), and tiers and sizes are set from M0 as described above.
