---
name: fork-series-evergreen
description: Use when a fork patch branch no longer applies cleanly onto upstream, upstream released a new version, a launch refuses on patch application (held key), or when asked to bring forks or patched branches up to date.
---

# Fork series evergreen: sync `forks/<name>` onto the latest upstream

`matt-pi` tracks every fork as a plain source tree under `forks/<name>/` on `main`,
with its upstream base commit recorded in `forks/fork-snapshots.manifest.json`.
Pushing `main` triggers `.github/workflows/publish-patch-branches.yml`
(`tools/project-patch-branches.py`), which projects `origin/patch/<name>` on top of
`upstream_base` for `yolo-jail`.

Canonical machinery: `just sync-fork --help`, `tools/sync-fork-upstream.mjs`,
`pack.json`, `forks/fork-snapshots.manifest.json`, and `tools/project-patch-branches.py`.

## 0. The core rule

Never claim a fork "applies cleanly" from local tests alone without naming the exact
upstream ref it was verified against (for example, `v0.91.0` / `ada4dc147625`).
`yolo` follows the newest upstream release (or branch HEAD when `pack.json` sets
`"follow": "head"`).

## 1. One command: `just sync-fork`

List all forks, their upstream URLs, follow modes, and current `upstream_base`:

```bash
just sync-fork --list
```

Dry-run or apply a 3-way merge of `forks/<name>` onto the latest upstream target in a
durable scratch clone under `$YOLO_DURABLE_DIR/sync-fork-<name>` (never `/tmp`):

```bash
just sync-fork --fork <name> --apply
# or target a specific ref/tag/SHA:
just sync-fork --fork <name> --to <ref> --apply
```

What `tools/sync-fork-upstream.mjs` does:

1. Reads the upstream URL, default branch, and `follow` rule from `pack.json` and the
   current `upstream_base` from `forks/fork-snapshots.manifest.json`.
2. Clones or fetches upstream into `$YOLO_DURABLE_DIR/sync-fork-<name>`.
3. Builds an `our-delta` branch on `upstream_base` containing the exact `forks/<name>/`
   tree, then runs a 3-way merge (`git merge --no-commit --no-ff our-delta`) onto the
   target upstream commit.
4. If the merge is clean and `--apply` is set, commits in the scratch clone, syncs
   tracked files into `forks/<name>/` via `git archive`, and updates `upstream_base`
   and `files` in `forks/fork-snapshots.manifest.json`.

## 1a. Patch-branch forks: `bin/pi-forks`

For forks carried as a patch series under `patches/`, the one-command drift path is
`bin/pi-forks rebase --fork <name>` (add `--lane <lane>` for a lane's own checkout). It
fetches the upstream a launch would build, re-exports the series at the new base, and
verifies the replay with `bin/pi-forks check --fork <name>`. A conflict aborts the
rebase and leaves the checkout unchanged.

To check each pack directory without touching lane checkouts, run
`bin/pi-forks series-check --fork <name>`; it runs `yolo pack series check` once per
pack directory and never against the workspace root.

## 2. Resolving merge conflicts by intent

When `just sync-fork` hits conflicts, it leaves the scratch clone in the exact
conflicted merge state and prints the conflict list and finish command.

- Resolve every conflict **by intent**: keep `matt-pi`'s behavior on the new upstream
  code rather than textually re-applying old diffs.
- **Drop** fork changes that upstream already adopted or superseded.
- Only stop mid-merge if a semantic conflict is genuinely ambiguous and requires an
  owner decision — never bail out on an arbitrary conflict-count threshold.
- In the scratch clone, verify typecheck, package build (matching `pack.json`'s `build`
  command), and unit tests, then commit the merge:

```bash
git -C "$YOLO_DURABLE_DIR/sync-fork-<name>" add -A
git -C "$YOLO_DURABLE_DIR/sync-fork-<name>" commit -m "merge: <name> onto <ref>"
```

- Sync the resolved scratch clone back into `forks/<name>/` and update the manifest:

```bash
just sync-fork --fork <name> --from-scratch "$YOLO_DURABLE_DIR/sync-fork-<name>" --to <target-sha> --apply
```

## 3. Verify and land

- Run the fork unit gate: `npm run test:fork-units -- --fork <name>`
- Run tool/projection checks: `npm run test:tools` and
  `python3 -m unittest tests/test_project_patch_branches.py`
- Commit `forks/<name>` and `forks/fork-snapshots.manifest.json` in one coherent commit
  and push to `origin/main` so CI projects `origin/patch/<name>`.
- State explicitly which upstream ref/SHA was verified, and note that **a launch on
  the host is the final proof** (each machine keeps its prior good build until the
  next `yolo` launch / `yolo pack prepare`).

## 4. Failure etiquette

- If upstream fetch fails from inside the jail, stop and report it; do not bless
  stale local refs.
- `YOLO_ALLOW_PATCH_FAILURES=1 yolo` is a one-launch waiver, never a repair. Never
  recommend it as the fix.
