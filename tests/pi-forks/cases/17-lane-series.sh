#!/bin/sh
# the series, the manifest and the pack declarations are read from the tree being verified, not from PI_FORKS_ROOT.
#
# Scenario: 17-lane-series. Sourced by tests/pi-forks.test.sh --scenario 17-lane-series after lib.sh;
# it builds its own fixture in its own temp root, so no case here can see another
# scenario's state.

new_tmp
build_core_fixture
run_pf setup

# 13. The series come from the tree being verified, not from PI_FORKS_ROOT. A lane tree
#     holds its own driver, manifest, pack declaration and series, and points at the
#     shared checkouts with PI_FORKS_ROOT -- which must move only the checkouts.
#     Reading the shared tree's series instead reported a correct 12-patch series as the
#     export of an 11-patch one (2026-10-24), so the verdict follows the tree, and the
#     output names the series directory it read.
lane="$tmp/lane"
lane_series="$lane/yolo-packs/p/patches/ext"
mkdir -p "$lane/bin" "$lane_series"
cp "$driver" "$lane/bin/pi-forks"
chmod +x "$lane/bin/pi-forks"
cp "$root/bin/pi-forks.list" "$lane/bin/pi-forks.list"
cp "$root/yolo-packs/p/pack.json" "$lane/yolo-packs/p/pack.json"
cp "$series"/*.patch "$lane_series/"
[ ! -f "$series/README.md" ] || cp "$series/README.md" "$lane_series/"

# The lane's series is its own copy, identical to the shared one: it passes, and the
# output says which directory answered.
if out="$(PI_FORKS_ROOT="$root" bash "$lane/bin/pi-forks" check --fork ext 2>&1)"; then rc=0; else rc=$?; fi
check "a lane's own series is the one checked" "$([ "$rc" = "0" ] && says "the series replays to main's tree" && echo 1 || echo 0)"
check "check names the series directory it read" "$(says "$lane_series" && echo 1 || echo 0)"

# A lane series that differs from the shared one fails on ITS OWN content -- a third
# patch the shared series does not have -- while the shared tree's series still passes.
lane_base="$(sed -n 's/^base-commit: //p' "$(LC_ALL=C ls "$lane_series"/*.patch | head -n 1)")"
git clone -q "$up" "$tmp/lane-work"
git -C "$tmp/lane-work" checkout -q -B lane "$lane_base"
git -C "$tmp/lane-work" am -q "$lane_series"/*.patch
printf 'lane only\n' > "$tmp/lane-work/lane.txt"
git -C "$tmp/lane-work" add lane.txt
git -C "$tmp/lane-work" commit -qm "ours: lane only"
rm -f "$lane_series"/*.patch
git -C "$tmp/lane-work" format-patch -q --no-signature --suffix=.patch \
  --base="$lane_base" -o "$lane_series" "$lane_base..HEAD"
if out="$(PI_FORKS_ROOT="$root" bash "$lane/bin/pi-forks" check --fork ext 2>&1)"; then rc=0; else rc=$?; fi
check "a lane series that differs from the shared one fails" "$([ "$rc" != "0" ] && says "main's tree is not the series' replay" && echo 1 || echo 0)"
check "that verdict names the lane's series directory" "$(says "$lane_series" && echo 1 || echo 0)"
run_pf check --fork ext
check "the shared tree's own series still passes" "$([ "$rc" = "0" ] && echo 1 || echo 0)"
if out="$(PI_FORKS_ROOT="$root" bash "$lane/bin/pi-forks" patch-branch verify --fork ext 2>&1)"; then rc=0; else rc=$?; fi
check "patch-branch verify reads the lane's series too" "$([ "$rc" != "0" ] && says 'is not the export of' && says "$lane_series" && echo 1 || echo 0)"

# The manifest is the tree's as well: a lane that moves a series directory is followed.
printf 'owner/ext  yolo-packs/p/patches/ext-lane\n' > "$lane/bin/pi-forks.list"
if out="$(PI_FORKS_ROOT="$root" bash "$lane/bin/pi-forks" list 2>&1)"; then rc=0; else rc=$?; fi
check "the manifest comes from the tree being verified" "$([ "$rc" = "0" ] && says 'yolo-packs/p/patches/ext-lane' && echo 1 || echo 0)"
