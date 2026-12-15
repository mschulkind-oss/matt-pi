#!/bin/sh
# candidate --deps installs a checkout's dependencies, stamped with the lockfile, before the command it runs.
#
# Scenario: 21-deps. Sourced by tests/pi-forks.test.sh --scenario 21-deps after lib.sh;
# it builds its own fixture in its own temp root, so no case here can see another
# scenario's state.

new_tmp
build_core_fixture
run_pf setup

# 18. `candidate --deps` installs a checkout's dependencies before the command it runs.
#     A source-only fork -- pi-subagents declares `build:pkg`, never `build` -- skips
#     `candidate --build`'s install entirely, so without this its own typecheck and unit
#     suite would run against no node_modules at all. The install is stamped with the
#     lockfile it was made from and reused only while that lockfile still matches, so a
#     series that bumps a dependency cannot be checked against the previous toolchain.
deps_dir="$tmp/deps-candidate"
mkdir -p "$deps_dir" "$tmp/bin-deps"
printf '%s\n' '{"lockfileVersion":3}' > "$deps_dir/package-lock.json"
cat > "$tmp/bin-deps/npm" <<FAKE
#!/bin/sh
echo "FAKE-NPM \$*" >> "$tmp/deps-calls"
exit 0
FAKE
chmod +x "$tmp/bin-deps/npm"
deps_run() { if out="$(driver_snippet "PATH='$tmp/bin-deps':\$PATH; export PATH; ensure_deps '$deps_dir' fresh" 2>&1)"; then rc=0; else rc=$?; fi; }
deps_run
check "a fresh install runs npm ci with lifecycle scripts off" \
  "$([ "$rc" = "0" ] && grep -q 'FAKE-NPM ci --ignore-scripts' "$tmp/deps-calls" && echo 1 || echo 0)"
: > "$tmp/deps-calls"
deps_run
check "an install stamped with this lockfile is reused, not repeated" \
  "$([ "$rc" = "0" ] && [ ! -s "$tmp/deps-calls" ] && echo 1 || echo 0)"
printf '%s\n' '{"lockfileVersion":3,"packages":{}}' > "$deps_dir/package-lock.json"
deps_run
check "a lockfile the series moved since the install reinstalls" \
  "$([ "$rc" = "0" ] && grep -q 'FAKE-NPM ci' "$tmp/deps-calls" && echo 1 || echo 0)"
printf '%s\n' '{"lockfileVersion":3,"packages":{"":{}}}' > "$deps_dir/package-lock.json"
before_calls="$(wc -l < "$tmp/deps-calls")"
if out="$(driver_snippet "PATH='$tmp/bin-deps':\$PATH; export PATH; ensure_deps '$deps_dir'" 2>&1)"; then rc=0; else rc=$?; fi
check "a build's install is content with any tree it finds, as before" \
  "$([ "$rc" = "0" ] && [ "$(wc -l < "$tmp/deps-calls")" = "$before_calls" ] && echo 1 || echo 0)"
# The command itself: a failing install is reported as an install, not as the command's
# own status, and the command does not run.
printf '%s\n' '{"lockfileVersion":3}' > "$deps_dir/package-lock.json"
printf '#!/bin/sh\nexit 1\n' > "$tmp/bin-deps/npm"
if out="$(driver_snippet "PATH='$tmp/bin-deps':\$PATH; export PATH; ensure_deps '$deps_dir' fresh" 2>&1)"; then rc=0; else rc=$?; fi
check "a failed install returns npm's status, not a build's" "$([ "$rc" = "1" ] && echo 1 || echo 0)"
cat > "$tmp/bin-deps/npm" <<FAKE
#!/bin/sh
echo "FAKE-NPM \$*" >> "$tmp/deps-calls"
exit 0
FAKE
chmod +x "$tmp/bin-deps/npm"
if out="$(PATH="$tmp/bin-deps:$PATH" pf candidate --deps --fork ext -- sh -c 'echo RAN-THE-COMMAND' 2>&1)"; then rc=0; else rc=$?; fi
check "candidate --deps installs, then runs the command" \
  "$([ "$rc" = "0" ] && says 'deps     : installed' && says 'RAN-THE-COMMAND' && echo 1 || echo 0)"
printf '#!/bin/sh\nexit 1\n' > "$tmp/bin-deps/npm"
if out="$(PATH="$tmp/bin-deps:$PATH" pf candidate --deps --fork ext -- sh -c 'echo RAN-THE-COMMAND' 2>&1)"; then rc=0; else rc=$?; fi
check "candidate --deps reports a failed install and runs nothing" \
  "$([ "$rc" != "0" ] && says 'FAILED: dependency install (npm ci), not the check' && ! says 'RAN-THE-COMMAND' && echo 1 || echo 0)"

