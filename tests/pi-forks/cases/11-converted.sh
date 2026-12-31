#!/bin/sh
# a converted entry (patch_branch) reads its base as the merge-base, and published asks the remote in the scp spelling.
#
# Scenario: 11-converted. Sourced by tests/pi-forks.test.sh --scenario 11-converted after lib.sh;
# it builds its own fixture in its own temp root, so no case here can see another
# scenario's state.

new_tmp

# 8b. A CONVERTED entry -- a pack that declares `patch_branch`, so the series is the
# branch's own commits -- asks the same release question, and its base is the commit its
# commits sit on (the merge-base with the followed branch), not the followed branch's
# head. The head moves on every upstream commit; with the head as the base no release can
# contain it, the release rule fell back to asking the tip, and merge-check reported a
# conflict for a tree nothing builds. Measured on the pi fork on 2026-10-26: patch/pi
# merged v1.4.0 cleanly and conflicted with upstream/main's next commit, so the gate's
# INV-2 step was red for a whole landing queue until the base was read correctly.
conv_root="$tmp/conv-root"
conv_work="$tmp/conv-work"
conv_up="$tmp/up/owner/conv.git"
conv_dir="$conv_root/.forks/conv"
mkdir -p "$conv_root/bin" "$conv_root/yolo-packs/p" "$(dirname "$conv_up")"
git init -q "$conv_work"
printf 'base\n' > "$conv_work/shared.txt"
git -C "$conv_work" add shared.txt
git -C "$conv_work" commit -qm 'upstream: the release'
conv_release="$(git -C "$conv_work" rev-parse HEAD)"
git -C "$conv_work" tag v1.0.0
printf 'theirs\n' > "$conv_work/shared.txt"
git -C "$conv_work" commit -qam 'upstream: after the release, edits shared'
git clone -q --bare "$conv_work" "$conv_up"
git clone -q "$conv_up" "$conv_dir"
git -C "$conv_dir" remote add upstream 'https://github.com/owner/conv.git'
git -C "$conv_dir" fetch -q upstream
git -C "$conv_dir" checkout -q -b patch/conv "$conv_release"
printf 'ours\n' > "$conv_dir/shared.txt"
git -C "$conv_dir" add shared.txt
git -C "$conv_dir" commit -qm 'ours: edit shared'
cat > "$conv_root/yolo-packs/p/pack.json" <<'JSON'
{"name": "p", "contributes": [
  {"kind": "files", "into": ".pi/agent/yolo-patched/conv",
   "source": "git+https://github.com/owner/conv", "patch_branch": "../../.forks/conv?ref=patch/conv"}
]}
JSON
# The manifest's second field is `patch/<name>`, which is what makes this a converted
# entry: a directory there names a committed series, and its base comes from the patch.
printf 'owner/conv  patch/conv\n' > "$conv_root/bin/pi-forks.list"
mkdir -p "$conv_root/yolo-packs/fork-pins"
printf '%s\n%s\n%s\n' "$(git -C "$conv_dir" rev-parse refs/heads/patch/conv)" "$conv_dir" "$(git -C "$conv_dir" merge-base refs/heads/patch/conv refs/remotes/upstream/main)" > "$conv_root/yolo-packs/fork-pins/conv"
if out="$(pf_for "$conv_root" patch-branch merge-check --fork conv 2>&1)"; then rc=0; else rc=$?; fi
check "a converted entry's base is its merge-base, so the release is the question asked" \
  "$([ "$rc" = "0" ] && says 'refs/tags/v1.0.0' && says 'the followed release' && echo 1 || echo 0)"
check "and it does not fall back to the branch tip the moved head would name" \
  "$(says 'the series base, as no release' && echo 0 || echo 1)"
if out="$(pf_for "$conv_root" patch-branch merge-check --fork conv --tip 2>&1)"; then rc=0; else rc=$?; fi
check "--tip still shows the conflict the moved head really has" \
  "$([ "$rc" != "0" ] && says 'refs/remotes/upstream/main' && says 'shared.txt' && echo 1 || echo 0)"
# 19. `patch-branch published` on a CONVERTED fork, and the spelling it asks. There are no
#     patch files to replay, so the question is whether the remote holds the branch this
#     repository builds -- a different commit with the same tree is still a branch this
#     jail would not build. The pack writes the locator as `git+ssh://git@github.com/...`
#     (yolo's syntax); git treats that and `git@github.com:...` as one remote, but a jail's
#     git broker approves remotes by spelling, so the driver asks the scp one.
check "a pack's ssh:// locator is asked in the scp spelling a jail's broker approves" \
  "$(driver_snippet "asked_remote_url 'git+ssh://git@github.com/owner/repo'" | grep -qx 'git@github.com:owner/repo' && echo 1 || echo 0)"
check "an ssh:// locator with no user is asked the same way" \
  "$(driver_snippet "asked_remote_url 'git+ssh://github.com/owner/repo'" | grep -qx 'github.com:owner/repo' && echo 1 || echo 0)"
check "a port has no scp spelling, so it is asked exactly as written" \
  "$(driver_snippet "asked_remote_url 'git+ssh://git@github.com:2222/owner/repo'" | grep -qx 'ssh://git@github.com:2222/owner/repo' && echo 1 || echo 0)"
