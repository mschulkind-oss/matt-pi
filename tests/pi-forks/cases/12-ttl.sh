#!/bin/sh
# the upstream ref is refreshed, not assumed: fetch, setup within the TTL, and a missing tracking ref.
#
# Scenario: 12-ttl. Sourced by tests/pi-forks.test.sh --scenario 12-ttl after lib.sh;
# it builds its own fixture in its own temp root, so no case here can see another
# scenario's state.

new_tmp

# 9. The upstream ref is refreshed, not assumed. A remote whose URL already matches
# is not proof its refs are current: the upstream has moved, and every caller reads
# those refs -- merge-check asks git about the upstream a launch would build, so a
# stale ref is an understated conflict report. `patch-branch fetch` must refetch, `setup`
# must refetch (within PI_FORKS_UPSTREAM_TTL), and neither may fetch needlessly.
ttl_root="$tmp/ttl-root"
ttl_work="$tmp/ttl-work"
ttl_up="$tmp/up/owner/ttl.git"
ttl_series="$ttl_root/yolo-packs/p/patches/ttl"
ttl_checkout="$ttl_root/.forks/ttl"
mkdir -p "$ttl_root/bin" "$ttl_root/yolo-packs/p/patches" "$(dirname "$ttl_up")"
git init -q "$ttl_work"
printf 'base\n' > "$ttl_work/base.txt"
git -C "$ttl_work" add base.txt
git -C "$ttl_work" commit -qm 'upstream: base'
ttl_base="$(git -C "$ttl_work" rev-parse HEAD)"
git clone -q --bare "$ttl_work" "$ttl_up"
git -C "$ttl_work" remote add upstream 'https://github.com/owner/ttl.git'
printf 'ours\n' > "$ttl_work/ours.txt"
git -C "$ttl_work" add ours.txt
git -C "$ttl_work" commit -qm 'ours: add ours'
mkdir -p "$ttl_series"
git -C "$ttl_work" format-patch -q --no-signature --suffix=.patch --base="$ttl_base" -o "$ttl_series" "$ttl_base..HEAD"
printf 'owner/ttl  yolo-packs/p/patches/ttl\n' > "$ttl_root/bin/pi-forks.list"
cat > "$ttl_root/yolo-packs/p/pack.json" <<'JSON'
{"name": "p", "contributes": [
  {"kind": "files", "into": ".pi/agent/yolo-patched/ttl",
   "source": "git+https://github.com/owner/ttl?ref=main", "patches": "patches/ttl"}
]}
JSON
pf_for "$ttl_root" setup --fork ttl >/dev/null
ttl_tip() { git -C "$ttl_checkout" rev-parse refs/remotes/upstream/main; }

# Upstream moves after the checkout was materialized: the ref it holds is now behind,
# which is exactly the state a merge-check read would understate.
git -C "$ttl_work" checkout -q -b moved "$ttl_base"
printf 'theirs\n' > "$ttl_work/theirs.txt"
git -C "$ttl_work" add theirs.txt
git -C "$ttl_work" commit -qm 'upstream: newer'
git -C "$ttl_work" push -q "$ttl_up" moved:main
ttl_moved="$(git -C "$ttl_work" rev-parse HEAD)"
check "the fixture's upstream ref is behind before the fetch" "$([ "$(ttl_tip)" != "$ttl_moved" ] && echo 1 || echo 0)"

pf_for "$ttl_root" patch-branch fetch --fork ttl >/dev/null
check "patch-branch fetch refreshes an upstream ref that is behind" "$([ "$(ttl_tip)" = "$ttl_moved" ] && echo 1 || echo 0)"

# A second move, and a setup right after a fetch: the ref is current within the bound,
# so setup must not spend a fetch on it. The bound is what keeps routine commands off
# the network.
git -C "$ttl_work" checkout -q -b moved2 moved
printf 'three\n' > "$ttl_work/three.txt"
git -C "$ttl_work" add three.txt
git -C "$ttl_work" commit -qm 'upstream: newer still'
git -C "$ttl_work" push -q "$ttl_up" moved2:main
ttl_moved2="$(git -C "$ttl_work" rev-parse HEAD)"
pf_for "$ttl_root" setup --fork ttl >/dev/null
check "setup inside the bound reuses the ref it fetched" "$([ "$(ttl_tip)" = "$ttl_moved" ] && echo 1 || echo 0)"

# Once the bound has passed, setup refetches it.
if out="$(PI_FORKS_ROOT="$ttl_root" PI_FORKS_SERIES_ROOT="$ttl_root" PI_FORKS_UPSTREAM_TTL=0 bash "$driver" setup --fork ttl 2>&1)"; then rc=0; else rc=$?; fi
check "setup refetches once the bound has passed" "$([ "$rc" = "0" ] && [ "$(ttl_tip)" = "$ttl_moved2" ] && echo 1 || echo 0)"

# A tracking ref the checkout does not hold is fetched regardless of the bound.
git -C "$ttl_checkout" update-ref -d refs/remotes/upstream/main
if out="$(PI_FORKS_ROOT="$ttl_root" PI_FORKS_SERIES_ROOT="$ttl_root" PI_FORKS_UPSTREAM_TTL=3600 bash "$driver" setup --fork ttl 2>&1)"; then rc=0; else rc=$?; fi
check "setup fetches an upstream ref the checkout is missing" "$([ "$rc" = "0" ] && [ "$(ttl_tip)" = "$ttl_moved2" ] && echo 1 || echo 0)"
