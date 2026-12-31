---
title: "Full-Repository Static Audit Remediation"
status: accepted
stage: DECIDED
date: 2026-12-29
summary: "Remediation specification for all 237 findings (3 Critical, 65 High, 108 Medium, 61 Low) from the 2026-12-29 full-repository static analysis audit across pi-profiler, pi-native-tui, extensions, tools/storybook, packs/infra/CI, and custom fork code."
---

# Full-Repository Static Audit Remediation

**Status:** Complete (`2026-12-31`). All 12 file-disjoint build slices (`s1`–`s12`) from [static-audit-remediation-plan.md](./static-audit-remediation-plan.md) have landed on `main` (`4ff07c7ce5`..`4d69202423`).

## Scope & Summary

On 2026-12-29, eight parallel read-only static analysis passes audited all first-party and custom fork code in this repository (~276 files, 134 clean) and produced **237 findings**:

| Area | Files Audited | Clean | Critical | High | Medium | Low | Total | Plan Slice(s) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- |
| **Extensions A** | 11 | 1 | 0 | 5 | 15 | 3 | **23** | `s4` |
| **Extensions B** | 11 | 2 | 0 | 5 | 11 | 12 | **28** | `s5` |
| **Native TUI Core** | 20 | 2 | 0 | 5 | 18 | 12 | **35** | `s6` |
| **Native TUI Flows & Runners** | 17 | 4 | 1 | 11 | 10 | 5 | **27** | `s2` |
| **Native TUI Internal & Profiler** | 48 | 20 | 2 | 12 | 14 | 11 | **39** | `s1`, `s3` |
| **Tools & Storybook** | 46 | 18 | 0 | 8 | 15 | 7 | **30** | `s8` |
| **Packs, Infra & CI** | 58 | 41 | 0 | 8 | 8 | 6 | **22** | `s7` |
| **Fork Custom Code** | 65+ | 46 | 0 | 11 | 17 | 5 | **33** | `s9`, `s10`, `s11`, `s12` |
| **Total** | **~276** | **134** | **3** | **65** | **108** | **61** | **237** | `s1`–`s12` |

## Non-Negotiable Remediation Standards

1. **Regression tests for every behavior fix:** Write a failing test first where tooling allows, watch it fail, then fix. Keep regression tests permanently in the same commit as the fix.
2. **Preserve parity gates:** Never weaken `lockstep`, `storybook:lockstep`, `accepted-diffs.json`, or `tests/tools/parity-gate-integrity.test.mjs` invariants to make a check pass.
3. **Strict file fences:** Each slice owns a disjoint set of files so the 5-lane drain runs concurrently without merge conflicts. If a fix requires modifying a file outside the slice's fence, stop and report rather than crossing lanes.
4. **Environment hygiene:** Never use `/tmp` for scratch or test artifacts (use `t.TempDir()`, `fs.mkdtemp`, or `$YOLO_DURABLE_DIR`). Never bypass git hooks (`--no-verify`). Never remove or modify `.yolo`.

## Acceptance Criteria by Area

