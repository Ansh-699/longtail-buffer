#!/usr/bin/env bash
set -euo pipefail
# Use only public addresses from the ABI fixture. Playwright answers every RPC
# request and stands in for the price service's report of itself.
export NEXT_PUBLIC_BUFFER_PROGRAM_ID=$(node -p 'require("./clients/buffer/fixtures/buffer.json").programId')
export NEXT_PUBLIC_BUFFER_MINT=$(node -p 'require("./clients/buffer/fixtures/buffer.json").inputs.mint')
export NEXT_PUBLIC_MAGICBLOCK_VALIDATOR=$(node -p 'require("./clients/buffer/fixtures/buffer.json").inputs.validator')
export NEXT_PUBLIC_L1_RPC_URL=http://127.0.0.1:3926/base NEXT_PUBLIC_ER_RPC_URL=http://127.0.0.1:3926/er
export NEXT_PUBLIC_CLUSTER=devnet NEXT_PUBLIC_PRIVY_APP_ID="" NEXT_PUBLIC_ENABLE_FAUCET=1
export NEXT_PUBLIC_BUFFERD_STATUS_URL=/api/service
next build --webpack
next start -H 127.0.0.1 -p 3926 &
pid=$!
trap 'kill "$pid" 2>/dev/null || true' EXIT
curl --retry 10 --retry-connrefused --retry-delay 1 --silent --fail http://127.0.0.1:3926/ -o /dev/null
kill -0 "$pid"
node scripts/check-quotes.mjs
