#!/bin/sh
# patch-branch lag reports current, behind, stale or refused in upstream releases, and names the release it consulted.
#
# Scenario: 13-lag. Sourced by tests/pi-forks.test.sh --scenario 13-lag after lib.sh;
# it builds its own fixture in its own temp root, so no case here can see another
# scenario's state.

new_tmp

# 10. `patch-branch lag`: how far behind the upstream a launch would build a series is, in
# upstream RELEASES (design.md §7, YC-5). One fixture walks the whole scale: the base
# itself is a release (current, 0), one release on (behind, still 0 -- the launch warns
# and merges), then `stale-after` or more (stale, non-zero -- someone owes it an
# advance). A conflicting candidate is `refused` whatever the releases say, a pinned
# `?ref=` and `follow: head` build no release and say which they are, and an unreadable
# series fails rather than reporting a state it cannot know.
lag_root="$tmp/lag-root"
lag_work="$tmp/lag-work"
lag_up="$tmp/up/owner/lag.git"
lag_series="$lag_root/yolo-packs/p/patches/lag"
mkdir -p "$lag_root/bin" "$lag_root/yolo-packs/p/patches" "$(dirname "$lag_up")"
git init -q "$lag_work"
printf 'base\n' > "$lag_work/shared.txt"
git -C "$lag_work" add shared.txt
git -C "$lag_work" commit -qm 'upstream: base'
lag_base="$(git -C "$lag_work" rev-parse HEAD)"
git -C "$lag_work" tag v1.0.0        # the series' base IS a release, so nothing is newer
git clone -q --bare "$lag_work" "$lag_up"
git -C "$lag_work" remote add upstream 'https://github.com/owner/lag.git'
git -C "$lag_work" checkout -q -b ours "$lag_base"
printf 'ours\n' >> "$lag_work/shared.txt"
git -C "$lag_work" commit -qam 'ours: edit shared'
mkdir -p "$lag_series"
git -C "$lag_work" format-patch -q --no-signature --suffix=.patch --base="$lag_base" -o "$lag_series" "$lag_base..HEAD"
printf 'owner/lag  yolo-packs/p/patches/lag\n' > "$lag_root/bin/pi-forks.list"
lag_pack() {   # $1: the contribution's `follow` (empty for none), $2: its `source`
  local followfield=""
  [ -z "$1" ] || followfield="$(printf ',\n   "follow": "%s"' "$1")"
  cat > "$lag_root/yolo-packs/p/pack.json" <<JSON
{"name": "p", "contributes": [
  {"kind": "files", "into": ".pi/agent/yolo-patched/lag",
   "source": "$2", "patches": "patches/lag"$followfield}
]}
JSON
}
# A release on upstream's main, pushed with main: the checkout's ref is one fetch behind.
lag_release() {   # $1: the file it adds, $2: its tag, $3: -a for an annotated tag
  git -C "$lag_work" checkout -q main
  printf '%s\n' "$1" > "$lag_work/$1.txt"
  git -C "$lag_work" add "$1.txt"
  git -C "$lag_work" commit -qm "upstream: $1"
  if [ "${3:-}" = "-a" ]; then
    git -C "$lag_work" tag -a "$2" -m "$2"
  else
    git -C "$lag_work" tag "$2"
  fi
  git -C "$lag_work" push -q "$lag_up" main "$2"
}
lag_run() {
  if out="$(pf_for "$lag_root" patch-branch lag --fork lag 2>&1)"; then rc=0; else rc=$?; fi
}
lag_pack '' 'git+https://github.com/owner/lag?ref=main'
pf_for "$lag_root" setup --fork lag >/dev/null
lag_run
check "zero releases after the base is current, and exits 0" "$([ "$rc" = "0" ] && says 'current' && says '0 releases' && echo 1 || echo 0)"
check "the state names the release a launch would build" "$(says 'refs/tags/v1.0.0' && says 'the followed release on upstream/main' && echo 1 || echo 0)"

