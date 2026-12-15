#!/bin/sh
# `fingerprint` resolves each fork's identity tuple (base sha, pin commit, tooling
# version) and a hash of it in one call. The fingerprint must be a pure function of
# those inputs: stable across calls, moved by the pin commit and by the tooling
# version, and an unresolvable pin must fail naming the fork rather than print a
# fingerprint for a tree nobody can name.
new_tmp
root="$tmp/fp-repo"
mkdir -p "$root/bin" "$root/yolo-packs/fork-pins" "$tmp/shim"
printf 'owner/alpha  patch/alpha\nowner/beta  patch/beta\n' > "$root/bin/pi-forks.list"
c1=1111111111111111111111111111111111111111
c2=2222222222222222222222222222222222222222
base=3333333333333333333333333333333333333333
printf '%s\nhttps://example.invalid/r\n%s\n' "$c1" "$base" > "$root/yolo-packs/fork-pins/alpha"
printf '%s\nhttps://example.invalid/r\n%s\n' "$c1" "$base" > "$root/yolo-packs/fork-pins/beta"

fp() { pf_for "$root" fingerprint "$@" 2>&1; }
alpha_of() { printf '%s\n' "$1" | awk '$1 == "alpha"'; }

first="$(fp)"; second="$(fp)"
check "one line per fork, carrying base, pin, node, npm and the hash" \
  "$([ "$(printf '%s\n' "$first" | wc -l | tr -d ' ')" = 2 ] && printf '%s' "$first" | grep -q "^alpha base=$base pin=$c1 node=v.* npm=.* fingerprint=[0-9a-f]\{64\}\$" && echo 1 || echo 0)"
check "the fingerprint is stable across two calls" "$([ "$first" = "$second" ] && echo 1 || echo 0)"
check "--fork selects one fork, repeatably" \
  "$([ "$(fp --fork alpha)" = "$(alpha_of "$first")" ] && [ "$(fp --fork alpha --fork beta)" = "$first" ] && echo 1 || echo 0)"

printf '%s\nhttps://example.invalid/r\n%s\n' "$c2" "$base" > "$root/yolo-packs/fork-pins/alpha"
moved="$(fp)"
check "the fingerprint changes when the pin commit changes" \
  "$([ "$(alpha_of "$moved")" != "$(alpha_of "$first")" ] && echo 1 || echo 0)"
check "a fork whose pin did not change keeps its fingerprint" \
  "$([ "$(printf '%s\n' "$moved" | awk '$1 == "beta"')" = "$(printf '%s\n' "$first" | awk '$1 == "beta"')" ] && echo 1 || echo 0)"

printf '#!/bin/sh\necho 0.0.1-fixture\n' > "$tmp/shim/npm"
chmod +x "$tmp/shim/npm"
shimmed="$(PATH="$tmp/shim:$PATH" fp)"
check "the fingerprint changes when the tooling version changes" \
  "$([ "$(alpha_of "$shimmed")" != "$(alpha_of "$moved")" ] && printf '%s' "$shimmed" | grep -q 'npm=0.0.1-fixture' && echo 1 || echo 0)"

rm "$root/yolo-packs/fork-pins/beta"
if out="$(fp)"; then rc=0; else rc=$?; fi
check "an unresolvable pin exits non-zero and names the fork and the error" \
  "$([ "$rc" != 0 ] && says 'fingerprint: beta: cannot read fork pin' && echo 1 || echo 0)"
check "the other forks still print" "$(says '^alpha base=' && echo 1 || echo 0)"
finish
