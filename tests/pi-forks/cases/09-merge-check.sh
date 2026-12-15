#!/bin/sh
# patch-branch merge-check asks the upstream a launch would build, and --tip asks the branch tip.
#
# Scenario: 09-merge-check. Sourced by tests/pi-forks.test.sh --scenario 09-merge-check after lib.sh;
# it builds its own fixture in its own temp root, so no case here can see another
# scenario's state.

new_tmp
build_core_fixture
run_pf setup

# 8. patch-branch merge-check asks the upstream a LAUNCH would build -- the pack's `follow`
# rule, whose default is the newest release tag containing the series' base -- and not
# the branch tip, which is a tree no launch ever builds. Where the two agree (a release
# at the tip) the conflict is real and stays named.
conflict_work="$tmp/up-conflict"
git clone -q "$up" "$conflict_work"
printf 'theirs\n' >> "$conflict_work/a.txt"
git -C "$conflict_work" add a.txt
git -C "$conflict_work" commit -qm "upstream: edit a"
git -C "$conflict_work" tag v1.3.0
git -C "$conflict_work" push -q origin main v1.3.0
git -C "$checkout" fetch -q upstream
run_pf patch-branch merge-check --fork ext
check "patch-branch merge-check fails on a conflict and names the path (INV-2)" "$([ "$rc" != "0" ] && says 'INV-2' && says 'a.txt' && echo 1 || echo 0)"
check "the conflict names the release it asked, not the branch tip" "$(says 'refs/tags/v1.3.0' && says 'the followed release' && echo 1 || echo 0)"
run_pf patch-branch merge-check --fork ext --tip
check "--tip asks the branch tip, the question the tool asked before (INV-2)" "$([ "$rc" != "0" ] && says 'refs/remotes/upstream/main' && says 'a.txt' && echo 1 || echo 0)"
run_pf patch-branch verify --fork ext
check "patch-branch verify still passes with upstream ahead (INV-3 is offline)" "$([ "$rc" = "0" ] && says 'INV-3' && echo 1 || echo 0)"
