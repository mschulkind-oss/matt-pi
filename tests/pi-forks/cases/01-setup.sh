#!/bin/sh
# setup materializes the checkout from the series, a second setup is a no-op, and the patch-branch verbs answer on the round trip.
#
# Scenario: 01-setup. Sourced by tests/pi-forks.test.sh --scenario 01-setup after lib.sh;
# it builds its own fixture in its own temp root, so no case here can see another
# scenario's state.

new_tmp
build_core_fixture

# 1. setup materializes the checkout from the series.
run_pf setup
check "setup exits 0 on a fresh clone" "$([ "$rc" = "0" ] && echo 1 || echo 0)"
check "setup checks out main" "$([ "$(git -C "$checkout" symbolic-ref --short HEAD 2>/dev/null)" = "main" ] && echo 1 || echo 0)"
check "setup's main is the series applied (same tree)" "$([ "$(main_tree)" = "$want_tree" ] && echo 1 || echo 0)"
check "setup's main is the base plus one commit per patch" "$([ "$(git -C "$checkout" rev-list --count "$base..main")" = "2" ] && git -C "$checkout" merge-base --is-ancestor "$base" main && echo 1 || echo 0)"
check "setup sets an https upstream remote" "$([ "$(git -C "$checkout" config remote.upstream.url)" = "https://github.com/owner/ext.git" ] && echo 1 || echo 0)"
check "setup leaves main tracking nothing" "$(git -C "$checkout" rev-parse --abbrev-ref 'main@{upstream}' >/dev/null 2>&1 && echo 0 || echo 1)"
check "setup leaves no scratch behind" "$([ -z "$(ls -A "$TMPDIR")" ] && echo 1 || echo 0)"

run_pf setup
check "setup again on a matching checkout is a no-op success" "$([ "$rc" = "0" ] && says 'matches the series' && echo 1 || echo 0)"
check "setup again leaves the https upstream remote alone" "$(says 'upstream :' && echo 0 || echo 1)"

# 2/5. check and status on the round trip.
run_pf check
check "check passes on the round trip" "$([ "$rc" = "0" ] && says 'ok' && echo 1 || echo 0)"
run_pf status
check "status says main matches the series" "$(says 'matches the series' && echo 1 || echo 0)"

# The patch branch's two read-only invariants, on a main that matches the series.
run_pf patch-branch verify --fork ext
check "patch-branch verify passes on the round trip (INV-3)" "$([ "$rc" = "0" ] && says 'INV-3' && echo 1 || echo 0)"
run_pf patch-branch merge-check --fork ext
check "patch-branch merge-check passes when main merges upstream (INV-2)" "$([ "$rc" = "0" ] && says 'INV-2' && echo 1 || echo 0)"
check "the verdict names the release it asked and the branch it read it off" "$(says 'refs/tags/v1.0.0' && says 'the followed release on upstream/main' && echo 1 || echo 0)"
run_pf patch-branch lag --fork ext
check "patch-branch lag reports a series on the newest release as current" "$([ "$rc" = "0" ] && says 'current' && says '0 releases' && echo 1 || echo 0)"
check "the lag verdict names the release it consulted" "$(says 'refs/tags/v1.0.0' && says 'the followed release on upstream/main' && says 'merges main cleanly' && echo 1 || echo 0)"
# The launch's own resolution, as one machine-readable line per fork: the gate records
# this ref as the upstream a launch would build, so the line -- not prose -- is the
# contract, and `--fetch` is accepted because the gate asks a launch's question.
run_pf patch-branch target --fork ext
check "patch-branch target exits 0" "$([ "$rc" = "0" ] && echo 1 || echo 0)"
check "patch-branch target prints one tab-separated line per fork" \
  "$([ "$(printf '%s\n' "$out" | grep -c '^owner/ext	')" = "1" ] && echo 1 || echo 0)"
check "the target line names the kind, the ref and the commit" \
  "$([ "$(printf '%s\n' "$out" | grep '^owner/ext	')" = "owner/ext	release	refs/tags/v1.0.0	$base" ] && echo 1 || echo 0)"
run_pf patch-branch target --fetch --fork ext
check "patch-branch target takes --fetch and still prints the line" \
  "$([ "$rc" = "0" ] && [ "$(printf '%s\n' "$out" | grep '^owner/ext	')" = "owner/ext	release	refs/tags/v1.0.0	$base" ] && echo 1 || echo 0)"
run_pf patch-branch merge-check --fetch --fork ext
check "patch-branch merge-check takes --fetch and keeps its verdict" "$([ "$rc" = "0" ] && says 'INV-2' && echo 1 || echo 0)"
run_pf patch-branch lag --fetch --fork ext
check "patch-branch lag takes --fetch and keeps its state" "$([ "$rc" = "0" ] && says 'current' && echo 1 || echo 0)"
run_pf patch-branch
check "patch-branch with no subcommand prints usage" "$([ "$rc" = "0" ] && says 'usage: pi-forks patch-branch' && echo 1 || echo 0)"
check "the usage lists target beside the verbs it serves" "$(says 'target       the upstream a launch would build' && echo 1 || echo 0)"
run_pf patch-branch bogus
check "patch-branch refuses an unknown subcommand" "$([ "$rc" != "0" ] && says 'unknown patch-branch subcommand' && echo 1 || echo 0)"

