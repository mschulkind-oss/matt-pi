#!/bin/sh
# Sealed fingerprint builds: `candidate` builds at `<forks_root>/builds/<name>/<fingerprint>`
# under a per-fingerprint lock, writes the stamp last, seals with `chmod -R a-w`, reuses on
# hit, clears and rebuilds once on missing/mismatched stamp (hard-refusing if still
# mismatched), and runs only `("pi-session-search", "test")` in a writable per-run copy.

new_tmp
# Ensure uid 65534 can traverse $tmp when testing kernel `a-w` write refusal under root.
chmod a+rx "$tmp"

root="$tmp/sb-repo"
work="$tmp/sb-work"
delivery="$tmp/sb-delivery.git"
mkdir -p "$root/bin" "$root/yolo-packs/p" "$root/yolo-packs/fork-pins"
chmod a+rx "$root"

git init -q -b main "$work"
printf 'base\n' > "$work/file.txt"
printf '{"name":"sealed","scripts":{"build":"true"}}\n' > "$work/package.json"
printf '{"lockfileVersion":3}\n' > "$work/package-lock.json"
printf 'node_modules/\n' > "$work/.gitignore"
git -C "$work" add file.txt package.json package-lock.json .gitignore
git -C "$work" commit -qm "upstream: base"
base="$(git -C "$work" rev-parse HEAD)"
printf 'ours\n' >> "$work/file.txt"
git -C "$work" commit -qam "ours: patch"
pin="$(git -C "$work" rev-parse HEAD)"
git clone -q --bare "$work" "$delivery"

git init -q -b main "$root"
chmod a+rx "$root/.git"
cat > "$root/yolo-packs/p/pack.json" <<'JSON'
{"name":"p","contributes":[
  {"kind":"files","into":".pi/agent/yolo-patched/sealed",
   "source":"git+https://github.com/owner/sealed?ref=main",
   "patch_branch":"git+https://example.invalid/delivery?ref=patch/sealed"},
  {"kind":"files","into":".pi/agent/yolo-patched/pi-session-search",
   "source":"git+https://github.com/owner/pi-session-search?ref=main",
   "patch_branch":"git+https://example.invalid/delivery?ref=patch/pi-session-search"}
]}
JSON
printf 'owner/sealed  patch/sealed\nowner/pi-session-search  patch/pi-session-search\n' > "$root/bin/pi-forks.list"
printf '%s\n%s\n%s\n' "$pin" "$delivery" "$base" > "$root/yolo-packs/fork-pins/sealed"
printf '%s\n%s\n%s\n' "$pin" "$delivery" "$base" > "$root/yolo-packs/fork-pins/pi-session-search"

sb_pf() { pf_for "$root" "$@"; }

# ── 1. --print-path builds when absent and prints ONLY the sealed path ────────
fp_line="$(sb_pf fingerprint --fork sealed)"
want_fp="$(printf '%s\n' "$fp_line" | sed -n 's/.*fingerprint=\([0-9a-f]\{64\}\)$/\1/p')"
want_dir="$root/.git/forks/builds/sealed/$want_fp"

if path_out="$(sb_pf candidate --print-path --fork sealed 2>"$tmp/pp.err")"; then rc=0; else rc=$?; fi
check "--print-path builds when absent and prints only the sealed build path" \
  "$([ "$rc" = 0 ] && [ "$path_out" = "$want_dir" ] && [ "$(printf '%s\n' "$path_out" | wc -l | tr -d ' ')" = 1 ] && [ -d "$want_dir/.git" ] && echo 1 || echo 0)"

has_write_bits() {
  python3 -c '
import os, stat, sys
for r, ds, fs in os.walk(sys.argv[1]):
    for name in ds + fs:
        p = os.path.join(r, name)
        st = os.lstat(p)
        if not stat.S_ISLNK(st.st_mode) and (stat.S_IMODE(st.st_mode) & 0o222):
            sys.exit(0)
sys.exit(1)
' "$1"
}

stamp="$want_dir/.pi-forks-stamp"
check "stamp records full tuple, producing command and completion marker" \
  "$([ -f "$stamp" ] && grep -qx "fork=sealed" "$stamp" && grep -qx "base=$base" "$stamp" && grep -qx "pin=$pin" "$stamp" && grep -q '^tooling=node=' "$stamp" && grep -qx "fingerprint=$want_fp" "$stamp" && grep -q '^command=' "$stamp" && grep -qx 'complete=true' "$stamp" && echo 1 || echo 0)"