# `candidate --build` reinstalls packages when the lockfile moved past the existing
# candidate's stamp, and reuses them when the stamp still matches. A lane-checkout
# `build` keeps its current behavior (any existing node_modules suffices).
cat > "$tmp/bin-deps/npm" <<FAKE
#!/bin/sh
echo "FAKE-NPM \$*" >> "$tmp/deps-calls"
exit 0
FAKE
chmod +x "$tmp/bin-deps/npm"
printf 'node_modules/\n' > "$checkout/.gitignore"
printf '%s\n' '{"scripts":{"build":"true"}}' > "$checkout/package.json"
printf '%s\n' '{"lockfileVersion":3,"packages":{"v1":{}}}' > "$checkout/package-lock.json"
git -C "$checkout" add .gitignore package.json package-lock.json
git -C "$checkout" commit -qm "ours: add build script and lockfile v1"
run_pf export --fork ext
check "exported lockfile v1 into the series" "$([ "$rc" = "0" ] && echo 1 || echo 0)"

: > "$tmp/deps-calls"
if out="$(PATH="$tmp/bin-deps:$PATH" pf candidate --fork ext --build 2>&1)"; then rc=0; else rc=$?; fi
check "candidate --build installs and builds on first run" \
  "$([ "$rc" = "0" ] && grep -q 'FAKE-NPM ci --ignore-scripts' "$tmp/deps-calls" && grep -q 'FAKE-NPM run build' "$tmp/deps-calls" && echo 1 || echo 0)"

: > "$tmp/deps-calls"
if out="$(PATH="$tmp/bin-deps:$PATH" pf candidate --fork ext --build 2>&1)"; then rc=0; else rc=$?; fi
check "candidate --build does not reinstall when lockfile matches stamp" \
  "$([ "$rc" = "0" ] && ! grep -q 'FAKE-NPM ci' "$tmp/deps-calls" && ! grep -q 'FAKE-NPM run build' "$tmp/deps-calls" && echo 1 || echo 0)"

printf '%s\n' '{"lockfileVersion":3,"packages":{"v2":{}}}' > "$checkout/package-lock.json"
git -C "$checkout" commit -qam "ours: bump lockfile to v2"
run_pf export --fork ext
check "exported lockfile v2 into the series" "$([ "$rc" = "0" ] && echo 1 || echo 0)"

: > "$tmp/deps-calls"
if out="$(PATH="$tmp/bin-deps:$PATH" pf candidate --fork ext --build 2>&1)"; then rc=0; else rc=$?; fi
ext_sealed="$(PATH="$tmp/bin-deps:$PATH" pf candidate --print-path --fork ext 2>/dev/null)"
v2_hash="$(git -C "$ext_sealed" hash-object package-lock.json)"
got_hash="$(cat "$ext_sealed/node_modules/.pi-forks-lock" 2>/dev/null || true)"
check "candidate --build reinstalls when lockfile moved past stamp" \
  "$([ "$rc" = "0" ] && grep -q 'FAKE-NPM ci --ignore-scripts' "$tmp/deps-calls" && grep -q 'FAKE-NPM run build' "$tmp/deps-calls" && [ "$got_hash" = "$v2_hash" ] && echo 1 || echo 0)"

run_pf setup --lane build-lane --fork ext
: > "$tmp/deps-calls"
if out="$(PATH="$tmp/bin-deps:$PATH" pf build --lane build-lane --fork ext 2>&1)"; then rc=0; else rc=$?; fi
check "lane build installs when node_modules is absent" \
  "$([ "$rc" = "0" ] && grep -q 'FAKE-NPM ci --ignore-scripts' "$tmp/deps-calls" && grep -q 'FAKE-NPM run build' "$tmp/deps-calls" && echo 1 || echo 0)"
printf '%s\n' '{"lockfileVersion":3,"packages":{"v3":{}}}' > "$root/.forks/lanes/build-lane/ext/package-lock.json"
: > "$tmp/deps-calls"
if out="$(PATH="$tmp/bin-deps:$PATH" pf build --lane build-lane --fork ext 2>&1)"; then rc=0; else rc=$?; fi
check "lane build keeps existing node_modules even when lockfile moved" \
  "$([ "$rc" = "0" ] && ! grep -q 'FAKE-NPM ci' "$tmp/deps-calls" && grep -q 'FAKE-NPM run build' "$tmp/deps-calls" && echo 1 || echo 0)"
