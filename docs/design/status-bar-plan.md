---
title: "Purpose-built matt-pi status bar — Implementation Plan"
date: 2026-12-17
status: accepted
stage: DECIDED
planning-actions: none
next: "Execute Tasks s1–s2 in tillr to replace extensions/footer.ts and verify gates."
depends-on:
  - ./status-bar.md
tags: [pi, extensions, status-bar, footer, tui, plan]
summary: "Build hand-off for docs/design/status-bar.md: replace the 1,830-line pi-archimedes port in extensions/footer.ts with a pure status-bar planner, debounced async git poller, dual metricsBar/ANSI emission, updated extension tests, and perf/doc verification."
---

# Implementation Plan: Purpose-built `matt-pi` Status Bar

**Status:** 2026-12-17. Completed against the tree, written against `e145f516d`.
**Settled design:** [`status-bar.md`](./status-bar.md) (`status: accepted`, `stage: DECIDED`).

## Precedence (what wins when things disagree)

1. **The design doc wins on behavior.** If this plan implies different behavior, the plan is wrong.
2. **The tree wins on fact — cosmetic drift only.** Follow moved paths or renamed helpers and record the adjustment in your commit and report.
3. **The plan is advice, and is the first thing to be wrong.** Never twist code to match an overtaken plan.

**Stop and report; do not commit** when:
- a failing test does not fail the way the task predicted;
- a file the task names is dirty with someone else's work;
- a symbol the task names is gone;
- the fix needs a file outside the task's fence;
- a gate fails outside the task's scope.

---

## Map

