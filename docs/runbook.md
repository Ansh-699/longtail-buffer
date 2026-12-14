# Buffer: runbook

Use disposable wallets and test assets. The public site uses practice balances. Run the signed flow on a separate local ledger.

## Check the browser and on-chain receipts

After the README setup, install Chrome and keep ports 18988, 18998, 18999, 19000, 19090 and 19100–19200 free. Run these commands one at a time.

```sh
bash scripts/signed/run.sh
bash scripts/signed/run.sh settle   # also requires Surfpool 1.7
bash scripts/signed/run.sh rollup   # MagicBlock local stack, ports 8899, 7799 and 18987
```

All three commands create temporary wallets and a test mint, compile the real program and start a disposable production build of Next.js. Chrome uses a local ES256 issuer in place of Privy and signs with a fresh Ed25519 key through Playwright. A second adapter exposes that same address as an external wallet and fails the run if selected. The relay verifies the token and the signature, co-signs the deposit and submits the transaction. The build substitutions are confined to a temporary copy under `target/`. The tests use deterministic prices and never load service credentials into the server.

The first command runs Agave with the browser clock ten minutes fast. It waits for funding in a finalized slot after genesis because Agave 4.2.1 can report a healthy validator before it accepts any transfers. It deposits $250 of test USDC from Positions and the remaining $50 from Buy. The test withholds the balance refresh after the second confirmation and verifies that the funding prompt stays hidden until the receipt arrives. It also checks protection against a deposit that would mint no shares, LP redemption, a SOL purchase, early exit cancellation and fulfillment, checkpointing, a withdrawal with a missing destination, restoration and a second payout attempt. Every successful browser action must have its own confirmed transaction. The wallet, vault, withdrawal ticket and payment receipt must agree to the atom.

The second command runs the same journey on an offline Surfpool ledger. It advances the validator clock until the first LP request expires, checks the program's refusal and signs a replacement request in Chrome. It then advances through fixing and expiry, checks that the exit button disappears, submits 108 signed samples for SOL, withholds BTC samples and confirms the BTC principal refund after 24 more hours. It uses the same program limits as Agave.

The third command uses the same locked validator launcher as the local rollup script below. Chrome submits the deposits through the relayer on local Solana and the pool and position changes on MagicBlock. The script waits for the checkpoint on Solana. It closes the test token account during withdrawal approval to force a failed payout action, looks for the failed program invocation in the receipt’s history and then restores the account. The same payment is retried from two different wallets. The balance must increase exactly once.

For real market input and automated posting, run the separate `local-keeper.mjs` check below. Live Privy login and signing still require a configured app and embedded wallet.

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
2. Fund the keeper and the reporter with a little SOL on both layers. The treasury wallet needs an account (`OpenAccount`) before `CollectFees`.
3. Fill the environment from `.env.example` (choose `QUOTE_EDGE_BPS` from `docs/backtest.md`) and run `bufferd run`. It creates the board if there is none, and lists nothing until it has a volatility estimate (the first `market_chart` call) and the pool has capital.
4. `GET /status` shows the CoinGecko budget, each asset's price and volatility, the edge in use (`edgeBps`, from `QUOTE_EDGE_BPS`), the fair cap beside the quoted cap for every open series and tier (`quotes`), the fee payer's rollup balance (`feePayer`), each reporter's state, the hedge book and the last hundred log lines. `GET /healthz` answers 503 once no price post has landed for 30 seconds (or twice `POST_WHEN_AGE_S`, if that is longer).

## Streaming and rehearsal

Set `COINGECKO_PLAN=pro` and `CG_STREAM=1` in the service environment. Leave `PRICE_POLL_S` and `POST_WHEN_AGE_S` blank for 30 s and 1 s respectively. Check `streaming`, `streamAsOf` and the reporter state on `/status`. A tick older than 30 s stops posting even when REST still answers. The stream reconnects with a delay of 1 to 60 s. Test the connection with `cargo test -p bufferd streamed_usd_quotes -- --ignored`. The live check uses CoinGecko credits and sends no transactions.

