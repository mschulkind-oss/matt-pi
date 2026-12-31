#!/bin/sh
# `patch-branch fetch` refreshes the input cache a patch-branch fork's target reads.
#
# A patch-branch fork's `target`, `lag` and `merge-check --candidate` read the upstream's
# refs from .forks/inputs/<name>. On 2026-11-27 the fetch refreshed only .forks/<name>,
# so after upstream released a new version `target` still named the old release and
# `lag` said "current". The fixture: a patch-branch fork set up while v1.0.0 is the
# newest release, then upstream tags v1.1.0; fetch, then target must name v1.1.0.
new_tmp
root="$tmp/fetch-repo"
work="$tmp/fetch-work"
up="$tmp/up/owner/fetched.git"
delivery="$tmp/delivery.git"
mkdir -p "$root/bin" "$root/yolo-packs/p" "$root/yolo-packs/fork-pins" "$(dirname "$up")"
git init -q -b main "$work"
printf 'base\n' > "$work/file"
git -C "$work" add file
git -C "$work" commit -qm base
git -C "$work" tag v1.0.0
base="$(git -C "$work" rev-parse HEAD)"
git clone -q --bare "$work" "$up"
git -C "$work" checkout -q -b ours
printf 'ours\n' >> "$work/file"
git -C "$work" commit -qam ours
pin="$(git -C "$work" rev-parse HEAD)"
git clone -q --bare "$work" "$delivery"
git init -q "$root"
git -C "$root" fetch -q "$delivery" "$pin"
git -C "$root" update-ref refs/heads/patch/fetched "$pin"
cat > "$root/yolo-packs/p/pack.json" <<'JSON'
{"name":"p","contributes":[{"kind":"files","into":".pi/agent/yolo-patched/fetched","source":"git+https://github.com/owner/fetched","patch_branch":"git+https://example.invalid/delivery?ref=patch/fetched"}]}
JSON
printf 'owner/fetched  patch/fetched\n' > "$root/bin/pi-forks.list"
printf '%s\n%s\n%s\n' "$pin" "$delivery" "$base" > "$root/yolo-packs/fork-pins/fetched"

pf_for "$root" setup --fork fetched >/dev/null 2>&1 || true
if out="$(pf_for "$root" patch-branch target --fetch --fork fetched 2>&1)"; then rc=0; else rc=$?; fi
check "before the release, target names v1.0.0" \
  "$([ "$rc" = 0 ] && says 'refs/tags/v1.0.0' && echo 1 || echo 0)"

# Upstream publishes a release after setup.
git -C "$work" checkout -q main
printf 'released\n' > "$work/released.txt"
git -C "$work" add released.txt
git -C "$work" commit -qm 'upstream: release'
git -C "$work" tag v1.1.0
git -C "$work" push -q "$up" main v1.1.0

if out="$(pf_for "$root" patch-branch fetch --fork fetched 2>&1)"; then rc=0; else rc=$?; fi
check "fetch names the input cache it refreshed, on one line for the fork" \
  "$([ "$rc" = 0 ] && says "owner/fetched upstream refs refreshed in $root/.git/forks/mirrors/fetched.git" && [ "$(printf '%s\n' "$out" | grep -c 'owner/fetched')" = 1 ] && echo 1 || echo 0)"
if out="$(pf_for "$root" patch-branch target --fork fetched 2>&1)"; then rc=0; else rc=$?; fi
check "after fetch, target names the release published since setup" \
  "$([ "$rc" = 0 ] && says 'refs/tags/v1.1.0' && echo 1 || echo 0)"
if out="$(pf_for "$root" patch-branch lag --fork fetched 2>&1)"; then rc=0; else rc=$?; fi
check "after fetch, lag reports the fork one release behind" \
  "$([ "$rc" = 0 ] && says 'behind' && says 'refs/tags/v1.1.0' && echo 1 || echo 0)"

# When every git fetch fails, patch-branch fetch exits non-zero.
rm -rf "$up"
if out="$(pf_for "$root" patch-branch fetch --fork fetched 2>&1)"; then rc=0; else rc=$?; fi
check "fetch exits non-zero when upstream fetch fails" \
  "$([ "$rc" != 0 ] && says 'nothing refreshed' && echo 1 || echo 0)"
