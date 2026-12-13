#!/usr/bin/env bash
# Private temporary copy only. Neither Privy stand-in is imported by the app.
set -euo pipefail
cd "$(dirname "$0")/../.."
dir=$1
umask 077
for who in admin program mint relay; do
  solana-keygen new --no-bip39-passphrase --silent --outfile "$dir/$who.json" >/dev/null
done
export NEXT_PUBLIC_BUFFER_PROGRAM_ID=$(solana-keygen pubkey "$dir/program.json")
export NEXT_PUBLIC_BUFFER_MINT=$(solana-keygen pubkey "$dir/mint.json")
export NEXT_PUBLIC_MAGICBLOCK_VALIDATOR=11111111111111111111111111111111
export NEXT_PUBLIC_L1_RPC_URL=http://127.0.0.1:18999 NEXT_PUBLIC_ER_RPC_URL=http://127.0.0.1:18999
if [[ ${2:-} == rollup ]]; then
  export NEXT_PUBLIC_MAGICBLOCK_VALIDATOR=mAGicPQYBMvcYveUZA5F5UNNwyHvfYh5xkLS2Fr1mev
  export NEXT_PUBLIC_L1_RPC_URL=http://127.0.0.1:8899 NEXT_PUBLIC_ER_RPC_URL=http://127.0.0.1:7799
fi
export NEXT_PUBLIC_CLUSTER=devnet NEXT_PUBLIC_PRIVY_APP_ID=local-buffer-signed-test
export NEXT_PUBLIC_ENABLE_FAUCET=0 NEXT_PUBLIC_BUFFERD_STATUS_URL=""
export NEXT_TELEMETRY_DISABLED=1
BUFFER_PROGRAM_ID="$NEXT_PUBLIC_BUFFER_PROGRAM_ID" CARGO_BUILD_JOBS=1 cargo build-sbf --manifest-path programs/buffer/Cargo.toml --features bpf-entrypoint --sbf-out-dir "$dir"
mkdir -p "$dir/site/deploy/cloudflare"
cp -r app clients components features worker tsconfig.json package.json "$dir/site"
cp deploy/cloudflare/market.ts "$dir/site/deploy/cloudflare"
cp scripts/signed/identity.ts "$dir/site/worker/"
cp scripts/signed/hooks.mjs "$dir/site/"
ln -s "$PWD/node_modules" "$dir/site/node_modules"
# Substitute the identity endpoints only in this build. The real route
# verifies the session JWT, validates the transaction, signs and sends.
sed -i '1i import { identityFetch as fetch } from "@/worker/identity.ts";' "$dir/site/app/api/relay/route.ts"
cat > "$dir/site/next.config.mjs" <<'CONFIG'
import { resolve } from "node:path";
export default {
  experimental: { cpus: 1 },
  webpack(config) {
    for (const name of ["@privy-io/react-auth$", "@privy-io/react-auth/solana$"]) {
      config.resolve.alias[name] = resolve("hooks.mjs");
    }
    return config;
  }
};
CONFIG
cd "$dir/site"
node_modules/.bin/next build --webpack
