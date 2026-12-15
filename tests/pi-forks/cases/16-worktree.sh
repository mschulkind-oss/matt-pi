#!/bin/sh
# a linked worktree's own driver refuses to run, names the checkout that owns .forks, and stays sourceable.
#
# Scenario: 16-worktree. Sourced by tests/pi-forks.test.sh --scenario 16-worktree after lib.sh;
# it builds its own fixture in its own temp root, so no case here can see another
# scenario's state.

new_tmp

# 12. A linked worktree of this repo refuses to run its own copy of the driver.
#     pi-subagents checks one out per lane, so `dirname $self/..` resolves to the
#     worktree, and `setup` there used to clone a second .forks inside it.
wt_repo="$tmp/wt-repo"
wt_linked="$tmp/wt-linked"
git init -q "$wt_repo"
mkdir -p "$wt_repo/bin"
cp "$driver" "$wt_repo/bin/pi-forks"
chmod +x "$wt_repo/bin/pi-forks"
printf 'repo\n' > "$wt_repo/README"
git -C "$wt_repo" add -A
git -C "$wt_repo" commit -qm "repo: the driver"
git -C "$wt_repo" worktree add -q "$wt_linked" -b wt-linked
if out="$(bash "$wt_linked/bin/pi-forks" status 2>&1)"; then rc=0; else rc=$?; fi
check "a linked worktree's own driver refuses to run" "$([ "$rc" != "0" ] && says 'linked worktree' && echo 1 || echo 0)"
check "the refusal names the checkout that owns .forks" "$(says "$wt_repo" && echo 1 || echo 0)"
check "the refusal creates no second .forks in the worktree" "$([ ! -e "$wt_linked/.forks" ] && echo 1 || echo 0)"
if out="$(PI_FORKS_ROOT="$wt_repo" bash "$wt_linked/bin/pi-forks" help 2>&1)"; then rc=0; else rc=$?; fi
check "PI_FORKS_ROOT overrides the refusal" "$([ "$rc" = "0" ] && echo 1 || echo 0)"
# Sourcing dispatches no command, so it creates nothing and the refusal must not reach
# it. A lane worktree is a linked worktree, and this suite sources the driver from the
# tree it verifies -- the mode the refusal once killed, aborting the run under `set -e`.
if out="$(bash -c '. "$1" help >/dev/null 2>&1; name_of "owner/ext"' _ "$wt_linked/bin/pi-forks" 2>&1)"; then rc=0; else rc=$?; fi
check "a linked worktree's driver can still be sourced for its functions" "$([ "$rc" = "0" ] && [ "$out" = "ext" ] && echo 1 || echo 0)"
