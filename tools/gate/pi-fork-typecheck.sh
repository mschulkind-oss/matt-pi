#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
pi_dir="$(cd -P "${PI_FORK_DIR:-$root/forks/pi}" && pwd)"

if [ ! -x "$pi_dir/node_modules/.bin/tsc" ]; then
  (cd "$pi_dir" && npm ci --offline --ignore-scripts --no-audit --no-fund)
fi

data_dir="$pi_dir/packages/ai/src/providers/data"
if [ ! -f "$data_dir/.manifest.json" ] || ! compgen -G "$data_dir/*.json" >/dev/null 2>&1; then
  pi_ai_data="${PI_AI_DATA_DIR:-}"
  if [ -z "$pi_ai_data" ] || [ ! -d "$pi_ai_data" ]; then
    for candidate in \
      "${HOME:-/home/agent}/.local/share/pi-fork/node_modules/@earendil-works/pi-ai/dist/providers/data" \
      "/home/agent/.local/share/pi-fork/node_modules/@earendil-works/pi-ai/dist/providers/data" \
      "$pi_dir/node_modules/@earendil-works/pi-ai/dist/providers/data" \
      "$pi_dir/packages/ai/dist/providers/data"; do
      if [ -d "$candidate" ] && compgen -G "$candidate/*.json" >/dev/null 2>&1; then
        pi_ai_data="$candidate"
        break
      fi
    done
  fi
  if [ -z "$pi_ai_data" ] || [ ! -d "$pi_ai_data" ]; then
    echo "pi-fork-typecheck: missing pi-ai provider data directory" >&2
    exit 1
  fi
  mkdir -p "$data_dir"
  cp "$pi_ai_data"/*.json "$data_dir/"
  if [ -f "$pi_ai_data/.manifest.json" ]; then
    cp "$pi_ai_data/.manifest.json" "$data_dir/"
  fi
fi

if [ ! -f "$pi_dir/packages/coding-agent/dist/index.d.ts" ] && [ -f "$pi_dir/scripts/parallel-build.mjs" ]; then
  (cd "$pi_dir" && node -e "import('./scripts/parallel-build.mjs').then((m) => m.runParallelBuild({ repoRoot: '.' }))")
fi

cd "$pi_dir/packages/coding-agent"
exec ../../node_modules/.bin/tsc --noEmit