check "sealed build has no write bits anywhere" \
  "$(! has_write_bits "$want_dir" && echo 1 || echo 0)"
check "sealed build working tree is git-clean despite stamp file" \
  "$([ -z "$(git -C "$want_dir" status --porcelain)" ] && echo 1 || echo 0)"

# ── 2. Reuse without rebuilding ───────────────────────────────────────────────
if out="$(sb_pf candidate --fork sealed 2>&1)"; then rc=0; else rc=$?; fi
check "second call with the same fingerprint reuses the sealed build" \
  "$([ "$rc" = 0 ] && says '(sealed, reused)' && echo 1 || echo 0)"

# Verify --build installs & builds once, then reuses without invoking npm ci or npm run build.
mkdir -p "$tmp/fakebin"
cat > "$tmp/fakebin/npm" <<FAKE
#!/bin/sh
if [ "\$1" = "--version" ]; then echo "9.9.9-sealed"; exit 0; fi
echo "NPM \$*" >> "$tmp/npm-calls"
exit 0
FAKE
chmod +x "$tmp/fakebin/npm"
: > "$tmp/npm-calls"
if out="$(PATH="$tmp/fakebin:$PATH" sb_pf candidate --fork sealed --build 2>&1)"; then rc=0; else rc=$?; fi
check "first --build installs and compiles into its fingerprint path" \
  "$([ "$rc" = 0 ] && grep -q 'NPM ci --ignore-scripts' "$tmp/npm-calls" && grep -q 'NPM run build' "$tmp/npm-calls" && echo 1 || echo 0)"
: > "$tmp/npm-calls"
if out="$(PATH="$tmp/fakebin:$PATH" sb_pf candidate --fork sealed --build 2>&1)"; then rc=0; else rc=$?; fi
check "second --build with the same fingerprint reuses without rebuilding" \
  "$([ "$rc" = 0 ] && says '(sealed, reused)' && ! grep -q 'NPM ci' "$tmp/npm-calls" && ! grep -q 'NPM run build' "$tmp/npm-calls" && echo 1 || echo 0)"

# ── 3. The seal refuses a write ───────────────────────────────────────────────
chmod a+rx "$root/.git/forks" "$root/.git/forks/builds" "$root/.git/forks/builds/sealed"
if out="$(sb_pf candidate --fork sealed -- python3 -c '
import os, sys
if os.geteuid() == 0:
    os.setgid(65534)
    os.setuid(65534)
try:
    with open("should-fail.txt", "w") as f:
        f.write("nope\n")
    sys.exit(0)
except PermissionError as e:
    print("WRITE-REFUSED:", e)
    sys.exit(13)
' 2>&1)"; then rc=0; else rc=$?; fi
check "a write inside the sealed build fails at the write" \
  "$([ "$rc" = 13 ] && says 'WRITE-REFUSED:' && [ ! -e "$want_dir/should-fail.txt" ] && echo 1 || echo 0)"

# ── 4. Missing or mismatched stamp clears and rebuilds once at the same path ─
chmod -R u+w "$want_dir"
rm -f "$stamp"
printf 'stale\n' > "$want_dir/stale-marker"
if out="$(sb_pf candidate --fork sealed 2>&1)"; then rc=0; else rc=$?; fi
check "a missing stamp clears and rebuilds once at the same path" \
  "$([ "$rc" = 0 ] && [ ! -e "$want_dir/stale-marker" ] && grep -qx "fingerprint=$want_fp" "$stamp" && ! has_write_bits "$want_dir" && echo 1 || echo 0)"

chmod -R u+w "$want_dir"
sed "s/^fingerprint=.*/fingerprint=0000000000000000000000000000000000000000000000000000000000000000/" "$stamp" > "$stamp.tmp"
mv "$stamp.tmp" "$stamp"
chmod -R a-w "$want_dir"
if out="$(sb_pf candidate --fork sealed 2>&1)"; then rc=0; else rc=$?; fi
check "a mismatched stamp clears and rebuilds once at the same path" \
  "$([ "$rc" = 0 ] && grep -qx "fingerprint=$want_fp" "$stamp" && ! has_write_bits "$want_dir" && echo 1 || echo 0)"

