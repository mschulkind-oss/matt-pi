#!/bin/sh
# setup refuses a divergent checkout, and --force saves it as pre-patch-series, then -2, never losing a commit.
#
# Scenario: 04-setup-refusals. Sourced by tests/pi-forks.test.sh --scenario 04-setup-refusals after lib.sh;
# it builds its own fixture in its own temp root, so no case here can see another
# scenario's state.

new_tmp
build_core_fixture
run_pf setup

# 4. setup refuses a divergent checkout, and --force saves it, never losing a commit.
printf 'local only\n' > "$checkout/d.txt"
git -C "$checkout" add d.txt
git -C "$checkout" commit -qm "local: not exported"
diverged="$(git -C "$checkout" rev-parse main)"
run_pf setup
check "setup refuses a checkout whose main differs from the series" "$([ "$rc" != "0" ] && says 'REFUSED' && echo 1 || echo 0)"
check "the refusal leaves main where it was" "$([ "$(git -C "$checkout" rev-parse main)" = "$diverged" ] && echo 1 || echo 0)"

printf 'dirty\n' >> "$checkout/d.txt"
run_pf setup --force
check "setup --force refuses a dirty tree" "$([ "$rc" != "0" ] && says 'uncommitted' && [ "$(git -C "$checkout" rev-parse main)" = "$diverged" ] && echo 1 || echo 0)"
git -C "$checkout" checkout -q -- d.txt

run_pf setup --force
check "setup --force succeeds" "$([ "$rc" = "0" ] && echo 1 || echo 0)"
check "setup --force saves the old main as pre-patch-series" "$([ "$(git -C "$checkout" rev-parse pre-patch-series 2>/dev/null)" = "$diverged" ] && echo 1 || echo 0)"
check "setup --force re-materializes main from the series" "$([ "$(main_tree)" = "$(git -C "$checkout" rev-parse "$diverged~1^{tree}")" ] && echo 1 || echo 0)"

printf 'second\n' > "$checkout/e.txt"
git -C "$checkout" add e.txt
git -C "$checkout" commit -qm "local: second divergence"
diverged2="$(git -C "$checkout" rev-parse main)"
run_pf setup --force
check "a second --force saves pre-patch-series-2" "$([ "$(git -C "$checkout" rev-parse pre-patch-series-2 2>/dev/null)" = "$diverged2" ] && echo 1 || echo 0)"
check "a second --force never overwrites pre-patch-series" "$([ "$(git -C "$checkout" rev-parse pre-patch-series)" = "$diverged" ] && echo 1 || echo 0)"

printf 'third\n' > "$checkout/h.txt"
git -C "$checkout" add h.txt
git -C "$checkout" commit -qm "local: third divergence"
git -C "$checkout" checkout -q --detach main
printf 'detached\n' > "$checkout/f.txt"
git -C "$checkout" add f.txt
git -C "$checkout" commit -qm "local: detached work"
detached="$(git -C "$checkout" rev-parse HEAD)"
run_pf setup --force
check "--force gives detached work no branch holds a branch too" "$(git -C "$checkout" for-each-ref --format='%(objectname)' 'refs/heads/pre-patch-series*' | grep -qx "$detached" && echo 1 || echo 0)"
