#!/bin/sh
# a pack that declares patch_branch is found through its into, and the readers build the OID the resolution decided.
#
# Scenario: 14-locator. Sourced by tests/pi-forks.test.sh --scenario 14-locator after lib.sh;
# it builds its own fixture in its own temp root, so no case here can see another
# scenario's state.

new_tmp
build_core_fixture
run_pf setup

# The upstream a launch would build has moved onto a release that edits the file the
# series edits, so the merge question has a real conflict to name. The locator cases
# below ask that question of the branch the locator names.
conflict_work="$tmp/up-conflict"
git clone -q "$up" "$conflict_work"
printf 'theirs\n' >> "$conflict_work/a.txt"
git -C "$conflict_work" add a.txt
git -C "$conflict_work" commit -qm "upstream: edit a"
git -C "$conflict_work" tag v1.3.0
git -C "$conflict_work" push -q origin main v1.3.0
git -C "$checkout" fetch -q upstream

# 11. A pack that declares a `patch_branch` locator instead of `patches`. The series
# stays where bin/pi-forks.list names it, and the pack is found through the
# contribution's `into` (`<pack dir>/patches/<last segment of into>`); the branch the
# patch-branch verbs read against -- instead of a hardcoded main -- comes from the
# locator's `?ref=`. The checkout is the patch branch's own repository in the real
# tree, so the branch is a real ref here: one the checkout holds passes, one it does
# not fails by name, and a branch that is not the export fails INV-3.
cp "$root/yolo-packs/p/pack.json" "$tmp/pack.patches.keep"
# The locator names the checkout's own repository (`../../.forks/ext` from the pack
# directory), which is where a patch branch lives: the verbs read the branch the
# locator names there, and resolve it against that repository's origin.
patch_locator_pack() {   # $1: the branch the contribution's patch_branch locator names; $2: its source
  local source="${2:-git+https://github.com/owner/ext?ref=main}"
  cat > "$root/yolo-packs/p/pack.json" <<JSON
{"name": "p", "contributes": [
  {"kind": "files", "into": ".pi/agent/yolo-patched/ext",
   "source": "$source", "patch_branch": "../../.forks/ext?ref=$1"}
]}
JSON
}
run_pf patch-branch verify --fork ext
check "a patches-declaring pack still reads main (INV-3)" "$([ "$rc" = "0" ] && says 'INV-3' && says '\.\.main (INV-3)' && echo 1 || echo 0)"
patch_locator_pack patch/ext
run_pf export --fork ext
check "export resolves the series through the patch_branch declaration" "$([ "$rc" = "0" ] && says 'unchanged' && echo 1 || echo 0)"
patch_locator_pack patch/ext 'git+https://github.com/owner/other?ref=main'
run_pf export --fork ext
check "export reads the source of the pack it found through patch_branch" "$([ "$rc" != "0" ] && says 'declares this series with source' && echo 1 || echo 0)"
patch_locator_pack patch/ext
git -C "$checkout" branch -q patch/ext main
run_pf patch-branch verify --fork ext
check "patch-branch verify reads the branch the locator names" "$([ "$rc" = "0" ] && says '\.\.patch/ext (INV-3)' && echo 1 || echo 0)"
run_pf patch-branch merge-check --fork ext
check "patch-branch merge-check reads the locator's branch, and names it" "$([ "$rc" != "0" ] && says 'patch/ext conflicts with' && says 'a.txt' && echo 1 || echo 0)"
run_pf patch-branch lag --fork ext
check "patch-branch lag reads the locator's branch too" "$([ "$rc" != "0" ] && says 'refused' && says 'patch/ext conflicts with' && echo 1 || echo 0)"
patch_locator_pack patch/absent
run_pf patch-branch verify --fork ext
check "a locator branch the checkout does not hold fails, naming it" "$([ "$rc" != "0" ] && says 'refs/heads/patch/absent' && echo 1 || echo 0)"
run_pf patch-branch merge-check --fork ext
check "merge-check fails on the missing branch rather than falling back to main" "$([ "$rc" != "0" ] && says 'refs/heads/patch/absent' && echo 1 || echo 0)"
patch_locator_pack patch/ext
git -C "$checkout" branch -q -f patch/ext main~1
run_pf patch-branch verify --fork ext
check "a patch branch that is not the export fails (INV-3)" "$([ "$rc" != "0" ] && says 'is not the export of' && says 'patch/ext' && echo 1 || echo 0)"
cp "$tmp/pack.patches.keep" "$root/yolo-packs/p/pack.json"
run_pf patch-branch verify --fork ext
check "restoring the patches declaration puts the branch back on main (INV-3)" "$([ "$rc" = "0" ] && says '\.\.main (INV-3)' && echo 1 || echo 0)"

# 11b. The readers build the OID the resolution decided, never a same-named local
#      branch. Origin's ref is the series' export and the local branch is behind it,
#      so verify passes on origin's tip; then the local branch is ahead, so verify
#      builds it and says the build is unpushed; then the two have diverged, so
#      verify refuses and names both OIDs.
patch_locator_pack patch/ext
git -C "$checkout" update-ref refs/remotes/origin/patch/ext refs/heads/main
git -C "$checkout" branch -q -f patch/ext main~1
run_pf patch-branch verify --fork ext
check "a branch behind origin builds origin's tip, not the local branch" \
  "$([ "$rc" = "0" ] && says '(behind)' && says "building origin's tip" && says '\.\.patch/ext (INV-3)' && echo 1 || echo 0)"
git -C "$checkout" update-ref refs/heads/patch/ext refs/heads/main
git -C "$checkout" update-ref refs/remotes/origin/patch/ext refs/heads/main~1
run_pf patch-branch verify --fork ext
check "a branch ahead of origin builds locally and says the build is unpushed" \
  "$([ "$rc" = "0" ] && says '(ahead)' && says 'unpushed and not reproducible on another machine' && echo 1 || echo 0)"
pb_sibling="$(git -C "$checkout" commit-tree 'refs/heads/main~1^{tree}' -p refs/heads/main~1 -m 'fixture: a sibling of main')"
git -C "$checkout" update-ref refs/remotes/origin/patch/ext "$pb_sibling"
run_pf patch-branch verify --fork ext
check "a diverged branch refuses and names both OIDs" \
  "$([ "$rc" != "0" ] && says '(diverged)' && says "$(git -C "$checkout" rev-parse refs/heads/main)" && says "$pb_sibling" && echo 1 || echo 0)"
git -C "$checkout" update-ref -d refs/remotes/origin/patch/ext
cp "$tmp/pack.patches.keep" "$root/yolo-packs/p/pack.json"
