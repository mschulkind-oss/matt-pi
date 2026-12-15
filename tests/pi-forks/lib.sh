#!/bin/sh
# Shared helpers for the pi-forks driver suite. Sourced by tests/pi-forks.test.sh, once
# per scenario process, before the scenario body runs. A scenario is a self-contained
# narrative over ONE fixture: it calls `new_tmp` for its own temp root and then builds
# the fixture it needs, so no case in one scenario can see another scenario's state.
#
# The runner is the only entry point. `bash tests/pi-forks.test.sh` runs every scenario
# across parallel workers; `--scenario <name>` runs one in this process.

set -eu

# Hermetic against the caller's fork roots. Every case names the fixture root it reads,
# per command, so an inherited value can only steer the assertions that do NOT name one
# -- and those read THIS tree: the real manifest, and the driver sourced for its
# functions. `PI_FORKS_ROOT=/workspace just done` in a lane exports one, and the gate's
# own audit step runs this file inside that run, so the value must not reach the cases:
# with it set, the linked-worktree refusal in the worktree scenario is disabled and those
# assertions invert. PI_FORKS_SERIES_ROOT would move the manifest away from the tree
# being verified, which is what the lane-series scenario pins.
# Keep lease ownership hermetic as well.
unset PI_FORKS_ROOT PI_FORKS_SERIES_ROOT PI_FORKS_LEASE_OWNER

repo_root="${PI_FORKS_REPO_ROOT:-$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)}"
driver="$repo_root/bin/pi-forks"
failures=0

# Opt-in per-case timing, for measuring the suite rather than judging the driver.
# PI_FORKS_CASE_TIMINGS names a file; the run writes a START line, one line per case
# (the clock reading and the case name), and an END line, so a reader can compute each
# case's duration and the run's total. Unset (the default) writes nothing and changes
# no output, so a normal run is byte-for-byte what it was. The clock is bash's
# EPOCHREALTIME when the shell has it (the gate runs this file with bash); a shell
# without it falls back to whole seconds, which is enough to see a case that hangs.
#
# Under the sharded runner each scenario writes its own file and the runner merges them
# by clock reading, so a case's duration is still the time since the previous case
# COMPLETED -- across workers, not within one. The runner's own header states that.
case_timings="${PI_FORKS_CASE_TIMINGS:-}"
case_clock() {
  if [ -n "${EPOCHREALTIME:-}" ]; then
    printf '%s' "${EPOCHREALTIME/,/.}"
  else
    date +%s
  fi
}

# A case. `pass` is 1 or 0. PI_FORKS_SEED_FAILURE names a case to force-fail, which is
# how the shard demonstration proves the runner propagates a red from a worker: the seed
# changes no other case and no other output.
check() {
  name="$1"; pass="$2"
  if [ -n "${PI_FORKS_SEED_FAILURE:-}" ] && [ "$PI_FORKS_SEED_FAILURE" = "$name" ]; then
    pass=0
  fi
  if [ -n "$case_timings" ]; then
    printf '%s\t%s\n' "$(case_clock)" "$name" >> "$case_timings"
  fi
  if [ "$pass" = "1" ]; then
    echo "ok   $name"
  else
    echo "FAIL $name" >&2
    failures=$((failures + 1))
  fi
}

# Source the driver with `help` as its command, then eval $1 with its functions
# and globals available. Prints the snippet's stdout and returns its exit status.
driver_snippet() {
  bash -c '
    drv="$1"; snip="$2"
    set -- help
    . "$drv" >/dev/null 2>&1
    eval "$snip"
  ' _ "$driver" "$1"
}

