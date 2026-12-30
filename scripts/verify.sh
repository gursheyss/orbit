#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
recent() { node -e 'const [major,minor,patch]=process.versions.node.split(".").map(Number);process.exit(major>26||major===26&&(minor>15||minor===15&&patch>=1)?0:1)' 2>/dev/null; }
if ! recent; then
  for bin in "$HOME/Library/Application Support/Pi/runtime/"*/node/bin; do
    [ -x "$bin/node" ] || continue
    PATH="$bin:$PATH"; export PATH
    if recent; then break; fi
  done
fi
recent || { echo 'Node 26.15.1 or newer is required.' >&2; exit 1; }
node -v
node_modules/.bin/tsc -p plugins/orbit
node_modules/.bin/tsc -p tsconfig.json
node_modules/.bin/pi-roam plugin check plugins/orbit
node --disable-warning=ExperimentalWarning --import @earendil-works/pi-roam/v1/testing/register --test --test-concurrency=3 --test-timeout=60000 plugins/orbit/test/acp/*.test.ts plugins/orbit/test/provider/*.test.ts scripts/*.test.ts
sh scripts/test-system.sh
