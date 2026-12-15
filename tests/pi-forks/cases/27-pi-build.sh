#!/bin/sh
# build-pi: keyed consumer builds under $YOLO_DURABLE_DIR/pi-builds/<series-key>/,
# atomic staging, current pointer update only on success, verification, and cache hits.
#
# Scenario: 27-pi-build. Sourced by tests/pi-forks.test.sh --scenario 27-pi-build after
# lib.sh; it builds its own fixture in its own temp root, so no case here can see another
# scenario's state.

new_tmp

# Build a minimal patch-branch pi fork fixture (patch/pi in the repository, upstream
# bare repo, shared cache .forks/pi, and a fake node/npm/scripts/fork-build.mjs).
pb_root="$tmp/pb-repo"
pb_up="$tmp/up/earendil-works/pi.git"
pb_work="$tmp/pb-work"
pb_cache="$pb_root/.forks/pi"
pb_durable="$tmp/durable"
mkdir -p "$pb_root/bin" "$pb_root/yolo-packs/pi-fork" "$tmp/up/earendil-works" "$pb_durable"

git init -q "$pb_work"
mkdir -p "$pb_work/scripts" "$pb_work/packages/coding-agent"
printf '{"name":"pi-monorepo","private":true,"scripts":{"build":"true"}}\n' > "$pb_work/package.json"
printf '{}\n' > "$pb_work/package-lock.json"
cat > "$pb_work/scripts/fork-build.mjs" <<'JS'
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const home = process.env.HOME;
if (process.env.FAKE_FORK_BUILD_FAIL === "1") {
  console.error("simulated fork-build failure");
  process.exit(2);
}
const share = join(home, ".local/share/pi-fork");
const binDir = join(share, "node_modules/.bin");
const pkgDir = join(share, "node_modules/@earendil-works/pi-coding-agent/dist");
mkdirSync(binDir, { recursive: true });
mkdirSync(pkgDir, { recursive: true });
mkdirSync(join(home, ".local/bin"), { recursive: true });
writeFileSync(join(binDir, "pi"), "#!/usr/bin/env node\nif (process.argv.includes('--version')) { console.log(process.env.FAKE_PI_VERSION || '1.5.2-test'); process.exit(0); }\nif (process.argv.includes('--help')) { console.log('pi help'); process.exit(0); }\n", { mode: 0o755 });
writeFileSync(join(pkgDir, "index.js"), "export class DefaultResourceLoader { constructor(opts) { this.opts = opts; } async reload() {} getExtensions() { return { extensions: [{ path: 'ext.ts' }], errors: [] }; } }\nexport class SettingsManager { static create() { return {}; } }\n");
writeFileSync(join(share, "node_modules/@earendil-works/pi-coding-agent/package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.5.2", main: "./dist/index.js" }));
symlinkSync("../share/pi-fork/node_modules/.bin/pi", join(home, ".local/bin/pi"));
console.log("fake fork-build ok");
JS
git -C "$pb_work" add .
git -C "$pb_work" commit -qm "upstream: base"
pb_base="$(git -C "$pb_work" rev-parse HEAD)"
git -C "$pb_work" tag v1.5.2
git clone -q --bare "$pb_work" "$pb_up"

git init -q "$pb_root"
cp "$driver" "$pb_root/bin/pi-forks"
chmod +x "$pb_root/bin/pi-forks"
mkdir -p "$pb_root/tools/gate/checks" "$pb_root/yolo-packs/fork-pins"
cp "$repo_root/tools/gate/checks/fork_input.py" "$pb_root/tools/gate/checks/"
printf 'earendil-works/pi  patch/pi\n' > "$pb_root/bin/pi-forks.list"
cat > "$pb_root/yolo-packs/pi-fork/pack.json" <<'JSON'
{"name": "pi-fork", "contributes": [
  {"kind": "program", "bin": "pi", "via": "source",
   "source": "git+https://github.com/earendil-works/pi?ref=main",
   "patch_branch": "git+ssh://git@github.com/fixture/config-repo?ref=patch/pi"}
]}
JSON
git -C "$pb_root" add .
git -C "$pb_root" commit -qm "repo: init"

git clone -q "$pb_up" "$pb_cache"
git -C "$pb_cache" remote add upstream "https://github.com/earendil-works/pi.git"
git -C "$pb_cache" fetch -q upstream
git -C "$pb_cache" checkout -q -b patch/pi "$pb_base"
printf 'patch1\n' > "$pb_cache/patch1.txt"
git -C "$pb_cache" add patch1.txt
git -C "$pb_cache" commit -qm "ours: patch 1"
pb_tip1="$(git -C "$pb_cache" rev-parse refs/heads/patch/pi)"
git -C "$pb_root" fetch -q "$pb_cache" "+refs/heads/patch/pi:refs/heads/patch/pi"
printf '%s\n%s\n%s\n' "$pb_tip1" "$pb_cache" "$pb_base" > "$pb_root/yolo-packs/fork-pins/pi"