| Path | Change |
| :--- | :--- |
| [`extensions/footer.ts`](../../extensions/footer.ts) | rewrite — replace 1,830-line `pi-archimedes` port with pure planner, debounced async git poller, `"statusBar"` config loader, story fixtures, and dual `metricsBar`/ANSI emitter |
| `tests/extensions/status-bar.test.mjs` | new — unit tests for `planStatusBar`, `parseStatusBarConfig`, `renderStatusBarAnsi`, narrow modes, degenerate inputs, and dual-target emitter |
| [`tests/extensions/footer-cold-git-render.test.mjs`](../../tests/extensions/footer-cold-git-render.test.mjs) | rewrite — verify zero sync child processes, `--no-optional-locks`, coalesced async git refresh, detached HEAD `@<sha>`, and warm redraw |
| [`tests/extensions/footer-running-totals.test.mjs`](../../tests/extensions/footer-running-totals.test.mjs) | rewrite — verify O(1) running-totals reads (zero `getEntries()`/`getBranch()`/`buildSessionProjection()` walks) and legacy fallback under the new `"statusBar"` layout |
| [`tests/extensions/extension-sync-guard.test.mjs`](../../tests/extensions/extension-sync-guard.test.mjs) | tighten — remove `appendFileSync` from `ALLOWLIST["footer.ts"]` and `ALLOWED_COUNTS["footer.ts"]` |
| [`tests/extensions/footer-semantic.test.mjs`](../../tests/extensions/footer-semantic.test.mjs) | update — align with the new status-bar semantic surface key (`"status-bar"`) and ANSI fallback (drop removed `pi-archimedes` `resetStatsState`/`resetModelShareState` exports and `setFooter`-when-semantic assertion) |
| [`docs/design/status-bar.md`](./status-bar.md) | update — set `stage: BUILT` and mark Decision Ledger `Built` rows `Yes` |
| [`docs/design/README.md`](./README.md) | update — add [`status-bar.md`](./status-bar.md) / [`status-bar-plan.md`](./status-bar-plan.md) entry |
| [root `README`](../../README.md) | update — replace `pi-archimedes` footer attribution note with purpose-built status bar note |
| [`THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md) | update — clarify `pi-archimedes` footer attribution is retained only for prior releases |

---

## Reuse before you write

- **Semantic surface contract:** `SemanticMetricItem` (`{ id?, label, value, tone?: "muted" | "accent" | "warning" | "error" | "success" }`) and `SemanticNode` (`{ kind: "metricsBar"; items: SemanticMetricItem[]; right?: SemanticMetricItem[]; actions?: SemanticAction[] }`) are already landed in [`forks/pi/packages/coding-agent/src/core/extensions/types.ts`](../../forks/pi/packages/coding-agent/src/core/extensions/types.ts#L216-L245) and wired in [`forks/pi/packages/coding-agent/src/modes/rpc/rpc-mode.ts`](../../forks/pi/packages/coding-agent/src/modes/rpc/rpc-mode.ts#L591-L607). Guard emission on `ctx.ui.uiCapabilities?.semantic && typeof ctx.ui.setSemanticSurface === "function"`.
- **Width & ANSI helpers:** `@earendil-works/pi-tui` exports `visibleWidth`, `truncateToWidth`, `sliceByColumn`, and `stripTerminalSequences` (already imported in [`extensions/footer.ts`](../../extensions/footer.ts#L36)).
- **Agent dir helper:** `getAgentDir()` from `@earendil-works/pi-coding-agent` locates `settings.json` (respecting `PI_CODING_AGENT_DIR` in tests).
- **O(1) session accounting:** `SessionManager` exposes optional `getUsageTotals()`, `getCompactionCount()`, `getLatestCacheHitRate()`, and `getRevision()` (see `RunningTotalsSessionManager` in [`extensions/footer.ts`](../../extensions/footer.ts#L434-L447)); keep this O(1) read path and the fallback walk for older Pi hosts.
- **Test harness:** [`tests/helpers/pi-sdk-resolver.mjs`](../../tests/helpers/pi-sdk-resolver.mjs) resolves `@earendil-works/pi-coding-agent` and `@earendil-works/pi-tui` in Node `node:test` suites.
- **Palette & glyphs:** [`docs/storybook/status-bar-preview.html`](../storybook/status-bar-preview.html) establishes the calm 24-bit palette (`#d8dee9` text, `#7f889e` muted, `#7aa2f7` accent, `#9ece6a` green, `#e0af68` amber, `#f7768e` red) and thinking glyphs (`○ ◔ ◑ ◕ ●`).

---

## Traps

- **Single-file extension packaging (constraint):** [`extensions/pack.json`](../../extensions/pack.json#L7) ships `footer.ts` as one standalone file into `.pi/agent/extensions/footer.ts`, and [`tests/perf/headless-driver.mjs`](../../tests/perf/headless-driver.mjs#L22) loads `extensions/footer.ts` directly. No extension in `extensions/` uses relative imports. Keep the entire rewrite in [`extensions/footer.ts`](../../extensions/footer.ts) — do not split helper `.ts` files into `extensions/` (Pi auto-loads `.ts` files in `.pi/agent/extensions/`).
- **`--no-optional-locks` is mandatory (constraint):** Always invoke `git` with `--no-optional-locks` (`git --no-optional-locks status --porcelain=v2 --branch -uall`). Without it, `git status` takes `.git/index.lock` and collides with concurrent commits/lanes (documented at [`extensions/footer.ts`](../../extensions/footer.ts#L715-L723)).
- **Defer `execFile` off the render frame (constraint):** Spawn async `git` via `setImmediate` (or debounce timer) so `render()` never pays `posix_spawn` latency on the frame; [`tests/extensions/footer-cold-git-render.test.mjs`](../../tests/extensions/footer-cold-git-render.test.mjs) asserts zero sync child processes and zero `realpathSync` calls on cold render.
- **Sync-IO guard fails on unused allowlist entries (constraint):** [`tests/extensions/extension-sync-guard.test.mjs`](../../tests/extensions/extension-sync-guard.test.mjs#L118) fails if an allowlisted callee matches zero call sites or if its call-site count differs from `ALLOWED_COUNTS`. Deleting `diag` (`appendFileSync`) without tightening `extension-sync-guard.test.mjs` in the same commit breaks `npm run test:extensions`.
- **Gate runs whole `test:extensions` (constraint):** [`tools/gate/checks/extensions-tests.json`](../../tools/gate/checks/extensions-tests.json) runs `npm run test:extensions` after every commit touching `extensions/` or `tests/extensions/`. Task `s1` must update the three existing footer/sync-guard tests in the same commit as the `extensions/footer.ts` rewrite.
- **Detached HEAD from porcelain v2 (advice):** `git status --porcelain=v2 --branch` already outputs `# branch.head (detached)` and `# branch.oid <full-sha>`, so `@${oid.slice(0, 7)}` costs zero extra `git` processes.
- **`pi-native-tui` semantic renderer is separate:** `internal/semantic/` in `yolo-packs/pi-native-tui/src/` is owned by Task `n6` of [`native-tui-daily-driver-plan.md`](./native-tui-daily-driver-plan.md). Do not edit `yolo-packs/pi-native-tui/src/` here; emit the exact `metricsBar` `SemanticNode` contract from `forks/pi` and verify emission with unit tests.
- **UI Storybook is not built yet:** [`ui-storybook.md`](./ui-storybook.md) is `DECIDED` (unbuilt at `e145f516d`). Export `STATUS_BAR_STORY_FIXTURES` from [`extensions/footer.ts`](../../extensions/footer.ts) so the Storybook runner can import them directly when it lands.

---

## Tasks

### Task s1: Rewrite `extensions/footer.ts` with pure planner, async git poller, dual-target emitter, and extension tests

- **After:** none
- **Seat:** build
- **Waits on questions:** none
- **Criteria:**
  - **c1:** [`extensions/footer.ts`](../../extensions/footer.ts) is cleanly rewritten with zero `pi-archimedes` code, `PI_ARCHIMEDES_LOG`, `diag`, `appendFileSync`, or `archimedes.sessionName` references; exports `planStatusBar`, `renderStatusBarAnsi`, `parseStatusBarConfig`, `loadStatusBarConfig`, `STATUS_BAR_STORY_FIXTURES`, and `registerFooter` (default export).
  - **c2:** `planStatusBar(snapshot, width, config)` is pure (zero I/O), produces 1 row when `width >= 140` and 2 rows below `140` ([`OQ-SB2`](./status-bar.md#decision-ledger)), honors `statusBar.narrowMode` (`"collapse"` default capped at 2 rows by priority; `"wrap"` unbounded multi-line; [`OQ-SB1`](./status-bar.md#decision-ledger)), reads only `"statusBar"` in `settings.json` ([`OQ-SB3`](./status-bar.md#decision-ledger)), handles all degenerate inputs (`git: null`, detached HEAD `@abcdef1`, `context: null` → `—%`, `width < 50`, malformed settings), and returns both `{ rows, semanticNodes }` (`metricsBar` matching `SemanticNode`).
  - **c3:** Effectful shell uses a single debounced async `execFile("git", ["--no-optional-locks", ...])` poller (`1500 ms` debounce, `2000 ms` timeout, max 1 in-flight, coalescing newer triggers), O(1) running-totals reads with legacy fallback, emits `ctx.ui.setSemanticSurface("status-bar", "footer", node)` when `ctx.ui.uiCapabilities?.semantic` is true (clearing with `undefined` on `session_shutdown`), falls back to calm 24-bit ANSI `ctx.ui.setFooter(...)` otherwise, and never writes to stdout/stderr.
  - **c4:** `npm run test:extensions` passes (including new `tests/extensions/status-bar.test.mjs` and rewritten `footer-cold-git-render.test.mjs`, `footer-running-totals.test.mjs`, and tightened `extension-sync-guard.test.mjs`).
- **Settled (do not re-open):**
  - Adaptive 1-to-2 row layout: 1 row at `width >= 140` cols (Identity/Git left, Model/Telemetry right), 2 rows below `140` cols ([`OQ-SB2`](./status-bar.md#decision-ledger)).
  - `statusBar.narrowMode`: `"collapse"` (default: priority-collapse low-priority fields — full `cwd`, `↑in ↓out`, secondary pills — so `branch`, `model`, `context %`, and alert pills stay within 2 rows) or `"wrap"` (unbounded multi-line wrapping) ([`OQ-SB1`](./status-bar.md#decision-ledger)).
  - Clean `"statusBar"` namespace in `settings.json`; drop `PI_ARCHIMEDES_LOG` and `archimedes.sessionName` ([`OQ-SB3`](./status-bar.md#decision-ledger)).
  - Context window meter: `━` bar + `XX%`, muted/green `<70%`, amber `70–89%`, red `>=90%`; `null` context window → `—%` in dim style.
  - Compaction count `↻N` shown only when `>0`; zero git counts omitted; non-git directory omits git segment; detached HEAD shows `@abcdef1`.
- **Preconditions:**
  - `git status --short` is clean on the lane worktree.
  - `extensions/footer.ts`, `tests/extensions/extension-sync-guard.test.mjs`, `tests/extensions/footer-cold-git-render.test.mjs`, `tests/extensions/footer-running-totals.test.mjs`, and `tests/extensions/footer-semantic.test.mjs` match current `main` (including `n6`'s `a87b0e644`). Stop and report if any precondition fails.
- **Tests first:**
  Create `tests/extensions/status-bar.test.mjs` and run `node --test tests/extensions/status-bar.test.mjs` (must fail red because `planStatusBar` / `parseStatusBarConfig` / `STATUS_BAR_STORY_FIXTURES` do not exist yet):

  ```js
  import assert from "node:assert/strict";
  import { test } from "node:test";

  await import("../helpers/pi-sdk-resolver.mjs");
  const mod = await import("../../extensions/footer.ts");

  test("planStatusBar adapts 1 row >=140 cols, 2 rows <140 cols, and respects narrowMode", () => {
    const snap = {
      cwd: "/workspace/matt-pi",
      git: { branch: "feat/status-bar", linkedWorktree: true, staged: 2, unstaged: 1, untracked: 3, ahead: 1, behind: 0 },
      model: "claude-opus-4-6",
      thinkingLevel: "high",
      context: { tokens: 144_000, windowSize: 200_000, percent: 72 },
      totals: { input: 54_272, output: 4_096, cost: 0.55, compactions: 2 },
      statuses: [
        { key: "quota", text: "⚠ quota 85%", priority: "alert" },
        { key: "bg", text: "2 tasks", priority: "normal" },
      ],
    };

    const wide = mod.planStatusBar(snap, 160, mod.DEFAULT_STATUS_BAR_CONFIG);
    assert.equal(wide.rows.length, 1);
    assert.equal(wide.semanticNodes.length, 1);
    assert.equal(wide.semanticNodes[0].kind, "metricsBar");

    const mid = mod.planStatusBar(snap, 120, mod.DEFAULT_STATUS_BAR_CONFIG);
    assert.equal(mid.rows.length, 2);

    const collapsed = mod.planStatusBar(snap, 48, { ...mod.DEFAULT_STATUS_BAR_CONFIG, narrowMode: "collapse" });
    assert.ok(collapsed.rows.length <= 2);

    const wrapped = mod.planStatusBar(snap, 48, { ...mod.DEFAULT_STATUS_BAR_CONFIG, narrowMode: "wrap" });
    assert.ok(wrapped.rows.length >= 2);
  });

  test("planStatusBar handles degenerate inputs cleanly", () => {
    const nonGit = mod.planStatusBar(
      { cwd: "/tmp/scratch", git: null, model: "gpt-5", thinkingLevel: "off", context: null, totals: { input: 0, output: 0, cost: 0, compactions: 0 }, statuses: [] },
      120,
      mod.DEFAULT_STATUS_BAR_CONFIG,
    );
    const ansi = mod.renderStatusBarAnsi(nonGit.rows, 120).join("\n");
    assert.match(ansi, /—%/);
    assert.doesNotMatch(ansi, /NaN|↻0/);

    const detached = mod.planStatusBar(
      { cwd: "/workspace/matt-pi", git: { branch: null, detachedSha: "abcdef1234", linkedWorktree: false, staged: 0, unstaged: 0, untracked: 0, ahead: 0, behind: 0 }, model: "gpt-5", thinkingLevel: "medium", context: { tokens: 184_000, windowSize: 200_000, percent: 92 }, totals: { input: 1024, output: 512, cost: 0.04, compactions: 0 }, statuses: [] },
      160,
      mod.DEFAULT_STATUS_BAR_CONFIG,
    );
    assert.match(mod.renderStatusBarAnsi(detached.rows, 160).join("\n"), /@abcdef1/);
  });

  test("parseStatusBarConfig falls back per field on malformed input", () => {
    const cfg = mod.parseStatusBarConfig({ statusBar: { narrowMode: "bogus", compact: "yes", branchMaxLength: -5 } });
    assert.equal(cfg.narrowMode, "collapse");
    assert.equal(cfg.compact, false);
    assert.equal(cfg.branchMaxLength, 0);
  });

  test("registerFooter emits setSemanticSurface when semantic capability is true and falls back to setFooter otherwise", () => {
    const emitted = [];
    const handlers = new Map();
    const pi = { on: (e, h) => handlers.set(e, h), getThinkingLevel: () => "high" };
    mod.registerFooter(pi);
    const ctx = {
      cwd: "/workspace/matt-pi",
      hasUI: true,
      model: { provider: "anthropic", id: "claude-opus-4-6", contextWindow: 200_000 },
      sessionManager: { getUsageTotals: () => ({ input: 1024, output: 512, cacheRead: 0, cacheWrite: 0, cost: 0.05 }), getCompactionCount: () => 0, getRevision: () => 1 },
      getContextUsage: () => ({ tokens: 20_000, contextWindow: 200_000, percent: 10 }),
      ui: {
        uiCapabilities: { semantic: true },
        setSemanticSurface: (key, slot, node) => emitted.push({ key, slot, node }),
        setFooter: () => { throw new Error("should not call setFooter when semantic is active"); },
        notify: () => {},
      },
    };
    handlers.get("session_start")?.({}, ctx);
    assert.ok(emitted.some((e) => e.key === "status-bar" && e.slot === "footer" && e.node?.kind === "metricsBar"));
    handlers.get("session_shutdown")?.({}, ctx);
    assert.equal(emitted.at(-1)?.node, undefined);
  });
  ```

- **Change:**
  - Rewrite [`extensions/footer.ts`](../../extensions/footer.ts) with clean pure/effectful separation:
    - Types & config: `StatusSnapshot`, `GitSnapshot`, `StatusPill`, `StatusBarConfig`, `DEFAULT_STATUS_BAR_CONFIG`, `parseStatusBarConfig(raw)`, `loadStatusBarConfig()`.
    - Pure planner & renderers: `planStatusBar(snapshot, width, config) -> { rows, semanticNodes }`, `renderStatusBarAnsi(rows, width, colorize?)`, and `STATUS_BAR_STORY_FIXTURES` (`idle`, `streaming-pills`, `context-warning-92`, `dirty-worktree` across widths `48`/`80`/`120`/`160`).
    - Effectful shell: debounced async `git` runner (`1500 ms` debounce, `2000 ms` timeout, max 1 in-flight, coalescing triggers, `--no-optional-locks`, `setImmediate` deferral on first cold refresh), O(1) `RunningTotalsSessionManager` reads + legacy fallback, dual-target `setSemanticSurface("status-bar", "footer", node)` vs `setFooter(...)` emission, clean `session_shutdown` disposal.
  - Rewrite [`tests/extensions/footer-cold-git-render.test.mjs`](../../tests/extensions/footer-cold-git-render.test.mjs) and [`tests/extensions/footer-running-totals.test.mjs`](../../tests/extensions/footer-running-totals.test.mjs) to test the new status bar exports/layout (preserving zero-sync-git, zero-`realpathSync`, and zero-history-walk invariants).
  - Tighten [`tests/extensions/extension-sync-guard.test.mjs`](../../tests/extensions/extension-sync-guard.test.mjs#L55-L102) by removing `appendFileSync` from `ALLOWLIST["footer.ts"]` and `ALLOWED_COUNTS["footer.ts"]` (and `existsSync` if `loadStatusBarConfig` uses a single `readFileSync` in `try/catch`).
  - Update [`tests/extensions/footer-semantic.test.mjs`](../../tests/extensions/footer-semantic.test.mjs) (added in `a87b0e644`) to assert the new `"status-bar"` semantic surface key (without calling `setFooter` when `uiCapabilities.semantic` is true) and ANSI fallback without `resetStatsState`/`resetModelShareState`.
- **Gates:**
  - `node --test tests/extensions/status-bar.test.mjs`
  - `npm run test:extensions`
- **Fences (tier-3 reminder):** Only [`extensions/footer.ts`](../../extensions/footer.ts), `tests/extensions/status-bar.test.mjs`, [`tests/extensions/footer-cold-git-render.test.mjs`](../../tests/extensions/footer-cold-git-render.test.mjs), [`tests/extensions/footer-running-totals.test.mjs`](../../tests/extensions/footer-running-totals.test.mjs), [`tests/extensions/footer-semantic.test.mjs`](../../tests/extensions/footer-semantic.test.mjs), and [`tests/extensions/extension-sync-guard.test.mjs`](../../tests/extensions/extension-sync-guard.test.mjs). Do not touch `forks/pi/`, `yolo-packs/pi-native-tui/`, or `extensions/pack.json`.
- **Commit:** `feat(status-bar): replace pi-archimedes footer with purpose-built status bar`
- **Report:** Red run of `tests/extensions/status-bar.test.mjs`, green `npm run test:extensions`, final LOC of `extensions/footer.ts`, and any tree adjustments.

---

### Task s2: Verify perf/scroll-stability gates and update docs & notices

- **After:** s1
- **Seat:** verify
- **Waits on questions:** none
- **Criteria:**
  - **c1:** `node --test tests/perf/tier1-scenarios.test.mjs`, `node --test tests/perf/scroll-stability-chaos.test.mjs`, and `node --test tests/perf/native-tui-rpc.test.mjs` (`evaluateFrameBudget().status === "60fps-pass"`) all pass with the rewritten [`extensions/footer.ts`](../../extensions/footer.ts).
  - **c2:** [`docs/design/status-bar.md`](./status-bar.md) is updated to `stage: BUILT` with Decision Ledger `Built` set to `Yes` for [`OQ-SB1`](./status-bar.md#decision-ledger)–[`OQ-SB3`](./status-bar.md#decision-ledger); [`docs/design/README.md`](./README.md), the [root `README`](../../README.md), and [`THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md) accurately reflect the purpose-built status bar and zero active `pi-archimedes` source.
  - **c3:** `uvx vantage-check docs/design/status-bar.md docs/design/status-bar-plan.md docs/design/README.md` exits `0`.
- **Preconditions:**
  - Task `s1` is landed; `npm run test:extensions` passes. Stop and report if any perf test fails outside status-bar scope (record as `trunk` obstacle if unrelated).
- **Change:**
  - Run perf and scroll-stability tests; fix any status-bar-caused regression in [`extensions/footer.ts`](../../extensions/footer.ts) if found (otherwise no code edits).
  - Update [`docs/design/status-bar.md`](./status-bar.md) (`stage: BUILT`, Decision Ledger `Built: Yes`), [`docs/design/README.md`](./README.md) (add [`status-bar.md`](./status-bar.md) / [`status-bar-plan.md`](./status-bar-plan.md) line), the [root `README` license section](../../README.md#L184-L190) (update footer license note), and [`THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md#L63-L68) (note `extensions/footer.ts` was replaced by an original implementation and retain the MIT notice only for historical releases).
- **Gates:**
  - `npm run test:extensions`
  - `node --test tests/perf/tier1-scenarios.test.mjs tests/perf/scroll-stability-chaos.test.mjs tests/perf/native-tui-rpc.test.mjs`
  - `uvx vantage-check docs/design/status-bar.md docs/design/status-bar-plan.md docs/design/README.md`
- **Fences (tier-3 reminder):** Only the four doc/notice files above (plus [`extensions/footer.ts`](../../extensions/footer.ts) strictly if a perf regression is surfaced).
- **Commit:** `docs(status-bar): mark status bar built and update notices after perf verification`
- **Report:** Full pass output of `test:extensions`, the three `tests/perf/` suites (noting `60fps-pass`), and `uvx vantage-check`.

---

## Ships with

- **Tests by level and case:**
  - Unit (`tests/extensions/status-bar.test.mjs`): widths `48`/`80`/`120`/`140`/`160`, `narrowMode` `"collapse"` vs `"wrap"`, priority pill survival, context color bands (`<70%`, `70–89%`, `>=90%`), `↻N` hidden at `0` / shown at `>0`, degenerate inputs (`git: null`, detached HEAD `@abcdef1`, `context: null` → `—%`, malformed `settings.json`), `metricsBar` `SemanticNode` shape, dual-target emission & `session_shutdown` cleanup.
  - Integration / regression (rewritten to new behavior, not repaired to old assertions): [`tests/extensions/footer-cold-git-render.test.mjs`](../../tests/extensions/footer-cold-git-render.test.mjs), [`tests/extensions/footer-running-totals.test.mjs`](../../tests/extensions/footer-running-totals.test.mjs), [`tests/extensions/extension-sync-guard.test.mjs`](../../tests/extensions/extension-sync-guard.test.mjs).
  - Perf & scroll stability: [`tests/perf/tier1-scenarios.test.mjs`](../../tests/perf/tier1-scenarios.test.mjs), [`tests/perf/scroll-stability-chaos.test.mjs`](../../tests/perf/scroll-stability-chaos.test.mjs), [`tests/perf/native-tui-rpc.test.mjs`](../../tests/perf/native-tui-rpc.test.mjs).
- **Surfaces:** `settings.json` `"statusBar"` namespace (`narrowMode`, `compact`, `branchMaxLength`, `segments`); `STATUS_BAR_STORY_FIXTURES` export for [`ui-storybook.md`](./ui-storybook.md).
- **Docs:** [`docs/design/status-bar.md`](./status-bar.md), [`docs/design/README.md`](./README.md), [root `README`](../../README.md), [`THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md).
- **Cheap and yours:** Internal helper names, exact segment spacing/separators within the calm 24-bit palette, and whether `loadStatusBarConfig` uses `readFileSync` inside `try/catch` (0 `existsSync` calls) vs `existsSync` + `readFileSync` (just keep `extension-sync-guard.test.mjs` exact).
- **Stop and ask:** Changing the `SemanticNode` `metricsBar` wire schema in `forks/pi`, or altering default `pi` CLI launch mode.

## Don't

- **Don't split helper `.ts` files into `extensions/`:** [`extensions/pack.json`](../../extensions/pack.json) ships `footer.ts` standalone and Pi auto-loads `.ts` files in `.pi/agent/extensions/`.
- **Don't omit `--no-optional-locks` on `git` calls:** causes `.git/index.lock` contention in active worktrees.
- **Don't keep `PI_ARCHIMEDES_LOG`, `archimedes.sessionName`, or `"footer"` legacy settings fallbacks:** explicitly dropped by [`OQ-SB3`](./status-bar.md#decision-ledger).
- **Don't edit `yolo-packs/pi-native-tui/src/`:** `metricsBar` rendering in Go is owned by Task `n6` of [`native-tui-daily-driver-plan.md`](./native-tui-daily-driver-plan.md).
