#!/bin/sh
# export --lane delivers a patch-branch fork: it moves the repository's patch/<name>
# to the lane tip, moves the checkout's own copy too, and verifies both.
#
# Scenario: 26-export-lane-branch. Sourced by tests/pi-forks.test.sh --scenario
# 26-export-lane-branch after lib.sh; it builds its own fixture in its own temp root,
# so no case here can see another scenario's state.

new_tmp

# 25. A patch-branch fork has no series to write, so `export` used to refuse with
#     "nothing to write" -- and a lane's fix had no path into the delivery branch. The
#     delivery is two refs: this repository's `patch/<name>` (what the pre-push hook
#     publishes) and the checkout's own copy (what `check` compares `main` against).
#     `export --lane` moves both to the lane tip and verifies them by reading them back.
#     A rewind is refused unless --force, because a patch branch is the source of truth.
br_root="$tmp/br-root"
br_work="$tmp/br-work"
br_up="$tmp/up/owner/br.git"
br_seed="$tmp/br-seed"
br_shared="$br_root/.forks/br"
br_a="$br_root/.forks/lanes/feat-a/br"
br_b="$br_root/.forks/lanes/feat-b/br"
mkdir -p "$br_root/bin" "$br_root/yolo-packs/p" "$(dirname "$br_up")"
git init -q "$br_work"
printf 'base\n' > "$br_work/shared.txt"
git -C "$br_work" add shared.txt
git -C "$br_work" commit -qm 'upstream: the release'
br_base="$(git -C "$br_work" rev-parse HEAD)"
git -C "$br_work" tag v1.0.0
git clone -q --bare "$br_work" "$br_up"
# The repository's delivery branch: the upstream plus our first fix.
git clone -q "$br_up" "$br_seed"
git -C "$br_seed" checkout -q -b patch/br "$br_base"
printf 'ours\n' > "$br_seed/shared.txt"
git -C "$br_seed" add shared.txt
git -C "$br_seed" commit -qm 'ours: the first fix'
br_first="$(git -C "$br_seed" rev-parse refs/heads/patch/br)"
git init -q "$br_root"
git -C "$br_root" fetch -q "$br_seed" refs/heads/patch/br:refs/heads/patch/br
cat > "$br_root/yolo-packs/p/pack.json" <<'JSON'
{"name": "p", "contributes": [
  {"kind": "files", "into": ".pi/agent/yolo-patched/br",
   "source": "git+https://github.com/owner/br?ref=main", "patch_branch": "../../.forks/br?ref=patch/br"}
]}
JSON
printf 'owner/br  patch/br\n' > "$br_root/bin/pi-forks.list"
mkdir -p "$br_root/yolo-packs/fork-pins"
printf '%s\n%s\n%s\n' "$br_first" "$br_seed" "$(git -C "$br_seed" rev-parse "$br_first^")" > "$br_root/yolo-packs/fork-pins/br"
git -C "$br_root" add -A
git -C "$br_root" commit -qm 'fixture: the converted fork'
br_pf() { pf_for "$br_root" "$@"; }
run_br() { if out="$(br_pf "$@" 2>&1)"; then rc=0; else rc=$?; fi; }

run_br setup --fork br
check "the converted fork's shared checkout is materialized" \
  "$([ "$rc" = "0" ] && [ "$(git -C "$br_shared" rev-parse main)" = "$br_first" ] && echo 1 || echo 0)"
run_br setup --lane feat-a --fork br
check "the writer's lane starts at the delivery branch" \
  "$([ "$rc" = "0" ] && [ "$(git -C "$br_a" rev-parse main)" = "$br_first" ] && echo 1 || echo 0)"

# The lane's fix: a commit on main, which is the branch's next commit.
printf 'lane fix\n' >> "$br_a/shared.txt"
git -C "$br_a" commit -qam 'ours: the lane fix'
br_tip="$(git -C "$br_a" rev-parse main)"
check "the lane's fix is not in the repository's branch yet" \
  "$([ "$(git -C "$br_root" rev-parse refs/heads/patch/br)" = "$br_first" ] && echo 1 || echo 0)"

