#!/bin/sh
# Fork objects live in bare mirrors under $(git rev-parse --git-common-dir)/forks/mirrors/<name>.git,
# shared across the main checkout and linked worktrees without PI_FORKS_ROOT set.

new_tmp
root="$tmp/mirror-repo"
wt="$tmp/mirror-wt"
work="$tmp/mirror-work"
delivery="$tmp/mirror-delivery.git"

mkdir -p "$root/bin" "$root/yolo-packs/p" "$root/yolo-packs/fork-pins"
cp "$driver" "$root/bin/pi-forks"
chmod +x "$root/bin/pi-forks"

git init -q -b main "$work"
printf 'base\n' > "$work/file"
git -C "$work" add file
git -C "$work" commit -qm base
base="$(git -C "$work" rev-parse HEAD)"
printf 'ours\n' >> "$work/file"
git -C "$work" commit -qam ours
pin="$(git -C "$work" rev-parse HEAD)"
git clone -q --bare "$work" "$delivery"

git init -q -b main "$root"
cat > "$root/yolo-packs/p/pack.json" <<'JSON'
{"name":"p","contributes":[{"kind":"files","into":".pi/agent/yolo-patched/mirrored","source":"git+https://github.com/owner/mirrored?ref=main","patch_branch":"git+https://example.invalid/delivery?ref=patch/mirrored"}]}
JSON
printf 'owner/mirrored  patch/mirrored\n' > "$root/bin/pi-forks.list"
printf '%s\n%s\n%s\n' "$pin" "$delivery" "$base" > "$root/yolo-packs/fork-pins/mirrored"
git -C "$root" add -A
git -C "$root" commit -qm "repo: fixture"
git -C "$root" worktree add -q "$wt" -b wt-mirror

if out="$(pf_for "$root" candidate --fork mirrored 2>&1)"; then rc=0; else rc=$?; fi
mirror="$root/.git/forks/mirrors/mirrored.git"
check "candidate populates a bare mirror under the forks root" \
  "$([ "$rc" = 0 ] && [ -d "$mirror" ] && [ ! -e "$root/.forks/inputs" ] && echo 1 || echo 0)"
check "mirror is bare (is-bare-repository = true)" \
  "$([ "$(git -C "$mirror" rev-parse --is-bare-repository 2>/dev/null || true)" = "true" ] && echo 1 || echo 0)"
check "mirror has no node_modules anywhere in the mirrors directory" \
  "$([ -z "$(python3 -c 'import os,sys; print("\n".join(r for r,ds,fs in os.walk(sys.argv[1]) if "node_modules" in ds or "node_modules" in fs))' "$root/.git/forks/mirrors")" ] && echo 1 || echo 0)"
check "mirror retains the refs/fork-inputs/<oid> pin" \
  "$([ "$(git -C "$mirror" rev-parse --verify --quiet "refs/fork-inputs/$pin" 2>/dev/null || true)" = "$pin" ] && echo 1 || echo 0)"

canon_mirror="$(cd "$mirror" && pwd -P)"
main_m="$(env -u PI_FORKS_ROOT -u PI_FORKS_SERIES_ROOT bash -c '. "$1" help >/dev/null 2>&1; mirror_dir mirrored' _ "$root/bin/pi-forks")"
wt_m="$(env -u PI_FORKS_ROOT -u PI_FORKS_SERIES_ROOT bash -c '. "$1" help >/dev/null 2>&1; mirror_dir mirrored' _ "$wt/bin/pi-forks")"
check "bin/pi-forks in main checkout and linked worktree resolve the same mirror without PI_FORKS_ROOT" \
  "$([ "$main_m" = "$canon_mirror" ] && [ "$wt_m" = "$canon_mirror" ] && echo 1 || echo 0)"

# Move delivery offline: both fork_input.py and patch-ref.py from the linked worktree
# must resolve and read the already-populated mirror without PI_FORKS_ROOT set.
mv "$delivery" "$delivery.offline"
if out="$(env -u PI_FORKS_ROOT -u FORK_INPUT_CACHE python3 "$repo_root/tools/gate/checks/fork_input.py" "$wt" mirrored 2>&1)"; then rc=0; else rc=$?; fi
check "fork_input.py from linked worktree resolves the same mirror without PI_FORKS_ROOT" \
  "$([ "$rc" = 0 ] && [ "$out" = "$pin" ] && echo 1 || echo 0)"
if out="$(env -u PI_FORKS_ROOT -u FORK_INPUT_CACHE FORK_INPUT_ROOT="$wt" python3 "$repo_root/tools/gate/checks/patch-ref.py" patch/mirrored 2>&1)"; then rc=0; else rc=$?; fi
check "patch-ref.py from linked worktree resolves the same mirror without PI_FORKS_ROOT" \
  "$([ "$rc" = 0 ] && says "$pin" && echo 1 || echo 0)"
