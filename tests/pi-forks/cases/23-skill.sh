#!/bin/sh
# the evergreen skill names only commands the driver has, and the timing hook records a case when asked.
#
# Scenario: 23-skill. Sourced by tests/pi-forks.test.sh --scenario 23-skill after lib.sh;
# it builds its own fixture in its own temp root, so no case here can see another
# scenario's state.

new_tmp

# 22. The evergreen skill names only commands the driver still has, and documents the
#     one-command drift path and the per-pack series check.
skill="$repo_root/.agents/skills/fork-series-evergreen/SKILL.md"
skill_verbs="$(sed -n 's/.*bin\/pi-forks \([a-z][a-z-]*\).*/\1/p' "$skill" | sort -u)"
driver_verbs="$(sed -n 's/^  \([a-z][a-z-]*\)) .*/\1/p' "$driver" | sort -u)"
missing_verbs=""
for v in $skill_verbs; do
  printf '%s\n' "$driver_verbs" | grep -qx "$v" || missing_verbs="$missing_verbs $v"
done
check "the evergreen skill names only commands the driver has" \
  "$([ -z "$missing_verbs" ] && echo 1 || echo 0)"
check "the skill documents the one-command drift path" \
  "$(grep -q 'bin/pi-forks rebase' "$skill" && echo 1 || echo 0)"
check "the skill documents the per-pack series check" \
  "$(grep -q 'bin/pi-forks series-check' "$skill" && echo 1 || echo 0)"

# The timing hook is a measurement path, not a behavior change: with the variable
# unset nothing is written. This case proves the hook writes a line when it is asked,
# using its own file so the run's own timings stay clean.
probe_timings="$tmp/timing-probe"
( case_timings="$probe_timings"; check "timing probe" 1 ) >/dev/null 2>&1
check "the timing hook records a case when asked" \
  "$([ -s "$probe_timings" ] && echo 1 || echo 0)"
