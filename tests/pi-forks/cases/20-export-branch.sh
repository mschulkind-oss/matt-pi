#!/bin/sh
# export keeps the repository's patch branch equal to the series, and names a rewind.
#
# Scenario: 20-export-branch. Sourced by tests/pi-forks.test.sh --scenario 20-export-branch after lib.sh;
# it builds its own fixture in its own temp root, so no case here can see another
# scenario's state.

new_tmp

# 17. `export` is the only verb that replaces a series, so it is where the repository's
#     patch branch is kept equal to that series: the branch is what a migrated pack
#     delivers, and one left at an older export is a delivery that differs from the tree
#     that deploys. A move is stated, and a tip the series no longer carries is named as
#     rewound rather than reported as a fast-forward.
exp_root="$tmp/exp-root"
exp_up="$tmp/up/owner/exp.git"
exp_work="$tmp/exp-work"
exp_series="$exp_root/yolo-packs/p/patches/exp"
mkdir -p "$exp_root/bin" "$exp_series"
git init -q "$exp_root"
printf 'repository\n' > "$exp_root/README"
git -C "$exp_root" add -A
git -C "$exp_root" commit -qm "fixture: the repository that carries the branch"
git init -q "$exp_work"
printf 'base\n' > "$exp_work/a.txt"
git -C "$exp_work" add a.txt
git -C "$exp_work" commit -qm "upstream: base"
exp_base="$(git -C "$exp_work" rev-parse HEAD)"
git clone -q --bare "$exp_work" "$exp_up"
git -C "$exp_work" remote add upstream "https://github.com/owner/exp.git"
printf 'patched\n' >> "$exp_work/a.txt"
git -C "$exp_work" commit -qam "ours: patch a"
git -C "$exp_work" format-patch -q --no-signature --suffix=.patch --base="$exp_base" \
  -o "$exp_series" "$exp_base..HEAD"
cat > "$exp_root/yolo-packs/p/pack.json" <<'JSON'
{"name": "p", "contributes": [
  {"kind": "files", "into": ".pi/agent/yolo-patched/exp",
   "source": "git+https://github.com/owner/exp?ref=main", "patches": "patches/exp"}
]}
JSON
printf 'owner/exp  yolo-packs/p/patches/exp\n' > "$exp_root/bin/pi-forks.list"
git -C "$exp_root" add -A
git -C "$exp_root" commit -qm "fixture: the series and the pack"
exp_pf() { pf_for "$exp_root" "$@"; }
run_exp() { if out="$(exp_pf "$@" 2>&1)"; then rc=0; else rc=$?; fi; }
run_exp setup --fork exp
check "export's fixture checkouts the series" "$([ "$rc" = "0" ] && [ -e "$exp_root/.forks/exp/.git" ] && echo 1 || echo 0)"
printf 'more\n' >> "$exp_root/.forks/exp/a.txt"
git -C "$exp_root/.forks/exp" commit -qam "ours: patch a more"
exp_tip="$(git -C "$exp_root/.forks/exp" rev-parse refs/heads/main)"
run_exp export --fork exp
check "export exits 0" "$([ "$rc" = "0" ] && echo 1 || echo 0)"
check "export creates the repository's patch branch at the exported tip" \
  "$([ "$(git -C "$exp_root" rev-parse --verify --quiet refs/heads/patch/exp)" = "$exp_tip" ] && echo 1 || echo 0)"
check "and says the branch moved" \
  "$(says 'branch   : refs/heads/patch/exp created at' && echo 1 || echo 0)"
run_exp export --fork exp
check "a second export leaves the branch where it is, silently" \
  "$([ "$rc" = "0" ] && says 'branch   :' && echo 0 || echo 1)"
# A tip the series no longer carries is rewound, and said so.
git -C "$exp_root/.forks/exp" commit -q --amend -m "ours: patch a more, amended"
exp_tip="$(git -C "$exp_root/.forks/exp" rev-parse refs/heads/main)"
run_exp export --fork exp
check "a branch the export rewinds is named as rewound" \
  "$([ "$rc" = "0" ] && says 'rewound from' && [ "$(git -C "$exp_root" rev-parse refs/heads/patch/exp)" = "$exp_tip" ] && echo 1 || echo 0)"
