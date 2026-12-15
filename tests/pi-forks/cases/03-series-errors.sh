#!/bin/sh
# check and setup FAIL on an unreadable series: no base-commit, a non-mail file, an empty directory, a symbolic link.
#
# Scenario: 03-series-errors. Sourced by tests/pi-forks.test.sh --scenario 03-series-errors after lib.sh;
# it builds its own fixture in its own temp root, so no case here can see another
# scenario's state.

new_tmp
build_core_fixture
run_pf setup

# 2. check FAILS on an unreadable series (and so does setup), each from a copy.
cp -a "$series" "$tmp/series.good"
restore() { rm -rf "$series"; cp -a "$tmp/series.good" "$series"; }
sed -i '/^base-commit:/d' "$(first_patch)"
run_pf check
check "check fails a series with no base-commit" "$([ "$rc" != "0" ] && says 'names no base commit' && echo 1 || echo 0)"
run_pf setup
check "setup fails a series with no base-commit" "$([ "$rc" != "0" ] && says 'names no base commit' && echo 1 || echo 0)"
restore
git -C "$checkout" diff "$base" main > "$series/0009-plain.patch"
run_pf check
check "check fails a non-mail file in the series" "$([ "$rc" != "0" ] && says 'not a mail-format patch' && echo 1 || echo 0)"
restore
rm "$series"/*.patch
run_pf check
check "check fails an empty series" "$([ "$rc" != "0" ] && says 'holds no patch' && echo 1 || echo 0)"
restore
mv "$series" "$tmp/series.real"
ln -s "$tmp/series.real" "$series"
run_pf check
check "check fails a series reached through a symbolic link" "$([ "$rc" != "0" ] && says 'symbolic link' && echo 1 || echo 0)"
rm "$series"
mv "$tmp/series.real" "$series"
run_pf check
check "check passes once the series is restored" "$([ "$rc" = "0" ] && echo 1 || echo 0)"