- **`pi-profiler` (`s1`, 24 findings: 2C / 8H / 8M / 6L):** `perf.readCapped` reads the tail instead of offset 0; `profile.FrameStats` accumulates deduplicated per-sample `InclusiveMicros`; `target.PerfLogDir` honors `PI_CODING_AGENT_DIR`; `cli.capture` gates `process._debugEnd()` on `pidVerified` and bounds stop timeout; `session.ReadFrom` accepts string user content; reports gate `*_ms` on `UsedDeltas`; `artifact.ResolveDir` rejects `/tmp` in `YOLO_DURABLE_DIR` and checks ancestor symlinks; `cdp.Conn` bounds fragmented messages and propagates errors; all 8 Medium and 6 Low findings fixed with `go test -race ./...` green.
- **`pi-native-tui` flows & runners (`s2`, 27 findings: 1C / 11H / 10M / 5L):** Inline `/tree` horizontal scroll computes `pan` from inline rows instead of modal indentation; semantic dialogs allow uppercase/shifted/CapsLock input, prioritize focused inputs over shortcuts, reconcile `SelectedID` on filter edits, and validate required fields on submit; `/theme` automatic mode no longer writes `"/"`; `/scoped-models` preserves cursor when filtered; `/resume` pins `renamePath` against wheel scroll; `compaction_queue` sends `refreshMsg{}`; `/settings` reflects live values; inline picker hints match handlers; `scoped_models` matches Core `enabledModels`; all 10 Medium and 5 Low findings fixed.
- **`pi-native-tui` internal packages (`s3`, 15 findings: 0C / 4H / 6M / 5L):** `viewport.MutationUpdateTail` does not shift `ScrollTop` while scrolled up; `markdown.wrapStyled` preserves ANSI SGR across wraps; `rpc.Client.Close` waits for stderr scanner before `cmd.Wait()`; `parseSessionFileSummary` only strips the first tail line when `tailStart > int64(len(prefix))`; all 6 Medium and 5 Low findings fixed.
- **Extensions A (`s4`, 23 findings: 0C / 5H / 15M / 3L):** `quota-resume` deduplicates failures with a `WeakSet` and ties ISO timestamps to reset wording; `bedrock-flex` registers against `pi-subagents.required-child-extensions.v1`; `or-route` chains `seedFromSession().then(() => pumpAndSchedule())`, skips error turns, and deduplicates by `turnId`; all 15 Medium and 3 Low findings fixed.
- **Extensions B (`s5`, 28 findings: 0C / 5H / 11M / 12L):** `footer.ts` parses porcelain v2 `u` conflicts and `T` typechanges, drops dead `session_switch` in favor of `session_start`/`thinking_level_select`/`session_info_changed`, and versions async git polls with `gitPollGen` + `gitPending`; `queued-message-watch.ts` clears `compacting`/`inFlightTools`/`latestPhase` in `agent_settled`; `subagent-worktree-setup.mjs` validates/normalizes `workspaceManifests` against `repoRoot`; all 11 Medium and 12 Low findings fixed.
- **`pi-native-tui` core (`s6`, 35 findings: 0C / 5H / 18M / 12L):** `transcript_search.go` wires search nav/close keys so `Ctrl+G` no longer launches `$EDITOR`; `removeTextBlockLocked` splices lines and shifts anchors; `/reload` re-reads settings and runs RPC hydration sequentially; `removeLiveCompactionLocked` updates card indices; `Update(tea.PasteMsg)` routes pastes to active dialogs/search and blocks behind overlays; all 18 Medium and 12 Low findings fixed.
- **Hooks, `bin/`, CI & root infra (`s7`, 22 findings: 0C / 8H / 8M / 6L):** `hooks/pre-push` passes `remote_ref` and removes the `PI_FORKS_PUSH_GUARD_ACTIVE=1` bypass; `fork-update.yml` fails when `fork-drift.py` fails; `bin/pi-forks` fixes `followed_target()`, `cmd_diff()`, `patch-branch fetch` exit code, and `cmd_rebase()` `strict=1`; `tests/tools/lockstep-parity.test.mjs` fixes the tautological 40-col truncation; all 8 Medium and 6 Low findings fixed.
- **Tools & Storybook (`s8`, 30 findings: 0C / 8H / 15M / 7L):** `tools/gate/checks/tools-tests.json` adds missing `reads`; `dev-server.mjs --full` stops its recursive rebuild loop; `pi-pty-runner.mjs` preserves `03-model-picker-search` filter state; `fork-drift.py` stops writing unpushed SHAs, handles empty deltas/`--3way`/`TMPDIR` under `.tillr/`, and retires the `follow` field in favor of the `?ref=` rule alongside `tests/test_fork_drift.py`; `pty-bridge.mjs` waits for `'close'`; `normalize-diff.mjs` uses display columns instead of UTF-16 offsets; `cached-compaction-report.mjs` fixes `fallbackObservedUsd` attribution; all 15 Medium and 7 Low findings fixed.
- **Fork custom code (`s9`–`s12`, 33 findings: 0C / 11H / 17M / 5L):**
  - `forks/pi` (`s9`, 10 findings): atomic staging swap in `fork-build.mjs`/`consumer-assemble.mjs`, preserve non-optional `peerDependencies`, catch synchronous `hook.adopter` throws in `bash.ts`, plus 5 Medium and 2 Low.
  - `forks/pi-subagents` (`s10`, 10 findings): paginate `readdir` in `quota-auto-resume.ts`, retry `agentDir` watcher in `model-names.ts`, enable keyboard nav in non-component RPC mode in `fleet-status.ts`, plus 6 Medium and 1 Low.
  - `forks/pi-background-tasks` (`s11`, 8 findings): guard `startingWatchers` in `reconcileSessionWatchers`, clear history maps in `WatcherRegistry.reset()`, plus 6 Medium.
  - `forks/pi-automode` & `forks/pi-session-search` (`s12`, 5 findings): fix `canUseDonorApproval` for semantic-only RPC hosts, clear leaked `syncTimer`/`pendingTimers` on repeated `session_start`, prevent `force: true` from bypassing `.sync.lock`, plus 2 Low.

See [static-audit-remediation-plan.md](./static-audit-remediation-plan.md) for the exact file:line citations, fixes, dependencies, fences, and verification commands for every finding.
