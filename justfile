# Repository task runner. Run `just --list` for the recipe index.

export PORT := env_var_or_default("PORT", "8919")

# List recipes.
default:
    @just --list

# Live-reload storybook hub at http://127.0.0.1:$PORT (default 8919). Pass --full for PTY regeneration.
dev *args:
    node tools/storybook/dev-server.mjs {{args}}

# Launch pi-native-tui with live workspace binary & extensions (no jail relaunch needed).
run *args:
    node tools/dev-pi.mjs {{args}}

# Launch Pi core TS TUI with live workspace extensions (no jail relaunch needed).
run-core *args:
    node tools/dev-pi.mjs --core {{args}}

# Rebuild the static storybook hub at docs/storybook/index.html.
storybook:
    npm run storybook:build

# Sync a fork under forks/<name> onto upstream (pass --list or --fork <name>).
sync-fork *args:
    node tools/sync-fork-upstream.mjs {{args}}

# Run the storybook dev-server tests and the tools suite.
test:
    node --test tests/tools/storybook-dev-server.test.mjs
    npm run test:tools

# Final pre-commit check: run the tests and show the working tree state.
done: test
    git status --short
