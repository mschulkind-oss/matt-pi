#!/bin/sh
# patch-branch published proves the branch the REMOTE holds is the series: same tree and same patch ids.
#
# Scenario: 19-published. Sourced by tests/pi-forks.test.sh --scenario 19-published after lib.sh;
# it builds its own fixture in its own temp root, so no case here can see another
# scenario's state.

new_tmp

# 16. `patch-branch published` proves the branch the REMOTE holds is that series. It
#     asks the remote by name -- never a local branch, never a remote-tracking ref --
#     checks the published tip out in a clean clone, replays the series at its base in
#     another, and requires the same tree AND the same patch ids. A branch that is not
#     published, does not carry the series' base, carries a different tree, or reaches
#     the right tree through different commits fails by name.
pub_root="$tmp/pub-root"
pub_origin="$tmp/pub-origin.git"
mkdir -p "$pub_root/bin" "$pub_root/yolo-packs/p/patches/ext"
git init -q "$pub_root"
printf 'fixture\n' > "$pub_root/README"
git -C "$pub_root" add -A
git -C "$pub_root" commit -qm "fixture: the repository that holds the branch"
git init -q --bare "$pub_origin"
git -C "$pub_root" remote add origin "$pub_origin"
git -C "$pub_root" checkout -q -b work
printf 'one\n' > "$pub_root/a.txt"
git -C "$pub_root" add a.txt
git -C "$pub_root" commit -qm "upstream: the base"
pub_base="$(git -C "$pub_root" rev-parse HEAD)"
printf 'patched\n' >> "$pub_root/a.txt"
git -C "$pub_root" commit -qam "ours: patch a"
printf 'new\n' > "$pub_root/b.txt"
git -C "$pub_root" add b.txt
git -C "$pub_root" commit -qm "ours: add b"
git -C "$pub_root" format-patch -q --no-signature --suffix=.patch --base="$pub_base" \
  -o "$pub_root/yolo-packs/p/patches/ext" "$pub_base..HEAD"
# The commit the series was exported from: the branch must be THAT tip, not a later
# fixture commit, or it carries files the series never described.
pub_export="$(git -C "$pub_root" rev-parse HEAD)"
pub_tree="$(git -C "$pub_root" rev-parse 'HEAD^{tree}')"
cat > "$pub_root/yolo-packs/p/pack.json" <<'JSON'
{"name": "p", "contributes": [
  {"kind": "files", "into": ".pi/agent/yolo-patched/ext",
   "source": "git+https://github.com/owner/ext?ref=main", "patches": "patches/ext"}
]}
JSON
cat > "$pub_root/bin/pi-forks.list" <<'LIST'
owner/ext  yolo-packs/p/patches/ext
LIST
git -C "$pub_root" add -A
git -C "$pub_root" commit -qm "fixture: the series and the pack that declares it"
git -C "$pub_root" branch patch/ext "$pub_export"
git -C "$pub_root" push -q origin refs/heads/patch/ext
pub_run() { if out="$(pf_for "$pub_root" patch-branch published --fork ext 2>&1)"; then rc=0; else rc=$?; fi; }
pub_tip="$(git -C "$pub_root" rev-parse patch/ext)"
pub_run
check "a published branch that is the series passes" "$([ "$rc" = "0" ] && says 'ok' && echo 1 || echo 0)"
check "and it names the published ref and the remote it asked" \
  "$(says "published: refs/heads/patch/ext @ $(printf '%s' "$pub_tip" | cut -c1-9) on origin" && echo 1 || echo 0)"
check "and it reports the two trees it compared" \
  "$(says "tree     : $(printf '%s' "$pub_tree" | cut -c1-9) published, $(printf '%s' "$pub_tree" | cut -c1-9) replayed" && echo 1 || echo 0)"
check "and the summary counts the series it proved" \
  "$(says 'patch branches: 1 published and replayed to their series, 0 failing' && echo 1 || echo 0)"

# Not published: the local branch is still there, and must not stand in for the remote.
git -C "$pub_origin" update-ref -d refs/heads/patch/ext
pub_run
check "a branch the remote does not hold fails, even with a local branch" \
  "$([ "$rc" != "0" ] && says 'refs/heads/patch/ext is not on origin' && says 'bin/patch-branches-publish' && echo 1 || echo 0)"
git -C "$pub_root" push -q origin refs/heads/patch/ext

# A published branch that does not carry the series' base cannot be its export.
pub_orphan="$(git -C "$pub_root" commit-tree "$pub_tree" -m 'fixture: a history with no base')"
git -C "$pub_root" push -q -f origin "$pub_orphan:refs/heads/patch/ext"
pub_run
check "a branch whose history lacks the series' base fails" \
  "$([ "$rc" != "0" ] && says "the series' base $(printf '%s' "$pub_base" | cut -c1-9) is not in the published branch's history" && echo 1 || echo 0)"
git -C "$pub_root" push -q -f origin "refs/heads/patch/ext:refs/heads/patch/ext"

# A published branch carrying a different tree is not the series.
git -C "$pub_root" push -q -f origin "$pub_export~1:refs/heads/patch/ext"
pub_run
check "a published branch with a different tree fails, naming both trees" \
  "$([ "$rc" != "0" ] && says "the published tree $(git -C "$pub_root" rev-parse "$pub_export~1^{tree}" | cut -c1-9) is not the series' replay tree $(printf '%s' "$pub_tree" | cut -c1-9)" && echo 1 || echo 0)"

# The right tree through the wrong commits: an extra empty commit keeps the tree and
# changes what the branch carries, so the patch ids cannot pair up.
# commit-tree keeps the fixture's working tree alone: checking the old tip out would
# remove the manifest and the series from the tree the driver reads.
pub_empty="$(git -C "$pub_root" commit-tree "$pub_tree" -p "$pub_export" -m 'fixture: an empty commit on the branch')"
git -C "$pub_root" push -q -f origin "$pub_empty:refs/heads/patch/ext"
pub_run
check "a branch that reaches the right tree through other commits fails" \
  "$([ "$rc" != "0" ] && says "does not carry this series' patches" && echo 1 || echo 0)"
