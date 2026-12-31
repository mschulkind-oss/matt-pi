#!/bin/sh
# rebase is the one-command drift path, and series-check asks yolo per pack, never the workspace root.
#
# Scenario: 22-rebase. Sourced by tests/pi-forks.test.sh --scenario 22-rebase after lib.sh;
# it builds its own fixture in its own temp root, so no case here can see another
# scenario's state.

new_tmp

# 20. `rebase` is the one-command drift path: fetch the upstream a launch would build,
#     rebase main onto it, re-export the series at the new base, and verify. A conflict
#     is aborted and the exact commands are printed, so no half-rebased tree is left.
rb_root="$tmp/rebase-repo"
rb_up="$tmp/up/owner2/ext.git"
rb_work="$tmp/rebase-work"
rb_series="$rb_root/yolo-packs/p/patches/ext"
rb_checkout="$rb_root/.forks/ext"
mkdir -p "$rb_root/bin" "$rb_root/yolo-packs/p/patches" "$tmp/up/owner2"
git init -q "$rb_work"
printf 'one\n' > "$rb_work/a.txt"
git -C "$rb_work" add a.txt
git -C "$rb_work" commit -qm "upstream: one"
rb_base="$(git -C "$rb_work" rev-parse HEAD)"
git -C "$rb_work" tag v1.0.0
git clone -q --bare "$rb_work" "$rb_up"
git -C "$rb_work" remote add upstream "https://github.com/owner2/ext.git"
# Our patch lives on its own branch, so the upstream releases below are built from
# the base and never contain it.
git -C "$rb_work" checkout -q -b ours
printf 'patched\n' >> "$rb_work/a.txt"
git -C "$rb_work" commit -qam "ours: patch a"
mkdir "$rb_series"
git -C "$rb_work" format-patch -q --no-signature --suffix=.patch --base="$rb_base" -o "$rb_series" "$rb_base..ours"
git -C "$rb_work" checkout -q main
cat > "$rb_root/yolo-packs/p/pack.json" <<'JSON'
{"name": "p", "contributes": [
  {"kind": "files", "into": ".pi/agent/yolo-patched/ext",
   "source": "git+https://github.com/owner2/ext", "patches": "patches/ext"}
]}
JSON
printf 'owner2/ext  yolo-packs/p/patches/ext\n' > "$rb_root/bin/pi-forks.list"
run_rb() { if out="$(pf_for "$rb_root" "$@" 2>&1)"; then rc=0; else rc=$?; fi; }
run_rb setup --fork ext
check "rebase fixture: setup materializes the series" "$([ "$rc" = "0" ] && echo 1 || echo 0)"

# A newer upstream release, containing the series' base.
printf 'two\n' > "$rb_work/b.txt"
git -C "$rb_work" add b.txt
git -C "$rb_work" commit -qm "upstream: two"
git -C "$rb_work" tag v1.1.0
rb_target="$(git -C "$rb_work" rev-parse HEAD)"
git -C "$rb_work" push -q "$rb_up" main --tags
run_rb rebase --fork ext
check "rebase exits 0 on a clean drift" "$([ "$rc" = "0" ] && echo 1 || echo 0)"
check "rebase names the target it rebased onto" "$(says 'rebase   :' && says 'refs/tags/v1.1.0' && echo 1 || echo 0)"
check "rebase re-exports the series at the new base" \
  "$([ "$(sed -n 's/^base-commit: //p' "$rb_series"/0001-*.patch | head -n 1)" = "$rb_target" ] && echo 1 || echo 0)"
check "rebase leaves main based on the new target" \
  "$(git -C "$rb_checkout" merge-base --is-ancestor "$rb_target" main && echo 1 || echo 0)"
check "rebase verifies the replay" "$(says 'ok       : the series replays to main' && echo 1 || echo 0)"
check "rebase keeps the patch's change" "$(grep -q '^+patched$' "$rb_series"/0001-*.patch && echo 1 || echo 0)"

