#!/bin/sh
# the pack's follow rule: the newest release containing the base, release:<prefix>, a pinned ?ref=, and follow: head.
#
# Scenario: 10-follow. Sourced by tests/pi-forks.test.sh --scenario 10-follow after lib.sh;
# it builds its own fixture in its own temp root, so no case here can see another
# scenario's state.

new_tmp

# 8. The release and the branch tip DISAGREE: the tip edits the file our series edits,
# while the newest release containing the base does not -- so a merge-check that asked
# the tip reports a conflict for a tree nothing builds. This is the pi-subagents shape
# (its tip names 5 paths; its followed release v0.77.0 is clean). The fixture also
# holds a NEWER tag on a line that does not contain the base: the rule reads ancestry,
# so that tag is never a candidate, and choosing it would show up as a conflict.
dev_root="$tmp/release-root"
dev_work="$tmp/release-work"
dev_up="$tmp/up/owner/release.git"
dev_series="$dev_root/yolo-packs/p/patches/release"
mkdir -p "$dev_root/bin" "$dev_root/yolo-packs/p/patches" "$(dirname "$dev_up")"
git init -q "$dev_work"
printf 'ancient\n' > "$dev_work/ancient.txt"
git -C "$dev_work" add ancient.txt
git -C "$dev_work" commit -qm 'upstream: ancient'
dev_ancient="$(git -C "$dev_work" rev-parse HEAD)"
printf 'base\n' > "$dev_work/shared.txt"
git -C "$dev_work" add shared.txt
git -C "$dev_work" commit -qm 'upstream: base'
dev_base="$(git -C "$dev_work" rev-parse HEAD)"
printf 'release\n' > "$dev_work/released.txt"
git -C "$dev_work" add released.txt
git -C "$dev_work" commit -qm 'upstream: release work'
git -C "$dev_work" tag v1.0.0
printf 'theirs\n' > "$dev_work/shared.txt"
git -C "$dev_work" commit -qam 'upstream: tip edits shared'
git -C "$dev_work" checkout -q -b old "$dev_ancient"
printf 'old\n' > "$dev_work/shared.txt"
git -C "$dev_work" add shared.txt
git -C "$dev_work" commit -qm 'upstream: old line edits shared'
git -C "$dev_work" tag v9.9.9
dev_old="$(git -C "$dev_work" rev-parse HEAD)"
git -C "$dev_work" checkout -q main
git clone -q --bare "$dev_work" "$dev_up"
git -C "$dev_work" remote add upstream 'https://github.com/owner/release.git'
git -C "$dev_work" checkout -q -b ours "$dev_base"
printf 'ours\n' > "$dev_work/shared.txt"
git -C "$dev_work" add shared.txt
git -C "$dev_work" commit -qm 'ours: edit shared'
mkdir -p "$dev_series"
git -C "$dev_work" format-patch -q --no-signature --suffix=.patch --base="$dev_base" -o "$dev_series" "$dev_base..HEAD"
printf 'owner/release  yolo-packs/p/patches/release\n' > "$dev_root/bin/pi-forks.list"
cat > "$dev_root/yolo-packs/p/pack.json" <<'JSON'
{"name": "p", "contributes": [
  {"kind": "files", "into": ".pi/agent/yolo-patched/release",
   "source": "git+https://github.com/owner/release", "patches": "patches/release"}
]}
JSON
pf_for "$dev_root" setup --fork release >/dev/null
if out="$(pf_for "$dev_root" patch-branch merge-check --fork release 2>&1)"; then rc=0; else rc=$?; fi
check "with the tip and the release disagreeing, merge-check follows the release" "$([ "$rc" = "0" ] && says 'refs/tags/v1.0.0' && says 'the followed release' && echo 1 || echo 0)"
check "and the newer tag that does not contain the base is never chosen" "$(says 'v9.9.9' && echo 0 || echo 1)"
if out="$(pf_for "$dev_root" patch-branch merge-check --fork release --tip 2>&1)"; then rc=0; else rc=$?; fi
check "--tip shows the conflict the branch tip really has" "$([ "$rc" != "0" ] && says 'refs/remotes/upstream/main' && says 'shared.txt' && echo 1 || echo 0)"
mv "$dev_series" "$dev_series.aside"
if out="$(pf_for "$dev_root" patch-branch merge-check --fork release 2>&1)"; then rc=0; else rc=$?; fi
check "a release question an unreadable series cannot answer fails rather than greens" "$([ "$rc" != "0" ] && says 'unreadable series' && echo 1 || echo 0)"
mv "$dev_series.aside" "$dev_series"
cat > "$dev_root/yolo-packs/p/pack.json" <<'JSON'
{"name": "p", "contributes": [
  {"kind": "files", "into": ".pi/agent/yolo-patched/release",
   "source": "git+https://github.com/owner/release?ref=main", "patches": "patches/release"}
]}
JSON
if out="$(pf_for "$dev_root" patch-branch merge-check --fork release 2>&1)"; then rc=0; else rc=$?; fi
check "explicit ?ref=main without follow follows the branch tip" "$([ "$rc" != "0" ] && says 'the followed branch' && says 'shared.txt' && echo 1 || echo 0)"
cat > "$dev_root/yolo-packs/p/pack.json" <<'JSON'
{"name": "p", "contributes": [
  {"kind": "files", "into": ".pi/agent/yolo-patched/release",
   "source": "git+https://github.com/owner/release?ref=main", "patches": "patches/release",
   "follow": "head"}
]}
JSON
if out="$(pf_for "$dev_root" patch-branch merge-check --fork release 2>&1)"; then rc=0; else rc=$?; fi
check "a pack that declares follow: head is asked its branch, and the verdict says so" "$([ "$rc" != "0" ] && says 'the followed branch' && says 'shared.txt' && echo 1 || echo 0)"
cat > "$dev_root/yolo-packs/p/pack.json" <<JSON
{"name": "p", "contributes": [
  {"kind": "files", "into": ".pi/agent/yolo-patched/release",
   "source": "git+https://github.com/owner/release?ref=$dev_old", "patches": "patches/release",
   "follow": "release"}
]}
JSON
if out="$(pf_for "$dev_root" patch-branch merge-check --fork release 2>&1)"; then rc=0; else rc=$?; fi
check "a pinned ?ref= is the target whatever follow says, named as the pinned ref" "$([ "$rc" != "0" ] && says "$dev_old" && says 'the pinned ref' && says 'shared.txt' && echo 1 || echo 0)"
cat > "$dev_root/yolo-packs/p/pack.json" <<'JSON'
{"name": "p", "contributes": [
  {"kind": "files", "into": ".pi/agent/yolo-patched/release",
   "source": "git+https://github.com/owner/release?ref=main", "patches": "patches/release",
   "follow": "release:v"}
]}
JSON
if out="$(pf_for "$dev_root" patch-branch merge-check --fork release 2>&1)"; then rc=0; else rc=$?; fi
check "release:<prefix> reads the version off <prefix><semver>, as yolo's TagVersion does" "$([ "$rc" = "0" ] && says 'refs/tags/v1.0.0' && says 'the followed release' && echo 1 || echo 0)"
cat > "$dev_root/yolo-packs/p/pack.json" <<'JSON'
{"name": "p", "contributes": [
  {"kind": "files", "into": ".pi/agent/yolo-patched/release",
   "source": "git+https://github.com/owner/release?ref=main", "patches": "patches/release",
   "follow": "release:"}
]}
JSON
if out="$(pf_for "$dev_root" patch-branch merge-check --fork release 2>&1)"; then rc=0; else rc=$?; fi
check "an empty release: prefix is refused, not guessed (yolo refuses it too)" "$([ "$rc" != "0" ] && says 'not one this bridge resolves' && echo 1 || echo 0)"
cat > "$dev_root/yolo-packs/p/pack.json" <<'JSON'
{"name": "p", "contributes": [
  {"kind": "files", "into": ".pi/agent/yolo-patched/release",
   "source": "git+https://github.com/owner/release?ref=main", "patches": "patches/release",
   "follow": "releases"}
]}
JSON
if out="$(pf_for "$dev_root" patch-branch merge-check --fork release 2>&1)"; then rc=0; else rc=$?; fi
check "a follow rule this bridge does not resolve is refused, not guessed" "$([ "$rc" != "0" ] && says 'not one this bridge resolves' && echo 1 || echo 0)"