mkdir -p "$tmp/pb-bin"
cat > "$tmp/pb-bin/npm" <<'FAKE'
#!/bin/sh
echo "FAKE-NPM $*" >> "$FAKE_NPM_LOG"
mkdir -p node_modules
exit 0
FAKE
chmod +x "$tmp/pb-bin/npm"

run_pb() {
  if out="$(PATH="$tmp/pb-bin:$PATH" YOLO_DURABLE_DIR="$pb_durable" PI_FORKS_ROOT="$pb_root" PI_FORKS_SERIES_ROOT="$pb_root" FAKE_NPM_LOG="$tmp/pb-npm.log" bash "$pb_root/bin/pi-forks" "$@" 2>&1)"; then
    rc=0
  else
    rc=$?
  fi
  [ "$rc" = "0" ] || printf '%s\n' "$out" >&2
}

: > "$tmp/pb-npm.log"
run_pb build-pi
key1="$(printf '%s' "$pb_tip1" | cut -c1-12)"
check "build-pi succeeds on first build" "$([ "$rc" = "0" ] && echo 1 || echo 0)"
check "build-pi prints the series key and build directory" \
  "$(says "$pb_durable/pi-builds/$key1" && echo 1 || echo 0)"
check "build-pi places the pi binary in the keyed home" \
  "$([ -x "$pb_durable/pi-builds/$key1/home/.local/bin/pi" ] && echo 1 || echo 0)"
check "build-pi updates the current pointer on success" \
  "$([ -f "$pb_durable/pi-builds/current.json" ] && grep -q "\"$key1\"" "$pb_durable/pi-builds/current.json" && echo 1 || echo 0)"

# Second run with unchanged series reuses the existing build without invoking npm ci.
: > "$tmp/pb-npm.log"
run_pb build-pi
check "build-pi skips rebuild when series key already has a verified build" \
  "$([ "$rc" = "0" ] && [ ! -s "$tmp/pb-npm.log" ] && says 'reused' && echo 1 || echo 0)"

# Moving refs/heads/patch/pi while yolo-packs/fork-pins/pi stays on tip1 builds the moved tip.
git -C "$pb_cache" checkout -q patch/pi
printf 'patch2\n' > "$pb_cache/patch2.txt"
git -C "$pb_cache" add patch2.txt
git -C "$pb_cache" commit -qm "ours: patch 2"
pb_tip2="$(git -C "$pb_cache" rev-parse refs/heads/patch/pi)"
key2="$(printf '%s' "$pb_tip2" | cut -c1-12)"
git -C "$pb_root" fetch -q "$pb_cache" "+refs/heads/patch/pi:refs/heads/patch/pi"

FAKE_FORK_BUILD_FAIL=1 run_pb build-pi
check "build-pi fails when fork-build fails on moved patch/pi" "$([ "$rc" != "0" ] && echo 1 || echo 0)"
check "failed build-pi does not leave a partial keyed build directory" \
  "$([ ! -e "$pb_durable/pi-builds/$key2" ] && echo 1 || echo 0)"
check "failed build-pi preserves the previous current pointer" \
  "$([ -f "$pb_durable/pi-builds/current.json" ] && grep -q "\"$key1\"" "$pb_durable/pi-builds/current.json" && [ -x "$pb_durable/pi-builds/$key1/home/.local/bin/pi" ] && echo 1 || echo 0)"

# Succeeding on moved patch/pi (with fork-pins/pi still at tip1) builds into key2 and updates current.json.
run_pb build-pi
check "build-pi builds moved refs/heads/patch/pi even when fork-pins/pi is unchanged" \
  "$([ "$rc" = "0" ] && [ "$(head -n 1 "$pb_root/yolo-packs/fork-pins/pi")" = "$pb_tip1" ] && echo 1 || echo 0)"
check "two series never share a build directory" \
  "$([ "$key1" != "$key2" ] && [ -x "$pb_durable/pi-builds/$key1/home/.local/bin/pi" ] && [ -x "$pb_durable/pi-builds/$key2/home/.local/bin/pi" ] && echo 1 || echo 0)"
check "current pointer advances to the moved patch/pi key" \
  "$(grep -q "\"$key2\"" "$pb_durable/pi-builds/current.json" && echo 1 || echo 0)"

# Without a local patch/pi ref, build-pi falls back to the pinned input in yolo-packs/fork-pins/pi.
git -C "$pb_root" update-ref -d refs/heads/patch/pi
git -C "$pb_cache" checkout -q --detach "$pb_tip2"
git -C "$pb_cache" branch -D -q patch/pi
run_pb build-pi
check "build-pi falls back to fork-pins/pi when local patch/pi is absent" \
  "$([ "$rc" = "0" ] && says reused && grep -q "\"$key1\"" "$pb_durable/pi-builds/current.json" && echo 1 || echo 0)"