lag_release released v1.1.0
pf_for "$lag_root" patch-branch fetch --fork lag >/dev/null
lag_run
check "one release on is behind, naming it, and still exits 0" "$([ "$rc" = "0" ] && says 'behind' && says '1 release after' && says 'refs/tags/v1.1.0' && echo 1 || echo 0)"

# Two more, one of them an ANNOTATED tag carrying build metadata: yolo reads such a
# name as its core version, so the bridge must count it as a release (a tag it cannot
# read would make the count 2, and the target a different tag).
lag_release annotated 'v1.2.0+build.7' -a
lag_release latest v1.3.0
pf_for "$lag_root" patch-branch fetch --fork lag >/dev/null
lag_run
check "stale-after (2) releases or more is stale, names them, and exits non-zero" "$([ "$rc" != "0" ] && says 'stale' && says '3 releases after' && says 'stale after 2' && echo 1 || echo 0)"
check "and names every release between the base and the newest, build metadata read" "$(says 'refs/tags/v1.1.0' && says 'refs/tags/v1.2.0+build.7' && says 'refs/tags/v1.3.0' && echo 1 || echo 0)"
check "the newest release, not the base, is the upstream it consulted" "$(says 'merges main cleanly' && says 'refs/tags/v1.3.0' && echo 1 || echo 0)"

# release:<prefix> is yolo's other release form (follow.go): the prefix heads the tag
# name, so release:v reads the same v-led tags plain release does -- the same state and
# the same upstream, which is what a resolver that agrees with the launcher must say.
lag_pack 'release:v' 'git+https://github.com/owner/lag?ref=main'
lag_run
check "release:<prefix> follows the same release a plain release rule does" "$([ "$rc" != "0" ] && says 'stale' && says '3 releases after' && says 'refs/tags/v1.3.0' && echo 1 || echo 0)"
lag_pack 'release:' 'git+https://github.com/owner/lag?ref=main'
lag_run
check "an empty release: prefix is refused, not guessed" "$([ "$rc" != "0" ] && says 'not one this bridge resolves' && echo 1 || echo 0)"
lag_pack '' 'git+https://github.com/owner/lag?ref=main'

# A pinned ?ref= and follow: head build no release, so the four states do not describe
# them: they report current -- nothing is owed -- and say which they are. The real tree
# has both (the pinned automode and pi-extensions packs, and background-tasks under head).
lag_pack '' "git+https://github.com/owner/lag?ref=$lag_base"
lag_run
check "a pinned ?ref= builds no release: current, and the line names the pin" "$([ "$rc" = "0" ] && says 'current' && says 'pinned' && says 'the pinned ref' && echo 1 || echo 0)"
lag_pack 'head' 'git+https://github.com/owner/lag?ref=main'
lag_run
check "follow: head builds the branch tip: current, and the line names the rule" "$([ "$rc" = "0" ] && says 'current' && says 'follow: head' && says 'the followed branch' && echo 1 || echo 0)"

# Task 1's decision, in the lag verdict too: a release rule cannot be answered without
# the series' base, so an unreadable series is a failure and never a green state.
lag_pack '' 'git+https://github.com/owner/lag?ref=main'
mv "$lag_series" "$lag_series.aside"
lag_run
check "an unreadable series fails the lag verdict rather than reporting a state" "$([ "$rc" != "0" ] && says 'unreadable series' && echo 1 || echo 0)"
mv "$lag_series.aside" "$lag_series"

# A conflicting candidate is a Tier 2 refusal whatever the releases say, and the merge
# question is the one `patch-branch merge-check` asks -- asked once, through patch_branch_merges. It
# is pushed last, because it also puts the conflict on the followed branch tip.
git -C "$lag_work" checkout -q main
printf 'theirs\n' >> "$lag_work/shared.txt"
git -C "$lag_work" commit -qam 'upstream: edit shared too'
git -C "$lag_work" tag v1.4.0
git -C "$lag_work" push -q "$lag_up" main v1.4.0
pf_for "$lag_root" patch-branch fetch --fork lag >/dev/null
lag_run
check "a conflicting candidate is refused, naming the paths, not stale" "$([ "$rc" != "0" ] && says 'refused' && says 'shared.txt' && ! says 'stale' && echo 1 || echo 0)"
