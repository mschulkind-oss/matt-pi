#!/bin/sh
# patch-branch status reports the local/origin decision alone: in sync, ahead, behind, diverged, absent, local only.
#
# Scenario: 15-resolution. Sourced by tests/pi-forks.test.sh --scenario 15-resolution after lib.sh;
# it builds its own fixture in its own temp root, so no case here can see another
# scenario's state.

new_tmp

# 14. The resolution itself, in the repository the locator names: `patch-branch
#     status` reports the decision alone, with no verdict. Every combination of the
#     local branch and origin's remote-tracking ref gets its own line.
res_root="$tmp/res-root"
res_origin="$tmp/res-origin.git"
res_work="$tmp/res-work"
mkdir -p "$res_root/bin" "$res_root/yolo-packs/p/patches/ext"
git init -q "$res_root"
printf 'fixture\n' > "$res_root/README"
git -C "$res_root" add -A
git -C "$res_root" commit -qm "fixture: the locator repository"
git init -q --bare "$res_origin"
git -C "$res_root" remote add origin "$res_origin"
git -C "$res_root" checkout -q -b patch/ext
git -C "$res_root" commit -q --allow-empty -m "patch: the first commit"
pb_one="$(git -C "$res_root" rev-parse refs/heads/patch/ext)"
git -C "$res_root" push -q origin refs/heads/patch/ext
git -C "$res_root" fetch -q origin
git clone -q "$res_origin" "$res_work"
cat > "$res_root/yolo-packs/p/pack.json" <<'JSON'
{"name": "p", "contributes": [
  {"kind": "files", "into": ".pi/agent/yolo-patched/ext",
   "source": "git+https://github.com/owner/ext?ref=main", "patch_branch": "../..?ref=patch/ext"}
]}
JSON
cat > "$res_root/bin/pi-forks.list" <<'LIST'
owner/ext  yolo-packs/p/patches/ext
LIST
res_run() { if out="$(pf_for "$res_root" patch-branch status --fork ext 2>&1)"; then rc=0; else rc=$?; fi; }
short_oid() { printf '%s' "$1" | cut -c1-9; }

res_run
check "equal OIDs resolve in sync and build that OID" \
  "$([ "$rc" = "0" ] && says '(in sync)' && says "refs/heads/patch/ext @ $(short_oid "$pb_one")" && echo 1 || echo 0)"
check "the resolved OID is the same tree on another machine that has it" \
  "$([ "$(git -C "$res_root" rev-parse "$pb_one^{tree}")" = "$(git -C "$res_work" rev-parse "$pb_one^{tree}")" ] && echo 1 || echo 0)"

git -C "$res_root" commit -q --allow-empty -m "patch: an unpushed commit"
pb_two="$(git -C "$res_root" rev-parse refs/heads/patch/ext)"
res_run
check "a local branch ahead of origin builds locally and says it is unpushed" \
  "$([ "$rc" = "0" ] && says '(ahead)' && says '1 commit(s) over origin/patch/ext' && says 'unpushed and not reproducible on another machine' && echo 1 || echo 0)"

# Move origin to pb_two, then put the local branch back at pb_one: local is behind.
git -C "$res_root" push -q origin refs/heads/patch/ext
git -C "$res_root" update-ref refs/heads/patch/ext "$pb_one"
git -C "$res_root" fetch -q origin
res_run
check "a local branch behind origin builds origin's OID and says so" \
  "$([ "$rc" = "0" ] && says "refs/remotes/origin/patch/ext @ $(short_oid "$pb_two")" && says '(behind)' && says '1 commit(s) behind' && says "building origin's tip" && echo 1 || echo 0)"

git -C "$res_root" commit -q --allow-empty -m "patch: a commit that diverges"
pb_three="$(git -C "$res_root" rev-parse refs/heads/patch/ext)"
res_run
check "a diverged local branch refuses and names both OIDs" \
  "$([ "$rc" != "0" ] && says '(diverged)' && says "$pb_three" && says "$pb_two" && echo 1 || echo 0)"

git -C "$res_root" checkout -q main
git -C "$res_root" branch -q -D patch/ext
res_run
check "with no local branch, origin's ref is built" \
  "$([ "$rc" = "0" ] && says '(no local branch)' && says "refs/remotes/origin/patch/ext @ $(short_oid "$pb_two")" && echo 1 || echo 0)"

git -C "$res_origin" update-ref -d refs/heads/patch/ext
git -C "$res_root" update-ref -d refs/remotes/origin/patch/ext
res_run
check "with neither ref, the refusal names the exact fetch command" \
  "$([ "$rc" != "0" ] && says '(absent)' && says "git -C $res_root fetch origin +refs/heads/patch/ext:refs/remotes/origin/patch/ext" && echo 1 || echo 0)"

git -C "$res_root" branch patch/ext "$pb_one"
res_run
check "a local branch origin has no remote-tracking ref for is built, and named unpushed" \
  "$([ "$rc" = "0" ] && says '(local only)' && says 'unpushed and not reproducible on another machine' && echo 1 || echo 0)"

git -C "$res_root" branch -q -D patch/ext
git -C "$res_root" remote remove origin
res_run
check "a repository with no origin remote says so instead of printing a fetch that cannot run" \
  "$([ "$rc" != "0" ] && says '(absent)' && says 'has no origin remote to compare with' && echo 1 || echo 0)"
