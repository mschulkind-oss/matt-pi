#!/bin/sh
# Validates bin/pi-forks, the driver for the patch-series authoring checkouts under
# .forks/. A PATCH SERIES is a directory of `git format-patch --base` files; its
# BASE is the upstream commit its `base-commit:` line names (docs/pi/forks.md).
#
# This file is the RUNNER. The cases live in tests/pi-forks/cases/, one scenario per
# file, and each scenario is a self-contained narrative over its own fixture: it calls
# `new_tmp` for a private temp root and builds the upstream, series, pack and manifest
# it reads. The runner discovers the scenarios, runs them across parallel workers, and
# aggregates their verdicts. A scenario is the isolation unit -- no case in one can see
# another's state -- and the runner refuses a run in which two scenarios report the same
# case name, so a case cannot be silently shadowed or run twice.
#
# Asserts, against fixture git repositories (a local bare repo stands in for each
# GitHub upstream through a url.insteadOf rewrite, so nothing reaches the network):
# 1. setup materializes a checkout from its series: an https `upstream` remote, the
#    base, and the series as commits on a local main.
# 2. check passes on that round trip, fails on an unexported commit, and fails on an
#    unreadable series (no base-commit line, a non-mail file, an empty directory).
# 3. export writes base-commit, replaces the directory whole (no .new/.old left, a
#    README carried over), leaves an unchanged series byte-for-byte alone, and
#    refuses a dirty tree, merge commits, HEAD off main, a stale .new, and a series
#    that has moved past the checkout.
# 4. setup refuses an existing checkout whose main differs from the series, and
#    --force saves that main as pre-patch-series, then pre-patch-series-2, never
#    losing a commit; it refuses --force on a dirty tree.
# 5. status reports matches / unexported commits; a malformed manifest line fails.
# 6. build_fork's statuses and the --fork guards (missing, empty, unknown name), a
#    cmd_build run that reaches no working copy failing rather than reporting a green
#    no-op, and the hermetic path a checkout with upstream's model-catalog pin takes:
#    hydrate the pin, then build offline, never the live `npm run build`.
# 7. `run` resolves the checkout under the driver's own FORKS, forwards its args
#    (dropping a leading `--`), and fails plainly when the bundle is absent.
# 8. `patch-branch verify` (INV-3) FAILs when the series is not the export of <base>..main,
#    and `patch-branch merge-check` (INV-2) FAILs, naming the paths, when main conflicts
#    with the upstream a launch would build: the pack's `follow` rule -- its newest
#    release containing the series' base by default (or the newest among the tags
#    `release:<prefix>` heads), the branch under `follow: head` or a pinned `?ref=`,
#    and the branch tip only when `--tip` asks for it -- naming the ref it asked. A
#    rule yolo's own parser refuses (an empty `release:` prefix) is refused, not
#    guessed. Both commands are read-only, and an unknown subcommand fails.
# 9. The upstream ref is refreshed, not assumed: `patch-branch fetch` and `setup` refetch an
#    upstream that has moved, a fetch inside PI_FORKS_UPSTREAM_TTL is reused, and a
#    tracking ref the checkout is missing is fetched regardless of the bound.
# 10. `patch-branch lag` (YC-5) reports how far behind the upstream a launch would build a
#    series is, in that upstream's releases: current, behind, stale (stale-after 2 or
#    more -- non-zero), or refused when the merge conflicts. A pinned `?ref=` and
#    `follow: head` build no release, so they report current and say which they are;
#    an unreadable series or a missing checkout fails instead.
# 11. A pack that declares `patch_branch` instead of `patches` is found through its
#    `into`, and the branch the patch-branch verbs read comes from the locator's
#    `?ref=` -- main while a pack still declares `patches`, the patch branch once it
#    declares that -- so a branch the checkout does not hold fails by name rather than
#    falling back to main.
# 12. A linked worktree of this repo refuses to run its own copy of the driver: that
#    copy's ROOT would be the worktree, so `setup` there would clone a second .forks
#    inside it. The refusal names the main checkout, creates nothing, and
#    PI_FORKS_ROOT overrides it.
# 13. The series, the manifest and the pack declarations are read from the tree being
#    verified -- the checkout holding the driver -- while PI_FORKS_ROOT only says where
#    the `.forks/` checkouts are. A lane worktree therefore checks its own series
#    against the shared checkouts, and every verdict names the series directory it read:
#    a run that read the main checkout's series instead reported a correct 12-patch
#    series as the export of an 11-patch one (2026-10-24).
# 14. A `patch_branch` resolves through the locator repository's origin: the local
#    branch and `refs/remotes/origin/<branch>` are compared, and every combination is
#    a stated decision -- in sync, ahead (built locally, named unpushed), behind
#    (origin's OID built), diverged (refused, both OIDs named), no local branch
#    (origin's ref built), neither (refused with the exact fetch command), and local
#    only (built, named unpushed). The line names the ref, the OID and the case, and
#    the readers build the OID the resolution decided.
# 15. A lane gets its own checkout of a fork, keyed by lane: two lanes touching one fork
#    resolve to different paths, neither is the shared one, and neither sees the other's
#    files or commits. `setup --lane` copies the shared checkout (so it needs no fetch),
#    `export --lane` writes the series and fast-forwards the shared patch branch, so
#    INV-3 still reads the branch the series came from, and `lane list`/`lane remove`
#    manage the copies. `candidate` builds a clean checkout from the series and runs a
#    command there: a dirty shared checkout cannot reach it, and the command's own exit
#    status is returned.
# 16. `patch-branch published` asks the REMOTE for every series' patch branch -- never a
#    local branch, never a remote-tracking ref -- and proves the answer: the published
#    tip's tree must be the series' replay tree at the same base, and the patch ids of
#    <base>..<published tip> must be the series' own. A branch that is not published, does
#    not carry the series' base, carries a different tree, or reaches the right tree
#    through other commits fails, naming what it compared.
# 20. `rebase` is the one-command drift path: fetch the upstream a launch would build,
#    rebase main onto it, re-export the series at the new base, and verify. A conflict
#    is aborted, so the checkout is unchanged, and the exact git commands are printed.
# 21. `series-check` runs `yolo pack series check` per PACK, never on the workspace root,
#    so a broken symlink in a lane checkout cannot fail the check for every other pack.
# 22. The `fork-series-evergreen` skill names only commands the driver still has, and
#    documents the one-command drift path and the per-pack series check.
# 23. The sharded runner itself: the same cases pass at one worker and at many, a seeded
#    failing case fails the run and is named, two concurrent runs of one scenario share
#    no path, and a case name two scenarios both run is refused.
# 24. `candidate --check` proves the candidate is the series' tree before anything runs in
#    it: it compares the tree, the recorded series digest, the working-tree state and the
#    dependency stamp against the series, names the expected and actual value of each, and
#    exits 2 (stale) without running the command after `--`. A fresh candidate passes and
#    the command runs, and a converted fork's identity is its patch branch's tip.
# 25. `export --lane` delivers a patch-branch fork instead of refusing: it moves this
#    repository's `patch/<name>` and the checkout's own copy of it to the lane tip, then
#    verifies both by reading them back, so a lane's fix reaches the branch the pre-push
#    hook publishes. A lane behind the delivery is refused rather than rewinding it, and
#    --force is the explicit rewind a rebase needs.
# 26. `export --lane` moves refs/heads/patch/<fork> and the shared cache's main, and
#    its `ok` and `branch` lines name the repository's git common dir rather than a
#    linked worktree path.
#
# The driver runs as a command with PI_FORKS_ROOT naming a fixture repository root whose
# checkouts it reads and PI_FORKS_SERIES_ROOT naming the fixture tree whose series it
# reads, or is sourced in a bash subshell with `help` as the dispatch argument so its
# functions become callable without running a real command.
#
# Run: sh tests/pi-forks.test.sh
#
# Environment:
#   PI_FORKS_JOBS          workers to run scenarios on (default: the CPU count)
#   PI_FORKS_ONLY          space-separated scenario names to run instead of all of them
#   PI_FORKS_CASE_TIMINGS  a file to write per-case clock readings to (see lib.sh)
#   PI_FORKS_SEED_FAILURE  a case name to force-fail, for the shard demonstration
#   PI_FORKS_CASES_DIR     a scenario directory to use instead of tests/pi-forks/cases
#
# The timing file is merged across workers by clock reading, so a case's duration is
# still the time since the previous case COMPLETED -- across workers, not within one.

