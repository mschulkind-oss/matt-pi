#!/bin/sh
# Candidate checks use the recorded commit, even without any local delivery ref.
new_tmp
root="$tmp/pinned-repo"
work="$tmp/pinned-work"
up="$tmp/up/owner/pinned.git"
delivery="$tmp/delivery.git"
mkdir -p "$root/bin" "$root/yolo-packs/p" "$root/yolo-packs/fork-pins" "$(dirname "$up")"
git init -q "$work"
printf 'older\n' > "$work/file"
git -C "$work" add file
git -C "$work" commit -qm older
older="$(git -C "$work" rev-parse HEAD)"
printf 'base\n' >> "$work/file"
git -C "$work" commit -qam base
git -C "$work" tag v1.0.0
base="$(git -C "$work" rev-parse HEAD)"
git clone -q --bare "$work" "$up"
printf 'ours\n' >> "$work/file"
git -C "$work" commit -qam ours
pin="$(git -C "$work" rev-parse HEAD)"
git clone -q --bare "$work" "$delivery"
git init -q "$root"
git -C "$root" fetch -q "$delivery" "$pin"
git -C "$root" update-ref refs/heads/patch/pinned "$pin"
git -C "$root" update-ref refs/heads/patch/another "$base"
cat > "$root/yolo-packs/p/pack.json" <<'JSON'
{"name":"p","contributes":[{"kind":"files","into":".pi/agent/yolo-patched/pinned","source":"git+https://github.com/owner/pinned?ref=main","patch_branch":"git+https://example.invalid/delivery?ref=patch/pinned"}]}
JSON
printf 'owner/pinned  patch/pinned\n' > "$root/bin/pi-forks.list"
printf '%s\n%s\n%s\n' "$pin" "$delivery" "$base" > "$root/yolo-packs/fork-pins/pinned"
run_pin() { if out="$(pf_for "$root" candidate --fork pinned 2>&1)"; then rc=0; else rc=$?; fi; }
pin_cand_path() { pf_for "$root" candidate --print-path --fork pinned 2>/dev/null; }
clean_forks() { chmod -R u+w "$root/.forks" "$root/.git/forks" 2>/dev/null || true; rm -rf "$root/.forks" "$root/.git/forks"; }
if out="$(FORK_INPUT_ROOT="$root" PI_FORKS_ROOT="$root" python3 "$repo_root/tools/gate/checks/patch-ref.py" patch/pinned 2>&1)"; then rc=0; else rc=$?; fi
mv "$delivery" "$delivery.offline"
run_pin
cand="$(pin_cand_path)"
check "structural and candidate checks share a reusable input cache" \
  "$([ "$rc" = 0 ] && [ "$(git -C "$cand" rev-parse HEAD)" = "$pin" ] && echo 1 || echo 0)"
mv "$delivery.offline" "$delivery"
clean_forks
for state in empty current stale newer; do
  if [ "$state" = current ]; then
    git -C "$root" for-each-ref --format='%(refname)' refs/heads/patch/ | while read -r ref; do
      git -C "$root" update-ref -d "$ref"
    done
  fi
  if [ "$state" = stale ]; then
    clean_forks
    mkdir -p "$root/.git/forks/mirrors"
    git init -q --bare "$root/.git/forks/mirrors/pinned.git"
    git -C "$root/.git/forks/mirrors/pinned.git" fetch -q "$up" "$older"
    git -C "$root/.git/forks/mirrors/pinned.git" update-ref refs/remotes/upstream/main "$older"
  fi
  if [ "$state" = newer ]; then
    git -C "$work" commit -q --allow-empty -m newer
    newer="$(git -C "$work" rev-parse HEAD)"
    git -C "$root/.git/forks/mirrors/pinned.git" fetch -q "$work" "$newer"
    git -C "$root/.git/forks/mirrors/pinned.git" update-ref refs/remotes/upstream/main "$newer"
  fi
  run_pin
  cand="$(pin_cand_path)"
  check "$state cache produces the pinned candidate without local delivery branches" \
    "$([ "$rc" = 0 ] && [ "$(git -C "$cand" rev-parse HEAD)" = "$pin" ] && says "over $(printf '%s' "$base" | cut -c1-9)" && ! git -C "$root/.git/forks/mirrors/pinned.git" show-ref --verify --quiet refs/heads/patch/pinned && { [ "$state" = empty ] || [ -z "$(git -C "$root" for-each-ref refs/heads/patch/)" ]; } && echo 1 || echo 0)"
done
rm -rf "$root/.forks/pinned"
if out="$(pf_for "$root" candidate --check --fork pinned 2>&1)"; then rc=0; else rc=$?; fi
check "candidate preflight reads the input cache without an authoring checkout" \
  "$([ "$rc" = 0 ] && says 'current      :' && [ ! -e "$root/.forks/pinned" ] && echo 1 || echo 0)"
