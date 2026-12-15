#!/bin/sh
# export refuses to create or move a patch branch when PI_FORKS_SERIES_ROOT is not
# the top level of its own git repository, and never climbs to an enclosing repo.
#
# Scenario: 29-series-root-repo. Sourced by tests/pi-forks.test.sh --scenario
# 29-series-root-repo after lib.sh; it builds its own fixture in its own temp root,
# so no case here can see another scenario's state.

new_tmp

enclosing="$tmp/enclosing"
git init -q "$enclosing"
printf 'enclosing\n' > "$enclosing/README"
git -C "$enclosing" add README
git -C "$enclosing" commit -qm "fixture: enclosing repo"

# 1. Committed-series fork whose fixture root has no .git of its own and sits
# inside $enclosing.
ser_root="$enclosing/nested/series-root"
ser_up="$tmp/up/owner/nested.git"
ser_work="$tmp/nested-work"
ser_series="$ser_root/yolo-packs/p/patches/nested"
mkdir -p "$ser_root/bin" "$ser_series" "$tmp/up/owner"

git init -q "$ser_work"
printf 'base\n' > "$ser_work/a.txt"
git -C "$ser_work" add a.txt
git -C "$ser_work" commit -qm "upstream: base"
ser_base="$(git -C "$ser_work" rev-parse HEAD)"
git clone -q --bare "$ser_work" "$ser_up"
git -C "$ser_work" remote add upstream "https://github.com/owner/nested.git"
printf 'patched\n' >> "$ser_work/a.txt"
git -C "$ser_work" commit -qam "ours: patch a"
git -C "$ser_work" format-patch -q --no-signature --suffix=.patch --base="$ser_base" \
  -o "$ser_series" "$ser_base..HEAD"

cat > "$ser_root/yolo-packs/p/pack.json" <<'JSON'
{"name": "p", "contributes": [
  {"kind": "files", "into": ".pi/agent/yolo-patched/nested",
   "source": "git+https://github.com/owner/nested?ref=main", "patches": "patches/nested"}
]}
JSON
printf 'owner/nested  yolo-packs/p/patches/nested\n' > "$ser_root/bin/pi-forks.list"

run_ser() { if out="$(pf_for "$ser_root" "$@" 2>&1)"; then rc=0; else rc=$?; fi; }
run_ser setup --fork nested
check "nested series fixture: setup succeeds" "$([ "$rc" = "0" ] && echo 1 || echo 0)"

printf 'more\n' >> "$ser_root/.forks/nested/a.txt"
git -C "$ser_root/.forks/nested" commit -qam "ours: patch a more"
run_ser export --fork nested
check "series export inside enclosing repo still writes the series" \
  "$([ "$rc" = "0" ] && [ "$(ls "$ser_series"/*.patch | wc -l | tr -d ' ')" = "2" ] && echo 1 || echo 0)"
check "series export refuses patch-branch move and names the series root" \
  "$(says 'REFUSED' && says "$ser_root" && echo 1 || echo 0)"
check "series export adds no patch ref to the enclosing repository" \
  "$([ -z "$(git -C "$enclosing" for-each-ref refs/heads/patch/)" ] && echo 1 || echo 0)"

# 2. Patch-branch fork whose fixture root has no .git of its own and sits
# inside $enclosing.
br_root="$enclosing/nested/branch-root"
br_up="$tmp/up/owner/brnested.git"
br_work="$tmp/brnested-work"
mkdir -p "$br_root/bin" "$br_root/yolo-packs/p" "$br_root/.forks"

git init -q "$br_work"
printf 'base\n' > "$br_work/a.txt"
git -C "$br_work" add a.txt
git -C "$br_work" commit -qm "upstream: base"
git clone -q --bare "$br_work" "$br_up"
git clone -q "$br_up" "$br_root/.forks/brnested"
git -C "$br_root/.forks/brnested" remote rename origin upstream
printf 'ours\n' >> "$br_root/.forks/brnested/a.txt"
git -C "$br_root/.forks/brnested" commit -qam "ours: branch commit"

cat > "$br_root/yolo-packs/p/pack.json" <<'JSON'
{"name": "p", "contributes": [
  {"kind": "files", "into": ".pi/agent/yolo-patched/brnested",
   "source": "git+https://github.com/owner/brnested?ref=main",
   "patch_branch": "../../.forks/brnested?ref=patch/brnested"}
]}
JSON
printf 'owner/brnested  patch/brnested\n' > "$br_root/bin/pi-forks.list"

if out="$(pf_for "$br_root" export --fork brnested 2>&1)"; then rc=0; else rc=$?; fi
check "patch-branch export refuses when series root is not a git repo top level" \
  "$([ "$rc" != "0" ] && says 'REFUSED' && says "$br_root" && echo 1 || echo 0)"
check "patch-branch export adds no patch ref to the enclosing repository" \
  "$([ -z "$(git -C "$enclosing" for-each-ref refs/heads/patch/)" ] && echo 1 || echo 0)"
