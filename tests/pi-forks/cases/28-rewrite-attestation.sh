#!/bin/sh
# Same-tree rewrite attestations, history pins, linear-history enforcement in
# export_branch, and retroactive `bin/pi-forks attest-rewrite`.
#
# Scenario: 28-rewrite-attestation. Sourced by tests/pi-forks.test.sh --scenario
# 28-rewrite-attestation after lib.sh.

new_tmp

ra_root="$tmp/ra-root"
ra_work="$tmp/ra-work"
ra_up="$tmp/up/owner/ra.git"
ra_seed="$tmp/ra-seed"
ra_lane="$ra_root/.forks/lanes/restack/ra"
mkdir -p "$ra_root/bin" "$ra_root/yolo-packs/p" "$(dirname "$ra_up")"

git init -q "$ra_work"
printf 'base\n' > "$ra_work/shared.txt"
git -C "$ra_work" add shared.txt
git -C "$ra_work" commit -qm 'upstream: v1.0.0'
ra_base="$(git -C "$ra_work" rev-parse HEAD)"
git -C "$ra_work" tag v1.0.0
git clone -q --bare "$ra_work" "$ra_up"

# Initial patch branch: two commits over base.
git clone -q "$ra_up" "$ra_seed"
git -C "$ra_seed" checkout -q -b patch/ra "$ra_base"
printf 'patch-1\n' >> "$ra_seed/shared.txt"
git -C "$ra_seed" commit -qam 'ours: patch 1'
printf 'patch-2\n' >> "$ra_seed/shared.txt"
git -C "$ra_seed" commit -qam 'ours: patch 2'
ra_first="$(git -C "$ra_seed" rev-parse refs/heads/patch/ra)"

git init -q "$ra_root"
git -C "$ra_root" fetch -q "$ra_seed" refs/heads/patch/ra:refs/heads/patch/ra
cat > "$ra_root/yolo-packs/p/pack.json" <<'JSON'
{"name": "p", "contributes": [
  {"kind": "files", "into": ".pi/agent/yolo-patched/ra",
   "source": "git+https://github.com/owner/ra?ref=main", "patch_branch": "../../.forks/ra?ref=patch/ra"}
]}
JSON
printf 'owner/ra  patch/ra\n' > "$ra_root/bin/pi-forks.list"
mkdir -p "$ra_root/yolo-packs/fork-pins"
printf '%s\n%s\n%s\n' "$ra_first" "$ra_seed" "$ra_base" > "$ra_root/yolo-packs/fork-pins/ra"
git -C "$ra_root" add -A
git -C "$ra_root" commit -qm 'fixture: converted fork for rewrite attestation'

ra_pf() { pf_for "$ra_root" "$@"; }
run_ra() { if out="$(ra_pf "$@" 2>&1)"; then rc=0; else rc=$?; fi; }

run_ra setup --fork ra
run_ra setup --lane restack --fork ra
check "rewrite-attestation lane starts at the delivery branch" \
  "$([ "$rc" = "0" ] && [ "$(git -C "$ra_lane" rev-parse main)" = "$ra_first" ] && echo 1 || echo 0)"

# 1. export_branch refuses merge commits in base..main.
git -C "$ra_lane" checkout -q -b side "$ra_base"
printf 'side\n' > "$ra_lane/side.txt"
git -C "$ra_lane" add side.txt
git -C "$ra_lane" commit -qm 'side commit'
git -C "$ra_lane" checkout -q main
git -C "$ra_lane" merge -q --no-ff side -m 'merge side into main'
run_ra export --lane restack --fork ra
check "export_branch refuses merge commits in base..main" \
  "$([ "$rc" != "0" ] && says 'REFUSED: merge commits' && [ "$(git -C "$ra_root" rev-parse refs/heads/patch/ra)" = "$ra_first" ] && echo 1 || echo 0)"

# 2. Same-tree restack with export --force pins old and writes same-tree attestation.
git -C "$ra_lane" reset -q --hard "$ra_base"
printf 'base\npatch-1\npatch-2\n' > "$ra_lane/shared.txt"
git -C "$ra_lane" commit -qam 'ours: squashed patch 1+2'
ra_restacked="$(git -C "$ra_lane" rev-parse main)"
ra_tree="$(git -C "$ra_lane" rev-parse "$ra_restacked^{tree}")"
check "restacked commit has the exact same tree as ra_first" \
  "$([ "$ra_restacked" != "$ra_first" ] && [ "$ra_tree" = "$(git -C "$ra_root" rev-parse "$ra_first^{tree}")" ] && echo 1 || echo 0)"

run_ra export --lane restack --fork ra --force
ra_attest_ref="refs/pi-forks/attestations/ra/${ra_first}-${ra_restacked}"
ra_pin_ref="refs/pi-forks/history/ra/${ra_first}"
check "same-tree export --force succeeds and reports same-tree attestation" \
  "$([ "$rc" = "0" ] && says 'attest   : same-tree' && [ "$(git -C "$ra_root" rev-parse refs/heads/patch/ra)" = "$ra_restacked" ] && echo 1 || echo 0)"
check "same-tree export --force pins old commit in refs/pi-forks/history" \
  "$([ "$(git -C "$ra_root" rev-parse --verify --quiet "$ra_pin_ref")" = "$ra_first" ] && echo 1 || echo 0)"
