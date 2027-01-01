#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
dir="$(cd -P "${PI_SUBAGENTS_FORK_DIR:-$root/forks/pi-subagents}" && pwd)"

if [ ! -x "$dir/node_modules/.bin/tsc" ]; then
  (cd "$dir" && npm ci --offline --ignore-scripts --no-audit --no-fund)
fi

cd "$dir"
exec ./node_modules/.bin/tsc -p tsconfig.build.json --noEmit