set -eu

repo_root="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
cases_dir="${PI_FORKS_CASES_DIR:-$repo_root/tests/pi-forks/cases}"
lib="$repo_root/tests/pi-forks/lib.sh"
self="$repo_root/tests/pi-forks.test.sh"

usage() {
  cat <<'USAGE'
usage: tests/pi-forks.test.sh [--scenario NAME | --list-scenarios | --help]

  (no argument)      run every scenario across PI_FORKS_JOBS workers
  --scenario NAME    run one scenario in this process (the runner's own worker mode)
  --list-scenarios   print the scenario names, one per line
  --help             this text
USAGE
}

scenarios() {
  for f in "$cases_dir"/*.sh; do
    [ -e "$f" ] || continue
    basename "$f" .sh
  done
}

case "${1:-}" in
  --scenario)
    scenario="${2:-}"
    [ -n "$scenario" ] || { echo "--scenario needs a name" >&2; exit 2; }
    file="$cases_dir/$scenario.sh"
    [ -f "$file" ] || { echo "no such scenario: $scenario" >&2; exit 2; }
    if [ -n "${PI_FORKS_OUTDIR:-}" ]; then
      exec > "$PI_FORKS_OUTDIR/$scenario.out" 2>&1
      PI_FORKS_CASE_TIMINGS="$PI_FORKS_OUTDIR/$scenario.timings"
      export PI_FORKS_CASE_TIMINGS
    fi
    rc=0
    (
      export PI_FORKS_REPO_ROOT="$repo_root"
      . "$lib"
      . "$file"
      finish
    ) || rc=$?
    if [ -n "${PI_FORKS_OUTDIR:-}" ]; then
      printf '%s\n' "$rc" > "$PI_FORKS_OUTDIR/$scenario.status"
    fi
    exit "$rc"
    ;;
  --list-scenarios)
    scenarios
    exit 0
    ;;
  --help|-h)
    usage
    exit 0
    ;;
  "")
    ;;
  *)
    echo "unknown argument: $1" >&2
    usage >&2
    exit 2
    ;;
esac

jobs="${PI_FORKS_JOBS:-}"
if [ -z "$jobs" ]; then
  jobs="$(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)"
fi
case "$jobs" in
  ''|*[!0-9]*) echo "PI_FORKS_JOBS must be a positive integer, not '$jobs'" >&2; exit 2 ;;
esac
[ "$jobs" -ge 1 ] || { echo "PI_FORKS_JOBS must be at least 1" >&2; exit 2; }

if [ -n "${PI_FORKS_ONLY:-}" ]; then
  selected=""
  for s in $PI_FORKS_ONLY; do
    [ -f "$cases_dir/$s.sh" ] || { echo "no such scenario: $s" >&2; exit 2; }
    selected="$selected $s"
  done
else
  selected="$(scenarios | tr '\n' ' ')"
fi
count=$(printf '%s\n' $selected | wc -w | tr -d ' ')
[ "$count" -gt 0 ] || { echo "no scenarios in $cases_dir" >&2; exit 2; }
[ "$jobs" -le "$count" ] || jobs="$count"

outdir="$(mktemp -d)"
trap 'rm -rf "$outdir"' EXIT
export PI_FORKS_OUTDIR="$outdir"

# One process per scenario, at most $jobs at a time. xargs exits 123 when any worker
# exits non-zero; the per-scenario status files say which, and the FAIL lines say why.
# The runner is passed through `sh -c` so a checkout path with a space in it survives
# xargs' word splitting.
xargs_rc=0
printf '%s\n' $selected | xargs -P "$jobs" -n 1 sh -c 'exec "$0" --scenario "$1"' "$self" || xargs_rc=$?

status=0
for s in $selected; do
  if [ -f "$outdir/$s.out" ]; then
    cat "$outdir/$s.out"
  else
    echo "FAIL scenario $s produced no output" >&2
    status=1
  fi
done

failed=$(cat "$outdir"/*.out 2>/dev/null | grep -c '^FAIL ' || true)
failed=${failed:-0}

# A scenario that aborted (set -e, a missing tool) exits non-zero without naming a
# failing case. That is not a pass, and it is not a case failure either: say so.
for s in $selected; do
  rc=0
  if [ -f "$outdir/$s.status" ]; then rc="$(cat "$outdir/$s.status")"; fi
  if [ "$rc" != "0" ] && ! grep -q '^FAIL ' "$outdir/$s.out" 2>/dev/null; then
    echo "FAIL scenario $s exited $rc without naming a failing case" >&2
    status=1
  fi
done

# The partition guarantee: a case name belongs to exactly one scenario. Two scenarios
# reporting the same name means a case was duplicated or shadowed, and the run is not a
# verdict about the driver.
dups="$(cat "$outdir"/*.out 2>/dev/null | sed -n 's/^ok   //p; s/^FAIL //p' | sort | uniq -d)"
if [ -n "$dups" ]; then
  echo "FAIL the suite runs a case name more than once: $(printf '%s' "$dups" | tr '\n' ';')" >&2
  status=1
fi

# Merge the workers' timing files into the one the caller asked for. START is the
# earliest worker start, END the latest worker end, and the case lines are ordered by
# clock reading, so consecutive differences are still per-case durations.
if [ -n "${PI_FORKS_CASE_TIMINGS:-}" ]; then
  shopt -s nullglob
  timing_files=("$outdir"/*.timings)
  shopt -u nullglob
  if [ "${#timing_files[@]}" -gt 0 ]; then
    {
      printf 'START\t%s\n' "$(cat "${timing_files[@]}" | awk -F'\t' '$1=="START"{print $2}' | sort -n | head -n 1)"
      cat "${timing_files[@]}" | awk -F'\t' '$1!="START" && $1!="END"' | sort -n
      printf 'END\t%s\n' "$(cat "${timing_files[@]}" | awk -F'\t' '$1=="END"{print $2}' | sort -n | tail -n 1)"
    } > "$PI_FORKS_CASE_TIMINGS"
  fi
fi

if [ "$failed" -ne 0 ]; then
  echo "$failed pi-forks case(s) failed" >&2
  exit 1
fi
if [ "$status" -ne 0 ] || [ "$xargs_rc" != "0" ]; then
  echo "the pi-forks suite did not complete" >&2
  exit 1
fi
echo "all pi-forks cases pass"
