#!/bin/sh
# `candidate --check` proves the candidate is the series' tree before anything runs in it.
#
# Scenario: 25-candidate-check. Sourced by tests/pi-forks.test.sh --scenario
# 25-candidate-check after lib.sh; it builds its own fixture in its own temp root, so no
# case here can see another scenario's state.

new_tmp

# ── 20. The preflight (board item 194) ──────────────────────────────────────────
# A 216-second landing run reported two failing pi-subagents cases the series did not
# have, because the candidate tree the gate read was not the series' tree. `candidate
# --check` compares the tree, the recorded series digest, the working-tree state and the
# dependency stamp against the series, names the expected and actual value of each, and
# exits 2 (stale) without running the command after `--`. A fresh candidate passes and
# the command runs.
chk_root="$tmp/chk-repo"
chk_up="$tmp/up/owner/chk.git"
chk_work="$tmp/chk-work"
chk_series="$chk_root/yolo-packs/p/patches/chk"
chk_shared="$chk_root/.forks/chk"
mkdir -p "$chk_root/bin" "$chk_series"
git init -q "$chk_work"
printf 'base\n' > "$chk_work/a.txt"
git -C "$chk_work" add a.txt
git -C "$chk_work" commit -qm "upstream: base"
git -C "$chk_work" tag v1.0.0
chk_base="$(git -C "$chk_work" rev-parse HEAD)"
git clone -q --bare "$chk_work" "$chk_up"
git -C "$chk_work" remote add upstream "https://github.com/owner/chk.git"
# A lockfile and an ignore rule, so the candidate's installed dependencies are not
# working-tree content and the dependency stamp has something to be compared with.
printf '{"name":"chk","lockfileVersion":3}\n' > "$chk_work/package-lock.json"
printf 'node_modules/\n' > "$chk_work/.gitignore"
git -C "$chk_work" add package-lock.json .gitignore
git -C "$chk_work" commit -qm "upstream: a lockfile and an ignore rule"
printf 'patched\n' >> "$chk_work/a.txt"
git -C "$chk_work" commit -qam "ours: patch a"
git -C "$chk_work" format-patch -q --no-signature --suffix=.patch --base="$chk_base" \
  -o "$chk_series" "$chk_base..HEAD"
cat > "$chk_root/yolo-packs/p/pack.json" <<'JSON'
{"name": "p", "contributes": [
  {"kind": "files", "into": ".pi/agent/yolo-patched/chk",
   "source": "git+https://github.com/owner/chk?ref=main", "patches": "patches/chk"}
]}
JSON
printf 'owner/chk  yolo-packs/p/patches/chk\n' > "$chk_root/bin/pi-forks.list"
chk_pf() { pf_for "$chk_root" "$@"; }
run_chk() { if out="$(chk_pf "$@" 2>&1)"; then rc=0; else rc=$?; fi; }

run_chk setup --fork chk
check "the shared checkout is materialized for the preflight cases" \
  "$([ "$rc" = "0" ] && [ -e "$chk_shared/.git" ] && echo 1 || echo 0)"
run_chk candidate --fork chk
chk_candidate="$(chk_pf candidate --print-path --fork chk 2>/dev/null)"
check "the candidate materializes" "$([ "$rc" = "0" ] && [ -e "$chk_candidate/.git" ] && echo 1 || echo 0)"
chk_head="$(git -C "$chk_candidate" rev-parse HEAD)"
# The dependency stamp `ensure_deps` writes, made by hand because the fixture has no
# packages to install. `node_modules/` is ignored, so the tree stays clean.
chk_lock="$(git -C "$chk_candidate" hash-object package-lock.json)"
chmod -R u+w "$chk_candidate"
mkdir -p "$chk_candidate/node_modules"
printf '%s\n' "$chk_lock" > "$chk_candidate/node_modules/.pi-forks-lock"
chmod -R a-w "$chk_candidate"

run_chk candidate --check --fork chk
check "a fresh candidate passes the preflight" \
  "$([ "$rc" = "0" ] && says 'current      :' && echo 1 || echo 0)"
run_chk candidate --check --fork chk -- sh -c 'echo RAN-THE-COMMAND'
check "a current candidate runs the command after --" \
  "$([ "$rc" = "0" ] && says 'RAN-THE-COMMAND' && echo 1 || echo 0)"

# Tracked dirt.
chmod -R u+w "$chk_candidate"
printf 'dirty\n' >> "$chk_candidate/a.txt"
chmod -R a-w "$chk_candidate"
run_chk candidate --check --fork chk -- sh -c 'echo RAN-THE-COMMAND'
check "tracked dirt is a stale candidate, not a test run" \
  "$([ "$rc" = "2" ] && says 'STALE' && says 'working-tree content' && says 'expected' && says 'actual' && says 'rebuild' && ! says 'RAN-THE-COMMAND' && echo 1 || echo 0)"
chmod -R u+w "$chk_candidate"
git -C "$chk_candidate" checkout -q -- a.txt
chmod -R a-w "$chk_candidate"