mv "$br_root/yolo-packs/fork-pins/br" "$br_root/yolo-packs/fork-pins/br.saved"
mkdir "$br_root/yolo-packs/fork-pins/br"
run_br export --lane feat-a --fork br
check "an invalid pin destination cannot move the delivery refs" \
  "$([ "$rc" != 0 ] && [ "$(git -C "$br_root" rev-parse refs/heads/patch/br)" = "$br_first" ] && [ "$(git -C "$br_a" rev-parse refs/heads/patch/br)" = "$br_first" ] && echo 1 || echo 0)"
rmdir "$br_root/yolo-packs/fork-pins/br"
mv "$br_root/yolo-packs/fork-pins/br.saved" "$br_root/yolo-packs/fork-pins/br"
# Inject a failure after both refs have moved, and require rollback and cleanup.
mkdir "$tmp/fake-bin"
cat > "$tmp/fake-bin/mv" <<'SH'
#!/bin/sh
for arg do last=$arg; done
[ "$last" != "$FAIL_PIN" ] || exit 1
exec /bin/mv "$@"
SH
chmod +x "$tmp/fake-bin/mv"
FAIL_PIN="$br_root/yolo-packs/fork-pins/br"; export FAIL_PIN
PATH="$tmp/fake-bin:$PATH" run_br export --lane feat-a --fork br
no_tmp_pin() { set -- "$br_root"/yolo-packs/fork-pins/br.??????; [ ! -e "$1" ]; }
check "pin installation failure restores both refs and cleans its temporary file" \
  "$([ "$rc" != 0 ] && [ "$(git -C "$br_root" rev-parse refs/heads/patch/br)" = "$br_first" ] && [ "$(git -C "$br_a" rev-parse refs/heads/patch/br)" = "$br_first" ] && [ "$(head -n 1 "$FAIL_PIN")" = "$br_first" ] && no_tmp_pin && echo 1 || echo 0)"
unset FAIL_PIN
run_br export --lane feat-a --fork br
check "export --lane delivers a patch-branch fork instead of refusing" \
  "$([ "$rc" = "0" ] && ! says 'nothing  :' && echo 1 || echo 0)"
check "it moves the repository's patch branch to the lane tip" \
  "$([ "$(git -C "$br_root" rev-parse refs/heads/patch/br)" = "$br_tip" ] && echo 1 || echo 0)"
check "it updates the tracked fork pin to the lane tip" \
  "$([ "$(head -n 1 "$br_root/yolo-packs/fork-pins/br")" = "$br_tip" ] && echo 1 || echo 0)"
check "it moves the checkout's own copy of the branch too" \
  "$([ "$(git -C "$br_a" rev-parse refs/heads/patch/br)" = "$br_tip" ] && echo 1 || echo 0)"
check "it verifies the move by reading both refs back" \
  "$(says "ok       : refs/heads/patch/br is $(printf '%s' "$br_tip" | cut -c1-9) in $br_root and in the checkout" && echo 1 || echo 0)"
check "it names the publish step the hook runs" \
  "$(says 'bin/patch-branches-publish' && echo 1 || echo 0)"
run_br check --lane feat-a --fork br
check "check --lane passes once the delivery is the lane's main" \
  "$([ "$rc" = "0" ] && says 'ok       : the recorded commit' && echo 1 || echo 0)"

# A lane that is behind the delivery would move it back, dropping the fix: refused,
# and --force is the explicit way to do it (a rebase rewrites the lane's history).
run_br lane remove feat-a
run_br setup --lane feat-b --fork br
git -C "$br_b" checkout -q -B main "$br_first"
check "a second lane starts at the old tip after the first lane is removed" \
  "$([ "$rc" = "0" ] && [ "$(git -C "$br_b" rev-parse main)" = "$br_first" ] && echo 1 || echo 0)"
run_br export --lane feat-b --fork br
check "a lane behind the delivery is refused rather than rewinding it" \
  "$([ "$rc" != "0" ] && says 'REFUSED' && says 'would drop commits' && echo 1 || echo 0)"
check "and the refusal leaves the delivery where it was" \
  "$([ "$(git -C "$br_root" rev-parse refs/heads/patch/br)" = "$br_tip" ] && echo 1 || echo 0)"
run_br export --lane feat-b --fork br --force
check "--force moves the delivery back and names the rewind" \
  "$([ "$rc" = "0" ] && says 'rewound from' && [ "$(git -C "$br_root" rev-parse refs/heads/patch/br)" = "$br_first" ] && echo 1 || echo 0)"
