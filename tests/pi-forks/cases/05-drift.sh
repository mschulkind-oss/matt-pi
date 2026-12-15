#!/bin/sh
# a series that moved past the checkout, upstream's own commits, and another machine's export are refused rather than overwritten.
#
# Scenario: 05-drift. Sourced by tests/pi-forks.test.sh --scenario 05-drift after lib.sh;
# it builds its own fixture in its own temp root, so no case here can see another
# scenario's state.

new_tmp
build_core_fixture
run_pf setup

# 3. A series that moved past the checkout: upstream advanced, the series was rebased
# elsewhere (with plain git, as the `fork-series-evergreen` procedure does), and this
# checkout is still on the old base. export must refuse rather than write the older
# work back.
git -C "$work" checkout -q -b newbase "$base"
printf 'three\n' > "$work/g.txt"
git -C "$work" add g.txt
git -C "$work" commit -qm "upstream: three"
git -C "$work" push -q "$up" newbase:main
newbase="$(git -C "$work" rev-parse HEAD)"
git -C "$work" cherry-pick "$base..main" >/dev/null
rm -rf "$series"
mkdir "$series"
git -C "$work" format-patch -q --no-signature --suffix=.patch --base="$newbase" -o "$series" "$newbase..HEAD"
git -C "$checkout" fetch -q upstream
printf 'stale edit\n' >> "$checkout/a.txt"
git -C "$checkout" commit -qam "local: on the old base"
before="$(digest "$series")"
run_pf export
check "export refuses a series that has moved past the checkout" "$([ "$rc" != "0" ] && says 'moved' && [ "$(digest "$series")" = "$before" ] && echo 1 || echo 0)"
run_pf check
check "check fails a checkout on another base" "$([ "$rc" != "0" ] && echo 1 || echo 0)"
stale="$(git -C "$checkout" rev-parse main)"
run_pf setup --force
check "setup --force moves the checkout onto the new base" "$([ "$rc" = "0" ] && git -C "$checkout" merge-base --is-ancestor "$newbase" main && echo 1 || echo 0)"
check "and keeps the old-base work on a saved branch" "$(git -C "$checkout" for-each-ref --format='%(objectname)' 'refs/heads/pre-patch-series*' | grep -qx "$stale" && echo 1 || echo 0)"
run_pf check
check "check passes on the re-materialized checkout" "$([ "$rc" = "0" ] && echo 1 || echo 0)"

# 3. Upstream's own commits never become patches: main rebased onto a newer upstream
# tag while upstream/main is stale (not fetched since) is refused, and exports once
# fetched, with the tag as the new base.
git -C "$work" checkout -q -b release "$newbase"
printf 'four\n' > "$work/i.txt"
git -C "$work" add i.txt
git -C "$work" commit -qm "upstream: four"
git -C "$work" tag v1.2.0
git -C "$work" push -q "$up" release:main v1.2.0
tagged="$(git -C "$work" rev-parse v1.2.0)"
git -C "$checkout" fetch -q upstream
git -C "$checkout" rebase -q v1.2.0
git -C "$checkout" update-ref refs/remotes/upstream/main "$newbase"
before="$(digest "$series")"
run_pf export
check "export refuses when upstream's own commits would become patches" "$([ "$rc" != "0" ] && says "upstream's own" && [ "$(digest "$series")" = "$before" ] && echo 1 || echo 0)"
git -C "$checkout" fetch -q upstream
run_pf export
check "export after the fetch rebases the series onto the tag" "$([ "$rc" = "0" ] && grep -qx "base-commit: $tagged" "$(first_patch)" && echo 1 || echo 0)"
run_pf check
check "check passes on the rebased series" "$([ "$rc" = "0" ] && echo 1 || echo 0)"

# 6. Review regressions: nothing a mistake or another machine did is overwritten.
# (a) Another machine exported a newer series on the same base, and this checkout,
# still on the older series, has a local commit. export must not drop that work.
git clone -q "$checkout" "$tmp/other"
git -C "$tmp/other" checkout -q main
printf 'from the other machine\n' > "$tmp/other/j.txt"
git -C "$tmp/other" add j.txt
git -C "$tmp/other" commit -qm "other machine: add j"
rm -rf "$series.new"; mkdir "$series.new"
git -C "$tmp/other" format-patch -q --no-signature --suffix=.patch --base="$tagged" -o "$series.new" "$tagged..main"
[ ! -f "$series/README.md" ] || cp "$series/README.md" "$series.new/"; rm -rf "$series"; mv "$series.new" "$series"
printf 'local\n' > "$checkout/k.txt"
git -C "$checkout" add k.txt
git -C "$checkout" commit -qm "local: add k"
before="$(digest "$series")"
run_pf export
check "export refuses a series that changed on the same base" "$([ "$rc" != "0" ] && says 'changed since' && [ "$(digest "$series")" = "$before" ] && echo 1 || echo 0)"
run_pf setup
check "setup's refusal does not send a main lacking the series to export" "$([ "$rc" != "0" ] && says 'differs' && ! says 'Export them' && echo 1 || echo 0)"
run_pf export --force
check "export --force overwrites it deliberately" "$([ "$rc" = "0" ] && grep -q 'local: add k' "$series"/*.patch && echo 1 || echo 0)"
run_pf export
check "after its own export the checkout exports again" "$([ "$rc" = "0" ] && says 'unchanged' && echo 1 || echo 0)"
