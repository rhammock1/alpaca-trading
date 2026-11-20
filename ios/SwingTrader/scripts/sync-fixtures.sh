#!/bin/bash
# Copies the server's recorded API fixtures into the iOS test bundle so the app decodes the same contract the server
# is tested against. Run after `node agentic-trader/test/record-server-fixtures.js`.
#   scripts/sync-fixtures.sh          copy
#   scripts/sync-fixtures.sh --check  exit 1 if the copies differ from the server's
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
src="$here/../../agentic-trader/server/fixtures"
dst="$here/SwingTraderTests/Fixtures"
if [ ! -d "$src" ]; then
  echo "sync-fixtures: no fixtures at $src" >&2
  exit 1
fi
if [ "${1:-}" = "--check" ]; then
  if diff -r "$src" "$dst" >/dev/null; then
    echo "sync-fixtures: in sync"
  else
    echo "sync-fixtures: out of sync; run scripts/sync-fixtures.sh" >&2
    exit 1
  fi
  exit 0
fi
mkdir -p "$dst"
rm -f "$dst"/*.json
cp "$src"/*.json "$dst"/
echo "sync-fixtures: copied $(ls "$dst"/*.json | wc -l | tr -d ' ') fixtures"
