---
name: fork-series-evergreen
description: Use when a fork patch series no longer applies, upstream released a new version, a launch refuses on patch application (held key), or when asked to bring forks, patch series, or patched branches up to date.
---

# Fork series evergreen: rebase a patch series onto the latest upstream

Rebase one fork at a time. `.forks/<name>` is the shared cache: do not edit it, and
treat another lane's `.forks/lanes/<lane>/<name>` checkout as theirs. Work in your own
lane checkout (`bin/pi-forks setup --lane <lane> --fork <name>`) or in a scratch clone
under `$YOLO_DURABLE_DIR`, and leave any `patches/` directory to `export` except as this
skill says. Commit only the skill unless the task explicitly asks for a rebase landing.

Canonical machinery: `bin/pi-forks --help`, `yolo pack series --help`,
`bin/pi-forks.list`, and the repository test suite.

## 0. THE CORE LESSON

`bin/pi-forks check --fork <name>` replays the series **at its declared base** and
proves self-consistency only. It says nothing about the latest upstream. A launch
(and `just done`'s `series` check, which runs `yolo pack series check <pack>`)
follows the newest upstream release per the pack's `follow` rule. **Never report
"the patches apply" from a base replay alone; always state which upstream ref the
claim was tested against** (e.g. "applies at base `06a4669`, fails onto `v1.2.0`").

## 1. One command: `bin/pi-forks rebase`

`bin/pi-forks rebase --fork <name>` (add `--lane <lane>` for a lane's own checkout)
does the whole drift path:

- [ ] fetches the upstream a launch would build, resolved by the pack's `follow` rule
      exactly as `bin/pi-forks patch-branch target` resolves it;
- [ ] rebases the checkout's `main` onto that target with plain git
      (`git rebase --onto <target> <base> main`);
- [ ] re-exports the series at the new base (`bin/pi-forks export --force --fork <name>`);
- [ ] verifies the replay (`bin/pi-forks check --fork <name>`).

A series already on the target is reported `current` and left alone. A patch-branch
fork has no series directory: its branch's commits are the patches, so the same command
rebases them onto the target, linearizes a branch that was merged rather than rebased,
and moves the branch to the result. Publishing that rewrite is the host's step
(`bin/patch-branches-publish`).

**When the rebase cannot be automatic** (a conflict), the command aborts the rebase,
so the checkout is unchanged, and prints the exact commands to resolve it by hand:

```text
git -C <checkout> rebase --onto <target> <base> main
# resolve each stop, then: git -C <checkout> rebase --continue
bin/pi-forks export --force --fork <name>
bin/pi-forks check --fork <name>
```

Resolve each stop by intent (keep our behavior on the new upstream code, not our old
diff textually re-applied). **DROP** a patch whose change is already fully upstream
(the already-upstream class — yolo drops these automatically; a manual drop matches
what the launcher does). Log every stop: patch, file, resolution kind (clean /
resolved / dropped). Stop conditions: more than ~15 stops, or a semantic conflict you
cannot resolve by intent — stop mid-rebase, leave the clone state, report the exact
stop. Ask, don't guess.

## 2. The manual fallback (what the tool prints)

When you need to work outside the tool — a scratch clone, or a conflict you are
resolving by hand — the sequence is the one the tool prints:

- [ ] Fresh scratch clone under `$YOLO_DURABLE_DIR` (never `/tmp` — it is wiped):
      `git clone https://github.com/<owner>/<repo>.git "$YOLO_DURABLE_DIR/rebase-<name>"`.
- [ ] `git checkout -b rebase <old-base>` (the base from the series' first patch).
- [ ] `git am` the series from the pack's `patches/` dir **read-only** — copy, never move:
      `git am yolo-packs/<pack>/patches/<dir>/*.patch`.
- [ ] Tag the applied tip (`git tag rebase-start`) so a bad resolution is recoverable.
- [ ] `git rebase <target-sha>`; resolve each stop by intent.
- [ ] `git format-patch --no-signature --no-numbered --suffix=.patch --base=<target> <target>..HEAD`
      into a fresh dir, replay onto a clean checkout of the target, and `diff -r` the
      trees — **must be identical**.
- [ ] Bring the rebased tip into your lane checkout, then
      `bin/pi-forks export --lane <lane> --fork <name>` and
      `bin/pi-forks check --lane <lane> --fork <name>`.

## 3. Verify before landing

- [ ] `bin/pi-forks check --fork <name>` (replays at base as yolo does:
      `git am -q --no-3way --whitespace=nowarn`).
- [ ] `yolo pack lint yolo-packs/<pack>` (validates manifest, tree, series structure).
- [ ] `bin/pi-forks series-check --fork <name>` (runs `yolo pack series check` on the
      pack directory, never on the workspace root — see [§4](#4-the-series-checks-boundary)).
- [ ] Run the repository test suite and build checks.
- [ ] One commit for the landed series.
- [ ] Say plainly: the repaired series only builds at the next launch — **a launch on
      the host is the final proof**, and until then each machine keeps its good build.

## 4. The series check's boundary

`yolo pack series check` with no directory treats the current directory as a pack and
stages its whole tree. Run from the workspace root, a broken symlink anywhere under
`.forks/` — a lane checkout's pnpm `node_modules`, say — fails the check for every
pack. `bin/pi-forks series-check` names each pack directory instead, so a lane
checkout is never read: it is not a pack, not a candidate, and not the check's
business. A stale lane is re-created with `bin/pi-forks setup --lane <lane> --force`
or removed with `bin/pi-forks lane remove <lane>`.

## 5. Failure etiquette

- Clone/fetch fails → upstream ref unreachable from the jail → stop, do not bless local refs.
- Too many stops or unclear semantics → stop mid-rebase, leave the clone, report the exact stop.
- `YOLO_ALLOW_PATCH_FAILURES=1 yolo` is a **one-launch waiver**, never a repair. Never
  offer it as the fix; every later launch blocks the same way until the series is rebased.