# Non-ignored untracked content.
chmod -R u+w "$chk_candidate"
printf 'stray\n' > "$chk_candidate/stray.txt"
chmod -R a-w "$chk_candidate"
run_chk candidate --check --fork chk
check "untracked content is a stale candidate" \
  "$([ "$rc" = "2" ] && says 'STALE' && says 'stray.txt' && echo 1 || echo 0)"
chmod -R u+w "$chk_candidate"
rm -f "$chk_candidate/stray.txt"
chmod -R a-w "$chk_candidate"

# A tree that is not the series' tree.
chmod -R u+w "$chk_candidate"
git -C "$chk_candidate" reset -q --hard "$chk_base"
chmod -R a-w "$chk_candidate"
run_chk candidate --check --fork chk
check "a tree that is not the series' tree is stale, naming both trees" \
  "$([ "$rc" = "2" ] && says "the candidate's tree is not the series' tree" && says 'expected tree:' && says 'actual tree  :' && echo 1 || echo 0)"
chmod -R u+w "$chk_candidate"
git -C "$chk_candidate" reset -q --hard "$chk_head"
chmod -R a-w "$chk_candidate"

# A series the candidate was not built from: changing the patch subject changes the
# series digest and therefore the fingerprint, so no sealed build exists at the new
# fingerprint path.
chk_patch="$(LC_ALL=C ls "$chk_series"/*.patch | head -n 1)"
cp "$chk_patch" "$tmp/chk-patch.orig"
sed 's/^Subject: \[PATCH[^]]*\] /Subject: [PATCH] moved: /' "$tmp/chk-patch.orig" > "$chk_patch"
run_chk candidate --check --fork chk
check "a series the candidate was not built from is stale, naming the absent fingerprint path" \
  "$([ "$rc" = "2" ] && says 'STALE: no candidate checkout at' && echo 1 || echo 0)"
cp "$tmp/chk-patch.orig" "$chk_patch"
run_chk candidate --check --fork chk
check "the restored series passes again" "$([ "$rc" = "0" ] && says 'current      :' && echo 1 || echo 0)"

# A mismatched build stamp is stale and names both fingerprints.
chmod -R u+w "$chk_candidate"
cp "$chk_candidate/.pi-forks-stamp" "$tmp/chk-stamp.orig"
sed 's/^fingerprint=.*/fingerprint=0000000000000000000000000000000000000000000000000000000000000000/' "$tmp/chk-stamp.orig" > "$chk_candidate/.pi-forks-stamp"
chmod -R a-w "$chk_candidate"
run_chk candidate --check --fork chk
check "a mismatched build stamp is stale, naming expected and actual fingerprints" \
  "$([ "$rc" = "2" ] && says 'STALE: stamp mismatch:' && says 'expected fingerprint:' && says 'actual fingerprint  :' && echo 1 || echo 0)"
chmod -R u+w "$chk_candidate"
cp "$tmp/chk-stamp.orig" "$chk_candidate/.pi-forks-stamp"
chmod -R a-w "$chk_candidate"

# The dependency stamp: a candidate whose installed dependencies are not the ones its
# lockfile names is stale, and the refusal names both hashes. `node_modules/` is ignored,
# so the stamp is not working-tree content.
run_chk candidate --check --fork chk
check "a candidate stamped with its own lockfile passes" \
  "$([ "$rc" = "0" ] && says 'current      :' && echo 1 || echo 0)"
chmod -R u+w "$chk_candidate"
printf '%s\n' '0000000000000000000000000000000000000000' > "$chk_candidate/node_modules/.pi-forks-lock"
chmod -R a-w "$chk_candidate"
run_chk candidate --check --fork chk
check "a dependency stamp that is not the lockfile is stale, naming both" \
  "$([ "$rc" = "2" ] && says "dependencies are not the ones its lockfile names" && says 'expected lock:' && says 'actual lock  :' && echo 1 || echo 0)"
chmod -R u+w "$chk_candidate"
printf '%s\n' "$chk_lock" > "$chk_candidate/node_modules/.pi-forks-lock"
chmod -R a-w "$chk_candidate"
run_chk candidate --check --fork chk
check "the restored stamp passes again" "$([ "$rc" = "0" ] && says 'current      :' && echo 1 || echo 0)"

