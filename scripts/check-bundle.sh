#!/usr/bin/env bash
# Fails if the built app could hand a secret to a browser. Run after
# `pnpm build`. Run once more with the real keys in the environment of both
# commands, so a key the build inlines is caught by its value:
#
#   pnpm build && bash scripts/check-bundle.sh
#   set -a; . <file with the keys>; set +a; pnpm build && bash scripts/check-bundle.sh
#
# Checks the client output (.next/static) for the names of every secret
# and for anything shaped like a key, and the shipped build (.next without
# its cache) for the value of each secret set in the environment. Prints
# names and counts, never a value.
#
# Turbopack records the environment variables a build reads in its local
# cache (.next/cache), values included. That cache is never served, but it
# is a file holding a key, so this script deletes it when it finds one
# there. The app needs no secret at build time: build without them.
set -uo pipefail
cd "$(dirname "$0")/.."
[ -d .next/static ] || { echo "no .next/static: run pnpm build first" >&2; exit 2; }

failed=0
SECRETS=(COINGECKO_API_KEY PRIVY_APP_SECRET RELAYER_KEYPAIR_JSON FAUCET_KEYPAIR_JSON REPORTER_KEYPAIR_JSON KEEPER_KEYPAIR_JSON ADMIN_KEYPAIR)

for name in "${SECRETS[@]}"; do
  hits=$(grep -rlF -- "$name" .next/static | wc -l)
  if [ "$hits" -ne 0 ]; then echo "FAIL  the name $name is in $hits client file(s)"; failed=1; fi
done

# A CoinGecko key, the API key header.
for shape in 'CG-[A-Za-z0-9]{20,}' 'x-cg-(pro|demo)-api-key'; do
  hits=$(grep -rlE -- "$shape" .next/static | wc -l)
  if [ "$hits" -ne 0 ]; then echo "FAIL  something shaped like /$shape/ is in $hits client file(s)"; failed=1; fi
done
# A 64-byte secret key as a list of numbers. Hash libraries carry
# zero-filled buffers of that size; all zeros is not a key.
arrays=$(grep -rhoE -- '\[([0-9]{1,3}, ?){63}[0-9]{1,3}\]' .next/static | grep -vE '^\[(0, ?){63}0\]$' | wc -l)
if [ "$arrays" -ne 0 ]; then echo "FAIL  $arrays list(s) of 64 byte values in the client files"; failed=1; fi

checked=0
for name in "${SECRETS[@]}"; do
  value=${!name:-}
  [ ${#value} -ge 8 ] || continue
  checked=$((checked + 1))
  hits=$(grep -rlF --exclude-dir=cache -- "$value" .next | wc -l)
  if [ "$hits" -ne 0 ]; then echo "FAIL  the value of $name is in $hits shipped file(s) under .next"; failed=1; fi
  if [ -d .next/cache ] && grep -rqF -- "$value" .next/cache; then
    rm -rf .next/cache
    echo "WARN  the build cache held the value of $name: .next/cache deleted (it is never served)"
  fi
done

files=$(find .next/static -type f | wc -l)
if [ "$failed" -eq 0 ]; then
  echo "PASS  no secret name or key shape in $files client files; $checked secret value(s) from the environment checked, none in the shipped build"
fi
exit "$failed"
