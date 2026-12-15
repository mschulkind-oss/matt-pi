#!/bin/sh
# lane checkouts keyed by lane, the candidate checkout the gate reads, and lane list/remove.
#
# Scenario: 18-lanes. Sourced by tests/pi-forks.test.sh --scenario 18-lanes after lib.sh;
# it builds its own fixture in its own temp root, so no case here can see another
# scenario's state.

new_tmp

# ── 15. Lane checkouts, and the candidate checkout the gate reads ───────────────
# A fixture of its own, so the lane cases start from a known series and checkout.
lane_root="$tmp/lanerepo"
lane_up="$tmp/up/owner/lane.git"
lane_cand_work="$tmp/lane-cand-work"
lane_cand_series="$lane_root/yolo-packs/p/patches/lane"
lane_shared="$lane_root/.forks/lane"
lane_a="$lane_root/.forks/lanes/feat-a/lane"
lane_b="$lane_root/.forks/lanes/feat-b/lane"
lane_candidate="$lane_root/.forks/candidate/lane"
mkdir -p "$lane_root/bin" "$lane_cand_series"
git init -q "$lane_cand_work"
printf 'base\n' > "$lane_cand_work/a.txt"
git -C "$lane_cand_work" add a.txt
git -C "$lane_cand_work" commit -qm "upstream: base"
git -C "$lane_cand_work" tag v1.0.0
lane_base="$(git -C "$lane_cand_work" rev-parse HEAD)"
git clone -q --bare "$lane_cand_work" "$lane_up"
git -C "$lane_cand_work" remote add upstream "https://github.com/owner/lane.git"
printf 'patched\n' >> "$lane_cand_work/a.txt"
git -C "$lane_cand_work" commit -qam "ours: patch a"
git -C "$lane_cand_work" format-patch -q --no-signature --suffix=.patch --base="$lane_base" \
  -o "$lane_cand_series" "$lane_base..HEAD"
cat > "$lane_root/yolo-packs/p/pack.json" <<'JSON'
{"name": "p", "contributes": [
  {"kind": "files", "into": ".pi/agent/yolo-patched/lane",
   "source": "git+https://github.com/owner/lane?ref=main", "patches": "patches/lane"}
]}
JSON
printf 'owner/lane  yolo-packs/p/patches/lane\n' > "$lane_root/bin/pi-forks.list"
lane_pf() { pf_for "$lane_root" "$@"; }
run_lane() { if out="$(lane_pf "$@" 2>&1)"; then rc=0; else rc=$?; fi; }

run_lane setup --fork lane
check "the shared checkout is materialized for the lane cases" "$([ "$rc" = "0" ] && [ -e "$lane_shared/.git" ] && echo 1 || echo 0)"

# Two lanes, two paths -- and neither is the shared checkout.
run_lane list --lane feat-a --fork lane
check "a lane's checkout path is keyed by the lane" "$([ "$rc" = "0" ] && says "$lane_a" && echo 1 || echo 0)"
run_lane list --lane feat-b --fork lane
check "two lanes touching one fork get different paths" \
  "$([ "$rc" = "0" ] && says "$lane_b" && [ "$lane_a" != "$lane_b" ] && echo 1 || echo 0)"
check "neither lane's path is the shared checkout" \
  "$([ "$lane_a" != "$lane_shared" ] && [ "$lane_b" != "$lane_shared" ] && echo 1 || echo 0)"
run_lane list --fork lane
check "list without --lane still names the shared checkout" "$([ "$rc" = "0" ] && says "$lane_shared" && echo 1 || echo 0)"

# A lane is a copy of the shared checkout: with the upstream gone it still materializes.
mv "$lane_up" "$tmp/lane-up.away"
run_lane setup --lane feat-a --fork lane
check "setup --lane copies the shared checkout instead of cloning upstream" \
  "$([ "$rc" = "0" ] && says 'copy     :' && echo 1 || echo 0)"
check "the lane's main is the shared patch branch" \
  "$([ "$(git -C "$lane_a" rev-parse main)" = "$(git -C "$lane_shared" rev-parse main)" ] && echo 1 || echo 0)"
check "the lane checkout carries the upstream refs export needs" \
  "$(git -C "$lane_a" show-ref --verify --quiet refs/remotes/upstream/main && echo 1 || echo 0)"