# The real command, when this machine has it: the per-pack form is the one that
# ignores a lane checkout, and the fixture's upstream is a local bare repo, so this
# fetches nothing from the network. The broken symlink is created here, before the
# conflicting release below, so the series is still current when yolo asks.
mkdir -p "$rb_root/.forks/lanes/stale/ext"
ln -s /nonexistent/package "$rb_root/.forks/lanes/stale/ext/broken"
if command -v yolo >/dev/null 2>&1; then
  if out="$(cd "$rb_root" && yolo pack series check "$rb_root/yolo-packs/p" 2>&1)"; then rc=0; else rc=$?; fi
  check "the real yolo pack series check exits 0 on the pack dir with a broken lane symlink" \
    "$([ "$rc" = "0" ] && echo 1 || echo 0)"
fi

# A lane's own checkout rebases the same way, and the shared cache follows the
# rewrite: a rebase is not a fast-forward, so the cache would otherwise be left on
# the old base and the next lane would copy it.
run_rb setup --lane lane1 --fork ext
check "rebase fixture: a lane checkout materializes" "$([ "$rc" = "0" ] && echo 1 || echo 0)"
printf 'three\n' > "$rb_work/c.txt"
git -C "$rb_work" add c.txt
git -C "$rb_work" commit -qm "upstream: three"
git -C "$rb_work" tag v1.1.1
rb_lane_target="$(git -C "$rb_work" rev-parse HEAD)"
git -C "$rb_work" push -q "$rb_up" main --tags
run_rb rebase --lane lane1 --fork ext
check "rebase --lane exits 0 on a clean drift" "$([ "$rc" = "0" ] && echo 1 || echo 0)"
check "rebase --lane leaves the lane on the new target" \
  "$(git -C "$rb_root/.forks/lanes/lane1/ext" merge-base --is-ancestor "$rb_lane_target" main && echo 1 || echo 0)"
check "rebase --lane moves the shared cache to the lane's rewrite" \
  "$([ "$(git -C "$rb_root/.forks/ext" rev-parse refs/heads/main)" = "$(git -C "$rb_root/.forks/lanes/lane1/ext" rev-parse refs/heads/main)" ] && echo 1 || echo 0)"

# A conflicting upstream release: the same line our patch changes.
printf 'upstream changed this line\n' > "$rb_work/a.txt"
git -C "$rb_work" commit -qam "upstream: change a"
git -C "$rb_work" tag v1.2.0
git -C "$rb_work" push -q "$rb_up" main --tags
rb_before="$(git -C "$rb_checkout" rev-parse refs/heads/main)"
run_rb rebase --fork ext
check "rebase fails on a conflict" "$([ "$rc" != "0" ] && echo 1 || echo 0)"
check "rebase says it aborted, so the checkout is unchanged" \
  "$(says 'stopped on a conflict, and was aborted' && echo 1 || echo 0)"
check "rebase names the exact git commands" \
  "$(says "git -C $rb_checkout rebase --onto" && says 'bin/pi-forks export --force --fork ext' && says 'bin/pi-forks check --fork ext' && echo 1 || echo 0)"
check "rebase leaves main where it was" "$([ "$(git -C "$rb_checkout" rev-parse refs/heads/main)" = "$rb_before" ] && echo 1 || echo 0)"
check "rebase leaves no rebase in progress" \
  "$([ ! -d "$rb_checkout/.git/rebase-merge" ] && [ ! -d "$rb_checkout/.git/rebase-apply" ] && echo 1 || echo 0)"
check "rebase leaves the tree clean" "$([ "$(git -C "$rb_checkout" status --porcelain | wc -l | tr -d ' ')" = "0" ] && echo 1 || echo 0)"