check "an https locator is asked exactly as written" \
  "$(driver_snippet "asked_remote_url 'git+https://github.com/owner/repo'" | grep -qx 'https://github.com/owner/repo' && echo 1 || echo 0)"
check "a path locator is not a URL and is left alone" \
  "$(driver_snippet "asked_remote_url '../../.forks/conv'" | grep -qx '../../.forks/conv' && echo 1 || echo 0)"

# The converted fork case 8b already built: its pack declares `patch_branch`, the manifest
# names `patch/conv`, and its checkout holds the branch. What published needs is a remote
# to ask, so one is added here rather than a second fixture.
conv_pub="$tmp/conv-published.git"
git init -q --bare "$conv_pub"
# The checkout was cloned from the upstream, so its `origin` is that clone's source: it is
# pointed at a bare repository of its own here, which is the remote published asks.
git -C "$conv_dir" remote set-url origin "$conv_pub"
git -C "$conv_dir" push -q origin refs/heads/patch/conv
conv_tip="$(git -C "$conv_dir" rev-parse refs/heads/patch/conv)"
run_conv() { if out="$(pf_for "$conv_root" "$@" 2>&1)"; then rc=0; else rc=$?; fi; }
run_conv patch-branch published --fork conv
check "a published branch that is this repository's branch passes" \
  "$([ "$rc" = "0" ] && says "is this repository's branch" && echo 1 || echo 0)"
check "and it names the published ref and the tip it compared" \
  "$(says "published: refs/heads/patch/conv @ $(printf '%s' "$conv_tip" | cut -c1-9)" && echo 1 || echo 0)"
check "and it reports the tree both sides hold" \
  "$(says 'tree     : ' && says ' published, ' && echo 1 || echo 0)"
# A commit the remote has and this repository does not: the trees are identical (an empty
# commit), so only the tip comparison can catch it -- and a branch this jail would not
# build is exactly what that comparison is for.
git -C "$conv_dir" commit -q --allow-empty -m "ours: a commit the remote does not have"
conv_ahead="$(git -C "$conv_dir" rev-parse refs/heads/patch/conv)"
git -C "$conv_dir" push -q origin refs/heads/patch/conv
git -C "$conv_dir" update-ref refs/heads/patch/conv "$conv_tip"
run_conv patch-branch published --fork conv
check "a remote holding a commit this repository does not is named by both OIDs" \
  "$([ "$rc" != "0" ] && says "$(printf '%s' "$conv_ahead" | cut -c1-9)" && says "$(printf '%s' "$conv_tip" | cut -c1-9)" && says 'publish it' && echo 1 || echo 0)"
check "and the trees matching does not excuse it" \
  "$([ "$rc" != "0" ] && says 'tree     : ' && echo 1 || echo 0)"

# A cache's copy of the branch is a cache, and the publishing repository is its source.
# When the publishing branch has moved, `check` must not read the stale copy as the
# delivery: it refreshes the copy, and names the stale main until `setup` moves it.
# 2026-11-03: .forks/pi-session-search held 562b20e8 while the published branch was
# 018c5b61, and `check` failed on a branch nobody deploys.
run_conv setup --fork conv
check "setup materializes the converted checkout's main on its branch" \
  "$([ "$rc" = "0" ] && [ "$(git -C "$conv_dir" rev-parse refs/heads/main)" = "$(git -C "$conv_dir" rev-parse refs/heads/patch/conv)" ] && echo 1 || echo 0)"
# The publishing repository is this tree: give it the branch, then move it on by a
# commit the cache has not seen.
git init -q "$conv_root"
git -C "$conv_root" fetch -q "$conv_dir" refs/heads/patch/conv:refs/heads/patch/conv
git -C "$conv_root" checkout -q patch/conv
printf 'newer\n' > "$conv_root/newer.txt"
git -C "$conv_root" add newer.txt
git -C "$conv_root" commit -qm 'ours: a newer tip the cache has not seen'
conv_new_tip="$(git -C "$conv_root" rev-parse refs/heads/patch/conv)"
git -C "$conv_root" checkout -q --detach
run_conv check --fork conv
check "a moved repository branch leaves the pinned check unchanged" \
  "$([ "$rc" = "0" ] && says 'ok       : the recorded commit' && echo 1 || echo 0)"
check "check does not refresh the cache's local branch" \
  "$([ "$(git -C "$conv_dir" rev-parse refs/heads/patch/conv)" = "$conv_tip" ] && echo 1 || echo 0)"
printf '%s\n%s\n%s\n' "$conv_new_tip" "$conv_root" "$(git -C "$conv_dir" merge-base "$conv_tip" refs/remotes/upstream/main)" > "$conv_root/yolo-packs/fork-pins/conv"
run_conv check --fork conv
check "moving the pin checks the new commit without reading the checkout's main" \
  "$([ "$rc" = "0" ] && says "$conv_new_tip" && echo 1 || echo 0)"
run_conv diff --fork conv
check "diff works on a converted patch-branch fork" \
  "$([ "$rc" = "0" ] && says 'main vs the series base' && echo 1 || echo 0)"
