#!/bin/sh
# export of an unchanged main leaves the series alone; an unexported commit is written; every refusal leaves the series untouched.
#
# Scenario: 02-export. Sourced by tests/pi-forks.test.sh --scenario 02-export after lib.sh;
# it builds its own fixture in its own temp root, so no case here can see another
# scenario's state.

new_tmp
build_core_fixture
run_pf setup

# 3. export of an unchanged main leaves the series byte-for-byte alone (setup made
# new commit ids, and only the "From <id>" lines would differ). The fixture series
# was exported with --no-signature.
before="$(digest "$series")"
run_pf export --fork ext
check "export of unchanged work succeeds" "$([ "$rc" = "0" ] && says 'unchanged' && echo 1 || echo 0)"
check "export of unchanged work leaves the series identical" "$([ "$(digest "$series")" = "$before" ] && echo 1 || echo 0)"

# Nor does a series exported with a git-version signature, which --no-signature
# would otherwise strip on the first export.
for f in "$series"/*.patch; do printf -- '-- \n2.99.0\n\n' >> "$f"; done
before="$(digest "$series")"
run_pf export --fork ext
check "a signature-only difference leaves the series alone" "$([ "$rc" = "0" ] && says 'unchanged' && [ "$(digest "$series")" = "$before" ] && echo 1 || echo 0)"
run_pf check
check "check still passes on a signed series" "$([ "$rc" = "0" ] && echo 1 || echo 0)"

# An unexported commit: check FAILS, status counts it, export writes it.
printf 'more\n' >> "$checkout/c.txt"
git -C "$checkout" commit -qam "ours: extend c"
run_pf check --fork ext
check "check fails on an unexported commit" "$([ "$rc" != "0" ] && says 'FAILED' && echo 1 || echo 0)"
check "check points at export" "$(says 'export --fork ext' && echo 1 || echo 0)"
run_pf patch-branch verify --fork ext
check "patch-branch verify fails on an unexported commit (INV-3)" "$([ "$rc" != "0" ] && says 'INV-3' && echo 1 || echo 0)"
run_pf status
check "status counts the unexported commit" "$(says '1 unexported commit' && echo 1 || echo 0)"

# Refusals, each leaving the series untouched.
before="$(digest "$series")"
printf 'dirty\n' >> "$checkout/a.txt"
run_pf export
check "export refuses a dirty tree" "$([ "$rc" != "0" ] && says 'REFUSED' && says 'uncommitted' && echo 1 || echo 0)"
git -C "$checkout" checkout -q -- a.txt
printf 'untracked\n' > "$checkout/stray.txt"
run_pf export
check "export counts an untracked file as dirty" "$([ "$rc" != "0" ] && says 'uncommitted' && echo 1 || echo 0)"
rm "$checkout/stray.txt"

git -C "$checkout" checkout -q -b side "$base"
printf 'side\n' > "$checkout/side.txt"
git -C "$checkout" add side.txt
git -C "$checkout" commit -qm "side work"
git -C "$checkout" checkout -q main
premerge="$(git -C "$checkout" rev-parse main)"
git -C "$checkout" merge -q --no-ff --no-edit side
run_pf export
check "export refuses merge commits" "$([ "$rc" != "0" ] && says 'merge commits' && echo 1 || echo 0)"
git -C "$checkout" reset -q --hard "$premerge"

git -C "$checkout" checkout -q side
run_pf export
check "export refuses when HEAD is not main" "$([ "$rc" != "0" ] && says 'HEAD is not main' && echo 1 || echo 0)"
git -C "$checkout" checkout -q main
git -C "$checkout" branch -q -D side

mkdir "$series.new"
run_pf export
check "export refuses a stale .new from an interrupted export" "$([ "$rc" != "0" ] && says '\.new' && echo 1 || echo 0)"
rmdir "$series.new"
check "every refusal left the series untouched" "$([ "$(digest "$series")" = "$before" ] && echo 1 || echo 0)"

old_ino="$(ls -di "$series" | awk '{ print $1 }')"
run_pf export --fork ext
check "export writes the new commit" "$([ "$rc" = "0" ] && [ "$(ls "$series"/*.patch | wc -l | tr -d ' ')" = "3" ] && echo 1 || echo 0)"
check "export writes base-commit into the first patch" "$(grep -qx "base-commit: $base" "$(first_patch)" && echo 1 || echo 0)"
check "every exported patch is mail format" "$(for f in "$series"/*.patch; do head -n 1 "$f" | grep -Eq '^From [0-9a-f]{40} ' || exit 1; done && echo 1 || echo 0)"
check "export carries no signature line" "$(tail -n 2 "$(first_patch)" | grep -q '^-- $' && echo 0 || echo 1)"
# Subjects carry no "n/m" count, so adding a patch rewrites no other member; the
# file names alone (0001-...) order the series.
check "export numbers no subject" "$(grep -h '^Subject: ' "$series"/*.patch | grep -q '\[PATCH [0-9]*/[0-9]*\]' && echo 0 || echo 1)"
check "export replaced the directory whole" "$([ "$(ls -di "$series" | awk '{ print $1 }')" != "$old_ino" ] && echo 1 || echo 0)"
check "export leaves no .new or .old behind" "$([ ! -e "$series.new" ] && [ ! -e "$series.old" ] && echo 1 || echo 0)"
check "export carries a README beside the patches over" "$([ -f "$series/README.md" ] && echo 1 || echo 0)"
run_pf check
check "check passes again after export" "$([ "$rc" = "0" ] && echo 1 || echo 0)"