# ── 5. Hard refusal when rebuilt stamp still mismatches (D-FC4) ───────────────
chmod -R u+w "$want_dir"
rm -f "$stamp"
bad_fp="deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef"
if out="$(PI_FORKS_ROOT="$root" PI_FORKS_SERIES_ROOT="$root" driver_snippet "
  write_build_stamp() {
    local dir=\"\$1\"
    mkdir -p \"\$dir/.git/info\"
    printf 'fork=sealed\nbase=$base\npin=$pin\ntooling=node=v0 npm=0\nfingerprint=$bad_fp\ndeps=0\nbuild=0\ncommand=test\ncomplete=true\n' > \"\$dir/.pi-forks-stamp\"
  }
  cmd_candidate --fork sealed
" 2>&1)"; then rc=0; else rc=$?; fi
check "a rebuilt stamp that still mismatches exits non-zero naming expected and actual fingerprints" \
  "$([ "$rc" != 0 ] && says "$want_fp" && says "$bad_fp" && echo 1 || echo 0)"

# ── 6. Writable per-run copy exception list (OQ-FC2) ──────────────────────────
# ("pi-session-search", "test") runs in a writable per-run copy; other quality commands
# (such as ("pi-session-search", "check")) run in the sealed tree itself.
mkdir -p "$tmp/excbin"
cat > "$tmp/excbin/npm" <<'FAKE'
#!/bin/sh
if [ "$1" = "--version" ]; then echo "9.9.9-exc"; exit 0; fi
if [ "$1" = "run" ] && [ "$2" = "test" ]; then
  echo "RUN-PWD=$PWD"
  python3 -c '
import os, stat, sys
st = os.stat(".")
if not (stat.S_IMODE(st.st_mode) & 0o200):
    print("NOT-WRITABLE")
    sys.exit(15)
os.makedirs("dist", exist_ok=True)
with open("dist/bundle.js", "w") as f:
    f.write("built\n")
print("WROTE-DIST")
'
  exit $?
fi
if [ "$1" = "run" ] && [ "$2" = "check" ]; then
  echo "RUN-PWD=$PWD"
  python3 -c '
import os, sys
if os.geteuid() == 0:
    os.setgid(65534)
    os.setuid(65534)
try:
    with open("check-write.txt", "w") as f:
        f.write("nope\n")
    sys.exit(0)
except PermissionError as e:
    print("CHECK-WRITE-REFUSED:", e)
    sys.exit(14)
'
  exit $?
fi
exit 0
FAKE
chmod +x "$tmp/excbin/npm"

pss_dir="$(PATH="$tmp/excbin:$PATH" sb_pf candidate --print-path --fork pi-session-search 2>/dev/null)"
chmod a+rx "$root/.git/forks/builds/pi-session-search"
chmod a+rx "$TMPDIR"

if out="$(PATH="$tmp/excbin:$PATH" sb_pf candidate --fork pi-session-search -- npm run test 2>&1)"; then rc=0; else rc=$?; fi
check "pi-session-search npm run test runs in a writable per-run copy" \
  "$([ "$rc" = 0 ] && says 'WROTE-DIST' && ! says "RUN-PWD=$pss_dir" && [ ! -e "$pss_dir/dist/bundle.js" ] && ! has_write_bits "$pss_dir" && echo 1 || echo 0)"

if out="$(PATH="$tmp/excbin:$PATH" sb_pf candidate --fork pi-session-search -- npm run check 2>&1)"; then rc=0; else rc=$?; fi
check "pi-session-search npm run check runs in the sealed tree and refuses writes" \
  "$([ "$rc" = 14 ] && says "RUN-PWD=$pss_dir" && says 'CHECK-WRITE-REFUSED:' && [ ! -e "$pss_dir/check-write.txt" ] && echo 1 || echo 0)"

mkdir -p "$tmp/bad-fq-tree/bin" "$tmp/bad-fq-tree/tools"
cp "$driver" "$tmp/bad-fq-tree/bin/pi-forks"
chmod +x "$tmp/bad-fq-tree/bin/pi-forks"
printf '{not-json\n' > "$tmp/bad-fq-tree/tools/fork-quality.json"
if out="$(PI_FORKS_ROOT="$root" PI_FORKS_SERIES_ROOT="$root" PATH="$tmp/excbin:$PATH" bash "$tmp/bad-fq-tree/bin/pi-forks" candidate --fork pi-session-search -- npm run test 2>&1)"; then rc=0; else rc=$?; fi
check "malformed fork-quality.json fails closed with exit 2" \
  "$([ "$rc" = 2 ] && says 'cannot read' && echo 1 || echo 0)"
