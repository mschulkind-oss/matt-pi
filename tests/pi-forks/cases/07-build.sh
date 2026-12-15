#!/bin/sh
# build_fork's statuses, the --fork guards, the hermetic catalog-pin path, and run's bundle resolution.
#
# Scenario: 07-build. Sourced by tests/pi-forks.test.sh --scenario 07-build after lib.sh;
# it builds its own fixture in its own temp root, so no case here can see another
# scenario's state.

new_tmp
build_core_fixture

# ── 6. build_fork and the --fork guards ─────────────────────────────────────────
# A fake npm, first on PATH, so nothing below can reach the network. It fails,
# which is exactly the failed-install case.
mkdir -p "$tmp/bin"
cat > "$tmp/bin/npm" <<'FAKE'
#!/bin/sh
echo "FAKE-NPM $*" >&2
exit 1
FAKE
chmod +x "$tmp/bin/npm"
mkdir -p "$tmp/bin-ok"
printf '#!/bin/sh\nexit 0\n' > "$tmp/bin-ok/npm"
chmod +x "$tmp/bin-ok/npm"

mkdir -p "$tmp/deps"
printf '%s' '{"scripts":{"build":"echo SHOULD-NOT-RUN"}}' > "$tmp/deps/package.json"
if out="$(driver_snippet "PATH='$tmp/bin':\$PATH; export PATH; build_fork '$tmp/deps'" 2>/dev/null)"; then rc=0; else rc=$?; fi
check "failed npm ci gets its own status (3)" "$([ "$rc" = "3" ] && echo 1 || echo 0)"
check "failed npm ci is reported as an install failure" "$(says 'INSTALL FAILED' && echo 1 || echo 0)"
check "failed npm ci is not reported as a build failure" "$(says 'BUILD FAILED' && echo 0 || echo 1)"
# A local build installs as every pack's build line does: lifecycle scripts off.
if err="$(driver_snippet "PATH='$tmp/bin':\$PATH; export PATH; build_fork '$tmp/deps'" 2>&1 >/dev/null)"; then :; fi
check "local npm ci runs with --ignore-scripts" "$(printf '%s' "$err" | grep -q 'FAKE-NPM ci --ignore-scripts' && echo 1 || echo 0)"

mkdir -p "$tmp/source"
printf '%s' '{}' > "$tmp/source/package.json"
if out="$(driver_snippet "PATH='$tmp/bin':\$PATH; export PATH; build_fork '$tmp/source'")"; then rc=0; else rc=$?; fi
check "source-only fork returns the nothing-to-build status" "$([ "$rc" = "1" ] && says 'no build script' && echo 1 || echo 0)"

mkdir -p "$tmp/built/node_modules"
printf '%s' '{"scripts":{"build":"echo SHOULD-NOT-RUN"}}' > "$tmp/built/package.json"
if out="$(driver_snippet "PATH='$tmp/bin':\$PATH; export PATH; build_fork '$tmp/built'" 2>/dev/null)"; then rc=0; else rc=$?; fi
check "a failing npm run build returns status 2" "$([ "$rc" = "2" ] && says 'BUILD FAILED' && echo 1 || echo 0)"

# A checkout that carries upstream's catalog pin (only pi does) is hydrated from it and
# built offline, so the gitignored provider data tsc types the checkout from stays the
# pinned one. A live `npm run build` rewrites that data from models.dev, and the next
# commit's tsc then fails on every model id the live catalog has moved on from.
pin_dir="$tmp/pin"
mkdir -p "$pin_dir/node_modules" "$pin_dir/nix" "$pin_dir/packages/ai/scripts"
printf '%s' '{"scripts":{"build":"echo SHOULD-NOT-RUN"}}' > "$pin_dir/package.json"
printf '%s' '{"revision":"sha256-3f786850e387550fdab836ed7e6dc881de23001b742d1d9a3f39b9c2b3c4c4c4"}' > "$pin_dir/nix/model-catalog.json"
printf '%s' '{"revision":"sha256-pinned"}' > "$tmp/pin-catalog.json"
# Stands in for the fork's packages/ai/scripts/hydrate-model-catalog.ts: it takes the
# catalog it is handed and stamps the fixed generatedAt a public catalog gets, which is
# what makes hydration byte-identical for identical input. The fake npm below writes a
# wall-clock stamp instead, the way a live `generate-models` run does.
cat > "$pin_dir/packages/ai/scripts/hydrate-model-catalog.ts" <<'JS'
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const catalog = JSON.parse(readFileSync(process.argv[2], "utf8"));
const data = join(root, "packages/ai/src/providers/data");
mkdirSync(data, { recursive: true });
writeFileSync(join(data, ".manifest.json"), JSON.stringify({ generatedAt: "1970-01-01T00:00:00.000Z", revision: catalog.revision }) + "\n");
JS
mkdir -p "$tmp/bin-pin"
cat > "$tmp/bin-pin/npm" <<FAKE
#!/bin/sh
echo "FAKE-NPM \$*" >&2
case "\$*" in
  "run build") mkdir -p "$pin_dir/packages/ai/src/providers/data"
    printf '{"generatedAt":"%s"}\n' "\$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" > "$pin_dir/packages/ai/src/providers/data/.manifest.json" ;;
