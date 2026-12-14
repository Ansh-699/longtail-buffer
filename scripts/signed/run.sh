#!/usr/bin/env bash
# Only newly generated keys and an isolated loopback ledger.
#
#   bash scripts/signed/run.sh [agave|settle|rollup]
#
# The browser signs with a Wallet Standard wallet backed by a fresh key and
# the relayer runs with no login. SIGN_IN=privy runs the email login
# instead, against stand-ins for Privy.
set -euo pipefail
cd "$(dirname "$0")/../.."
mode=${1:-agave}
case "$mode" in agave|settle|rollup) ;; *) echo 'Expected agave, settle or rollup' >&2; exit 2 ;; esac
export SIGN_IN=${SIGN_IN:-wallet}
case "$SIGN_IN" in wallet|privy) ;; *) echo 'SIGN_IN must be wallet or privy' >&2; exit 2 ;; esac
mkdir -p target
dir=$(mktemp -d "$PWD/target/signed.XXXXXXXX")
cleanup() {
  if [[ -n ${pid:-} ]]; then kill "$pid" 2>/dev/null || true; wait "$pid" || true; fi
  rm -rf "$dir"
}
trap cleanup EXIT
bash scripts/signed/build.sh "$dir" "$mode"
if [[ $mode == rollup ]]; then
  id=$(solana-keygen pubkey "$dir/program.json")
  LOCAL_ROLLUP_DIR="$dir/validators" ../rollup-kit/scripts/local-rollup.sh \
    "$id=$dir/buffer.so@$dir/admin.json" -- node scripts/signed/browser.mjs "$dir" "$mode"
  exit
fi
url=http://127.0.0.1:18999
if curl --silent --max-time 1 "$url/health" >/dev/null; then echo 'Port 18999 in use' >&2; exit 1; fi
if [[ $mode == settle ]]; then
  # Surfpool advances the clock through a 30-day term without weakening the program.
  (cd "$dir"; exec surfpool start --offline --no-deploy --no-tui --no-studio --port 18999 --ws-port 19000 \
    --airdrop-keypair-path "$dir/admin.json" --slot-time 100) > "$dir/validator.log" 2>&1 &
else
  solana-test-validator --ledger "$dir/ledger" --bind-address 127.0.0.1 \
    --gossip-port 19090 --rpc-port 18999 --faucet-port 18998 --dynamic-port-range 19100-19200 \
    --mint "$(solana-keygen pubkey "$dir/admin.json")" --upgradeable-program "$dir/program.json" "$dir/buffer.so" "$dir/admin.json" \
    > "$dir/validator.log" 2>&1 &
fi
pid=$!
healthy() {
  curl -fs --max-time 1 "$url" -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' | grep -q '"result":"ok"'
}
for _ in {1..100}; do
  kill -0 "$pid" || { tail "$dir/validator.log" "$dir/ledger/validator.log"; exit 1; }
  if healthy; then break; fi
  sleep .5
done
healthy
if [[ $mode == settle ]]; then
  # The CLI may print a temporary buffer recovery phrase during deployment.
  solana --url "$url" --keypair "$dir/admin.json" program deploy --use-rpc --program-id "$dir/program.json" "$dir/buffer.so" >"$dir/deploy.log" 2>&1 || {
    echo 'Local Surfpool deployment failed.' >&2
    exit 1
  }
fi
node scripts/signed/browser.mjs "$dir" "$mode"
