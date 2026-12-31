#!/bin/sh
set -eu
cd "$(dirname "$0")/../plugins/orbit"
node --import @earendil-works/pi-roam/v1/testing/register --test --test-timeout=100000 --test-concurrency=2 --test-force-exit test/system/*.test.ts
