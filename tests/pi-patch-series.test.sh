#!/bin/sh
# Static checks on the pi patch series the packs under yolo-packs/ declare.
#
# A PATCH SERIES is a directory of `git format-patch --base` files that a pack
# contribution names with "patches"; yolo applies it to the contribution's upstream,
# builds the result, and runs it. A patched pi extension is such a `files`
# contribution, whose built tree lands at ~/<into> and which pi loads only through
# a "~/<into>" entry in pi's packages list. `yolo pack lint` passes a series with no
# base, warns but exits 0 on a missing list entry, and does not see a second git:
# or npm: entry that loads the same extension twice, so this test checks those
# itself.
#
# Asserts, for every pack.json under yolo-packs/ with a "patches" contribution:
# 1. The series directory exists, is not reached through a symbolic link, and holds
#    at least one *.patch; each member starts with "From <full commit id> "; the
#    cover letter (0000-cover-letter.patch) or the first member names the base with
#    "base-commit: <full id>"; and every other member carries a diff.
# 2. A patched `files` contribution's into is under .pi/agent/yolo-patched/, its
#    leaf is the upstream repo's name, and the same pack has exactly one "~/<into>"
#    entry in pi/settings /packages: a top-level config-list, or the first autonomy
#    contribution's guarded or autonomous lists.
# 3. No pack has a git: or npm: entry in a pi/settings packages list whose last
#    path or name segment is a patched extension's leaf (a double load).
# 4. Every bin/pi-forks.list entry's series directory exists and is named by a
#    pack's "patches" whose source is that upstream, or by a "patch_branch"
#    contribution (whose series directory its "into" derives,
#    <pack>/patches/<last segment>),
#    and every such directory is in the list.
# 5. `yolo pack lint` on each pack with a series exits 0 and prints no "⚠ pack"
#    line (skipped, with a note, when yolo is not on PATH).
#
# Offline: nothing is fetched, applied or built. PI_SERIES_ROOT overrides the
# repository root to check, e.g. a scratch copy of the tree.
#
# Run: sh tests/pi-patch-series.test.sh

set -eu

repo_root="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
root="${PI_SERIES_ROOT:-$repo_root}"
failures=0

check() {
  name="$1"; pass="$2"
  if [ "$pass" = "1" ]; then
    echo "ok   $name"
  else
    echo "FAIL $name" >&2
    failures=$((failures + 1))
  fi
}

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

# 1-4 run in node, which reads the JSON; it prints one "ok"/"FAIL" line per case
# and writes the directories of the packs that declare a series to $tmp/packs.
: > "$tmp/packs"
cat > "$tmp/static.cjs" <<'JS'
const fs = require("fs"), path = require("path");
const [root, packsOut, parserFile] = process.argv.slice(2);
const { parseJsonWithComments } = require(parserFile);
const packsDir = path.join(root, "yolo-packs");
const out = [];
const check = (name, pass) => out.push((pass ? "ok   " : "FAIL ") + name);

