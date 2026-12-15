# Buffer: runbook

The hosted deployment runs on Solana devnet with test tokens that have no value. Nothing here has run on mainnet. Rehearse with disposable wallets on a local ledger before changing anything hosted.

## The hosted deployment

| Part | Where | Named |
| --- | --- | --- |
| The program | Solana devnet | `8ceWva1v3vLf9c6xCVaRfggi8nHaqp277f7ZAnJttcwn`. Admin and upgrade authority `A5sV4PkkVM4gm3rejACvKFgxEMmj8ouGsffSKT5qYVc8` |
| Test USDC | Solana devnet | mint `9NoBAm4WJ5zhJ4BYGXD9L3PuNmJh12Uqzwm2A5UZr129`, 6 decimals |
| The rollup | MagicBlock `devnet-as` | `https://devnet-as.magicblock.app`, validator `MAS1Dt9qreoRMQ14YQuhg8UTZMMzDdKhmkZMECCzk57` |
| `bufferd` | a VM, systemd unit `longtail-bufferd` | status on `127.0.0.1:8801`, published by Caddy as `https://api.ansht.in/buffer/status` and `/healthz` |
| The site | Cloudflare Worker `longtail-buffer` | `https://buffer.ansht.in`, with the D1 database `longtail-buffer` for the limits |

Where each key lives. No key is in the repository, and no document here holds one.

| Key | Address | Lives |
| --- | --- | --- |
| admin | `A5sV4Pkk…qYVc8` | on the operator's machine only. Never on the VM or in the Worker |
| reporter | `7hdFmD2RxqCv2j32rwf4weW6Di75yCn3se5vVNFyGCef` | `/etc/longtail/buffer/reporter.json` on the VM, mode 0600, owner `longtail` |
| keeper | `BsW1UiBLyxKK8TucxHDph7Z25JD29NAUUVtMjNrd8r5D` | `/etc/longtail/buffer/keeper.json` on the VM, mode 0600, owner `longtail` |
| relayer | `D6DGfBYdUYth6efDjZLheE6SSttiMZQ1gHygXwNFEogv` | the Worker secret `RELAYER_KEYPAIR_JSON` |
| faucet | `95xiSd95PiSN8PcHzzh52TpTUDpbtRi1eeCm98zpjW4P` | the Worker secret `FAUCET_KEYPAIR_JSON` |

The Worker's routes, limits and secrets are in [`deploy/cloudflare/README.md`](../deploy/cloudflare/README.md). This file does not repeat them.

## Check that it is healthy

```sh
curl -fsS https://api.ansht.in/buffer/healthz               # 503 once no price post has landed for 30 s
node deploy/cloudflare/verify.mjs https://buffer.ansht.in   # pages, routes, service, relayer; its three POSTs must be refused with 405
node scripts/journey.mjs --fresh --send --out journey.json  # the whole visit with a new key holding 0 SOL
```