# 21. `series-check` names each pack directory and never the workspace root, so a
#     broken symlink in a lane checkout cannot fail the check for every other pack.
#     The broken symlink is created before the conflicting release below, so the series
#     is still current when yolo asks.
mkdir -p "$tmp/fakebin"
cat > "$tmp/fakebin/yolo" <<'SH'
#!/bin/sh
printf '%s\n' "$*" >> "$YOLO_CALLS"
exit 0
SH
chmod +x "$tmp/fakebin/yolo"
: > "$tmp/yolo-calls"
if out="$(YOLO_CALLS="$tmp/yolo-calls" PATH="$tmp/fakebin:$PATH" pf_for "$rb_root" series-check --fork ext 2>&1)"; then rc=0; else rc=$?; fi
check "series-check exits 0 with a broken symlink in a lane checkout" "$([ "$rc" = "0" ] && echo 1 || echo 0)"
check "series-check asks yolo about the pack directory" \
  "$(grep -qx "pack series check $rb_root/yolo-packs/p" "$tmp/yolo-calls" && echo 1 || echo 0)"
check "series-check never asks yolo about the workspace root" \
  "$(! grep -qx "pack series check $rb_root" "$tmp/yolo-calls" && echo 1 || echo 0)"
check "series-check asks once per pack" "$([ "$(wc -l < "$tmp/yolo-calls" | tr -d ' ')" = "1" ] && echo 1 || echo 0)"
check "series-check leaves the lane checkout alone" "$([ -L "$rb_root/.forks/lanes/stale/ext/broken" ] && echo 1 || echo 0)"

# 22. A CONVERTED fork (a pack that declares `patch_branch`) has no series directory:
#     its branch's commits are the patches. `rebase` used to refuse it and tell the
#     operator to merge upstream into the branch, which is how a patch branch became a
#     merge commit that `check` then refused. It now rebases the branch's own commits
#     onto the target and moves the branch to the result, so the delivery stays linear.
cv_root="$tmp/conv-rebase-repo"
cv_up="$tmp/up/owner3/conv.git"
cv_work="$tmp/conv-rebase-work"
cv_dir="$cv_root/.forks/conv"
mkdir -p "$cv_root/bin" "$cv_root/yolo-packs/p" "$tmp/up/owner3"
git init -q "$cv_work"
printf 'one\n' > "$cv_work/a.txt"
git -C "$cv_work" add a.txt
git -C "$cv_work" commit -qm "upstream: one"
cv_base="$(git -C "$cv_work" rev-parse HEAD)"
git -C "$cv_work" tag v1.0.0
git clone -q --bare "$cv_work" "$cv_up"
git clone -q "$cv_up" "$cv_dir"
git -C "$cv_dir" remote add upstream "https://github.com/owner3/conv.git"
git -C "$cv_dir" fetch -q upstream
git -C "$cv_dir" checkout -q -b patch/conv "$cv_base"
printf 'patched\n' >> "$cv_dir/a.txt"
git -C "$cv_dir" commit -qam "ours: patch a"
cat > "$cv_root/yolo-packs/p/pack.json" <<'JSON'
{"name": "p", "contributes": [
  {"kind": "files", "into": ".pi/agent/yolo-patched/conv",
   "source": "git+https://github.com/owner3/conv", "patch_branch": "../../.forks/conv?ref=patch/conv"}
]}
JSON
printf 'owner3/conv  patch/conv\n' > "$cv_root/bin/pi-forks.list"
git init -q "$cv_root"
git -C "$cv_root" fetch -q "$cv_dir" refs/heads/patch/conv:refs/heads/patch/conv
mkdir -p "$cv_root/yolo-packs/fork-pins"
printf '%s\n%s\n%s\n' "$(git -C "$cv_dir" rev-parse patch/conv)" "$cv_dir" "$cv_base" > "$cv_root/yolo-packs/fork-pins/conv"
run_cv() { if out="$(pf_for "$cv_root" "$@" 2>&1)"; then rc=0; else rc=$?; fi; }
run_cv setup --fork conv
check "converted rebase fixture: setup puts main on the patch branch" \
  "$([ "$rc" = "0" ] && [ "$(git -C "$cv_dir" rev-parse refs/heads/main)" = "$(git -C "$cv_dir" rev-parse refs/heads/patch/conv)" ] && echo 1 || echo 0)"