const hex = /^([0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/;
const baseOf = (text) => {
  for (const line of text.split("\n")) {
    const m = /^base-commit: (.*)$/.exec(line.replace(/\r$/, ""));
    if (m && hex.test(m[1].trim())) return m[1].trim().toLowerCase();
  }
  return "";
};

// The series in pack directory `pack` at relative path `rel`, read by yolo's rules,
// as { members, base } or { problem }.
function readSeries(pack, rel) {
  if (!rel || rel.startsWith("/") || path.posix.normalize(rel) !== rel || rel.split("/").includes(".."))
    return { problem: `"${rel}" is not a clean path inside the pack` };
  const segs = rel.split("/");
  for (let i = 1; i <= segs.length; i++) {
    const at = path.join(pack, ...segs.slice(0, i));
    let st;
    try { st = fs.lstatSync(at); } catch { return { problem: `${at} does not exist` }; }
    if (st.isSymbolicLink()) return { problem: `${at} is a symbolic link` };
    if (!st.isDirectory()) return { problem: `${at} is not a directory` };
  }
  const dir = path.join(pack, rel);
  const names = fs.readdirSync(dir).filter((n) => n.endsWith(".patch"))
    .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  if (names.length === 0) return { problem: `${dir} holds no .patch file` };
  const members = [];
  let coverBase = "", firstBase = "";
  for (const [i, name] of names.entries()) {
    const f = path.join(dir, name);
    const st = fs.lstatSync(f);
    if (st.isSymbolicLink()) return { problem: `${f} is a symbolic link` };
    if (!st.isFile()) return { problem: `${f} is not a regular file` };
    const text = fs.readFileSync(f, "utf8");
    const id = /^From (\S+) /.exec(text.split("\n", 1)[0]);
    if (!id || !hex.test(id[1])) return { problem: `${f} does not start with "From <full commit id> "` };
    if (!text.includes("\ndiff --git ")) {
      if (i === 0 && name.endsWith("0000-cover-letter.patch")) { coverBase = baseOf(text); continue; }
      return { problem: `${f} carries no diff` };
    }
    if (members.length === 0) firstBase = baseOf(text);
    members.push(f);
  }
  if (members.length === 0) return { problem: `${dir} holds a cover letter and no patch` };
  if (coverBase && firstBase && coverBase !== firstBase) return { problem: `${dir} names two bases` };
  const base = coverBase || firstBase;
  if (!base) return { problem: `${members[0]} (or its cover letter) has no "base-commit: <full id>" line` };
  return { members, base };
}

// Every pi/settings /packages entry a pack declares, with where it sits. `counts`
// marks the places yolo reads for a patched tree's list entry: top-level
// config-lists and the FIRST autonomy contribution's posture lists. An overlay's
// packages array does not count, but can still load an extension twice.
function packageEntries(pack) {
  const entries = [];
  const isPackages = (l) => l && l.surface === "pi/settings" && l.path === "/packages" && Array.isArray(l.add);
  let autonomySeen = false;
  for (const [i, c] of (pack.contributes || []).entries()) {
    if (c.kind === "config-list" && isPackages(c))
      for (const e of c.add) entries.push({ entry: e, where: `contributes[${i}] config-list`, counts: true });
    if (c.kind === "autonomy") {
      const first = !autonomySeen;
      autonomySeen = true;
      for (const posture of ["guarded", "autonomous"])
        for (const l of (c[posture] && c[posture].lists) || [])
          if (isPackages(l))
            for (const e of l.add) entries.push({ entry: e, where: `contributes[${i}] autonomy ${posture}`, counts: first });
    }
    if (c.kind === "config-overlay" && c.surface === "pi/settings") {
      const cfg = c.config || {};
      for (const layer of [cfg, cfg.managed || {}])
        if (Array.isArray(layer.packages))
          for (const e of layer.packages) {
            const spec = typeof e === "string" ? e : e && e.source;
            if (typeof spec === "string") entries.push({ entry: spec, where: `contributes[${i}] config-overlay`, counts: false });
          }
    }
  }
  return entries;
}

// The last path or name segment of a git: or npm: package spec, or "" for any
// other spec: git:github.com/o/r@ref -> r, npm:@scope/name@1.2 -> name.
function specLeaf(spec) {
  if (typeof spec !== "string") return "";
  if (spec.startsWith("git:")) {
    const last = spec.slice(4).split("#")[0].split("/").pop() || "";
    return last.split("@")[0].replace(/\.git$/, "");
  }
  if (spec.startsWith("npm:")) {
    let name = spec.slice(4);
    if (name.startsWith("@")) name = name.split("/").slice(1).join("/");
    return (name.split("@")[0] || "").split("/").pop();
  }
  return "";
}

const packs = [];
let names = [];
try { names = fs.readdirSync(packsDir).sort(); } catch { check(`${packsDir} is readable`, false); }
for (const name of names) {
  const file = path.join(packsDir, name, "pack.json");
  if (!fs.existsSync(file)) continue;
  try {
    packs.push({ name, dir: path.join(packsDir, name), json: parseJsonWithComments(fs.readFileSync(file, "utf8")) });
  } catch (e) {
    check(`${name}/pack.json parses (${e.message})`, false);
  }
}

const seriesDirs = new Map(); // resolved series dir -> { pack, source }
const branchLocators = new Map(); // patch branch ref -> { pack, source }
const patchedLeaves = new Map(); // leaf -> "<pack>/<leaf>"
const linted = [];
for (const p of packs) {
  const contributions = (p.json.contributes || []).map((c, i) => ({ c, i }))
    .filter(({ c }) => typeof c.patches === "string" || typeof c.patch_branch === "string");
  // A pack delivers its patches one of two ways. `patches` names a committed series
  // directory; `patch_branch` names a published branch by locator, and the series may or
  // may not also be committed beside it. Both are declared here, so rule 4 can read the
  // manifest-to-branch link without a series directory existing.
  for (const c of p.json.contributes || []) {
    const locator = typeof c.patch_branch === "string" ? c.patch_branch : "";
    if (!locator) continue;
    const ref = /[?&]ref=([^&]+)/.exec(locator);
    if (ref) branchLocators.set(decodeURIComponent(ref[1]), { pack: p.name, source: c.source || "" });
  }
  if (contributions.length === 0) continue;
  linted.push(p.dir);
  const entries = packageEntries(p.json);
  for (const { c, i } of contributions) {
    const label = `${p.name} contributes[${i}] (${c.kind}${c.into ? " " + c.into : ""})`;
    if (typeof c.patches === "string") {
      const s = readSeries(p.dir, c.patches);
      check(`${label}: series ${c.patches} is readable${s.problem ? " -- " + s.problem : ` (${s.members.length} patch${s.members.length === 1 ? "" : "es"} on ${s.base.slice(0, 9)})`}`, !s.problem);
      seriesDirs.set(path.resolve(p.dir, c.patches), { pack: p.name, source: c.source || "" });
    } else {
      // The locator is tree metadata. The optional local ref and its contents
      // are judged by tools/gate/checks/patch-ref-*.json, whose needs name the ref.
      const ref = /[?&]ref=([^&]+)/.exec(c.patch_branch || "");
      const branch = ref ? decodeURIComponent(ref[1]) : "";
      check(`${label}: the locator names a ref`, !!branch);
    }
    if (c.kind !== "files") continue;
    const into = typeof c.into === "string" ? c.into : "";
    const leaf = into.split("/").pop();
    patchedLeaves.set(leaf, `${p.name}/${leaf}`);
    check(`${label}: into is a leaf under .pi/agent/yolo-patched/`,
      /^\.pi\/agent\/yolo-patched\/[^/]+$/.test(into));
    const repo = /github\.com\/[^/]+\/([^/?#]+?)(\.git)?(\?|#|$)/.exec(c.source || "");
    check(`${label}: into's leaf "${leaf}" is the upstream repo's name`, !!repo && repo[1] === leaf);
    const listed = entries.filter((e) => e.counts && e.entry === `~/${into}`);
    check(`${label}: ${p.name} lists "~/${into}" exactly once (found ${listed.length}${listed.length ? ": " + listed.map((e) => e.where).join(", ") : ""})`,
      listed.length === 1);
  }
}
fs.writeFileSync(packsOut, linted.join("\n") + (linted.length ? "\n" : ""));
check("at least one pack declares a patch series or a patch branch",
  linted.length > 0 || branchLocators.size > 0);

// 3. Double loads, across every pack.
const doubles = [];
for (const p of packs)
  for (const e of packageEntries(p.json)) {
    const leaf = specLeaf(e.entry);
    if (leaf && patchedLeaves.has(leaf)) doubles.push(`${p.name} ${e.where}: ${e.entry} (patched as ${patchedLeaves.get(leaf)})`);
  }
check(`no git:/npm: packages entry loads a patched extension twice${doubles.length ? " -- " + doubles.join("; ") : ""}`, doubles.length === 0);

// 4. bin/pi-forks.list <-> the packs' series directories.
const manifestFile = path.join(root, "bin", "pi-forks.list");
let manifest = [];
try {
  manifest = fs.readFileSync(manifestFile, "utf8").split("\n")
    .map((l, n) => ({ fields: l.replace(/#.*$/, "").trim().split(/\s+/).filter(Boolean), line: n + 1 }))
    .filter((e) => e.fields.length > 0);
} catch { check(`${manifestFile} is readable`, false); }
// pi-subagents' upstream cuts releases, so its contribution declares no `follow`
// override: the series follows RELEASES, and a branch head is not a state any launch
// builds (docs/pi/forks.md#roll-forward-on-releases-never-on-a-branch-head). A
// `follow: "head"` there was landed and reverted on 2026-10-27 (3ba2e981f) because it
// read like a fix for a failing check; this case is what stops the next attempt.
const subagents = packs.flatMap((p) => (p.json.contributes || []).filter(
  (c) => typeof c.patch_branch === "string" && /nicobailon\/pi-subagents/.test(c.source || "")));
check("pi-subagents declares no follow override: it follows upstream releases",
  subagents.length === 1 && !("follow" in subagents[0]));

// Every carried extension follows upstream (releases for tagged upstreams, head for
// untagged ones); none is pinned to a 40-char commit SHA.
for (const [name, repoPattern, ref, expectedFollow] of [
  ["pi-subagents", /nicobailon\/pi-subagents/, "main", undefined],
  ["pi-automode", /czottmann\/pi-automode/, "main", undefined],
  ["pi-session-search", /samfoy\/pi-session-search/, "main", undefined],
  ["pi-extensions", /yofriadi\/pi-extensions/, "master", "head"],
]) {
  const hits = packs.flatMap((p) => (p.json.contributes || []).filter(
    (c) => typeof c.patch_branch === "string" && repoPattern.test(c.source || "")));
  const refMatch = hits.length === 1 && /[?&]ref=([^&]+)/.exec(hits[0].source || "");
  check(`${name} follows ${expectedFollow || "release"} on ?ref=${ref} (not pinned)`,
    hits.length === 1 && !!refMatch && refMatch[1] === ref && hits[0].follow === expectedFollow);
}

const inManifest = new Set();
const inManifestBranches = new Set();
for (const { fields, line } of manifest) {
  if (fields.length !== 2) { check(`pi-forks.list:${line} is "<owner/repo>  <series dir or patch branch>"`, false); continue; }
  const [upstream, rel] = fields;
  if (rel.startsWith("patch/")) {
    // A converted fork: the patches live on a published branch, and no series
    // directory is committed. The entry still names the upstream, which is what the
    // driver clones and merges.
    inManifestBranches.add(rel);
    const pin = path.join(root, "yolo-packs", "fork-pins", rel.slice("patch/".length));
    let pinLines = [];
    try { pinLines = fs.readFileSync(pin, "utf8").trimEnd().split("\n"); } catch (_) { /* missing */ }
    check(`pi-forks.list ${upstream}: ${rel} has a commit, remote and base pin`,
      pinLines.length === 3 && /^[0-9a-f]{40}$/.test(pinLines[0]) && !!pinLines[1] && /^[0-9a-f]{40}$/.test(pinLines[2]));
    const owner = branchLocators.get(rel);
    check(`pi-forks.list ${upstream}: ${rel} is named by a pack's "patch_branch"`, !!owner);
    if (owner) {
      const m = /github\.com\/([^/]+\/[^/?#]+?)(\.git)?(\?|#|$)/.exec(owner.source);
      check(`pi-forks.list ${upstream}: pack ${owner.pack} declares that patch branch for ${upstream}`, !!m && m[1] === upstream);
    }
    continue;
  }
  const dir = path.resolve(root, rel);
  inManifest.add(dir);
  check(`pi-forks.list ${upstream}: series directory ${rel} exists`, fs.existsSync(dir) && fs.statSync(dir).isDirectory());
  const owner = seriesDirs.get(dir);
  check(`pi-forks.list ${upstream}: ${rel} is named by a pack's "patches"`, !!owner);
  if (owner) {
    const m = /github\.com\/([^/]+\/[^/?#]+?)(\.git)?(\?|#|$)/.exec(owner.source);
    check(`pi-forks.list ${upstream}: pack ${owner.pack} declares that series for ${upstream}`, !!m && m[1] === upstream);
  }
}
for (const [dir, owner] of seriesDirs)
  check(`pack ${owner.pack}'s series ${path.relative(root, dir)} is in bin/pi-forks.list`, inManifest.has(dir));
for (const [branch, owner] of branchLocators)
  check(`pack ${owner.pack}'s patch branch ${branch} is in bin/pi-forks.list`, inManifestBranches.has(branch));

console.log(out.join("\n"));
JS

# Run it on the repository, then -- for rule 4's second link -- on a synthetic tree
# whose only pack declares `patch_branch` and no `patches`. The second run reads rule
# 4's line alone; its other lines are about a tree that is not a real repository.
node "$tmp/static.cjs" "$root" "$tmp/packs" "$repo_root/tests/helpers/json-comments.cjs" > "$tmp/static.out" 2>&1 || true

cat "$tmp/static.out"
static_fails="$(grep -c '^FAIL' "$tmp/static.out" || true)"
static_oks="$(grep -c '^ok' "$tmp/static.out" || true)"
failures=$((failures + static_fails))
if [ "$static_oks" = "0" ] && [ "$static_fails" = "0" ]; then
  check "the static checks ran (node is on PATH and the script completed)" 0
fi

# 4. A converted fork names its PATCH BRANCH in bin/pi-forks.list, and a pack that
# declares `patch_branch` names the same ref -- the link a migrated fork makes. No
# series directory is committed, so this is the only manifest-to-delivery link.
patch_branch_root="$tmp/patch-branch-root"
mkdir -p "$patch_branch_root/yolo-packs/p" "$patch_branch_root/yolo-packs/fork-pins" "$patch_branch_root/bin"
printf '%s\n%s\n%s\n' 0123456789012345678901234567890123456789 '../..' 0123456789012345678901234567890123456789 > "$patch_branch_root/yolo-packs/fork-pins/ext"
cat > "$patch_branch_root/yolo-packs/p/pack.json" <<'JSON'
{"name": "p", "contributes": [
  {"kind": "files", "into": ".pi/agent/yolo-patched/ext",
   "source": "git+https://github.com/owner/ext?ref=main", "patch_branch": "../..?ref=patch/ext"}
]}
JSON
printf 'owner/ext  patch/ext\n' > "$patch_branch_root/bin/pi-forks.list"
node "$tmp/static.cjs" "$patch_branch_root" "$tmp/patch-branch-packs" "$repo_root/tests/helpers/json-comments.cjs" > "$tmp/patch-branch.out" 2>&1 || true
patch_branch_rule4="$(grep '^ok   pi-forks.list owner/ext: patch/ext is named by' "$tmp/patch-branch.out" || true)"
check "a patch_branch contribution names its patch branch for bin/pi-forks.list (rule 4)" \
  "$([ -n "$patch_branch_rule4" ] && echo 1 || echo 0)"
[ -n "$patch_branch_rule4" ] || sed 's/^/     /' "$tmp/patch-branch.out" >&2

# 5. yolo pack lint, which must exit 0 AND print no "⚠ pack" warning: it warns,
# exit 0, about a patched tree no list entry names.
if command -v yolo >/dev/null 2>&1; then
  while IFS= read -r pack; do
    [ -n "$pack" ] || continue
    if yolo pack lint "$pack" > "$tmp/lint.out" 2>&1; then rc=0; else rc=$?; fi
    check "yolo pack lint ${pack#"$root/"} exits 0" "$([ "$rc" = "0" ] && echo 1 || echo 0)"
    if grep -q '⚠ pack' "$tmp/lint.out"; then warned=1; else warned=0; fi
    check "yolo pack lint ${pack#"$root/"} prints no '⚠ pack' warning" "$([ "$warned" = "0" ] && echo 1 || echo 0)"
    if [ "$rc" != "0" ]; then
      sed 's/^/     /' "$tmp/lint.out" >&2
    elif [ "$warned" = "1" ]; then
      grep '⚠ pack' "$tmp/lint.out" | sed 's/^/     /' >&2
    fi
  done < "$tmp/packs"
else
  echo "skip yolo pack lint: yolo is not on PATH"
fi

# 6. The pi program builds from one script its own series adds, so the build line
# stays short, and that script -- not the build line -- decides the catalog source
# (the released one, never a live fetch of five provider APIs by default).
pi_build="$(node -e 'const fs=require("fs");const {parseJsonWithComments}=require(process.argv[2]);const c=parseJsonWithComments(fs.readFileSync(process.argv[1],"utf8")).contributes.find(c=>c.kind==="program"&&c.bin==="pi");process.stdout.write(c?c.build:"")' "$root/yolo-packs/pi-fork/pack.json" "$repo_root/tests/helpers/json-comments.cjs")"
check "pi-fork builds with npm ci (quiet) then the series' fork-build script" "$([ "$pi_build" = 'npm ci --ignore-scripts --no-audit --no-fund && node scripts/fork-build.mjs' ] && echo 1 || echo 0)"
# Branch-content assertions live in the ref-needing patch-ref-pi declaration,
# not in this suite: a fresh clone can judge this tree without fetching forks.

if [ "$failures" -ne 0 ]; then
  echo "$failures pi-patch-series case(s) failed" >&2
  exit 1
fi
echo "all pi-patch-series cases pass"
