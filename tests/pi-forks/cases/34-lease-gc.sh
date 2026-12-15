#!/bin/sh
# Lane leases and garbage collection: live lease refusal, expired takeover,
# single-writer branch editorship refusal, and gc reaping expired workspaces
# plus sealed builds beyond current + N=1.
#
# Scenario: 34-lease-gc. Sourced by tests/pi-forks.test.sh --scenario 34-lease-gc
# after lib.sh; it builds its own fixture in its own temp root.

new_tmp

lg_root="$tmp/lg-root"
lg_work="$tmp/lg-work"
lg_up="$tmp/up/owner/br.git"
lg_seed="$tmp/lg-seed"
mkdir -p "$lg_root/bin" "$lg_root/yolo-packs/p" "$lg_root/yolo-packs/fork-pins" "$(dirname "$lg_up")"

git init -q "$lg_work"
printf 'base\n' > "$lg_work/shared.txt"
git -C "$lg_work" add shared.txt
git -C "$lg_work" commit -qm 'upstream: base'
lg_base="$(git -C "$lg_work" rev-parse HEAD)"
git -C "$lg_work" tag v1.0.0
git clone -q --bare "$lg_work" "$lg_up"

git clone -q "$lg_up" "$lg_seed"
git -C "$lg_seed" checkout -q -b patch/br "$lg_base"
printf 'ours\n' > "$lg_seed/shared.txt"
git -C "$lg_seed" add shared.txt
git -C "$lg_seed" commit -qm 'ours: first fix'
lg_first="$(git -C "$lg_seed" rev-parse refs/heads/patch/br)"

git init -q "$lg_root"
git -C "$lg_root" fetch -q "$lg_seed" refs/heads/patch/br:refs/heads/patch/br
cat > "$lg_root/yolo-packs/p/pack.json" <<'JSON'
{"name": "p", "contributes": [
  {"kind": "files", "into": ".pi/agent/yolo-patched/br",
   "source": "git+https://github.com/owner/br?ref=main", "patch_branch": "../../.forks/br?ref=patch/br"}
]}
JSON
printf 'owner/br  patch/br\n' > "$lg_root/bin/pi-forks.list"
printf '%s\n%s\n%s\n' "$lg_first" "$lg_seed" "$lg_base" > "$lg_root/yolo-packs/fork-pins/br"
git -C "$lg_root" add -A
git -C "$lg_root" commit -qm 'fixture: lease and gc'

run_lg() {
  if out="$(PI_FORKS_ROOT="$lg_root" PI_FORKS_SERIES_ROOT="$lg_root" bash "$driver" "$@" 2>&1)"; then rc=0; else rc=$?; fi
}

now=1700000000
ws_alpha="$lg_root/.forks/lanes/alpha/br"
ws_beta="$lg_root/.forks/lanes/beta/br"
ws_gamma="$lg_root/.forks/lanes/gamma/br"
ws_delta="$lg_root/.forks/lanes/delta/br"

# 1. setup --lane records a lease (lane, owner PI_FORKS_LEASE_OWNER, expiry).
PI_FORKS_LEASE_OWNER=run-owner-1 PI_FORKS_NOW="$now" PI_FORKS_LEASE_TTL=3600 run_lg setup --lane alpha --fork br
lease_file="$ws_alpha/.git/pi-forks-lease"
check "setup --lane records a lease file with lane, owner, and expiry" \
  "$([ "$rc" = "0" ] && [ -f "$lease_file" ] && grep -qx 'lane=alpha' "$lease_file" && grep -qx 'owner=run-owner-1' "$lease_file" && grep -qx "expiry=$((now + 3600))" "$lease_file" && echo 1 || echo 0)"
check "lane workspace with lease file stays git-clean" \
  "$([ -z "$(git -C "$ws_alpha" status --porcelain)" ] && echo 1 || echo 0)"

# 2. Live lease held by another owner is refused, naming the holder.
PI_FORKS_LEASE_OWNER=run-owner-2 PI_FORKS_NOW="$((now + 100))" run_lg setup --lane alpha --fork br
check "second setup by another owner on a live lease is refused, naming the holder" \
  "$([ "$rc" != "0" ] && says 'REFUSED' && says 'run-owner-1' && echo 1 || echo 0)"

# Same owner can re-run setup on its live lease.
PI_FORKS_LEASE_OWNER=run-owner-1 PI_FORKS_NOW="$((now + 100))" PI_FORKS_LEASE_TTL=3600 run_lg setup --lane alpha --fork br
check "same owner re-running setup on its live lease succeeds" \
  "$([ "$rc" = "0" ] && echo 1 || echo 0)"