# A CONVERTED fork's identity is the patch branch's tip, so a candidate that is not that
# commit is stale even when its tree happens to match.
conv_root="$tmp/chk-conv-root"
conv_work="$tmp/chk-conv-work"
conv_up="$tmp/up/owner/chkconv.git"
conv_dir="$conv_root/.forks/chkconv"
mkdir -p "$conv_root/bin" "$conv_root/yolo-packs/p" "$(dirname "$conv_up")"
git init -q "$conv_work"
printf 'base\n' > "$conv_work/shared.txt"
git -C "$conv_work" add shared.txt
git -C "$conv_work" commit -qm 'upstream: the release'
conv_release="$(git -C "$conv_work" rev-parse HEAD)"
git -C "$conv_work" tag v1.0.0
git clone -q --bare "$conv_work" "$conv_up"
git clone -q "$conv_up" "$conv_dir"
git -C "$conv_dir" remote add upstream 'https://github.com/owner/chkconv.git'
git -C "$conv_dir" fetch -q upstream
git -C "$conv_dir" checkout -q -b patch/chkconv "$conv_release"
printf 'ours\n' > "$conv_dir/shared.txt"
git -C "$conv_dir" add shared.txt
git -C "$conv_dir" commit -qm 'ours: edit shared'
cat > "$conv_root/yolo-packs/p/pack.json" <<'JSON'
{"name": "p", "contributes": [
  {"kind": "files", "into": ".pi/agent/yolo-patched/chkconv",
   "source": "git+https://github.com/owner/chkconv?ref=main", "patch_branch": "../../.forks/chkconv?ref=patch/chkconv"}
]}
JSON
printf 'owner/chkconv  patch/chkconv\n' > "$conv_root/bin/pi-forks.list"
run_conv() { if out="$(pf_for "$conv_root" "$@" 2>&1)"; then rc=0; else rc=$?; fi; }
conv_tip="$(git -C "$conv_dir" rev-parse refs/heads/patch/chkconv)"
mkdir -p "$conv_root/yolo-packs/fork-pins"
conv_base="$(git -C "$conv_dir" merge-base "$conv_tip" refs/remotes/upstream/main)"
printf '%s\n%s\n%s\n' "$conv_tip" "$conv_dir" "$conv_base" > "$conv_root/yolo-packs/fork-pins/chkconv"

run_conv candidate --fork chkconv
check "a converted fork's candidate materializes" "$([ "$rc" = "0" ] && echo 1 || echo 0)"
run_conv candidate --check --fork chkconv
check "a converted fork's fresh candidate passes the preflight" \
  "$([ "$rc" = "0" ] && says 'current      :' && echo 1 || echo 0)"
git -C "$conv_dir" commit -q --allow-empty -m 'ours: a tip the candidate does not have'
conv_moved="$(git -C "$conv_dir" rev-parse refs/heads/patch/chkconv)"
run_conv candidate --check --fork chkconv
check "moving the local branch does not change the candidate's identity" \
  "$([ "$rc" = "0" ] && says 'current      :' && echo 1 || echo 0)"
printf '%s\n%s\n%s\n' "$conv_moved" "$conv_dir" "$conv_base" > "$conv_root/yolo-packs/fork-pins/chkconv"
run_conv candidate --check --fork chkconv
check "moving the pin makes the candidate stale at the new fingerprint path" \
  "$([ "$rc" = "2" ] && says 'STALE: no candidate checkout at' && echo 1 || echo 0)"
printf '%s\n%s\n%s\n' "$conv_tip" "$conv_dir" "$conv_base" > "$conv_root/yolo-packs/fork-pins/chkconv"
git -C "$conv_dir" checkout -q --detach
git -C "$conv_dir" branch -D patch/chkconv >/dev/null
run_conv candidate --check --fork chkconv
check "deleting the local branch does not change the candidate's identity" "$([ "$rc" = "0" ] && says 'current      :' && echo 1 || echo 0)"

# A CURRENT converted candidate is reused untouched without moving its HEAD.
conv_candidate="$(pf_for "$conv_root" candidate --print-path --fork chkconv 2>/dev/null)"
conv_moves_before="$(git -C "$conv_candidate" reflog show HEAD | wc -l | tr -d ' ')"
run_conv candidate --fork chkconv
conv_moves_after="$(git -C "$conv_candidate" reflog show HEAD | wc -l | tr -d ' ')"
check "materializing a current converted candidate does not move its HEAD" \
  "$([ "$rc" = "0" ] && [ "$conv_moves_before" = "$conv_moves_after" ] && echo 1 || echo 0)"
run_conv candidate --check --fork chkconv
check "the untouched converted candidate still passes the preflight" \
  "$([ "$rc" = "0" ] && says 'current      :' && echo 1 || echo 0)"

# When the candidate build dir is absent for a fork with scripts.build, --check recommends --build.
printf '{"name":"chkconv","scripts":{"build":"echo ok"}}\n' > "$conv_dir/package.json"
git -C "$conv_dir" add package.json
git -C "$conv_dir" commit -qm 'ours: add build script'
conv_build_tip="$(git -C "$conv_dir" rev-parse HEAD)"
git -C "$conv_dir" branch -f patch/chkconv "$conv_build_tip"
printf '%s\n%s\n%s\n' "$conv_build_tip" "$conv_dir" "$conv_base" > "$conv_root/yolo-packs/fork-pins/chkconv"
run_conv candidate --check --fork chkconv
check "absent candidate for a buildable fork recommends --build" \
  "$([ "$rc" = "2" ] && says 'STALE: no candidate checkout at' && says 'candidate --fork chkconv --build' && echo 1 || echo 0)"
