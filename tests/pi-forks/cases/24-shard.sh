#!/bin/sh
# The sharded runner itself: the same cases pass at one worker and at many, a seeded
# failing case fails the run and is named, two concurrent runs of one scenario share no
# path, and a case name two scenarios both run is refused.
#
# Scenario: 24-shard. Sourced by tests/pi-forks.test.sh --scenario 24-shard after lib.sh;
# it builds its own fixture in its own temp root, so no case here can see another
# scenario's state.

new_tmp

runner="$repo_root/tests/pi-forks.test.sh"
# A small, fast subset: enough scenarios to run on more than one worker, cheap enough
# that running it twice costs seconds. The full-suite equivalence is recorded in
# docs/pi/pi-forks-sharding-2026-11-02.md, not asserted here.
subset="03-series-errors 16-worktree 23-skill"

# Run the runner as a subprocess with the outer run's own environment cleared: the
# outer runner exports PI_FORKS_OUTDIR, and an inner worker writing there would clobber
# the outer run's transcripts.
run_inner() {   # $1 jobs, $2 PI_FORKS_ONLY, $3 PI_FORKS_SEED_FAILURE
  if out="$(PI_FORKS_OUTDIR= PI_FORKS_CASE_TIMINGS= PI_FORKS_CASES_DIR= \
            PI_FORKS_SEED_FAILURE="$3" PI_FORKS_JOBS="$1" PI_FORKS_ONLY="$2" \
            bash "$runner" 2>&1)"; then rc=0; else rc=$?; fi
}

run_inner 1 "$subset" ""
one_rc="$rc"; one_out="$out"
run_inner 3 "$subset" ""
many_rc="$rc"; many_out="$out"
check "the same cases pass at one worker and at many" \
  "$([ "$one_rc" = "0" ] && [ "$many_rc" = "0" ] && \
     [ "$(printf '%s\n' "$one_out" | grep -E '^(ok   |FAIL )' | sort)" = \
       "$(printf '%s\n' "$many_out" | grep -E '^(ok   |FAIL )' | sort)" ] && echo 1 || echo 0)"

seed="a linked worktree's own driver refuses to run"
run_inner 2 "16-worktree" "$seed"
check "a seeded failing case fails the run and is named" \
  "$([ "$rc" != "0" ] && [ "$(printf '%s\n' "$out" | grep -c '^FAIL ')" = "1" ] && \
     printf '%s\n' "$out" | grep -qx "FAIL $seed" && echo 1 || echo 0)"

# Two runs of the same scenario at once: each gets its own temp root, so neither can
# see the other's fixture. A shared path would show up as a red in one of them.
PI_FORKS_OUTDIR= PI_FORKS_CASE_TIMINGS= PI_FORKS_CASES_DIR= PI_FORKS_SEED_FAILURE= \
  PI_FORKS_JOBS=1 PI_FORKS_ONLY=16-worktree bash "$runner" > "$tmp/concurrent-1.out" 2>&1 &
concurrent_1=$!
PI_FORKS_OUTDIR= PI_FORKS_CASE_TIMINGS= PI_FORKS_CASES_DIR= PI_FORKS_SEED_FAILURE= \
  PI_FORKS_JOBS=1 PI_FORKS_ONLY=16-worktree bash "$runner" > "$tmp/concurrent-2.out" 2>&1 &
concurrent_2=$!
concurrent_rc=0
wait "$concurrent_1" || concurrent_rc=$?
wait "$concurrent_2" || concurrent_rc=$?
check "two concurrent runs of one scenario share no path" \
  "$([ "$concurrent_rc" = "0" ] && echo 1 || echo 0)"

# The partition guarantee, exercised: two scenarios that report the same case name are
# refused, so a case cannot be duplicated or shadowed across workers.
dupdir="$tmp/dup-cases"
mkdir -p "$dupdir"
printf 'check "a case that appears twice" 1\n' > "$dupdir/a.sh"
printf 'check "a case that appears twice" 1\n' > "$dupdir/b.sh"
if out="$(PI_FORKS_OUTDIR= PI_FORKS_CASE_TIMINGS= PI_FORKS_SEED_FAILURE= PI_FORKS_JOBS=2 \
          PI_FORKS_CASES_DIR="$dupdir" bash "$runner" 2>&1)"; then rc=0; else rc=$?; fi
check "the runner refuses a case name two scenarios both run" \
  "$([ "$rc" != "0" ] && printf '%s' "$out" | grep -q 'more than once' && echo 1 || echo 0)"

if out="$(PI_FORKS_OUTDIR= PI_FORKS_CASE_TIMINGS= PI_FORKS_CASES_DIR= \
          bash "$runner" --scenario nope 2>&1)"; then rc=0; else rc=$?; fi
check "the runner refuses a scenario it does not have" \
  "$([ "$rc" != "0" ] && printf '%s' "$out" | grep -q 'no such scenario' && echo 1 || echo 0)"

if out="$(PI_FORKS_CASES_DIR= bash "$runner" --list-scenarios 2>&1)"; then rc=0; else rc=$?; fi
check "the runner lists the scenarios it will run" \
  "$([ "$rc" = "0" ] && printf '%s\n' "$out" | grep -qx '01-setup' && \
     printf '%s\n' "$out" | grep -qx '24-shard' && echo 1 || echo 0)"