# A missing input must not mask a separate stale candidate in a multi-fork run.
cat > "$root/yolo-packs/p/pack.json" <<'JSON'
{"name":"p","contributes":[{"kind":"files","into":".pi/agent/yolo-patched/absent","source":"git+https://github.com/owner/absent?ref=main","patch_branch":"git+https://example.invalid/delivery?ref=patch/absent"},{"kind":"files","into":".pi/agent/yolo-patched/pinned","source":"git+https://github.com/owner/pinned?ref=main","patch_branch":"git+https://example.invalid/delivery?ref=patch/pinned"}]}
JSON
printf 'owner/absent  patch/absent\nowner/pinned  patch/pinned\n' > "$root/bin/pi-forks.list"
printf '%s\n%s\n%s\n' 1111111111111111111111111111111111111111 "$tmp/missing.git" "$base" > "$root/yolo-packs/fork-pins/absent"
chmod -R u+w "$cand"
printf 'dirty\n' >> "$cand/file"
chmod -R a-w "$cand"
if out="$(pf_for "$root" candidate --check 2>&1)"; then rc=0; else rc=$?; fi
check "a missing input does not hide a stale candidate" \
  "$([ "$rc" = 2 ] && says 'could not judge' && says 'STALE:' && echo 1 || echo 0)"
chmod -R u+w "$cand"
git -C "$cand" checkout -q -- file
chmod -R a-w "$cand"
printf 'owner/pinned  patch/pinned\n' > "$root/bin/pi-forks.list"
clean_forks
if out="$(pf_for "$root" patch-branch merge-check --candidate --fetch --fork pinned 2>&1)"; then rc=0; else rc=$?; fi
check "a cold cache fetches upstream before the merge check" "$([ "$rc" = 0 ] && says 'merges' && echo 1 || echo 0)"
if out="$(pf_for "$root" patch-branch target --fetch --fork pinned 2>&1)"; then rc=0; else rc=$?; fi
check "target resolves with no authoring checkout" "$([ "$rc" = 0 ] && says 'owner/pinned' && [ ! -e "$root/.forks/pinned" ] && echo 1 || echo 0)"
if out="$(pf_for "$root" patch-branch lag --fetch --fork pinned 2>&1)"; then rc=0; else rc=$?; fi
check "lag judges the pin without an authoring checkout" "$([ "$rc" = 0 ] && says 'recorded commit' && [ ! -e "$root/.forks/pinned" ] && echo 1 || echo 0)"
if out="$(pf_for "$root" patch-branch status --fork pinned 2>&1)"; then rc=0; else rc=$?; fi
check "status reads the pin without an authoring checkout" "$([ "$rc" = 0 ] && says "$pin" && [ ! -e "$root/.forks/pinned" ] && echo 1 || echo 0)"
mv "$up" "$up.offline"
if out="$(pf_for "$root" patch-branch target --fetch --fork pinned 2>&1)"; then rc=0; else rc=$?; fi
check "target refuses stale upstream refs after a fetch failure" "$([ "$rc" = 4 ] && says 'could not judge' && echo 1 || echo 0)"
if out="$(pf_for "$root" patch-branch merge-check --candidate --fetch --fork pinned 2>&1)"; then rc=0; else rc=$?; fi
check "an upstream fetch refusal cannot judge using stale refs" "$([ "$rc" = 4 ] && says 'could not judge' && says 'https://github.com/owner/pinned' && echo 1 || echo 0)"
mv "$up.offline" "$up"
mv "$delivery" "$delivery.offline"
run_pin
check "a cache hit needs no refresh" "$([ "$rc" = 0 ] && echo 1 || echo 0)"
printf '%s\n%s\n%s\nextra\n' "$pin" "$delivery" "$base" > "$root/yolo-packs/fork-pins/pinned"
run_pin
check "a cache hit rejects a 4-line pin file via fork_input.py" "$([ "$rc" = 4 ] && says 'could not judge' && echo 1 || echo 0)"
printf '%s\n%s\n%s\n' "$pin" "$delivery" "ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ" > "$root/yolo-packs/fork-pins/pinned"
run_pin
check "a cache hit rejects a non-hex base in pin file via fork_input.py" "$([ "$rc" = 4 ] && says 'could not judge' && echo 1 || echo 0)"
printf '%s\n%s\n%s\n' "$pin" "$delivery" "$base" > "$root/yolo-packs/fork-pins/pinned"
clean_forks
run_pin
check "a missing pin says could not judge and names the commit and remote" \
  "$([ "$rc" = 4 ] && says 'could not judge' && says "$pin" && says "$delivery" && echo 1 || echo 0)"
clean_forks
if out="$(pf_for "$root" patch-branch merge-check --candidate --fork pinned 2>&1)"; then rc=0; else rc=$?; fi
check "the merge check cannot judge without the pinned commit" \
  "$([ "$rc" = 4 ] && says 'could not judge' && says "$pin" && says "$delivery" && ! says 'FAILED:' && echo 1 || echo 0)"
for verb in lag status; do
  clean_forks
  if out="$(pf_for "$root" patch-branch "$verb" --fork pinned 2>&1)"; then rc=0; else rc=$?; fi
  check "$verb reports a missing pin as could not judge" \
    "$([ "$rc" = 4 ] && says 'could not judge' && says "$pin" && says "$delivery" && ! says 'FAILED:' && echo 1 || echo 0)"
done