Run `node scripts/devnet-e2e.mjs` offline first. For a funded rehearsal, use a dedicated devnet program with the daemon stopped. Follow the command at the top of that script with fresh keypairs and a test mint. Allow 32 minutes for the synthetic fixing. The default deposits 600 test USDC, leaves 200 in LP shares and checks the rest against the receipt and vault after payout retries. This run injects synthetic prices and must never touch a shared venue.

### Live devnet prices

Use a dedicated devnet program, a running `bufferd` and the default zero withdrawal fee. Set `BUFFER_PROGRAM_ID`, `BUFFER_MINT`, `L1_RPC_URL`, `ER_RPC_URL` and `VALIDATOR` to the initialized deployment. Use a fresh test wallet with 0.055 devnet SOL and 12,100 units of its six-decimal test mint. The script supplies 12,000 to the pool and leaves those shares invested. It waits for a live 10% SOL quote, buys 50, requests an early exit with a 95% minimum, and withdraws the cash balance. Allow seven minutes for a checkpoint. If interrupted, inspect the wallet's account and ticket before retrying. The script refuses a previously opened account.

```sh
node scripts/devnet-live.mjs
node scripts/devnet-live.mjs --send --user /path/to/test-wallet.json
```

## Devnet setup: floats, the faucet's reserve, the redeem delay

`scripts/devnet-setup.mjs` does the three pieces of setup that come after `init.mjs` on devnet. It refuses any cluster whose genesis hash is not devnet's. Each step reads the chain first and sends only what is missing, so running it again is safe. Without `--send` it signs nothing and reads no key file; with `--program` and `--mint` (or `BUFFER_PROGRAM_ID` and `BUFFER_MINT`) the dry run reads the public state and prints exactly what `--send` would send, and without them it reads nothing and prints each instruction at its upper bound. With `--send` it prints every signature.

```sh
# dry run against the deployment: balances, the token account and the config are read, nothing is sent
node scripts/devnet-setup.mjs --program <id> --mint <test USDC mint> \
  --step fund --to <relayer>:0.3 --to <faucet>:0.1 --to <keeper>:0.265 \
  --step reserve --faucet <faucet> --amount 100000 \
  --step roles --redeem-delay-s 120
# the same with --send --keypair <admin.json> to act
```

| Step | Sends | Signer |
| --- | --- | --- |
| `--step fund --to <address>:<target SOL>` (repeatable) | one transfer per address that is under its target, for the difference only; an address at its target gets nothing | any funded key |
| `--step reserve --faucet <address> [--amount 100000]` | the faucet's token account if it is missing, then `MintTo` for what the account lacks up to the target (whole test USDC) | the mint authority; the faucet never holds it |
| `--step roles --redeem-delay-s <n>` | one `SetRoles` with the new redeem delay; the guardian, both reporters, the keeper, the treasury and the four other settings go back exactly as the config holds them. Prints the config before and after; sends nothing when the delay is already `n` | the admin |

There is no pool step. Refill the keeper, the relayer and the faucet with `--step fund` when `/status` shows `feePayer.warning` or one of them runs low.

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

**A series is in its fixing window and samples are not coming.** Hydra parks a crank for good after 10 failed runs in a row (its log says `parking crank`); the crank sends `Sample` in the quiet form so that a run that is not due cannot fail, but a crank created by older code, or one whose instruction fails for another reason, stops for good. A listing gets one crank: the series keeps its nonce, and `ScheduleSample` refuses a second (`AlreadyInitialized`), so a crank lost with a rollup restart is not made again. The keeper samples itself when there has been no sample for 20 seconds, but it needs a fresh price. If the price feed is down through the whole window and for a day after, `Finalize` moves the series to fallback and every position gets its notional back. Bringing the feed back within that day lets sampling complete late.

**The rollup restarted and the board is gone.** The keeper makes another on its next pass, at a fresh nonce (the checkpoint account still names the old board, whose nonce is public now), and bufferd's reporters move to it within 5 seconds (`reporters: posting into the board ...` in the log). Caps and the mark come back with the next quoter pass. A series the table shows as settled is sampled and finalised again before any of its positions can settle. Nothing is paid from a fixing that is not there.