run_lane setup --lane feat-b --fork lane
check "a second lane materializes too" "$([ "$rc" = "0" ] && [ -e "$lane_b/.git" ] && echo 1 || echo 0)"
# A linked or installed dependency tree in a fresh lane is not lane work.
ln -s "$lane_candidate/node_modules" "$lane_b/node_modules"
check "a symlink named node_modules in a fresh lane checkout leaves git status clean" \
  "$([ -z "$(git -C "$lane_b" status --porcelain)" ] && echo 1 || echo 0)"
rm "$lane_b/node_modules"
mkdir -p "$lane_b/node_modules/dep"; printf 'x\n' > "$lane_b/node_modules/dep/index.js"
check "an installed node_modules directory in a lane checkout leaves git status clean" \
  "$([ -z "$(git -C "$lane_b" status --porcelain)" ] && echo 1 || echo 0)"
rm -rf "$lane_b/node_modules"
run_lane setup --lane feat-b --fork lane
check "setup --lane writes the node_modules exclude once however often it runs" \
  "$([ "$(grep -cx 'node_modules' "$lane_b/.git/info/exclude")" = "1" ] && echo 1 || echo 0)"
check "the lane exclude does not touch the fork's own .gitignore" \
  "$([ -z "$(git -C "$lane_b" status --porcelain)" ] && [ ! -e "$lane_b/.gitignore" ] && echo 1 || echo 0)"
mv "$tmp/lane-up.away" "$lane_up"
run_lane setup --lane feat-a --fork lane
check "setup --lane on a matching lane is a no-op success" "$([ "$rc" = "0" ] && says 'matches the series' && echo 1 || echo 0)"

# A lane's work stays in its own tree.
printf 'lane a only\n' > "$lane_a/only-a.txt"
git -C "$lane_a" add only-a.txt
git -C "$lane_a" commit -qm "ours: lane a only"
check "a lane's commit is not in the other lane" "$([ ! -e "$lane_b/only-a.txt" ] && echo 1 || echo 0)"
check "a lane's commit is not in the shared checkout" "$([ ! -e "$lane_shared/only-a.txt" ] && echo 1 || echo 0)"
printf 'dirty a\n' >> "$lane_a/a.txt"
run_lane status --lane feat-a --fork lane
check "status --lane names the lane it read" "$([ "$rc" = "0" ] && says 'lane: feat-a' && echo 1 || echo 0)"
check "the other lane's tree is untouched by that edit" \
  "$([ -z "$(git -C "$lane_b" status --porcelain)" ] && echo 1 || echo 0)"
git -C "$lane_a" checkout -q -- a.txt

