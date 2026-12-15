#!/bin/sh
# a mistyped manifest path, a missing checkout, a failed first setup, the same tree in other commits, and the real manifest.
#
# Scenario: 06-manifest. Sourced by tests/pi-forks.test.sh --scenario 06-manifest after lib.sh;
# it builds its own fixture in its own temp root, so no case here can see another
# scenario's state.

new_tmp
build_core_fixture
run_pf setup

# (b) A mistyped manifest path naming a pack root, or a series directory holding a
# subdirectory, is refused rather than replaced.
printf 'more\n' > "$checkout/l.txt"
git -C "$checkout" add l.txt
git -C "$checkout" commit -qm "local: add l"
cp "$root/bin/pi-forks.list" "$tmp/list.keep"
printf 'owner/ext  yolo-packs/p\n' > "$root/bin/pi-forks.list"
mkdir -p "$root/yolo-packs/p/files"; printf 'keep\n' > "$root/yolo-packs/p/files/x"
run_pf export
check "export refuses a manifest path that names a pack root" "$([ "$rc" != "0" ] && says 'not a series directory' && [ -f "$root/yolo-packs/p/pack.json" ] && [ -f "$root/yolo-packs/p/files/x" ] && echo 1 || echo 0)"
cp "$tmp/list.keep" "$root/bin/pi-forks.list"
mkdir "$series/notes"; printf 'n\n' > "$series/notes/n.txt"
run_pf export
check "export refuses a series directory holding a subdirectory" "$([ "$rc" != "0" ] && says 'not a regular file' && [ -f "$series/notes/n.txt" ] && echo 1 || echo 0)"
rm -rf "$series/notes"
run_pf export
check "export proceeds once the directory is plain" "$([ "$rc" = "0" ] && grep -q 'local: add l' "$series"/*.patch && echo 1 || echo 0)"

# (c) check fails when there is no checkout to replay against.
mv "$checkout" "$tmp/checkout.aside"
run_pf check
check "check fails a fork with no checkout" "$([ "$rc" != "0" ] && says 'no checkout' && echo 1 || echo 0)"
run_pf patch-branch lag
check "patch-branch lag fails a fork with no checkout rather than reporting a state" "$([ "$rc" != "0" ] && says 'MISSING' && echo 1 || echo 0)"

# (d) A first setup that fails leaves no half-made clone to refuse later.
cp -r "$series" "$tmp/series.keep"
sed -i 's/^ one$/ zzz/' "$(first_patch)"
run_pf setup
check "a failed first setup fails" "$([ "$rc" != "0" ] && says 'does not apply' && echo 1 || echo 0)"
check "a failed first setup removes its fresh clone" "$([ ! -e "$checkout" ] && echo 1 || echo 0)"
rm -rf "$series"; cp -r "$tmp/series.keep" "$series"
run_pf setup
check "setup succeeds once the series is fixed" "$([ "$rc" = "0" ] && [ -e "$checkout/.git" ] && echo 1 || echo 0)"
rm -rf "$checkout"; mv "$tmp/checkout.aside" "$checkout"

# (e) The same tree in other commits is not a match: setup refuses it, and --force
# re-materializes the series' own commits, so export cannot re-split the series.
members="$(ls "$series"/*.patch | wc -l | tr -d ' ')"
git -C "$checkout" reset -q --soft "$base"
git -C "$checkout" commit -qm "local: all of it, squashed"
run_pf setup
check "setup refuses the same tree in other commits" "$([ "$rc" != "0" ] && says 'REFUSED' && echo 1 || echo 0)"
run_pf setup --force
check "setup --force restores the series' own commits" "$([ "$rc" = "0" ] && [ "$(git -C "$checkout" rev-list --count "$base..main")" = "$members" ] && echo 1 || echo 0)"
run_pf export
check "and export then leaves the series as it was" "$([ "$rc" = "0" ] && says 'unchanged' && echo 1 || echo 0)"

# 5. A malformed manifest line fails loudly, naming the line.
cp "$root/bin/pi-forks.list" "$tmp/list.good"
printf 'owner/ext\n' > "$root/bin/pi-forks.list"
run_pf status
check "a manifest line with no series directory fails" "$([ "$rc" != "0" ] && says 'pi-forks.list:1' && echo 1 || echo 0)"
cp "$tmp/list.good" "$root/bin/pi-forks.list"

# The real manifest: every entry names where its patches live -- a patch branch or a
# series directory -- and the dropped forks are gone.
listed="$(bash -c '. "$1" help >/dev/null 2>&1; manifest_entries' _ "$driver")"
check "the real manifest parses" "$([ -n "$listed" ] && echo 1 || echo 0)"
check "the real manifest no longer lists pi-dynamic-workflows" "$(printf '%s\n' "$listed" | grep -q 'pi-dynamic-workflows' && echo 0 || echo 1)"
check "the real manifest maps pi to its patch branch" "$(printf '%s\n' "$listed" | grep -qx 'earendil-works/pi patch/pi' && echo 1 || echo 0)"
check "the real manifest carries no skip-build flag" "$(grep -v '^#' "$repo_root/bin/pi-forks.list" | grep -q 'skip-build' && echo 0 || echo 1)"

# Retired commands are gone.
for c in push verify hooks spec sync; do
  if out="$(PI_FORKS_ROOT="$root" PI_FORKS_SERIES_ROOT="$root" bash "$driver" "$c" 2>&1)"; then rc=0; else rc=$?; fi
  check "retired command '$c' is unknown" "$([ "$rc" != "0" ] && says 'unknown command' && echo 1 || echo 0)"
done