# A newer upstream release, containing the branch's base.
printf 'two\n' > "$cv_work/b.txt"
git -C "$cv_work" add b.txt
git -C "$cv_work" commit -qm "upstream: two"
git -C "$cv_work" tag v1.1.0
cv_target="$(git -C "$cv_work" rev-parse HEAD)"
git -C "$cv_work" push -q "$cv_up" main --tags
run_cv rebase --fork conv
check "converted rebase exits 0 on a clean drift" "$([ "$rc" = "0" ] && echo 1 || echo 0)"
check "converted rebase names the target it rebased onto" \
  "$(says 'rebase   :' && says 'refs/tags/v1.1.0' && echo 1 || echo 0)"
check "converted rebase leaves main on the new target" \
  "$(git -C "$cv_dir" merge-base --is-ancestor "$cv_target" main && echo 1 || echo 0)"
check "converted rebase moves the patch branch with main" \
  "$([ "$(git -C "$cv_dir" rev-parse refs/heads/patch/conv)" = "$(git -C "$cv_dir" rev-parse refs/heads/main)" ] && echo 1 || echo 0)"
check "converted rebase delivers its new branch and pin together" \
  "$([ "$(git -C "$cv_root" rev-parse refs/heads/patch/conv)" = "$(head -n 1 "$cv_root/yolo-packs/fork-pins/conv")" ] && [ "$(head -n 1 "$cv_root/yolo-packs/fork-pins/conv")" = "$(git -C "$cv_dir" rev-parse main)" ] && echo 1 || echo 0)"
check "converted rebase keeps the patch's change" \
  "$(git -C "$cv_dir" show main:a.txt | grep -qx patched && echo 1 || echo 0)"
check "converted rebase verifies the replay" \
  "$(says 'ok       : the recorded commit' && echo 1 || echo 0)"

# A stale checkout may not replace the recorded delivery: its mutable branch and
# main do not establish that the recorded commit is in the history to be rebased.
git -C "$cv_dir" checkout -q -B stale "$cv_base"
printf 'patched\n' >> "$cv_dir/a.txt"
git -C "$cv_dir" commit -qam "ours: patch a"
git -C "$cv_dir" merge -q --no-ff -m "merge: upstream v1.1.0" "$cv_target"
git -C "$cv_dir" branch -f patch/conv stale
git -C "$cv_dir" checkout -q -B main "$cv_base"
printf 'patched\n' >> "$cv_dir/a.txt"
git -C "$cv_dir" commit -qam "ours: patch a"
cv_stale_main="$(git -C "$cv_dir" rev-parse main)"
cv_stale_branch="$(git -C "$cv_dir" rev-parse patch/conv)"
run_cv rebase --fork conv
check "converted rebase refuses a main missing the recorded tip" \
  "$([ "$rc" != "0" ] && says 'main does not contain recorded commit' && echo 1 || echo 0)"
check "the refusal leaves stale main unchanged" \
  "$([ "$(git -C "$cv_dir" rev-parse main)" = "$cv_stale_main" ] && echo 1 || echo 0)"
check "the refusal leaves the mutable branch unchanged" \
  "$([ "$(git -C "$cv_dir" rev-parse patch/conv)" = "$cv_stale_branch" ] && echo 1 || echo 0)"

# rebase fails cleanly when upstream fetch fails (strict=1).
git -C "$cv_dir" checkout -q -B main "$(git -C "$cv_dir" rev-parse patch/conv)"
printf '%s\n%s\n%s\n' "$(git -C "$cv_dir" rev-parse patch/conv)" "$cv_dir" "$cv_base" > "$cv_root/yolo-packs/fork-pins/conv"
rm -rf "$cv_up"
run_cv rebase --fork conv
check "rebase fails when upstream fetch fails" \
  "$([ "$rc" != "0" ] && says 'could not refresh the upstream refs' && echo 1 || echo 0)"