check "same-tree export --force writes a valid schema-1 same-tree attestation blob" \
  "$(python3 -c '
import json, subprocess, sys
repo, ref, old, new, base, tree = sys.argv[1:7]
blob = subprocess.check_output(["git", "-C", repo, "rev-parse", "--verify", ref], text=True).strip()
data = json.loads(subprocess.check_output(["git", "-C", repo, "cat-file", "blob", blob], text=True))
ok = (
    data.get("schema") == 1
    and data.get("kind") == "patch-branch-rewrite"
    and data.get("fork") == "ra"
    and data.get("branch") == "patch/ra"
    and data.get("old") == old
    and data.get("new") == new
    and data.get("base") == base
    and data.get("tree") == tree
    and data.get("proof") == "same-tree"
    and isinstance(data.get("recorded_at"), str) and bool(data["recorded_at"])
)
sys.exit(0 if ok else 1)
' "$ra_root" "$ra_attest_ref" "$ra_first" "$ra_restacked" "$ra_base" "$ra_tree" && echo 1 || echo 0)"

# 3. Tree-different export --force updates branch and pin, but writes NO attestation.
git -C "$ra_lane" reset -q --hard "$ra_base"
printf 'base\ndifferent-content\n' > "$ra_lane/shared.txt"
git -C "$ra_lane" commit -qam 'ours: tree-changing rebase'
ra_diff="$(git -C "$ra_lane" rev-parse main)"
run_ra export --lane restack --fork ra --force
ra_diff_attest="refs/pi-forks/attestations/ra/${ra_restacked}-${ra_diff}"
check "tree-different export --force still moves local branch and pins old, but refuses attestation" \
  "$([ "$rc" = "0" ] && says 'attest   : refused' && says 'trees differ' && [ "$(git -C "$ra_root" rev-parse refs/heads/patch/ra)" = "$ra_diff" ] && [ "$(git -C "$ra_root" rev-parse --verify --quiet "refs/pi-forks/history/ra/${ra_restacked}")" = "$ra_restacked" ] && echo 1 || echo 0)"
check "tree-different export --force writes no attestation ref" \
  "$(! git -C "$ra_root" rev-parse --verify --quiet "$ra_diff_attest" >/dev/null 2>&1 && echo 1 || echo 0)"

# 4. attest-rewrite refuses when trees differ (and writes no ref).
run_ra attest-rewrite --fork ra --from "$ra_restacked" --to "$ra_diff"
check "attest-rewrite exits non-zero when trees differ and writes no attestation" \
  "$([ "$rc" != "0" ] && says 'REFUSED:' && says 'different trees' && ! git -C "$ra_root" rev-parse --verify --quiet "$ra_diff_attest" >/dev/null 2>&1 && echo 1 || echo 0)"

# 5. attest-rewrite refuses when --from is an ancestor of --to (fast-forward needs no attestation).
printf 'extra\n' >> "$ra_lane/shared.txt"
git -C "$ra_lane" commit -qam 'ours: fast-forward commit'
ra_ff="$(git -C "$ra_lane" rev-parse main)"
run_ra export --lane restack --fork ra
run_ra attest-rewrite --fork ra --from "$ra_diff" --to "$ra_ff"
check "attest-rewrite refuses when --from is an ancestor of --to" \
  "$([ "$rc" != "0" ] && says 'REFUSED:' && says 'fast-forward needs no attestation' && echo 1 || echo 0)"

# 6. Retroactive attest-rewrite for an existing same-tree pair (short OIDs, default --to, and linked worktree common-dir placement).
git -C "$ra_lane" reset -q --hard "$ra_base"
printf 'base\ndifferent-content\nextra\n' > "$ra_lane/shared.txt"
git -C "$ra_lane" commit -qam 'ours: retroactively restacked'
ra_retro="$(git -C "$ra_lane" rev-parse main)"
# Move patch/ra directly to simulate a pre-existing unattested restack.
git -C "$ra_root" fetch -q --no-tags "$ra_lane" "$ra_retro"
git -C "$ra_root" update-ref refs/heads/patch/ra "$ra_retro"
printf '%s\n%s\n%s\n' "$ra_retro" "$ra_seed" "$ra_base" > "$ra_root/yolo-packs/fork-pins/ra"
ra_wt="$tmp/ra-wt"
git -C "$ra_root" worktree add -q --detach "$ra_wt"
ra_ff_short="$(printf '%s' "$ra_ff" | cut -c1-10)"
if out="$(PI_FORKS_ROOT="$ra_root" PI_FORKS_SERIES_ROOT="$ra_wt" "$driver" attest-rewrite --fork ra --from "$ra_ff_short" 2>&1)"; then rc=0; else rc=$?; fi
ra_retro_attest="refs/pi-forks/attestations/ra/${ra_ff}-${ra_retro}"
ra_retro_pin="refs/pi-forks/history/ra/${ra_ff}"
check "attest-rewrite records same-tree attestation and history pin in common git dir from a linked worktree using short --from and default --to" \
  "$([ "$rc" = "0" ] && [ "$(git -C "$ra_root" rev-parse --verify --quiet "$ra_retro_pin")" = "$ra_ff" ] && git -C "$ra_root" rev-parse --verify --quiet "$ra_retro_attest" >/dev/null 2>&1 && echo 1 || echo 0)"