# This scenario's own temp root, and the git environment every fixture reads.
#
# Git with no user or system config, a fixed identity, and every
# https://github.com/ URL rewritten to a local directory of bare repos.
#
# The identity is DECLARED here, in the config these throwaway repositories read, and
# not with `-c user.*` passed to one command: the driver reads `git config user.name` and
# `user.email` and it refuses rather than
# inventing an author when a real checkout has none. That refusal is the point -- a
# `@localhost` fallback here silently authored published patch branches (`pi-subagents@
# localhost` reached this repository's history) -- so the fixture supplies the identity
# the way a real environment is supposed to: declared, not guessed.
new_tmp() {
  tmp="$(mktemp -d)"
  trap 'chmod -R u+w "$tmp" 2>/dev/null || true; rm -rf "$tmp"' EXIT
  export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
  export GIT_AUTHOR_NAME=fixture GIT_AUTHOR_EMAIL=fixture@example.invalid
  export GIT_COMMITTER_NAME=fixture GIT_COMMITTER_EMAIL=fixture@example.invalid
  export GIT_CONFIG_COUNT=4
  export GIT_CONFIG_KEY_0="url.$tmp/up/.insteadOf" GIT_CONFIG_VALUE_0="https://github.com/"
  export GIT_CONFIG_KEY_1="init.defaultBranch" GIT_CONFIG_VALUE_1="main"
  export GIT_CONFIG_KEY_2="user.name" GIT_CONFIG_VALUE_2="fixture"
  export GIT_CONFIG_KEY_3="user.email" GIT_CONFIG_VALUE_3="fixture@example.invalid"
  export TMPDIR="$tmp/scratch"
  mkdir -p "$TMPDIR"
  if [ -n "$case_timings" ]; then
    printf 'START\t%s\n' "$(case_clock)" > "$case_timings"
  fi
}

# The standard fixture: an upstream, a series, a pack, a manifest. Sets the globals the
# scenarios read: root, up, work, series, checkout, base, want_tree.
build_core_fixture() {
  root="$tmp/repo"
  up="$tmp/up/owner/ext.git"
  work="$tmp/work"
  series="$root/yolo-packs/p/patches/ext"
  checkout="$root/.forks/ext"
  mkdir -p "$root/bin" "$root/yolo-packs/p/patches" "$tmp/up/owner"

  git init -q "$work"
  printf 'one\n' > "$work/a.txt"
  git -C "$work" add a.txt
  git -C "$work" commit -qm "upstream: one"
  printf 'two\n' > "$work/b.txt"
  git -C "$work" add b.txt
  git -C "$work" commit -qm "upstream: two"
  git -C "$work" tag v1.0.0
  base="$(git -C "$work" rev-parse HEAD)"
  git clone -q --bare "$work" "$up"
  git -C "$work" remote add upstream "https://github.com/owner/ext.git"
  printf 'patched\n' >> "$work/a.txt"
  git -C "$work" commit -qam "ours: patch a"
  printf 'new\n' > "$work/c.txt"
  git -C "$work" add c.txt
  git -C "$work" commit -qm "ours: add c"
  mkdir "$series"
  git -C "$work" format-patch -q --no-signature --suffix=.patch --base="$base" -o "$series" "$base..HEAD"
  printf 'why we patch ext\n' > "$series/README.md"
  want_tree="$(git -C "$work" rev-parse 'HEAD^{tree}')"

  cat > "$root/yolo-packs/p/pack.json" <<'JSON'
{"name": "p", "contributes": [
  {"kind": "files", "into": ".pi/agent/yolo-patched/ext",
   "source": "git+https://github.com/owner/ext?ref=main", "patches": "patches/ext"},
  {"kind": "config-list", "surface": "pi/settings", "path": "/packages",
   "add": ["~/.pi/agent/yolo-patched/ext"]}
]}
JSON
  cat > "$root/bin/pi-forks.list" <<'LIST'
# fixture manifest
owner/ext  yolo-packs/p/patches/ext
LIST
}

pf() { PI_FORKS_ROOT="$root" PI_FORKS_SERIES_ROOT="$root" bash "$driver" "$@"; }
pf_for() {
  local fixture_root="$1"; shift
  PI_FORKS_ROOT="$fixture_root" PI_FORKS_SERIES_ROOT="$fixture_root" bash "$driver" "$@"
}
run_pf() { if out="$(pf "$@" 2>&1)"; then rc=0; else rc=$?; fi; }
says() { printf '%s' "$out" | grep -q -- "$1"; }
digest() { (cd "$1" && LC_ALL=C ls -A1 | while IFS= read -r f; do printf '%s ' "$f"; cksum < "$f"; done); }
main_tree() { git -C "$checkout" rev-parse 'refs/heads/main^{tree}'; }
first_patch() { LC_ALL=C ls "$series"/*.patch | head -n 1; }

# End this scenario: close its timing file and exit with its own verdict. The runner
# prints the run's summary; a scenario prints only its cases.
finish() {
  if [ -n "$case_timings" ]; then
    printf 'END\t%s\n' "$(case_clock)" >> "$case_timings"
  fi
  if [ "$failures" -ne 0 ]; then
    echo "$failures pi-forks case(s) failed" >&2
    exit 1
  fi
  exit 0
}
