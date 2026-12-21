#!/usr/bin/env bash
# Run one fork snapshot's own CI checks with the product's own tooling.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
fork="${1:?usage: tools/run-fork-ci.sh <fork-name>}"
dir="$root/forks/$fork"
[ -d "$dir" ] || { echo "no such fork snapshot: $fork" >&2; exit 2; }
cd "$dir"

case "$fork" in
  pi-automode)
    npm ci --ignore-scripts --no-audit --no-fund
    npm run typecheck
    npm test
    ;;
  pi-session-search)
    npm ci --no-audit --no-fund
    npm run check
    npm test
    ;;
  pi-manage-todo-list)
    npm ci --no-audit --no-fund
    npm run lint
    npm run typecheck
    npm run build
    npm test
    ;;
  pi-subagents)
    npm ci --ignore-scripts --no-audit --no-fund
    npm run typecheck
    npm run test:unit
    npm run build:pkg
    ;;
  pi-background-tasks)
    bun install --frozen-lockfile
    bun run test:unit
    bun run typecheck
    pi_modules="${PI_BACKGROUND_TASKS_PI_MODULES:-}"
    if [ -z "$pi_modules" ] || [ ! -d "$pi_modules/@earendil-works/pi-coding-agent" ]; then
      for candidate in "$HOME/.local/share/pi-fork/node_modules" "/home/agent/.local/share/pi-fork/node_modules"; do
        if [ -d "$candidate/@earendil-works/pi-coding-agent" ]; then
          pi_modules="$candidate"
          break
        fi
      done
    fi
    if [ -z "$pi_modules" ] || [ ! -d "$pi_modules/@earendil-works/pi-coding-agent" ]; then
      echo "pi-background-tasks integration needs the local pi fork (build forks/pi or set PI_BACKGROUND_TASKS_PI_MODULES)" >&2
      exit 2
    fi
    for pkg in pi-ai pi-coding-agent pi-tui pi-agent-core; do
      if [ -d "$pi_modules/@earendil-works/$pkg" ]; then
        target="$dir/node_modules/@earendil-works/$pkg"
        rm -rf "$target"
        ln -s "$pi_modules/@earendil-works/$pkg" "$target"
      fi
    done
    bun run test:integration
    PI="$pi_modules/.bin/pi" bun run verify:package
    ;;
  pi)
    npm ci --ignore-scripts --no-audit --no-fund
    node scripts/fork-build.mjs
    npm run check
    npm run test:scripts
    ;;
  *)
    echo "unknown fork CI recipe: $fork" >&2
    exit 2
    ;;
esac