# Export writes the series, and publishes the lane's commits to the patch branch, so
# INV-3 still reads the branch the series was exported from.
run_lane export --lane feat-a --fork lane
check "export --lane writes the series" "$([ "$rc" = "0" ] && [ "$(ls "$lane_cand_series"/*.patch | wc -l | tr -d ' ')" = "2" ] && echo 1 || echo 0)"
check "export --lane publishes the lane's main to the shared checkout" \
  "$([ "$(git -C "$lane_shared" rev-parse main)" = "$(git -C "$lane_a" rev-parse main)" ] && echo 1 || echo 0)"
check "the published shared tree carries the lane's file" "$([ -e "$lane_shared/only-a.txt" ] && echo 1 || echo 0)"
run_lane patch-branch verify --fork lane
check "INV-3 still holds after a lane export" "$([ "$rc" = "0" ] && says 'INV-3' && echo 1 || echo 0)"
run_lane setup --lane feat-b --fork lane
check "a lane created before the export is fast-forwarded to the new patch branch" \
  "$([ "$rc" = "0" ] && [ "$(git -C "$lane_b" rev-parse main)" = "$(git -C "$lane_shared" rev-parse main)" ] && echo 1 || echo 0)"

# The merge question the gate asks is about the series, so it is asked in the
# candidate checkout -- and says so -- rather than of whatever branch the cache holds.
run_lane patch-branch merge-check --candidate --fork lane
check "merge-check --candidate asks in the clean candidate checkout" \
  "$([ "$rc" = "0" ] && says "candidate: $lane_candidate" && says 'INV-2' && echo 1 || echo 0)"
check "merge-check --candidate materialized that checkout" \
  "$([ -e "$lane_candidate/.git" ] && echo 1 || echo 0)"

# The candidate checkout: built from the series, never from the shared tree, and the
# command run there keeps its own exit status.
printf 'half-finished fix\n' >> "$lane_shared/a.txt"
printf 'stray\n' > "$lane_shared/stray.txt"
lane_sealed="$(lane_pf candidate --print-path --fork lane 2>/dev/null)"
run_lane candidate --fork lane -- cat a.txt
check "candidate builds a clean checkout of its own" "$([ "$rc" = "0" ] && says "$lane_sealed" && echo 1 || echo 0)"
check "candidate's tree is the series', not the dirty shared one" \
  "$(! says 'half-finished fix' && says 'patched' && echo 1 || echo 0)"
check "candidate leaves the shared checkout's edits alone" \
  "$(grep -q 'half-finished fix' "$lane_shared/a.txt" && echo 1 || echo 0)"
check "the candidate checkout is clean" \
  "$([ -z "$(git -C "$lane_sealed" status --porcelain)" ] && echo 1 || echo 0)"
run_lane candidate --fork lane -- sh -c 'exit 7'
check "candidate -- <cmd> returns the command's exit status" "$([ "$rc" = "7" ] && echo 1 || echo 0)"
run_lane candidate --fork lane
check "candidate without a command passes" "$([ "$rc" = "0" ] && echo 1 || echo 0)"
run_lane candidate --fork lane --build -- sh -c 'true'
check "candidate --build runs before the command" "$([ "$rc" = "0" ] && says 'build    :' && echo 1 || echo 0)"

# A READ step runs in the tree a prepare step left and touches nothing: `--prepared` skips
# materialization, so two read steps can share one checkout instead of each resetting it
# under the other (board item 405). It refuses a missing checkout rather than building one
# itself, and refuses to also prepare, because those are the two halves of one step.
run_lane candidate --fork lane --prepared -- sh -c 'echo PREPARED-RAN'
check "candidate --prepared runs in the prepared checkout without materializing" \
  "$([ "$rc" = "0" ] && says '(prepared)' && says 'PREPARED-RAN' && echo 1 || echo 0)"
run_lane candidate --fork lane --prepared --deps -- sh -c 'true'
check "candidate --prepared refuses to also prepare" \
  "$([ "$rc" != "0" ] && says 'cannot also --build or --deps' && echo 1 || echo 0)"
chmod -R u+w "$lane_sealed" 2>/dev/null || true
rm -rf "$lane_sealed"
run_lane candidate --fork lane --prepared -- sh -c 'echo SHOULD-NOT-RUN'
check "candidate --prepared refuses a missing checkout and names the prepare step" \
  "$([ "$rc" != "0" ] && says 'no prepared checkout' && says '--deps' && ! says 'SHOULD-NOT-RUN' && echo 1 || echo 0)"

# A lane's own check reads its own tree.
run_lane check --lane feat-a --fork lane
check "check --lane reads the lane's own checkout" \
  "$([ "$rc" = "0" ] && says "$lane_a" && echo 1 || echo 0)"
printf 'unexported\n' > "$lane_a/extra.txt"
git -C "$lane_a" add extra.txt
git -C "$lane_a" commit -qm "ours: unexported"
run_lane check --lane feat-a --fork lane
check "check --lane fails on the lane's unexported commit" \
  "$([ "$rc" != "0" ] && says "main's tree is not the series' replay" && echo 1 || echo 0)"

# Lane management.
run_lane lane list
check "lane list names every lane checkout" "$([ "$rc" = "0" ] && says 'feat-a' && says 'feat-b' && echo 1 || echo 0)"
printf 'dirty\n' >> "$lane_b/a.txt"
run_lane lane remove feat-b
check "lane remove refuses a dirty lane" \
  "$([ "$rc" != "0" ] && says 'uncommitted' && [ -e "$lane_b" ] && echo 1 || echo 0)"
run_lane lane remove feat-b --force
check "lane remove --force deletes a dirty lane" "$([ "$rc" = "0" ] && [ ! -e "$lane_b" ] && echo 1 || echo 0)"
run_lane lane remove feat-a
check "lane remove deletes a clean lane even with unexported commits" \
  "$([ "$rc" = "0" ] && [ ! -e "$lane_a" ] && echo 1 || echo 0)"
run_lane lane remove nope
check "lane remove fails a lane that does not exist" "$([ "$rc" != "0" ] && says 'no lane' && echo 1 || echo 0)"
run_lane lane bogus
check "lane refuses an unknown subcommand" "$([ "$rc" != "0" ] && says 'unknown lane subcommand' && echo 1 || echo 0)"
run_lane setup --lane 'a/b' --fork lane
check "a lane name that is a path is refused" "$([ "$rc" != "0" ] && says 'not a lane name' && echo 1 || echo 0)"