# 3. Two lanes cannot both hold the lease to advance the same patch branch.
PI_FORKS_LEASE_OWNER=run-owner-2 PI_FORKS_NOW="$((now + 200))" run_lg setup --lane beta --fork br
check "second lane for the same patch-branch fork is refused, naming the first lane" \
  "$([ "$rc" != "0" ] && says 'REFUSED' && says 'alpha' && [ ! -e "$ws_beta" ] && echo 1 || echo 0)"

# 4. Expired lease is taken over with a line saying so.
PI_FORKS_LEASE_OWNER=run-owner-2 PI_FORKS_NOW="$((now + 5000))" PI_FORKS_LEASE_TTL=3600 run_lg setup --lane alpha --fork br
check "expired lease is taken over with a line saying so" \
  "$([ "$rc" = "0" ] && says 'taking over expired lease' && grep -qx 'owner=run-owner-2' "$lease_file" && echo 1 || echo 0)"

# 5. gc removes expired lane workspaces and keeps live ones.
PI_FORKS_NOW="$((now + 5000))" run_lg gc
check "gc keeps a live lane workspace" \
  "$([ "$rc" = "0" ] && [ -d "$ws_alpha" ] && echo 1 || echo 0)"

PI_FORKS_NOW="$((now + 10000))" run_lg gc
check "gc removes an expired lane workspace" \
  "$([ "$rc" = "0" ] && [ ! -e "$ws_alpha" ] && echo 1 || echo 0)"

# setup runs gc opportunistically: an expired lane gamma does not block delta.
PI_FORKS_LEASE_OWNER=run-gamma PI_FORKS_NOW="$((now + 10000))" PI_FORKS_LEASE_TTL=60 run_lg setup --lane gamma --fork br
check "gamma lane setup succeeds" "$([ "$rc" = "0" ] && [ -d "$ws_gamma" ] && echo 1 || echo 0)"

PI_FORKS_LEASE_OWNER=run-delta PI_FORKS_NOW="$((now + 10100))" PI_FORKS_LEASE_TTL=3600 run_lg setup --lane delta --fork br
check "setup runs gc opportunistically, reaping expired gamma so delta succeeds" \
  "$([ "$rc" = "0" ] && [ ! -e "$ws_gamma" ] && [ -d "$ws_delta" ] && echo 1 || echo 0)"

# 6. gc removes sealed builds other than each fork's current fingerprint and N=1 previous.
cur_fp="$(PI_FORKS_ROOT="$lg_root" PI_FORKS_SERIES_ROOT="$lg_root" bash "$driver" fingerprint --fork br | awk '{ for (i=2; i<=NF; i++) if ($i ~ /^fingerprint=/) { sub(/^fingerprint=/, "", $i); print $i; exit } }')"
builds_dir="$(git -C "$lg_root" rev-parse --path-format=absolute --git-common-dir)/forks/builds/br"
mkdir -p "$builds_dir/$cur_fp" "$builds_dir/old1" "$builds_dir/old2" "$builds_dir/old3"
printf 'cur\n' > "$builds_dir/$cur_fp/marker"
printf 'old1\n' > "$builds_dir/old1/marker"
printf 'old2\n' > "$builds_dir/old2/marker"
printf 'old3\n' > "$builds_dir/old3/marker"
touch -d '2026-01-01 00:01:00 UTC' "$builds_dir/old1"
touch -d '2026-01-01 00:02:00 UTC' "$builds_dir/old2"
touch -d '2026-01-01 00:03:00 UTC' "$builds_dir/old3"
chmod -R a-w "$builds_dir/$cur_fp" "$builds_dir/old1" "$builds_dir/old2" "$builds_dir/old3"

PI_FORKS_NOW="$((now + 10100))" run_lg gc
check "gc keeps the current fingerprint sealed build" \
  "$([ "$rc" = "0" ] && [ -d "$builds_dir/$cur_fp" ] && echo 1 || echo 0)"
check "gc keeps the most recent previous sealed build (N=1)" \
  "$([ -d "$builds_dir/old3" ] && echo 1 || echo 0)"
check "gc removes older sealed builds beyond N=1" \
  "$([ ! -e "$builds_dir/old2" ] && [ ! -e "$builds_dir/old1" ] && echo 1 || echo 0)"

chmod -R u+w "$builds_dir" 2>/dev/null || true