esac
exit 0
FAKE
chmod +x "$tmp/bin-pin/npm"
if out="$(driver_snippet "fetch_pinned_catalog() { cp '$tmp/pin-catalog.json' \"\$2\"; }; PATH='$tmp/bin-pin':\$PATH; export PATH; build_fork '$pin_dir'")"; then rc=0; else rc=$?; fi
check "a checkout carrying the catalog pin builds" "$([ "$rc" = "0" ] && echo 1 || echo 0)"
check "and builds offline, from the pinned catalog" "$(says 'npm run build:offline' && echo 1 || echo 0)"
check "and never runs the live build" "$(printf '%s' "$out" | grep -q 'npm run build$' && echo 0 || echo 1)"
pin_manifest="$pin_dir/packages/ai/src/providers/data/.manifest.json"
check "and the manifest keeps the pinned stamp, not a wall-clock one" "$(grep -q '"generatedAt":"1970-01-01T00:00:00.000Z"' "$pin_manifest" && echo 1 || echo 0)"
check "and the pinned revision is what hydrated it" "$(grep -q '"revision":"sha256-pinned"' "$pin_manifest" && echo 1 || echo 0)"

mkdir -p "$tmp/guard/skipped/.git" "$tmp/guard/skipped/node_modules"
printf '%s' '{"scripts":{"build":"echo SHOULD-NOT-RUN"}}' > "$tmp/guard/skipped/package.json"
printf 'other/skipped  yolo-packs/x/patches/skipped\n' > "$tmp/manifest-guard"
for args in "--fork bogus" "--fork" "--fork ''"; do
  if out="$(driver_snippet "FORKS='$tmp/guard'; MANIFEST='$tmp/manifest-guard'; cmd_build $args" 2>&1)"; then rc=0; else rc=$?; fi
  check "build $args exits non-zero and names the flag and a valid fork" "$([ "$rc" != "0" ] && says '--fork' && says 'skipped' && echo 1 || echo 0)"
done
if out="$(driver_snippet "PATH='$tmp/bin-ok':\$PATH; export PATH; FORKS='$tmp/guard'; MANIFEST='$tmp/manifest-guard'; cmd_build --fork skipped" 2>&1)"; then rc=0; else rc=$?; fi
check "build --fork <valid> still builds the named fork" "$([ "$rc" = "0" ] && says 'npm run build' && echo 1 || echo 0)"

mkdir -p "$tmp/cmd-forks/deps/.git"
printf '%s' '{"scripts":{"build":"echo SHOULD-NOT-RUN"}}' > "$tmp/cmd-forks/deps/package.json"
printf 'other/deps  yolo-packs/x/patches/deps\nother/absent  yolo-packs/x/patches/absent\n' > "$tmp/manifest-cmd"
if out="$(driver_snippet "PATH='$tmp/bin':\$PATH; export PATH; FORKS='$tmp/cmd-forks'; MANIFEST='$tmp/manifest-cmd'; cmd_build" 2>&1)"; then rc=0; else rc=$?; fi
check "build exits non-zero when the install fails, naming the install" "$([ "$rc" != "0" ] && printf '%s' "$out" | grep -qi 'install failed' && echo 1 || echo 0)"

# A working copy that is absent was never built, so a run that reached none of them
# compiled nothing and must not report success: the named fork fails (a name that
# reaches nothing is not a pass -- the `--fork bogus` rule one level down), and so does
# a whole-manifest sweep. `check` fails this same condition. A sweep that built one
# fork and skipped a missing copy stays informational, since `just forks_build` is
# defined over the checkouts a machine has.
mkdir -p "$tmp/no-checkouts"
if out="$(driver_snippet "FORKS='$tmp/cmd-forks'; MANIFEST='$tmp/manifest-cmd'; cmd_build --fork absent" 2>&1)"; then rc=0; else rc=$?; fi
check "build --fork <name> fails when the named fork has no working copy" "$([ "$rc" != "0" ] && says 'MISSING' && says 'setup --fork absent' && says 'nothing was built' && echo 1 || echo 0)"
if out="$(driver_snippet "FORKS='$tmp/no-checkouts'; MANIFEST='$tmp/manifest-cmd'; cmd_build" 2>&1)"; then rc=0; else rc=$?; fi
check "build fails a sweep over forks that all lack a working copy" "$([ "$rc" != "0" ] && says 'MISSING' && says 'nothing was built' && echo 1 || echo 0)"
if out="$(driver_snippet "PATH='$tmp/bin-ok':\$PATH; export PATH; FORKS='$tmp/cmd-forks'; MANIFEST='$tmp/manifest-cmd'; cmd_build" 2>&1)"; then rc=0; else rc=$?; fi
check "build passes a sweep that built one fork and skipped a missing copy" "$([ "$rc" = "0" ] && says 'MISSING' && says 'npm run build' && echo 1 || echo 0)"

run_pf diff --force
check "only setup, export and lane remove take --force" "$([ "$rc" != "0" ] && says 'only setup, export and lane remove' && echo 1 || echo 0)"
run_pf check --fork nope
check "check --fork <unknown> fails naming the known forks" "$([ "$rc" != "0" ] && says "unknown fork 'nope'" && says 'ext' && echo 1 || echo 0)"

# ── 7. run ──────────────────────────────────────────────────────────────────────
mkdir -p "$tmp/forks/pi/packages/coding-agent/dist/bundle"
cat > "$tmp/forks/pi/packages/coding-agent/dist/bundle/cli.js" <<'JS'
console.log(process.argv.slice(2).join("|"));
JS
if out="$(driver_snippet "FORKS='$tmp/forks'; cmd_run -- alpha beta")"; then rc=0; else rc=$?; fi
check "run resolves the checkout under FORKS" "$([ "$rc" = "0" ] && [ "$out" = "alpha|beta" ] && echo 1 || echo 0)"
mkdir -p "$tmp/no-bundle"
if out="$(driver_snippet "FORKS='$tmp/no-bundle'; cmd_run" 2>&1)"; then rc=0; else rc=$?; fi
check "run fails when the bundle is absent" "$([ "$rc" != "0" ] && echo 1 || echo 0)"
check "the missing-bundle message points at the build" "$(says 'build --fork pi' && echo 1 || echo 0)"
