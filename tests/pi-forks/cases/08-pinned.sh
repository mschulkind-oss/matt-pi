#!/bin/sh
# a commented JSONC pack with a full-SHA pin drives export's base, and a malformed manifest fails closed.
#
# Scenario: 08-pinned. Sourced by tests/pi-forks.test.sh --scenario 08-pinned after lib.sh;
# it builds its own fixture in its own temp root, so no case here can see another
# scenario's state.

new_tmp

# 8. A commented JSONC pack with a full-SHA pin must drive export's base even
# when that release is on a divergent line from upstream/main. Invalid manifests
# fail closed rather than silently falling back to the default branch.
pin_root="$tmp/pinned-root"
pin_work="$tmp/pinned-work"
pin_up="$tmp/up/owner/pinned.git"
pin_series="$pin_root/yolo-packs/p/patches/pinned"
pin_checkout="$pin_root/.forks/pinned"
mkdir -p "$pin_root/bin" "$pin_root/yolo-packs/p/patches" "$(dirname "$pin_up")"
git init -q "$pin_work"
echo base > "$pin_work/base.txt"
git -C "$pin_work" add base.txt
git -C "$pin_work" commit -qm 'upstream: base'
echo 'old branch only' > "$pin_work/old-main.txt"
git -C "$pin_work" add old-main.txt
git -C "$pin_work" commit -qm 'upstream: old main only'
pin_base="$(git -C "$pin_work" rev-parse HEAD)"
git -C "$pin_work" checkout -qb release "$pin_base^"
echo 'stable release' > "$pin_work/release.txt"
git -C "$pin_work" add release.txt
git -C "$pin_work" commit -qm 'upstream: stable release'
git -C "$pin_work" tag v0.5.4
pin_stable="$(git -C "$pin_work" rev-parse HEAD)"
git -C "$pin_work" checkout -q main
git clone -q --bare "$pin_work" "$pin_up"
git -C "$pin_work" remote add upstream 'https://github.com/owner/pinned.git'
echo 'our goal change' > "$pin_work/goal.txt"
git -C "$pin_work" add goal.txt
git -C "$pin_work" commit -qm 'local: goal change'
mkdir -p "$pin_series"
git -C "$pin_work" format-patch -q --no-signature --suffix=.patch --base="$pin_base" -o "$pin_series" "$pin_base..HEAD"
cat > "$pin_root/bin/pi-forks.list" <<'LIST'
owner/pinned  yolo-packs/p/patches/pinned
LIST
cat > "$pin_root/yolo-packs/p/pack.json" <<JSONC
{
  // The full commit pin wins over the divergent default branch.
  "name": "pinned",
  /* Retain the source URL intact while removing comments. */
  "contributes": [{
    "kind": "files",
    "into": ".pi/agent/yolo-patched/pinned",
    "source": "git+https://github.com/owner/pinned?ref=$pin_stable",
    "patches": "patches/pinned"
  }]
}
JSONC
pf_for "$pin_root" setup --fork pinned >/dev/null
git -C "$pin_checkout" rebase --onto "$pin_stable" "$pin_base" main >/dev/null
pin_out=""
if pin_out="$(pf_for "$pin_root" export --fork pinned 2>&1)"; then pin_rc=0; else pin_rc=$?; fi
pin_first="$(LC_ALL=C ls "$pin_series"/*.patch | LC_ALL=C sort | head -n 1)"
pin_count="$(printf '%s\n' "$pin_series"/*.patch | wc -l | tr -d ' ')"
check "commented JSONC resolves the configured full-SHA pin for export" "$([ "$pin_rc" = "0" ] && printf '%s' "$pin_out" | grep -q '1 patch.*written' && echo 1 || echo 0)"
check "export uses the pinned stable commit as its exact base" "$(grep -qx "base-commit: $pin_stable" "$pin_first" && echo 1 || echo 0)"
check "the divergent upstream main commit is not exported as a patch" "$([ "$pin_count" = "1" ] && ! grep -q 'stable release' "$pin_first" && echo 1 || echo 0)"
if out="$(pf_for "$pin_root" check --fork pinned 2>&1)"; then rc=0; else rc=$?; fi
check "the full-SHA pinned series replays at the release commit" "$([ "$rc" = "0" ] && printf '%s' "$out" | grep -q 'replays to main' && echo 1 || echo 0)"
cp "$pin_root/yolo-packs/p/pack.json" "$tmp/pinned-pack.keep"
series_before="$(digest "$pin_series")"
mkdir -p "$pin_root/yolo-packs/00-broken"
printf '{"name":"broken"} /* unterminated comment\n' > "$pin_root/yolo-packs/00-broken/pack.json"
if out="$(pf_for "$pin_root" export --fork pinned 2>&1)"; then rc=0; else rc=$?; fi
check "malformed pack manifests fail closed rather than falling back to upstream/main" "$([ "$rc" != "0" ] && printf '%s' "$out" | grep -q 'could not read pack manifests' && printf '%s' "$out" | grep -q 'invalid pack manifest' && echo 1 || echo 0)"
check "malformed manifest refusal leaves the exported series untouched" "$( [ "$(digest "$pin_series")" = "$series_before" ] && echo 1 || echo 0)"
mv "$tmp/pinned-pack.keep" "$pin_root/yolo-packs/p/pack.json"