**`InitBoard` or `ScheduleSample` refused with `AddressTaken` (0x6B0A).** Someone sent lamports on Solana to the address of the nonce just tried. Nothing was created; the keeper's next pass tries a fresh nonce (scripts use rollup-kit's `withFreshNonce`). Once the board or a crank exists, funding its address changes nothing.

**The rollup was reset to the last checkpoint.** Accounts are back at their committed state; receipts are current, and tickets hold every request Solana could pay (a request still waiting for its checkpoint is undone). Each account re-debits withdrawals it had already asked for the next time it is touched. Run a checkpoint (the keeper will, since accounts are flagged as they are touched). A user whose gain was undone by the reset and who had already asked to withdraw it is paid only what the checkpoint vouches for; their account may show negative cash until later gains or deposits cover it.

**A checkpoint is stuck open (`CheckpointInProgress` on every buy).** The keeper finishes an open checkpoint on its next pass. `FinishCheckpoint` is refused until every flagged account has been written with `CheckpointUser`, which anyone can send. If the keeper does not know an account (it lists accounts from the receipts on Solana), find it there and send `CheckpointUser` for it.

**A withdrawal was requested and nothing arrived.** Send `PayWithdrawal` for the owner (anyone can; the keeper retries every 10 seconds). If it pays nothing, the amount is a gain the last checkpoint does not cover yet: it is paid after the next one. If it fails with `CheckpointAhead`, a checkpoint is half committed; wait for it to finish. The keeper sends nothing while withdrawals are paused, or to an owner whose USDC token account is closed or frozen (`PayWithdrawal` pays only there, so it would fail, and a failed transaction still costs the keeper its fee, every pass); the payout goes on the pass after the owner opens the account again. The keeper does not open it for them: the owner could close it and take the rent.

**The keeper's commits fail.** The checkpoint account pays commit fees and sponsors the board and the cranks out of its own lamports in the rollup, and one down to its rent cannot commit at all (`InsufficientFundsForRent`, seen with rollup-kit's counter on a local rollup). `scripts/init.mjs` sends the first top-up (`--payer-float`, default 0.25 SOL); after that the keeper tops it up from its own mainnet balance whenever the rollup balance is under `PAYER_MIN_LAMPORTS` (default 0.05 SOL), by `PAYER_TOPUP_LAMPORTS` (default 0.25 SOL), keeping 0.1 SOL for its own fees. It sends no second top-up while the rollup balance does not show the last one yet, for up to 90 s (feed-kit's `IN_FLIGHT`). `GET /status` shows `feePayer.rollupLamports` and the last top-up; `feePayer.warning` says when the keeper itself needs funding. To top up by hand, send the kit's `topUp(payer, checkpoint, lamports)` on mainnet (`scripts/local-e2e.mjs` shows it).

**The pool cannot back new positions (`PoolUtilisation`, `PoolCash`).** Working as intended: locked capital is at the limit. More pool capital or expiring series free it.

## Keys

| Key | Can | Cannot |
| --- | --- | --- |
| admin | set roles, fees, limits and pause bits; collect fees | touch a user's cash or the vault |
| guardian | add pause bits | clear them |
| reporter | post prices, caps, the pool mark; fill exits | move a price faster than the cap, quote above a series' limit, fill outside the owner's minimum and the program's ceiling |
| keeper | list series, create the board and cranks, run checkpoints | list over a series people hold; finish a checkpoint with accounts unwritten |
| relayer (Worker) | pay for `OpenAccount` and `Deposit` of the signed-in user | sign anything else |

A stolen reporter key is the worst case. It cannot take the pool in one transaction, but inside the program's bounds it can walk a price over many posts, fill a colluding buyer's exit above its payoff (by nothing at purchase, growing to half the position's lock after 15 days), and mark the pool's share price high or low for a colluding provider. Repeated, that drains the pool. If the reporter key is in doubt: the guardian pauses trading at once (that stops new positions and pool moves, so the loop has nothing new to work with; fills of exits already requested still go through), then the admin replaces the key with `SetRoles`.