`verify.mjs` passed its 87 checks on 14 Dec 2026 at 23:12 UTC, about three minutes after the Worker was deployed at 23:09 UTC (the operator's record). Wait about three minutes after `wrangler deploy` before running it: until the new files have spread, a page or a script can answer 500 once. The journey's two runs of that day are in the README.

The journey spends one of the day's 30 new accounts and one of its 40 faucet grants, which visitors share, so run it at most once a day. Its exit codes:

| Code | Meaning |
| --- | --- |
| 0 | PASS |
| 1 | an assertion failed |
| 2 | bad arguments |
| 3 | BLOCKED: the fee account is unfunded, or the relayer's day is used up. Nothing was spent |
| 4 | PENDING: a checkpoint is awaited. Run it again with the same `--wallet` after the time it prints |

A run with `--wallet <keypair file>` also buys and exits. Its account can be closed only after the next checkpoint, so that run ends PENDING and a second run closes it.

`GET /status` on the VM shows everything the service knows of itself:

| Field | What to look at |
| --- | --- |
| `reporters[].status` | `lastLandedAt` within a few seconds of now. `stopped` says why a reporter is not posting |
| `feePayer` | `rollupLamports`, `paused`, `shortLamports`, `lastTopUp`, and `warning` when the keeper itself needs SOL |
| `checkpoint` | `finishedAt`, `nextEarliestAt`, `nextRoutineAt`, and `waiting` when a payout waits for one |
| `market`, `quotes` | each asset's price and volatility, and the fair cap beside the quoted cap for every open series |
| `coingecko` | the call budget. `refused` rising means the monthly budget is spent |
| `log` | the last hundred lines |
| `hedge` | present only with `HEDGER=paper`. The hosted service runs with `HEDGER=off` |

The site reads the same through `GET /api/service`, which passes on `market`, `quotes`, `feePayer`, `reporters`, `checkpoint`, `edgeBps` and `attribution`, and never the log or the budget.

## Routine

* **Floats.** Read the balances of the relayer, the faucet (SOL and test USDC) and the keeper, and `feePayer.rollupLamports`. Refill with `scripts/devnet-setup.mjs --step fund` and `--step reserve` (below). `docs/cost.md` has what a day can cost and how long the balances of 14 Dec last.
* **Limits** reset at 00:00 UTC. `GET https://buffer.ansht.in/api/relay` answers what is left of the day.
* **Listings.** The keeper lists one 30-day series per asset five minutes after 16:00 UTC. A series the model cannot quote at 2% or more is not listed, and the pages then say that no series is open.
* **The first fixing** opens on 11 Jan 2027 at 15:30 UTC for series 1 and 2. No fixing has run on devnet before it. Watch `/status` and the Status page's "Fixing" column. 108 samples make a fixing. A series still short at 16:00 UTC is sampled until it has them, for up to a day.

## Check the browser and on-chain receipts

After the README setup, install Chrome and keep ports 18988, 18998, 18999, 19000, 19090 and 19100 to 19200 free. Run these commands one at a time.

```sh
bash scripts/signed/run.sh
bash scripts/signed/run.sh settle   # also requires Surfpool 1.7
bash scripts/signed/run.sh rollup   # MagicBlock local stack, ports 8899, 7799 and 18987
```

All three commands create temporary wallets and a test mint, compile the real program and start a disposable production build of Next.js. The page gets a Wallet Standard wallet with one account. Its key is not in the page: every signature is asked of the script, which signs with a fresh Ed25519 key. The relayer runs with no login and knows the wallet by its signature. It checks that signature, co-signs the deposit and submits the transaction. `SIGN_IN=privy` runs the email login instead, against stand-ins for Privy's hooks and issuer. The build substitutions are confined to a temporary copy under `target/`. The tests use fixed prices posted by the script, and a stand-in for the service's report of itself. No `bufferd` runs in them.

The first command runs Agave with the browser clock ten minutes fast. It waits for funding in a finalized slot after genesis because Agave 4.2.1 can report a healthy validator before it accepts any transfers. It connects the wallet, deposits 250 test USDC from Positions and the remaining 50 from Buy. The test withholds the balance refresh after the second confirmation and verifies that the funding prompt stays hidden until the receipt arrives. It also checks protection against a deposit that would mint no shares, LP redemption, a SOL purchase and its entry in the account's history, early exit cancellation and fulfillment, checkpointing, a withdrawal with a missing destination, restoration and a second payout attempt. Every successful browser action must have its own confirmed transaction. The wallet, vault, withdrawal ticket and payment receipt must agree to the atom. A reload must reconnect the remembered wallet without a prompt.

The second command runs the same journey on an offline Surfpool ledger. It advances the validator clock until the first LP request expires, checks the program's refusal and signs a replacement request in Chrome. It then advances through fixing and expiry, checks that the exit button disappears, submits 108 signed samples for SOL, withholds BTC samples and confirms the BTC principal refund after 24 more hours. It uses the same program limits as Agave.

The third command uses the same locked validator launcher as the local rollup script below. Chrome submits the deposits through the relayer on local Solana and the pool and position changes on MagicBlock. The script waits for the checkpoint on Solana. It closes the test token account during withdrawal approval to force a failed payout action, looks for the failed program invocation in the receipt's history and then restores the account. The same payment is retried from two different wallets. The balance must increase exactly once.

For real market input and automated posting, run the separate `local-keeper.mjs` check below. A real wallet extension and a real Privy login have not been tried.

`pnpm test:quotes` is the companion that needs no ledger. It builds the app with the public addresses of the ABI fixture, serves it on loopback port 3926 and has Playwright answer every RPC request and the service's report. At 1,440 and 375 px it checks the devnet notice, the caps and the payoff, stale and missing data, an RPC outage and the recovery from it, the "paused" and "not responding" banners, the wallet dialog when no wallet is installed, and the Positions page of a connected stand-in wallet. It also fails if a page asks for Privy's code when the build names no Privy app.

## Rehearse on a local rollup first

`scripts/local-e2e.mjs` runs the whole path against a local Solana validator and a local MagicBlock rollup (MagicBlock's own validators, from `@magicblock-labs/ephemeral-validator` 2.0.3), from fresh wallets to USDC back on the mainnet layer. What it checks and measures is in the README and `docs/cost.md`.

```sh
# throwaway keys; target/ is gitignored
solana-keygen new --no-bip39-passphrase -o target/e2e/buffer-keypair.json
solana-keygen new --no-bip39-passphrase -o target/e2e/authority.json   # the upgrade authority InitConfig requires
ID=$(solana-keygen pubkey target/e2e/buffer-keypair.json)
AUTH=target/e2e/authority.json
BUFFER_PROGRAM_ID=$ID cargo build-sbf --manifest-path programs/buffer/Cargo.toml --features bpf-entrypoint --sbf-out-dir target/e2e
../rollup-kit/scripts/local-rollup.sh "$ID=target/e2e/buffer.so@$AUTH" -- node scripts/local-e2e.mjs --program "$ID" --authority "$AUTH" --send
# Hydra's crank runner beside the rollup, and the crank must sample on its own:
LOCAL_ROLLUP_CRANKER=1 ../rollup-kit/scripts/local-rollup.sh "$ID=target/e2e/buffer.so@$AUTH" -- node scripts/local-e2e.mjs --program "$ID" --authority "$AUTH" --send --crank
# a position through the whole 30 minute fixing, about 33 minutes (add LOCAL_ROLLUP_CRANKER=1 and --crank to have Hydra take every sample):
LOCAL_ROLLUP_MINUTES=35 ../rollup-kit/scripts/local-rollup.sh "$ID=target/e2e/buffer.so@$AUTH" -- node scripts/local-e2e.mjs --program "$ID" --authority "$AUTH" --send --fixing
```

bufferd itself (its keeper, reporter and quoter) on the same stack, the script only setting up and watching; bufferd reads CoinGecko, so give the launcher the key's environment:

```sh
cargo build -p bufferd
(set -a; . <file with COINGECKO_PLAN and COINGECKO_API_KEY>; set +a
 LOCAL_ROLLUP_MINUTES=10 ../rollup-kit/scripts/local-rollup.sh "$ID=target/e2e/buffer.so@$AUTH" -- \
   node scripts/local-keeper.mjs --program "$ID" --authority "$AUTH" --bufferd "${CARGO_TARGET_DIR:-target}/debug/bufferd" --send)
```

Load the program with `@<authority>`: a program loaded as `<id>=<so>` has upgrades disabled, and `InitConfig` refuses everyone. Build into `target/e2e`, not `target/deploy`: the LiteSVM tests load `target/deploy/buffer.so` with the placeholder id.

Disk: the rollup writes 8.1 GB before it starts and the local Solana validator's ledger then grows about 0.1 to 0.17 GB a minute. `local-rollup.sh` asks for 8.1 GB plus 0.17 GB for each of `LOCAL_ROLLUP_MINUTES` (default 2) plus a 300 MB floor, so a run over two minutes must say how long it is: the fixing run needs about 14.4 GB free. A watchdog stops a run whose free space falls under the floor (the launcher exits 74, which is a full disk, not a failed check); without it the rollup died with `No space left on device` part way through (10 Dec 2026). One run at a time on a machine: a second caller waits for the first.

## Start

Before polling CoinGecko, `bufferd run` reads the program's config on `L1_RPC_URL` and checks `getIdentity` on `ER_RPC_URL`. Both must name the same nonzero `MAGICBLOCK_VALIDATOR`. Use separate endpoints. A zero validator creates a persistent price board, so use only synthetic values in single-ledger tests. A local MagicBlock rollup has its own validator and can run this check. The backtest does not post to either ledger.

1. Deploy and initialise: `node scripts/deploy.mjs --program <id>` prints the commands: build with the id into `target/release-<id>`, run the LiteSVM suite against that binary built with the same id, deploy it. `node scripts/init.mjs --send ...` runs the setup, the board at a fresh nonce last. Deploy with the admin as the upgrade authority: `InitConfig` refuses every other signer (`Unauthorized`), so nobody can init the fresh deploy first. Freeze upgrades only after it.
2. Fund the keeper with SOL on Solana: it pays for payout retries and for the fee account's top-ups. On devnet a rollup transaction cost its sender no fee. The treasury wallet needs an account (`OpenAccount`) before `CollectFees`.
3. Fill the environment from `.env.example` (choose `QUOTE_EDGE_BPS` from `docs/backtest.md`). The keys are two `solana-keygen` files only their owner can read, named by `REPORTER_KEYPAIR_FILE` and `KEEPER_KEYPAIR_FILE`. A key file that group or others can read is refused. Then run `bufferd run`. It creates the board if there is none, and lists nothing until it has a volatility estimate (the first `market_chart` call) and the pool has capital.
4. `GET /status` is described above. `GET /healthz` answers 503 once no price post has landed for 30 seconds (or twice `POST_WHEN_AGE_S`, if that is longer). The default address is `127.0.0.1:8787`. `HTTP_BIND` changes it.

The loops, from `services/bufferd/src/service.rs`:

| Loop | Every | Sends |
| --- | --- | --- |
| market | `PRICE_POLL_S` for the price, 1 h for the history | nothing |
| reporter | 4 s (`POST_WHEN_AGE_S`) while the source is under `SOURCE_MAX_AGE_S` (120 s) old | `PostPrice` per asset, in the rollup |
| quoter | 5 s | `PostQuotes`, `FillExit`, and `PostPoolMark` every sixth pass, in the rollup |
| keeper | 10 s | the fee account's top-up, listings, `Finalize`, settlement, checkpoints, `PayWithdrawal` retries |
| sampler | 5 s at most while a series is in its fixing window, 30 s otherwise | `Sample` for every series in its window, in the rollup |
| hedger | 60 s, only with `HEDGER=paper` | orders to a paper venue |

What the keeper sends to Solana costs it a fee even when the transaction fails. So its Solana sender has the RPC check each transaction first and refuses one that would fail. Each retry of a payout or a top-up waits longer than the last: 15 s, then 30 s, doubling to 15 minutes.

## Streaming and rehearsal

Set `COINGECKO_PLAN=pro` and `CG_STREAM=1` in the service environment. Leave `PRICE_POLL_S` and `POST_WHEN_AGE_S` blank for 30 s and 1 s respectively. Check `streaming`, `streamAsOf` and the reporter state on `/status`. A tick older than 30 s stops posting even when REST still answers. The stream reconnects with a delay of 1 to 60 s. Test the connection with `cargo test -p bufferd streamed_usd_quotes -- --ignored`. The live check uses CoinGecko credits and sends no transactions. The hosted service does not stream.

Run `node scripts/devnet-e2e.mjs` offline first. For a funded rehearsal, use a dedicated devnet program with the daemon stopped. Follow the command at the top of that script with fresh keypairs and a test mint. Allow 32 minutes for the synthetic fixing. The default deposits 600 test USDC, leaves 200 in LP shares and checks the rest against the receipt and vault after payout retries. This run injects synthetic prices and must never touch the hosted deployment or any shared venue.

### Live devnet prices

`scripts/devnet-live.mjs` is the rehearsal of 13 Dec 2026. It needs a devnet program, a running `bufferd` and the default zero withdrawal fee. Set `BUFFER_PROGRAM_ID`, `BUFFER_MINT`, `L1_RPC_URL`, `ER_RPC_URL` and `VALIDATOR` to the initialized deployment. Use a fresh test wallet with 0.055 devnet SOL and 12,100 units of its six-decimal test mint. The script supplies 12,000 to the pool and leaves those shares invested. It waits for a live 10% SOL quote, buys 50, requests an early exit with a 95% minimum, and withdraws the cash balance. If interrupted, inspect the wallet's account and ticket before retrying. The script refuses a previously opened account.

```sh
node scripts/devnet-live.mjs
node scripts/devnet-live.mjs --send --user /path/to/test-wallet.json
```

Do not run it with `--send` against the hosted deployment: its pool is funded already. `scripts/journey.mjs` is the check for that one. A payout that waits for a checkpoint can take up to 2 hours there, and a routine checkpoint up to 6.

## Devnet setup: floats, the faucet's reserve, the redeem delay

`scripts/devnet-setup.mjs` does the three pieces of setup that come after `init.mjs` on devnet. It refuses any cluster whose genesis hash is not devnet's. Each step reads the chain first and sends only what is missing, so running it again is safe. Without `--send` it signs nothing and reads no key file; with `--program` and `--mint` (or `BUFFER_PROGRAM_ID` and `BUFFER_MINT`) the dry run reads the public state and prints exactly what `--send` would send, and without them it reads nothing and prints each instruction at its upper bound. With `--send` it prints every signature.

```sh
# dry run against the deployment: balances, the token account and the config are read, nothing is sent
node scripts/devnet-setup.mjs --program <id> --mint <test USDC mint> \
  --step fund --to <relayer>:0.85 --to <faucet>:0.1 --to <keeper>:0.265 \
  --step reserve --faucet <faucet> --amount 120000 \
  --step roles --redeem-delay-s 120
# the same with --send --keypair <admin.json> to act
```

| Step | Sends | Signer |
| --- | --- | --- |
| `--step fund --to <address>:<target SOL>` (repeatable) | one transfer per address that is under its target, for the difference only; an address at its target gets nothing | any funded key |
| `--step reserve --faucet <address> [--amount 100000]` | the faucet's token account if it is missing, then `MintTo` for what the account lacks up to the target (whole test USDC) | the mint authority; the faucet never holds it |
| `--step roles --redeem-delay-s <n>` | one `SetRoles` with the new redeem delay; the guardian, both reporters, the keeper, the treasury and the four other settings go back exactly as the config holds them. Prints the config before and after; sends nothing when the delay is already `n` | the admin |

There is no pool step. Refill the keeper, the relayer and the faucet with `--step fund` when `/status` shows `feePayer.warning` or one of them runs low.

The deployment's config on 14 Dec 2026: protocol fee 10 bps, exit spread 50 bps, at most 80% of the pool set aside, withdrawal fee 0, redeem delay 120 s. Assets 0 (SOL, cap limit 30%) and 1 (bitcoin, cap limit 20%) are enabled.

## Install on the VM

The VM is x86_64, Ubuntu 24.04 (glibc 2.39) and also hosts unrelated production sites: these steps add one binary, one env file, two key files, one systemd unit and one Caddy route, and change nothing else. Nothing is compiled there. The CI job `bufferd-release` builds the binary on `ubuntu-24.04` and uploads the artifact `bufferd-linux-x86_64`: `bufferd`, `bufferd.sha256` and the four files of `deploy/vm` (`install.sh`, `longtail-bufferd.service`, `buffer.env.example`, `Caddyfile.buffer`).

On the operator machine:

```sh
gh run download <run-id> -R <owner>/buffer -n bufferd-linux-x86_64 -D bufferd-linux-x86_64
(cd bufferd-linux-x86_64 && sha256sum -c bufferd.sha256)
scp -r bufferd-linux-x86_64 <vm>:
```

On the VM, as root. The `longtail` user and group must exist (`id longtail`); the script does not create them.

```sh
bash bufferd-linux-x86_64/install.sh bufferd-linux-x86_64
```

`install.sh` checks the binary against `bufferd.sha256` and installs nothing when they differ. Then it installs the binary as `/opt/longtail/buffer/bufferd-<first 8 hex digits of its SHA-256>`, points the symlink `/opt/longtail/buffer/bufferd` at it, creates `/etc/longtail/buffer` (0750 root:longtail) if it is missing, installs `/etc/systemd/system/longtail-bufferd.service` and runs `systemctl daemon-reload`. It does not start or restart the service, read or write the env file or a key file, or touch Caddy. It prints what is left, which is:

```sh
# first install only
install -o root -g longtail -m 0640 bufferd-linux-x86_64/buffer.env.example /etc/longtail/buffer.env
install -o longtail -g longtail -m 0600 <reporter key file> /etc/longtail/buffer/reporter.json
install -o longtail -g longtail -m 0600 <keeper key file> /etc/longtail/buffer/keeper.json
systemctl enable --now longtail-bufferd
# an upgrade instead: systemctl restart longtail-bufferd
```

* `/etc/longtail/buffer.env`: fill in `COINGECKO_API_KEY` before the unit starts (and `L1_RPC_URL`, if a private RPC is used); every other line of `buffer.env.example` has a working devnet value. The file holds the paths of the key files (`REPORTER_KEYPAIR_FILE`, `KEEPER_KEYPAIR_FILE`), never a key.
* The key files must be mode 0600 and owned by `longtail`: a key file that group or others can read is refused. The unit mounts `/etc/longtail/buffer` read-only for the service.
* Nothing else may listen on 8801 (`ss -ltn | grep 8801` prints nothing before the first start). `HTTP_BIND=127.0.0.1:8801` keeps the status API on loopback.
* The unit runs `bufferd run` as `longtail` with `ProtectSystem=strict`, `ProtectHome=true`, `PrivateTmp=true`, `NoNewPrivileges=true`, `MemoryMax=512M` and `CPUQuota=50%` (half a core), and restarts it after 5 s. The service writes no file; its log is `journalctl -u longtail-bufferd`. There is no watchdog timer.
* Check: `systemctl status longtail-bufferd`, then `curl -fsS http://127.0.0.1:8801/status`. `/healthz` answers 503 once no price post has landed for 30 seconds.
* Caddy (first install only): paste `Caddyfile.buffer` (`handle_path /buffer/* { reverse_proxy 127.0.0.1:8801 }`) inside the existing `api.ansht.in` site block and change nothing else in the Caddyfile. Then `caddy validate --config /etc/caddy/Caddyfile && systemctl reload caddy` and `curl -fsS https://api.ansht.in/buffer/healthz`.
* Upgrade: run `install.sh` on the new artifact, then `systemctl restart longtail-bufferd`. Older binaries stay in `/opt/longtail/buffer`; to roll back, `ln -sfn bufferd-<older sha8> /opt/longtail/buffer/bufferd && systemctl restart longtail-bufferd`. Remove: `systemctl disable --now longtail-bufferd`, take the route out of the Caddyfile and reload Caddy.

The hosted values that differ from the code's defaults, all in `deploy/vm/buffer.env.example`:

| Setting | Hosted | Default |
| --- | --- | --- |
| `PRICE_POLL_S` | 30 | 10 on a Pro key |
| `CG_MONTHLY_BUDGET` | 110,000 | the plan's allowance |
| `CHECKPOINT_EVERY_S` | 21,600 (6 hours) | 3,600 |
| `CHECKPOINT_SOONEST_S` | 7,200 (2 hours) | 300 |
| `PAYER_MIN_LAMPORTS` | 20,000,000 | 50,000,000 |
| `PAYER_TOPUP_LAMPORTS` | 50,000,000 | 250,000,000 |
| `KEEPER_RESERVE_LAMPORTS` | 10,000,000 | 100,000,000 |
| `HEDGER` | `off` | `paper` |
| `HTTP_BIND` | `127.0.0.1:8801` | `127.0.0.1:8787` |

## Deploy the site

Build, secrets, the D1 database, publishing and `verify.mjs` are in [`deploy/cloudflare/README.md`](../deploy/cloudflare/README.md).

## Stop everything

The guardian can only add pause bits; the admin can clear them (`SetPause`).

| Bit | Stops | Does not stop |
| --- | --- | --- |
| 1 deposits | `Deposit` | everything else |
| 2 trading | `Buy`, pool deposits and redemptions | exits, the fixing, settlement, withdrawals |
| 4 withdrawals | `RequestWithdrawal`, `PayWithdrawal` | settlement |

Stopping `bufferd` (`systemctl stop longtail-bufferd`) stops price posts. Within ten seconds nothing can be bought or filled; open positions are untouched. After 30 seconds the pages say the price service is not responding.

To stop the relayer and the faucet, remove the Worker secrets `RELAYER_KEYPAIR_JSON` and `FAUCET_KEYPAIR_JSON`. Both routes then answer 503 with a sentence and every other route works.

## When something is wrong

**The pages say "Paused: the service's fee account is unfunded" (`feePayer.paused` is true).** The checkpoint account's rollup balance is under `(changed accounts + 3) * 1,000,000` lamports plus `PAYER_MIN_LAMPORTS`, so the keeper begins no checkpoint. `shortLamports` is the gap. The pages block buying, exits and withdrawals while it lasts. The keeper tops the account up by itself on its next pass when it can. When `feePayer.warning` says the keeper is short, fund the keeper on Solana (`devnet-setup.mjs --step fund --to <keeper>:<SOL>`); the top-up follows within a pass or two and the pause ends. It sends no second top-up while the rollup balance does not show the last one yet, for up to 90 s (feed-kit's `IN_FLIGHT`). To top up by hand, send the kit's `topUp(payer, checkpoint, lamports)` on Solana (`scripts/local-e2e.mjs` shows it).

Why a pause and not a try: `BeginCheckpoint` stops every buy, exit and withdrawal until `FinishCheckpoint`, and the finish commits. A checkpoint begun by an account that cannot pay for its commits would stay open and freeze the product. A payer down to its rent cannot commit at all (`InsufficientFundsForRent`, seen with rollup-kit's counter on a local rollup).

**No price posts (`reporters[].status.stopped` is set, or `/healthz` answers 503).** The reporter stops by itself when CoinGecko is unreachable, the reading is older than `SOURCE_MAX_AGE_S`, or two configured sources disagree by more than 1%. Nothing to do on chain. If the monthly budget is spent (`coingecko.refused` rising), raise `PRICE_POLL_S` or `CG_MONTHLY_BUDGET`. If the unit is down, `journalctl -u longtail-bufferd` says why: a missing setting, a key file that others can read, or a validator that does not match the config.

**A series is in its fixing window and samples are not coming.** The keeper's sampler loop sends `Sample` itself for every series in its window, one every 10 seconds (`SAMPLE_SPACING`), and looks again 2 seconds after each to see that it landed. It needs a fresh board price: when the reporter is stopped, nothing can be sampled. `bufferd` never schedules the on-chain sample crank, whose run count was sized for slots of 25 to 50 ms. Anyone can send `Sample`. If the price feed is down through the whole window and for a day after, `Finalize` moves the series to fallback and every position gets its notional back. Bringing the feed back within that day lets sampling complete late. None of this has run on devnet yet.

**The rollup restarted and the board is gone.** The keeper makes another on its next pass, at a fresh nonce (the checkpoint account still names the old board, whose nonce is public now), and bufferd's reporters move to it within 5 seconds (`reporters: posting into the board ...` in the log). Caps and the mark come back with the next quoter pass. A series the table shows as settled is sampled and finalised again before any of its positions can settle. Nothing is paid from a fixing that is not there. Seen on a local rollup only.

**`InitBoard` refused with `AddressTaken` (0x6B0A).** Someone sent lamports on Solana to the address of the nonce just tried. Nothing was created; the keeper's next pass tries a fresh nonce (scripts use rollup-kit's `withFreshNonce`). Once the board exists, funding its address changes nothing.

**The rollup was reset to the last checkpoint.** Accounts are back at their committed state; receipts are current, and tickets hold every request Solana could pay (a request still waiting for its checkpoint is undone). Each account re-debits withdrawals it had already asked for the next time it is touched. Run a checkpoint (the keeper will, since accounts are flagged as they are touched). A user whose gain was undone by the reset and who had already asked to withdraw it is paid only what the checkpoint vouches for; their account may show negative cash until later gains or deposits cover it.

**A checkpoint is stuck open (`CheckpointInProgress` on every buy).** The keeper finishes an open checkpoint on its next pass, whatever the fee account holds. `FinishCheckpoint` is refused until every flagged account has been written with `CheckpointUser`, which anyone can send. If the keeper does not know an account (it lists accounts from the receipts on Solana), find it there and send `CheckpointUser` for it.

**A withdrawal was requested and nothing arrived.** A wallet's first request of a checkpoint period is paid by the commit's action within seconds. A gain, or a second request in the period, waits for the next checkpoint: `checkpoint.nextEarliestAt` on `/status` is the soonest it can run, and the Positions page shows the same. If the action was dropped, anyone can send `PayWithdrawal` for the owner, and the keeper retries it with a growing wait (15 s, then doubling to 15 minutes). If it fails with `CheckpointAhead`, a checkpoint is half committed; wait for it to finish. The keeper sends nothing while withdrawals are paused, or to an owner whose USDC token account is closed or frozen (`PayWithdrawal` pays only there, so it would fail). The payout goes on the pass after the owner opens the account again. The keeper does not open it for them: the owner could close it and take the rent.

**"Close account" stays disabled with "Waiting for the next checkpoint".** `ReleaseAccount` refuses an account the next checkpoint still has to write, and a buy and its exit flag it. It closes after the next routine checkpoint, at most `CHECKPOINT_EVERY_S` after the last one.

**The relayer answers 429.** A daily limit is reached, or the wallet already has an account. The sentence says which. Limits reset at 00:00 UTC. An account that was closed frees its wallet's place once the Worker has read Solana and found the receipt gone.

**The relayer or the faucet answers 503.** The D1 database, a key or the RPC is missing, or the faucet's reserve is under one grant ("The faucet is empty."). Refill the reserve with `devnet-setup.mjs --step reserve`.

**The pool cannot back new positions (`PoolUtilisation`, `PoolCash`).** Working as intended: locked capital is at the limit. More pool capital or expiring series free it.

## Keys

| Key | Can | Cannot |
| --- | --- | --- |
| admin | set roles, fees, limits and pause bits; collect fees; upgrade the program | touch a user's cash or the vault |
| guardian | add pause bits | clear them |
| reporter | post prices, caps, the pool mark; fill exits | move a price faster than the cap, quote above a series' limit, fill outside the owner's minimum and the program's ceiling |
| keeper | list series, create the board and sample cranks, run checkpoints, top up the fee account from its own SOL | list over a series people hold; finish a checkpoint with accounts unwritten |
| relayer (Worker) | pay the fee and rent of a wallet's own open with a first deposit of at least 20 USDC, a deposit, and a close that returns the rent to the relayer | sign anything else; sign the same transaction twice |
| faucet (Worker) | transfer 1,000 test USDC from its own reserve, and pay for the recipient's token account | mint: it is not the mint's authority. It sends no SOL to anyone |

A stolen reporter key is the worst case. It cannot take the pool in one transaction, but inside the program's bounds it can walk a price over many posts, fill a colluding buyer's exit above its payoff (by nothing at purchase, growing to half the position's lock after 15 days), and mark the pool's share price high or low for a colluding provider. Repeated, that drains the pool. If the reporter key is in doubt: the guardian pauses trading at once (that stops new positions and pool moves, so the loop has nothing new to work with; fills of exits already requested still go through), then the admin replaces the key with `SetRoles`.

A stolen relayer or faucet key costs what that key holds: SOL for the relayer, SOL and its reserve of test USDC for the faucet. Neither can move a user's funds or the vault.
