---
title: "Plan: remediate all 237 static-analysis audit findings"
status: accepted
stage: DECIDED
planning-actions: none
date: 2026-12-29
next: "Run slices s1–s5, s7, s9–s12 in parallel across the 5-lane AGY drain, followed by s6 and s8"
depends-on:
  - static-audit-remediation.md
summary: "Twelve file-disjoint build slices covering all 237 findings (3 Critical, 65 High, 108 Medium, 61 Low) from the full-repository static analysis audit, structured for 5-lane parallel execution."
---

# Plan: static audit remediation

Written against `a282d6d387`, 2026-12-29. Design: [`static-audit-remediation.md`](./static-audit-remediation.md).

**Precedence.** The design wins on behavior, the tree wins on fact, and this file is advice: it is the first thing to be wrong. Never twist the code to match the plan.

**Stop and report, without committing,** when a fix needs a file outside the task's fence, a file in the task is dirty with someone else's work, a named symbol is gone and cannot be matched unambiguously, or a gate fails outside the task's scope. A minor line-number shift is not a reason to stop: follow the tree and say so.

## Map

| Slice | Area | Findings (C/H/M/L) | After | Key Paths |
| :--- | :--- | :--- | :--- | :--- |
| `s1` | `pi-profiler` | **24** (2C / 8H / 8M / 6L) | none | `yolo-packs/pi-profiler/src/...` |
| `s2` | `pi-native-tui` flows & runners | **27** (1C / 11H / 10M / 5L) | none | `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/{picker_inline,picker,semantic_dialog,scoped_models,session_branch,compaction_queue,background_running,model_thinking,queued_messages,send_now,quick_session,bash_execution}*.go`, `cmd/compare-runner/main.go` |
| `s3` | `pi-native-tui` internal | **15** (0C / 4H / 6M / 5L) | none | `yolo-packs/pi-native-tui/src/internal/...` |
| `s4` | Extensions A | **23** (0C / 5H / 15M / 3L) | none | `extensions/{quota-resume,bedrock-flex,or-route,api-performance,idle-compaction,model-fallback,usage-capture,codex-cache-lifetime}.ts`, `extensions/session-recap/**`, matching `tests/extensions/` |
| `s5` | Extensions B | **28** (0C / 5H / 11M / 12L) | none | `extensions/{footer,queued-message-watch,perf-flight-recorder,response-metrics,session-lifecycle,turn-bell,working-stopwatch,runtime-inspect}.ts`, `extensions/subagent-worktree-setup.mjs`, matching `tests/extensions/` |
| `s6` | `pi-native-tui` core | **35** (0C / 5H / 18M / 12L) | `s2`, `s3` | `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/{app,transcript_search,transcript_blocks,keybindings,theme,editor,autocomplete,external_editor,main,settings,logger,cli,clipboard,footer_core,message_trailer,user_message,term_other}*.go` |
| `s7` | Hooks, `bin/`, CI & root infra | **22** (0C / 8H / 8M / 6L) | none | `hooks/{pre-push,post-merge}`, `bin/{patch-branches-publish,pi-forks}`, `.github/workflows/{fork-update,ci,native-tui-visual}.yml`, `pack.json`, `justfile`, `tests/pi-forks.test.sh`, `tests/pi-forks/**`, `tests/test_hooks.py`, `tests/test_ci_workflows.py`, `tests/tools/lockstep-parity.test.mjs`, PTY harness test files |
| `s8` | Tools & Storybook | **30** (0C / 8H / 15M / 7L) | `s7` | `tools/gate/checks/tools-tests.json`, `tools/fork-drift.py`, `tools/cached-compaction-*.mjs`, `tools/project-patch-branches.py`, `tools/patch-ref.py`, `tools/dev-pi.mjs`, `tools/sync-fork-upstream.mjs`, `tools/native-tui-*.mjs`, `tools/run-fork-units.mjs`, `tools/storybook/...`, `tests/test_fork_drift.py`, matching `tests/tools/` |
| `s9` | `forks/pi` scripts & core hooks | **10** (0C / 3H / 5M / 2L) | none | `forks/pi/scripts/{fork-build,consumer-assemble,fork-install-deps,parallel-build,consumer-prune}.mjs`, `forks/pi/packages/coding-agent/src/core/tools/bash.ts`, `forks/pi/packages/coding-agent/src/modes/rpc/rpc-mode.ts`, `forks/pi/packages/ai/src/providers/openai-codex-responses.ts` |
| `s10` | `forks/pi-subagents` | **10** (0C / 3H / 6M / 1L) | none | `forks/pi-subagents/src/{matt-pi/**,tui/fleet-status.ts}`, `forks/pi-subagents/test/matt-pi/**` |
| `s11` | `forks/pi-background-tasks` | **8** (0C / 2H / 6M / 0L) | none | `forks/pi-background-tasks/{index.ts,core.ts,matt-pi/**}` |
| `s12` | `forks/pi-automode` & `pi-session-search` | **5** (0C / 3H / 0M / 2L) | none | `forks/pi-automode/extensions/auto-mode/**`, `forks/pi-session-search/src/**` |

**Total:** 24 + 27 + 15 + 23 + 28 + 35 + 22 + 30 + 10 + 10 + 8 + 5 = **237 findings** (3 Critical, 65 High, 108 Medium, 61 Low).

## Traps

- **`just` and `pytest` are not installed in the jail shell.** Run `node`, `npm`, `python3`, `bash`, and `go` directly (all `tests/test_*.py` suites use `unittest` and run via `python3 tests/test_<name>.py`).
- **Pre-existing unrelated `pi-subagents` failure:** `forks/pi-subagents/test/subagent-prompt-runtime.test.ts` has a pre-existing Codex wire `status: 'completed'` failure unrelated to `matt-pi` or `fleet-*`. Run targeted `matt-pi` / `fleet-*` tests in `s10` and record if `subagent-prompt-runtime.test.ts` fails unchanged.
- **Never use `/tmp` for scratch or evidence.** Use `t.TempDir()`, `fs.mkdtemp`, or `$YOLO_DURABLE_DIR`.
- **Never bypass hooks (`--no-verify`)** and **never touch `.yolo`** with `rm`, `mv`, or `git`.
- **Every bug fix gets a regression test** in the same commit. Do not remove or skip existing tests.

## Tasks

Wave 1 (independent, run in parallel across 5 lanes): `s1`, `s2`, `s3`, `s4`, `s5`, `s7`, `s9`, `s10`, `s11`, `s12`.
Wave 2: `s6` (after `s2`, `s3`) and `s8` (after `s7`).

### Task s1: Fix pi-profiler critical tail-read, inclusive-time, and core bugs

- **Seat:** build
- **Waits on questions:** none
- **Fence:** `yolo-packs/pi-profiler/src/...`
- **Commit:** `fix(pi-profiler): fix tail read, inclusive stats, pid guard, and 22 audit findings`
- **Gate:** `cd yolo-packs/pi-profiler/src && go test -race ./...`
- **Criteria:**
  - **c1:** `perf.readCapped` reads the tail when file size exceeds `ReadCap`, `profile.FrameStats` computes deduplicated per-sample `InclusiveMicros`, and `cd yolo-packs/pi-profiler/src && go test -race ./...` passes with regression tests covering all 24 findings below.
- **Findings (24: 2 Critical, 8 High, 8 Medium, 6 Low):**
  - **Critical (2):**
    1. `internal/perf/perf.go:126-148, 352-390` + `internal/report/report.go:154` — `readCapped` reads oldest 16 MiB instead of tail, breaking `--on-stall` and `--ui`. Fix: when `info.Size() > limit`, seek to `info.Size() - limit`, drop partial first line, and read tail.
    2. `internal/profile/profile.go:220-241` — `FrameStats` takes `max` instead of deduplicated per-sample sum for `InclusiveMicros`. Fix: walk each sample's ancestor chain to root with a per-sample `seen[frameKey]` set, adding delta (or `1` when `!UsedDeltas`) once per unique frame key.
  - **High (8):**
    3. `internal/target/target.go:325` — `PerfLogDir` reads `PI_AGENT_DIR` instead of `PI_CODING_AGENT_DIR`. Fix: check `env["PI_CODING_AGENT_DIR"]`.
    4. `internal/target/target.go:258-277` — `resolveSession` fails when a dead process's historical perf log shares the session ID. Fix: filter `pids` to live `KindPi`/`KindNode` processes.
    5. `internal/cli/cli.go:602-607` — `cli.capture` calls `Profiler.stop` with unbounded `context.Background()`. Fix: use a 3s timeout.
    6. `internal/cli/cli.go:557-589` — `cli.capture` defer runs `process._debugEnd()` before verifying `evaluatePid == proc.PID`. Fix: gate on `pidVerified`.
    7. `internal/session/session.go:230-237, 312-317` — `session.ReadFrom` fails on string `message.content`. Fix: decode via `json.RawMessage`.
    8. `internal/report/report.go:190-191, 220`, `internal/report/sidecar.go:95, 107, 118`, `internal/report/summary.go:101` — formats sample counts as milliseconds when `UsedDeltas == false`. Fix: gate `*_ms` output on `UsedDeltas`.
    9. `internal/artifact/artifact.go:68-103` — `ResolveDir` skips `/tmp` ban on `YOLO_DURABLE_DIR`, and `UnderTmp` misses symlinks to non-existent children. Fix: check `UnderTmp(durable)` and walk up to nearest existing ancestor.
    10. `internal/cdp/conn.go:173-199` — `readLoop` allows unbounded fragmented WebSocket messages and drops `readFrame` error details. Fix: enforce cumulative `MaxMessageBytes` and pass `err` to `c.fail`.
  - **Medium (8):**
    11. `internal/artifact/artifact.go:154-156, 203-205` — `WriteLines`/`WriteJSONL` record bogus `Total` byte counts on truncation.
    12. `internal/cdp/conn.go:116-125` — `Conn.Call` leaks `c.pending[id]` when `json.Marshal` fails.
    13. `internal/cli/cli.go:242-271, 336, 356, 425` — `ParseArgs` silently accepts mutually exclusive capture modes.
    14. `internal/target/listen.go:108-119`, `internal/cli/cli.go:493-497` — probes only `127.0.0.1` even for `::1`-only listeners.
    15. `internal/perf/perf.go:135-146`, `internal/target/session.go:75-95` — both `readCapped` helpers silently swallow non-EOF `file.Read` errors.
    16. `internal/perf/perf.go:341, 352-390` — `WaitForStall` re-reads and JSON-parses the entire perf log every 25ms (40 Hz).
    17. `internal/session/session.go:278-293, 370-396` — swallows non-EOF read errors and produces ~292-year durations on missing timestamps.
    18. `internal/uistat/sample.go:303, 312-328` — `readCgroup` hardcodes `/proc/self/cgroup` and `/sys/fs/cgroup/cpu.stat`.
  - **Low (6):**
    19. `internal/cdp/conn.go:46-49` — bare IPv6 default `:80`.
    20. `internal/cdp/discovery.go:71-89` — unclosed `http.Transport`.
    21. `internal/cli/offline_report.go:224-246` — `--latest --pid` skips top-level profiles.
    22. `internal/feedback/report.go:222-279` — arbitrary node-ID tie break.
    23. `internal/profile/profile.go:53-59` — omits `:1` for line-1 frames.
    24. `internal/uistat/sample.go:219-250` — unused `interval` param.

### Task s2: Fix pi-native-tui inline /tree scroll critical and picker/dialog flows

- **Seat:** build
- **Waits on questions:** none
- **Fence:** `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/{picker_inline,picker,semantic_dialog,scoped_models,session_branch,compaction_queue,background_running,model_thinking,queued_messages,send_now,quick_session,bash_execution}*.go`, `yolo-packs/pi-native-tui/src/cmd/compare-runner/main.go`
- **Commit:** `fix(native-tui): fix inline /tree scroll, semantic dialogs, pickers, and flow bugs`
- **Gate:** `cd yolo-packs/pi-native-tui/src && go test -race ./cmd/pi-native-tui/... ./cmd/compare-runner/...`
- **Criteria:**
  - **c1:** Inline `/tree` horizontal scroll keeps deep linear sessions readable, semantic dialog typing/selection/validation work, and `go test -race ./cmd/pi-native-tui/... ./cmd/compare-runner/...` passes with regression tests covering all 27 findings below.
- **Findings (27: 1 Critical, 11 High, 10 Medium, 5 Low):**
  - **Critical (1):**
    1. `picker_inline.go:760, 800-803` (with `picker.go:623-641`, `session_branch.go:342`) — inline `/tree` computes `pan` using modal indentation, slicing flat inline rows into blank lines on deep linear sessions. Fix: compute `pan` directly from inline rendered `body` strings and inline anchor columns.
  - **High (11):**
    2. `semantic_dialog.go:327` — rejects uppercase letters, shifted symbols, and CapsLock input because it checks `Mod == 0`. Fix: check `Key.Text != ""` (or mask `ModShift|ModCapsLock`).
    3. `semantic_dialog.go:160-177, 263-268` — single-letter semantic overlay shortcuts intercept keystrokes while typing in focused inputs/filters. Fix: route editing keys to focused inputs before unmodified shortcuts.
    4. `semantic_dialog.go:244-268` — semantic picker Enter submits stale filtered-out `SelectedID` (or `""` on 0 matches). Fix: reconcile `SelectedID` after filter edits and ignore Enter when `len(ids) == 0`.
    5. `semantic_dialog.go:99-101, 236-243` — `stayOpen` and non-dialog semantic forms pass `payload = nil` and skip required-field validation on submit. Fix: validate `missingRequiredLocked` and pass `formValuesLocked(entry, fields)`.
    6. `picker.go:1359-1363` — selecting `"automatic"` in `/theme` persists invalid `"theme": "/"`. Fix: implement light/dark pair chooser or map to valid default pair.
    7. `picker.go:189-193` — toggling a model in filtered `/scoped-models` resets cursor to 0. Fix: remove `if q != "" { p.cursor = 0 }` from `applyFilter()`.
    8. `picker.go:256-265, 388, 416-421` — mouse wheel during `/resume` inline rename moves `p.cursor`. Fix: store `renamePath` and ignore wheel events during rename/delete/label edits.
    9. `compaction_queue.go:105-108, 129-147, 162-184` — background goroutines mutate transcript/queue without sending `refreshMsg{}`. Fix: call `prog.Send(refreshMsg{})` after mutating under lock.
    10. `picker.go:951-1255` — `/settings` hardcodes stale `desc` values for `model-thinking`, `theme`, `cache-warming-mode`, leaves 26/36 entries unwired (`setting: ""`), and omits `autoRetry`. Fix: populate live values and wire/prune entries.
    11. `picker_inline.go:68-69, 235-238, 247, 311-317, 407-409, 420-423, 694-702` — advertised inline picker keybindings/search syntax unimplemented or contradicted; `/resume` and `/tree` ignore `p.kb`. Fix: implement handlers or trim hint text.
    12. `scoped_models.go:57-82` — ignores Pi Core `enabledModels` globs, bare IDs, `:thinkingLevel` suffixes, and cycling order. Fix: resolve patterns in `enabled` order or delegate to RPC `cycle_model`.
  - **Medium (10):**
    13. `semantic_dialog.go:149-156` — reads `entry.SelectedID` after unlocking `a.mu` on `esc`.
    14. `semantic_dialog.go:278-302` — newly opened semantic `form`/`input` overlays ignore typing until `Tab`.
    15. `compaction_queue.go:72-73, 79-115, 134-140` — `flushCompactionQueue` races session change, appends when `client == nil`, and can leak child context.
    16. `background_running.go:17-38` — misses UI redraw and swallows RPC errors silently.
    17. `model_thinking.go:204-224` — `handleModelCycled` does not refresh footer stats after model change.
    18. `queued_messages.go:8-17` — `takeQueuedLocked` drops attached images from `compactionQueue` on `Ctrl+Enter`.
    19. `send_now.go:19-29` — `endSendNow` clears chrome strip without calling `syncViewportHeightLocked()`.
    20. `quick_session.go:79-89` — bare `/name` sets `notifyText` without syncing viewport height.
    21. `session_branch.go:201-243`, `picker_inline.go:761` — nil-pointer dereference in `flattenSessionTree` when `st == nil`.
    22. `cmd/compare-runner/main.go:32-44, 83-95` — drops `spinner` field from `RowInput`.
  - **Low (5):**
    23. `bash_execution.go:88-107` — wedged `bashActive` if `sendCh` full.
    24. `session_branch.go:216` — modal `/tree` `last` flag computed on unfiltered nodes.
    25. `cmd/compare-runner/main.go:71, 168-173` — empty fixtures encode as `null` instead of `[]`.
    26. `quick_session.go:166-171, 521-708` — dead `infoPanel` overlay (coordinate with `s6` if still referenced; delete only if strictly unused in `s2` files).
    27. `picker_inline.go:234, 319, 978, 1269, 1290` + `picker.go:1337` — dead helpers + static `"Model catalogs refreshed."`.

### Task s3: Fix pi-native-tui internal viewport, markdown, rpc, semantic, and grid bugs

- **Seat:** build
- **Waits on questions:** none
- **Fence:** `yolo-packs/pi-native-tui/src/internal/...`
- **Commit:** `fix(native-tui): fix viewport anchor, markdown wrap SGR, rpc races, and internal bugs`
- **Gate:** `cd yolo-packs/pi-native-tui/src && go test -race ./internal/...`
- **Criteria:**
  - **c1:** All 15 findings in `internal/{viewport,markdown,rpc,semantic,grid}` are fixed with regression tests and `go test -race ./internal/...` passes.
- **Findings (15: 0 Critical, 4 High, 6 Medium, 5 Low):**
  - **High (4):**
    1. `internal/viewport/viewport.go:100-114` — `MutationUpdateTail` shifts `ScrollTop` downward while scrolled up inside a streaming tail block. Fix: stop adding `delta` to `ScrollTop` on `MutationUpdateTail`.
    2. `internal/markdown/render.go:542-550` — `wrapStyled` strips active ANSI SGR styling on wrapped continuation lines. Fix: close/re-emit active SGR state across `'\n'`.
    3. `internal/rpc/client.go:110-127, 344-368` — `Close` calls `cmd.Wait()` concurrently with untracked stderr scanner goroutine. Fix: wait for stderr goroutine before `cmd.Wait()`.
    4. `internal/rpc/helpers.go:468-509` — `parseSessionFileSummary` unconditionally strips first line of `tail` even when `tailStart == int64(len(prefix))`. Fix: only strip when `tailStart > int64(len(prefix))`.
  - **Medium (6):**
    5. `internal/markdown/palette.go:250-266` — `padSurfaceLine` does not restore surface background after short reset `\x1b[m`.
    6. `internal/markdown/render.go:456-464, 477-480` — drops spaces in multi-line `CodeSpan` and breaks underline/emphasis inside multi-child `Link`.
    7. `internal/markdown/activity_row.go:142-154` — diverges from Pi Core for `"running"` status tone and ended spinner.
    8. `internal/rpc/client.go:78-83, 355-359` — `NewClient` double-closes shared `io.ReadWriteCloser`.
    9. `internal/semantic/render.go:57-61, 127-128, 541-562` — `renderDiff` ignores `DiffAddFg`/`DiffDelFg`.
    10. `internal/semantic/render.go:296-315` — `actionRow` records inverted `HitTarget` spans (`XStart > XEnd`) for off-screen actions.
  - **Low (5):**
    11. `internal/grid/buffer.go:173-180` — wide glyph clipped at `x=-1`.
    12. `internal/markdown/codeblock.go:303-336` — Go method receiver / anon JS param colored as function name.
    13. `internal/markdown/render.go:208-216` — blockquote italic/muted clobbered after inline reset.
    14. `internal/rpc/types.go:456-479` — `UnmarshalJSON` doesn't reset `Text`/`Blocks`.
    15. `internal/semantic/render.go:756-761, 837-848` — unset priority defaults to 1 instead of 5.

### Task s4: Fix Extensions A (quota-resume, bedrock-flex, or-route, api-performance, idle-compaction, model-fallback, usage-capture, session-recap, codex-cache-lifetime)

- **Seat:** build
- **Waits on questions:** none
- **Fence:** `extensions/{quota-resume,bedrock-flex,or-route,api-performance,idle-compaction,model-fallback,usage-capture,codex-cache-lifetime}.ts`, `extensions/session-recap/**`, matching files under `tests/extensions/`
- **Commit:** `fix(extensions): fix quota-resume, bedrock-flex, or-route, and 18 audit findings`
- **Gate:** `npm run test:extensions`
- **Criteria:**
  - **c1:** All 23 findings in Extensions A are fixed with regression tests and `npm run test:extensions` passes.
- **Findings (23: 0 Critical, 5 High, 15 Medium, 3 Low):**
  - **High (5):**
    1. `extensions/quota-resume.ts:953-963, 1028-1046` — `NETWORK_MAX_ATTEMPTS` (6) never stops retrying because `message_end` calls `clear()`, then `agent_end` re-arms at attempt 0. Fix: deduplicate processed failure message objects (`WeakSet`).
    2. `extensions/quota-resume.ts:203, 269-280, 317-330, 364-385` — `findIsoInstant` treats any ISO timestamp in error text as `resetAtMs`; `OVERLOAD_WORDS` unused. Fix: tie ISO extraction to reset/retry wording and gate against `OVERLOAD_WORDS`.
    3. `extensions/bedrock-flex.ts:16-18, 37-40, 60-71, 82` — registers against unread `Symbol.for("pi.optional-child-extensions.v1")` instead of `Symbol.for("pi-subagents.required-child-extensions.v1")`. Fix: register against `pi-subagents`'s required-child-extensions contract.
    4. `extensions/or-route.ts:1859-1896` — `session_start` calls `pumpAndSchedule()` synchronously before detached `seedFromSession()`. Fix: chain `.then(() => pumpAndSchedule())`.
    5. `extensions/or-route.ts:1471-1495, 1870-1881` — `parseSessionLog` treats `stopReason === "error"` turns as served turns, and `seedFromSession` re-appends records without `responseId`. Fix: skip error turns and deduplicate by `turnId`.
  - **Medium (15):**
    6. `extensions/quota-resume.ts:850-878` — `publish()` awaits disk I/O with stale `block` snapshot, repainting cleared UI.
    7. `extensions/quota-resume.ts:1033` — `message_end` ignores `stopReason === "length"`.
    8. `extensions/quota-resume.ts:843, 1052-1058` — `session_shutdown` leaves `block` and global `QUOTA_RESUME_ARMED_KEY` armed.
    9. `extensions/or-route.ts:727-760` — `parseCacheLine` drops `waitMs`.
    10. `extensions/or-route.ts:1042, 1046, 1994-1996` — `/route` merge order clobbers cached `tag` and `attempt`.
    11. `extensions/or-route.ts:1513-1546` — `readSessionTurns` ignores short `handle.read` and omits `ino`/`mtimeMs` validation.
    12. `extensions/api-performance.ts:428, 436-447` — dead `PerformanceCorrelationState` subscribed to nonexistent `auto_retry_start`/`auto_compaction_start`.
    13. `extensions/api-performance.ts:282-289, 375-404` — retention cleanup `ENOENT` races inside `appendAsync` corrupt `writeFailures`.
    14. `extensions/idle-compaction.ts:274-278` — subscribes to nonexistent `session_switch` and misses `session_tree`/`model_select`.
    15. `extensions/idle-compaction.ts:291-300` — `observedLongCacheWrite` latches `true` permanently.
    16. `extensions/model-fallback.ts:46-52` — loads project `.pi/settings.json` `modelFallbacks` without `ctx.isProjectTrusted()`.
    17. `extensions/usage-capture.ts:193-195, 216-221` — case-sensitive `headerAllowlist` drops mixed-case header names.
    18. `extensions/session-recap/accounting.ts:118-121` — `longWriteValid` rejects partial usage records missing `cacheWrite` even when `cacheWrite1h === 0`.
    19. `extensions/session-recap/index.ts:396-416` — focus-sequence parser wipes entire `buf` on mismatch.
    20. `extensions/session-recap/index.ts:384-392, 422-425, 444, 454` — `detachFocusReporting()` writes `\x1b[?1004l` when focus reporting was never enabled.
  - **Low (3):**
    21. `extensions/idle-compaction.ts:237-239` — empty `PI_CODING_AGENT_DIR` resolves to `./settings.json`.
    22. `extensions/session-recap/index.ts:512` — `/recap cost` prints `undefined.recap-usage.jsonl` in `--no-session`.
    23. `extensions/codex-cache-lifetime.ts:73` — `trace()` ignores `PI_CODING_AGENT_DIR`.

### Task s5: Fix Extensions B (footer, queued-message-watch, subagent-worktree-setup, perf-flight-recorder, response-metrics, session-lifecycle, turn-bell, working-stopwatch, runtime-inspect)

- **Seat:** build
- **Waits on questions:** none
- **Fence:** `extensions/{footer,queued-message-watch,perf-flight-recorder,response-metrics,session-lifecycle,turn-bell,working-stopwatch,runtime-inspect}.ts`, `extensions/subagent-worktree-setup.mjs`, matching files under `tests/extensions/`
- **Commit:** `fix(extensions): fix footer porcelain/poll races, queued-message-watch, and 23 audit findings`
- **Gate:** `npm run test:extensions`
- **Criteria:**
  - **c1:** All 28 findings in Extensions B (5H, 10 distinct Medium bullets + 1 cross-classified `footer.ts` note, 12L) are fixed with regression tests and `npm run test:extensions` passes.
- **Findings (28: 0 Critical, 5 High, 11 Medium, 12 Low):**
  - **High (5):**
    1. `extensions/footer.ts:474, 514-521` — `parseGitPorcelainV2` drops unmerged conflict entries (`u <XY>`) and unstaged typechanges (`T`). Fix: match `^(?:\d+|u) (..) ` and add `"T"` to `UNSTAGED_WORKTREE_STATES`.
    2. `extensions/footer.ts:1096-1117` — subscribes to nonexistent `"session_switch"`, misses `"thinking_level_select"` and `"session_info_changed"`. Fix: move cwd re-poll to `"session_start"` and subscribe to the two missing events.
    3. `extensions/footer.ts:774-863, 1084-1094` — unversioned async git polls corrupt `gitSnapshot`/`linkedWorktreeCache` across cwd/session changes and drop cold polls when `gitInFlight`. Fix: add monotonic `gitPollGen` counter and set `gitPending`.
    4. `extensions/queued-message-watch.ts:449-453, 491-501` — `compacting` and `inFlightTools` never cleared on `agent_settled`/`agent_end`. Fix: clear both (and `latestPhase`) in `agent_settled`.
    5. `extensions/subagent-worktree-setup.mjs:45-58, 60-85` — missing path-containment and normalization checks on `workspaceManifests`. Fix: validate/normalize entries against `repoRoot` and validate `input`.
  - **Medium (11 — 10 distinct bullets + 1 `footer.ts` cross-classification verified alongside #1–#3):**
    6. `extensions/perf-flight-recorder.ts:461-476, 1093-1104, 1180-1198` — `/profile` has no concurrency guard, shutdown check, or timer abort/unref.
    7. `extensions/perf-flight-recorder.ts:779-789, 907-1010` — tick-120 summaries dropped on stall ticks and `writeErrors` omits primary log failures.
    8. `extensions/queued-message-watch.ts:417-436` — `session_start` discards `wait` without calling `clearLine()`.
    9. `extensions/queued-message-watch.ts:315-318, 335-350` — `latestPhase` retains terminal phases.
    10. `extensions/response-metrics.ts:258-266, 402-484` — missing `message_start` listener (`markResponse()` never called on stream open).
    11. `extensions/response-metrics.ts:234-243, 261, 296-300, 320-321, 384-390` — monotonic clock-domain mismatch between `sample()` and fallback timestamps.
    12. `extensions/response-metrics.ts:402-484` — tracker stays stuck in `"waiting"`/`"streaming"` on abort without `message_end`.
    13. `extensions/session-lifecycle.ts:40-54, 104, 118-132` — non-recursive `newestMtimeMs`, `0` return on `stat` failure, shallow `subagent-artifacts` mtime check.
    14. `extensions/turn-bell.ts:164-179` — `ownerStarted` stays `false` when owner queues input during custom-wake run or custom wake aborts before `agent_settled`.
    15. `extensions/working-stopwatch.ts:108-109` — `reset()` on `session_start` does not clear `"aboveEditor"` semantic surface before dropping `ui`.
    16. `extensions/footer.ts` (cross-classified medium note in audit): verify no duplicate error/cleanup regressions after #1–#3.
  - **Low (12):**
    17. `extensions/footer.ts:1062-1082` — `cleanup()` retains `activeCtx`/`accountCache`.
    18. `extensions/perf-flight-recorder.ts:656-688` — `StreamGapTracker` misattributes non-text deltas as `inter_delta`.
    19. `extensions/perf-flight-recorder.ts:382, 389` — `formatStallSummary` hardcodes `>=150ms`.
    20. `extensions/queued-message-watch.ts:285, 432` — un-unref'd 1s interval.
    21. `extensions/queued-message-watch.ts:169-172` — unused `queuedNode`.
    22. `extensions/response-metrics.ts:147-153` — `preStreamPhaseLabel` inverts `"connecting"`.
    23. `extensions/runtime-inspect.ts:227-229, 319` — unused `formatDirty` / broken local `dirty` shadow.
    24. `extensions/session-lifecycle.ts:87-95, 183-187` — `.retention-last-run` stamp written after scan.
    25. `extensions/session-lifecycle.ts:245` — bypasses `getAgentDir()` tilde expansion.
    26. `extensions/turn-bell.ts:97-111` — raw `\x07` stdout fallback in `"rpc"` mode.
    27. `extensions/working-stopwatch.ts:90, 112` — un-unref'd 1s interval.
    28. `extensions/working-stopwatch.ts:96, 121-128` — blank line at `width<=0`; `appendEntry` throw leaves widget stuck on `"Working"`.

### Task s6: Fix pi-native-tui core app, search, keybindings, editor, and runtime bugs

- **After:** item-static-audit-remediation-s2, item-static-audit-remediation-s3
- **Seat:** build
- **Waits on questions:** none
- **Fence:** `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/{app,transcript_search,transcript_blocks,keybindings,theme,editor,autocomplete,external_editor,main,settings,logger,cli,clipboard,footer_core,message_trailer,user_message,term_other}*.go`
- **Commit:** `fix(native-tui): fix search Ctrl+G, reload race, paste routing, and 32 core bugs`
- **Gate:** `cd yolo-packs/pi-native-tui/src && go test -race ./...`
- **Criteria:**
  - **c1:** All 35 core findings are fixed with regression tests and `cd yolo-packs/pi-native-tui/src && go test -race ./...` passes.
- **Findings (35: 0 Critical, 5 High, 18 Medium, 12 Low):**
  - **High (5):**
    1. `transcript_search.go:215-248`, `keybindings.go:43-45, 116-118` — search nav/close keybindings unwired; default `Ctrl+G` launches `$EDITOR`. Fix: match `kbAltSearchClose`/`kbAltSearchNext`/`kbAltSearchPrevious`.
    2. `transcript_blocks.go:63-88` — `removeTextBlockLocked` splices `tb` out before `rerenderTranscriptLocked(false)`, leaving non-tail blocks orphaned. Fix: splice lines directly and shift subsequent block anchors.
    3. `app.go:2230-2246` — `/reload` never re-reads `settings.json`, never refreshes `remoteCommands`, ignores RPC errors, and races hydration. Fix: re-read settings and run `reload` → `GetState` → `GetTranscriptMessages` → `GetCommands` sequentially.
    4. `app.go:6240-6275` — `removeLiveCompactionLocked` splices `a.toolCards` without updating `a.activeThinkingIdx`/`a.currentMsgCardIdxs`. Fix: decrement/filter indices after splice.
    5. `app.go:1076-1114` — `Update(tea.PasteMsg)` leaks pastes into background editor during search/semantic overlays/`infoPanel`, and drops pastes in extension `"input"` dialogs. Fix: route pastes properly and block behind overlays.
  - **Medium (18):**
    6. `theme.go:160-191`, `app.go:3535-3606` — selection extraction and double/triple-click use rune indices instead of display columns.
    7. `app.go:3972-3996, 6784-6845, 7068-7077, 7650-7667, 8058-8118` — `a.search.matches` never refreshed/cleared on resize, re-render, group toggle, header change, or session reset.
    8. `app.go:2026-2090, 5193-5207` — `Ctrl+Enter` and `set_editor_text` fail to clear/update `a.autocomplete`.
    9. `app.go:5055-5071` — `commitUIFlush` permanently freezes UI surfaces if `UIResync()` fails or is dropped.
    10. `app.go:1028-1034` — `rpcDisconnectedMsg` leaves spinners, flags, and 4 Hz `activityTickMsg` running.
    11. `editor.go:128-145` — `HistoryUp` traps cursor on recalled multi-line history entries.
    12. `autocomplete.go:196-240, 308-323` — `@` file autocomplete blocks `a.mu` with synchronous `WalkDir`, truncates at 600 files, and renders every path twice.
    13. `keybindings.go:84-87, 112-115` — eight accepted `keybindings.json` actions never dispatched.
    14. `app.go:6323-6335, 6447-6515` — `Ctrl+B to background` hint invisible outside `restingSummary`; `backgroundHintLinesLocked` is dead code.
    15. `app.go:6784-6845` — `updateActivityGroupLocked` does not shift/clear selection on non-tail group updates.
    16. `app.go:1274, 1355-1380, 1438` — `View()` keeps editor focused during `search`/`infoPanel` and disagrees with `handleKeyPress` on `infoPanel` Z-order.
    17. `app.go:708-747` — startup `UIAttach` ignores `runCtx` and legacy fallback never requests redraw.
    18. `app.go:2513-2517` — `loadPickerScopedCmd` calls `callCtxLocked()` and reads `workspaceDir` without holding `a.mu`.
    19. `app.go:1893-1919` — autocomplete Up navigation coupled to `kbModelCycleForward`.
    20. `external_editor.go:142-158` — `finishExternalEditLocked` never syncs updated text via `SendEditorState`.
    21. `main.go:34-40` — passthrough mode does not ignore `SIGINT`.
    22. `settings.go:221-225` — fixed `.tmp` filename and hardcoded `0o644` mode in `updateSettingsFile`.
    23. `logger.go:64-76` — `rotateLocked` opens new log file without `os.O_APPEND`.
  - **Low (12):**
    24. `app.go:854, 895-909` + `theme.go:271-334` — dead launch banner animation still runs 14 redraw ticks.
    25. `app.go:1465-1479, 1639-1655, 1800-1804` — missing `syncViewportHeightLocked`.
    26. `app.go:7659-7663, 7723` — stale `isStreaming = true` on `m.reset` when `prevSessionID == ""`.
    27. `app.go:6914-6927` — double blank line in `appendCustomMessageLocked`.
    28. `cli.go:28-36, 98-106` — `--export=`/`--list-models=` miss passthrough; duplicated `--mode rpc`.
    29. `clipboard.go:81-91, 116-121` + `app.go:2089, 2434-2441` — clipboard timeout masked; image-only prompt blocked; lost images on RPC error.
    30. `external_editor.go:130, 154` — CRLF leaves trailing newline.
    31. `footer_core.go:40` — `context.Background()` instead of `callCtxLocked()`.
    32. `message_trailer.go:118-121` — string `retry_after_seconds` allows `Inf`.
    33. `user_message.go:40-49` — bare `\r` stripped instead of `\n`.
    34. `term_other.go:11-13` — hardcodes `80x24`.
    35. Remove dead helpers (`enableRawMode`, `failedExternalEdit`, `renderAutocompletePopup`, `formatSessionLifecycleEntry`, `hoverableLocked`).

### Task s7: Fix hooks, bin/pi-forks, patch-branches-publish, CI workflows, and root infra

- **Seat:** build
- **Waits on questions:** none
- **Fence:** `hooks/{pre-push,post-merge}`, `bin/{patch-branches-publish,pi-forks}`, `.github/workflows/{fork-update,ci,native-tui-visual}.yml`, `pack.json`, `justfile`, `tests/pi-forks.test.sh`, `tests/pi-forks/**`, `tests/test_hooks.py`, `tests/test_ci_workflows.py`, `tests/tools/lockstep-parity.test.mjs`, and PTY test harness import-time `go build` fixes under `tests/`
- **Commit:** `fix(infra): harden pre-push guard, fix pi-forks and fork-update workflow bugs`
- **Gate:** `python3 tests/test_hooks.py && python3 tests/test_ci_workflows.py && bash tests/pi-forks.test.sh && node --test tests/tools/lockstep-parity.test.mjs`
- **Criteria:**
  - **c1:** All 22 infra/hooks/CI findings are fixed with regression tests, and `python3 tests/test_hooks.py && python3 tests/test_ci_workflows.py && bash tests/pi-forks.test.sh && node --test tests/tools/lockstep-parity.test.mjs` passes.
- **Findings (22: 0 Critical, 8 High, 8 Medium, 6 Low):**
  - **High (8):**
    1. `hooks/pre-push:164-170`, `bin/patch-branches-publish:468-470` — pushing non-`patch/*` local ref (or `HEAD`) to `refs/heads/patch/*` bypasses guard because `pre-push` passes `local_ref` instead of `remote_ref`.
    2. `hooks/pre-push:137-138`, `bin/patch-branches-publish:410-427, 525-535` — `PI_FORKS_PUSH_GUARD_ACTIVE=1` short-circuits `hooks/pre-push`.
    3. `.github/workflows/fork-update.yml:29-95` — silently exits green if `tools/fork-drift.py` crashes or emits invalid JSON (`steps.update.outputs.rc` never checked).
    4. `bin/pi-forks:1580-1582, 1667-1689` — `followed_target()` still branches solely on the retired `follow` key instead of the YOLO-JAIL-173 `source` ref rule (commit `bf1a2bf59d`): when `follow` is omitted, a `source` without `?ref=` follows the latest semver release tag (`release`), an explicit `?ref=<branch>` follows that branch's `HEAD` (`head`), and `?ref=<tag|sha>` stays pinned (`pin`); preserve explicit `follow` handling only where still tested or invalid-rule-checked. Update release-following fixtures in `tests/pi-forks/cases/*.sh` that currently pass `?ref=main` without `follow` so they omit `?ref=`. (`tools/fork-drift.py` and `tests/test_fork_drift.py` are owned by `s8`.)
    5. `bin/pi-forks:4260-4271` — `cmd_diff()` calls `read_series` instead of `load_series`, failing for converted `patch/<name>` forks.
    6. `bin/pi-forks:3646-3661` — `patch-branch fetch` exits `0` even when every `git fetch` fails.
    7. `bin/pi-forks:3752-3754` — `cmd_rebase()` omits `strict=1` to `ensure_upstream_remote`.
    8. `tests/tools/lockstep-parity.test.mjs:33-46, 693-702` — 40-column truncation in `makeFrame()` makes the 120-col alignment test tautological.
  - **Medium (8):**
    9. `hooks/pre-push:151-156, 164-174` — remediation command printed for `.github/workflows/*` updates is rejected by `hooks/pre-push` itself.
    10. `bin/patch-branches-publish:184-199, 500-505` — `remote_oids()` silently returns `{}` on `ls-remote` error.
    11. `bin/patch-branches-publish:129-156` — `locators()` misses root `pack.json` and skips URL `patch_branch` locators.
    12. `bin/pi-forks:1395-1413` — `check_candidate()` inspects absent build dir for `package.json`.
    13. `bin/pi-forks:380-386, 1239-1255` — `run_in_candidate()` leaks temporary writable copies in `/tmp` on signals/copy failure (use `$YOLO_DURABLE_DIR` or `trap` cleanup).
    14. `bin/pi-forks:2155-2181, 2266-2295` — TOCTOU race in lane lease acquisition (`cmd_setup`).
    15. `hooks/post-merge:33-35, 69-91` — ignores linked worktrees and overwrites `refs/heads/patch/*` checked out in another worktree.
    16. `bin/pi-forks:4275-4277, 4340` — shell-interpolated file paths inside single-quoted JS strings.
  - **Low (6):**
    17. `pack.json:3` — says "six" vs 5 forks.
    18. `justfile:30-36` — runs `storybook-dev-server.test.mjs` twice; `just done` runs only `test:tools`.
    19. `.github/workflows/ci.yml:8` — dead `'patch/**'` trigger.
    20. 4 PTY test harnesses — avoid sync `go build` on import (build lazily inside test/run).
    21. `.github/workflows/native-tui-visual.yml:88` — 29 vs 31 scenarios label.
    22. `tests/pi-forks.test.sh:249-256` — unquoted `$timings`.

### Task s8: Fix tools, gate checks, fork-drift, cached-compaction, and storybook harnesses

- **After:** item-static-audit-remediation-s7
- **Seat:** build
- **Waits on questions:** none
- **Fence:** `tools/gate/checks/tools-tests.json`, `tools/fork-drift.py`, `tools/cached-compaction-*.mjs`, `tools/project-patch-branches.py`, `tools/patch-ref.py`, `tools/dev-pi.mjs`, `tools/sync-fork-upstream.mjs`, `tools/native-tui-*.mjs`, `tools/run-fork-units.mjs`, `tools/storybook/...`, `tests/test_fork_drift.py`, matching files under `tests/tools/` (excluding `tests/tools/lockstep-parity.test.mjs`, owned by `s7`)
- **Commit:** `fix(tools): fix storybook harnesses, fork-drift, gate reads, and 22 audit findings`
- **Gate:** `npm run test:tools && python3 tests/test_fork_drift.py`
- **Criteria:**
  - **c1:** All 30 tools/storybook findings are fixed with regression tests, and `npm run test:tools && python3 tests/test_fork_drift.py` passes.
- **Findings (30: 0 Critical, 8 High, 15 Medium, 7 Low):**
  - **High (8):**
    1. `tools/gate/checks/tools-tests.json:8-15` — missing `reads` entries (`tools/storybook/`, `tools/cached-compaction-*.mjs`, `tools/dev-pi.mjs`, `tools/native-tui-*.mjs`, `tools/sync-fork-upstream.mjs`).
    2. `tools/storybook/dev-server.mjs:69, 147-156, 224-236` — `--full` watches `tools/storybook` recursively while writing `pty-frames.json` (infinite rebuild loop).
    3. `tools/storybook/pi-pty-runner.mjs:113-114` — `03-model-picker-search` captures unfiltered `/model` picker and discards `"cop son"` search state.
    4. `tools/fork-drift.py:317-331` — `update --apply` writes unpushed local scratch-repo commit SHA into `yolo-packs/fork-pins/<name>`.
    5. `tools/fork-drift.py:124, 179, 229-240, 265-272, 358, 367` & `tests/test_fork_drift.py:72-86, 153-164` — empty fork delta causes `git apply` exit 128; clean `--3way` merge still reported as conflict; patch apply fails when `TMPDIR` is under `.tillr/`; and `resolve_target()`/`tests/test_fork_drift.py` still branch on the retired `follow` key instead of the YOLO-JAIL-173 `source` ref rule (omitted `?ref=` follows release tags; `?ref=<branch>` follows branch `HEAD`).
    6. `tools/storybook/pty-bridge.mjs:89-96` — listens to `'exit'` instead of `'close'`, racing unread `stdout`.
    7. `tools/storybook/lockstep/normalize-diff.mjs:62-131` — UTF-16 string-offset indexing into `cells[]` corrupts masks or throws `TypeError` on wide glyphs/combining marks.
    8. `tools/cached-compaction-report.mjs:513-525` — `outcome` records misattribute cached attempt transport costs to `fallbackObservedUsd`.
  - **Medium (15):**
    9. `tools/cached-compaction-backtest.mjs:337-357, 429-435, 489-495` — post-assistant `thinking_level_change`/`model_change` masked in `lastRequest`.
    10. `tools/cached-compaction-probe.mjs:906-914, 962-975` — live probe errors swallow `error.message`.
    11. `tools/cached-compaction-report.mjs:480-485` — `suspensionEvents` overcounts and `suspended` depends on file order.
    12. `tools/project-patch-branches.py:122, 187-194` — `--push` uses local branch tip as `--force-with-lease` expectation when remote-tracking ref is absent.
    13. `tools/patch-ref.py:42-64` — resolved `refs/heads/patch/<name>` OID ignored in favor of `yolo-packs/fork-pins/<name>`.
    14. `tools/dev-pi.mjs:215-242` — `--dry-run --local-core` mutates files on disk.
    15. `tools/storybook/frame-to-svg.mjs:67-75, 153-209` — `cell.inverse` ignored; `w === 0` continuation cells with `underline` draw at wrong column.
    16. `tools/storybook/vt-screen.mjs:95-100, 139-179, 250-275, 325-329, 345-380` — 6 VT100/xterm parsing defects (combining marks after wide glyphs, multi-param DEC private modes, 3-byte ESC charset seqs, CSI final-byte range, REP after wide glyph, erase mid-wide-glyph).
    17. `tools/storybook/dev-server.mjs:171-174, 189-197, 214-219, 250-252` — unguarded `res.write` on SSE clients; `HEAD /events` leaks client entry.
    18. `tools/storybook/lockstep-parity.mjs:58-82, 251-278` — `createCaptureBarrier` hangs surviving side 20s on failure and leaves stale state.
    19. `tools/storybook/pty-bridge.mjs:14-49` — partial `os.write` and unguarded `OSError` (EIO) in `PY_BRIDGE`.
    20. `tools/storybook/lockstep/diff.mjs:49-58, 103-116` — `palette-only` rule masks attribute differences on the same cell.
    21. `tools/sync-fork-upstream.mjs:311-319, 405-408` — merges from remote `origin/patch/<name>` and wipes local `forks/<name>` without checking unprojected local changes.
    22. `tools/native-tui-mutation-check.mjs:354-368` — signal-killed `go test` counted as `KILLED` mutant.
    23. `tools/storybook/menu-parity.mjs:255-263, 321-342` & `tools/storybook/lifecycle-parity.mjs:153-157, 434-438` — missing PTY timeouts, unstripped ANSI matching, optional compaction assertion.
  - **Low (7):**
    24. `tools/native-tui-compare.mjs:14, 18, 22, 147-166` — dead `runGoFormatters`.
    25. `tools/run-fork-units.mjs:30-35, 162-330` — missing `pi-session-search` suite + drifted help.
    26. `tools/storybook/full-session-parity.mjs:126-168, 272-277` — `tokenFg` offset bug + `PY_DRIVER` missing `try/finally`.
    27. `tools/storybook/build.mjs:147-173` — paired semantic stories omit `"ours"` card.
    28. `tools/storybook/lockstep/sse-server.mjs:250-266, 296-318` — missing `res.on("error")` + un-unref'd timers.
    29. `tools/storybook/lockstep/scenarios.mjs:150, 168, 176, 184, 192, 218` + `fixtures.mjs:9` — dead `resume: true` + unused `compactionSummary`.
    30. `tools/native-tui-qa.mjs:51, 83, 438-484, 527-543` — `compactFrame` trims `inverse` spaces + `PY_DRIVER` cleanup.

### Task s9: Fix forks/pi build scripts, bash yieldForegroundBash, rpc-mode, and codex idle timeout

- **Seat:** build
- **Waits on questions:** none
- **Fence:** `forks/pi/scripts/{fork-build,consumer-assemble,fork-install-deps,parallel-build,consumer-prune}.mjs`, `forks/pi/packages/coding-agent/src/core/tools/bash.ts`, `forks/pi/packages/coding-agent/src/modes/rpc/rpc-mode.ts`, `forks/pi/packages/ai/src/providers/openai-codex-responses.ts`, and their unit tests
- **Commit:** `fix(pi): atomic fork-build staging, peerDeps, bash yield catch, and 6 audit fixes`
- **Gate:** Run targeted unit tests covering `forks/pi/scripts/`, `bash.ts`, `rpc-mode.ts`, and `openai-codex-responses.ts`.
- **Criteria:**
  - **c1:** All 10 findings in `forks/pi` are fixed with regression tests and targeted unit tests pass.
- **Findings (10: 0 Critical, 3 High, 5 Medium, 2 Low):**
  - **High (3):**
    1. `forks/pi/scripts/fork-build.mjs:69-85`, `consumer-assemble.mjs:214` — wipes live `~/.local/share/pi-fork` before assembly & smoke test succeed. Fix: assemble/smoke-test in sibling staging dir and swap atomically.
    2. `forks/pi/scripts/consumer-assemble.mjs:33-39, 253-259` — omits non-optional `peerDependencies` and silently swallows missing required `dependencies`.
    3. `forks/pi/packages/coding-agent/src/core/tools/bash.ts:214-229` — `yieldForegroundBash()` does not catch synchronous `hook.adopter` throws.
  - **Medium (5):**
    4. `forks/pi/scripts/fork-install-deps.mjs:218-271` — in-place mutation of `package.json`/`package-lock.json` has no signal recovery during `npm ci`.
    5. `forks/pi/scripts/consumer-assemble.mjs:110-128` — glob normalization drops root/prefix globs and ignores `files` negations.
    6. `forks/pi/scripts/parallel-build.mjs:42-44, 116-128` — silently ignores unknown `roots`; `onAbort` does not terminate `npm` grandchildren.
    7. `forks/pi/packages/ai/src/providers/openai-codex-responses.ts:882-939` — `withCodexProgressIdleTimeout` fails to close underlying `iterator` on non-timeout early exits.
    8. `forks/pi/packages/coding-agent/src/modes/rpc/rpc-mode.ts:740-758` — RPC unsent-queue restore overwrites existing editor text instead of combining like `InteractiveMode`.
  - **Low (2):**
    9. `forks/pi/scripts/fork-build.mjs:67-68` — uses `process.env.HOME` without `os.homedir()` fallback.
    10. `forks/pi/scripts/consumer-prune.mjs:81-86, 99-109` — nested `@*` misclassification; dead `pruneConsumerInstall`.

### Task s10: Fix forks/pi-subagents fleet, quota-auto-resume, model-names, settings, and attention bugs

- **Seat:** build
- **Waits on questions:** none
- **Fence:** `forks/pi-subagents/src/{matt-pi/**,tui/fleet-status.ts}`, `forks/pi-subagents/test/matt-pi/**`
- **Commit:** `fix(pi-subagents): fix quota scan cursor, model cache, RPC nav, and 7 audit fixes`
- **Gate:** Run targeted `matt-pi` and `fleet-*` unit tests in `forks/pi-subagents` (note: `subagent-prompt-runtime.test.ts` has a pre-existing unrelated Codex wire failure).
- **Criteria:**
  - **c1:** All 10 findings in `forks/pi-subagents` are fixed with regression tests and targeted `matt-pi`/`fleet-*` tests pass.
- **Findings (10: 0 Critical, 3 High, 6 Medium, 1 Low):**
  - **High (3):**
    1. `forks/pi-subagents/src/matt-pi/quota/quota-auto-resume.ts:54-56, 147-170` — runs beyond `maxScanEntries` (500) permanently starved without persisted `readdir` cursor.
    2. `forks/pi-subagents/src/matt-pi/fleet/model-names.ts:211-265` — missing `agentDir` on first call permanently poisons memoized cache because `!activeWatcher` is never retried.
    3. `forks/pi-subagents/src/tui/fleet-status.ts:912-921, 1058-1071, 1451-1461` — keyboard navigation (`↓`/`←`) permanently disabled in non-component RPC mode because `editorHasFocus()` returns `false` when `this.tui` is `undefined`.
  - **Medium (6):**
    4. `forks/pi-subagents/src/matt-pi/fleet/fleet-roster.ts:45-67, 286` — `fleetRosterLiveCell` omits 1-column right gutter, colliding 9-col names (`streaming`/`searching`) into elapsed time.
    5. `forks/pi-subagents/src/matt-pi/session-model-settings.ts:296-298, 346-350` — crashes on `agentOverridesByProvider[provider] = null` and `defaultModel = null | false`.
    6. `forks/pi-subagents/src/matt-pi/quota/quota-auto-resume.ts:139-165, 282` — awaits synchronous `readStatus()`; `bindSession` startup scan throttled by `minScanIntervalMs`.
    7. `forks/pi-subagents/src/matt-pi/open-tool-attention.ts:46, 86-100` — out-of-order ticks resurrect resolved attention cards; module-global map never cleared on session lifecycle.
    8. `forks/pi-subagents/src/tui/fleet-status.ts:768-785, 1656-1721` — `entry.nativeProgress` omitted from `getRenderKey()` and terminal-job fallback entry.
    9. `forks/pi-subagents/src/tui/fleet-status.ts:1164-1176` — `openInspector` rejection calls `ctx.ui.notify` on potentially stale captured `ctx`.
  - **Low (1):**
    10. `forks/pi-subagents/src/matt-pi/quota/quota-failure.ts:77-84` — only checks first `"reset"` match.

### Task s11: Fix forks/pi-background-tasks watcher races, line-watcher, adopt, and reload handoff

- **Seat:** build
- **Waits on questions:** none
- **Fence:** `forks/pi-background-tasks/{index.ts,core.ts,matt-pi/**}` and its tests
- **Commit:** `fix(pi-background-tasks): guard startingWatchers, reset maps, and 6 audit fixes`
- **Gate:** `npm run test:fork-units -- --fork pi-background-tasks`
- **Criteria:**
  - **c1:** All 8 findings in `forks/pi-background-tasks` are fixed with regression tests and `npm run test:fork-units -- --fork pi-background-tasks` passes.
- **Findings (8: 0 Critical, 2 High, 6 Medium, 0 Low):**
  - **High (2):**
    1. `forks/pi-background-tasks/index.ts:977, 1984, 2112, 2624-2648` — `reconcileSessionWatchers` ignores `startingWatchers`, spawning duplicate orphaned watcher processes.
    2. `forks/pi-background-tasks/matt-pi/watchers.ts:213-220, 575-583` — `WatcherRegistry.reset()` fails to clear `watcherTaskHistory` and `lastFastOutputByWatcher`.
  - **Medium (6):**
    3. `forks/pi-background-tasks/matt-pi/line-watcher.ts:10-12, 206-251` — single line >16 KiB while blocked empties buffer and drops `droppedLineCount`; unblocked lines >32 KiB after XML escape lose the whole batch.
    4. `forks/pi-background-tasks/index.ts:1325-1349, 2048-2067` — `background-task-line` has no message renderer or activity classifier.
    5. `forks/pi-background-tasks/index.ts:1145-1166` — lower-panel `available()` omits editor focus check, hijacking `Down`/`Left` from open overlays.
    6. `forks/pi-background-tasks/index.ts:2026-2046` — adopted foreground bash tasks do not acquire a `sessionHold`.
    7. `forks/pi-background-tasks/index.ts:2682-2694, 2784-2820` — `/reload` handoff drops `pendingOnWakeRearms` and immediately overwrites handed-off `watcherRegistry`.
    8. `forks/pi-background-tasks/core.ts:775-835` — `adopt()` does not guard against an already-exited child.

### Task s12: Fix forks/pi-automode approval fallback and forks/pi-session-search timer/FTS5 lock races

- **Seat:** build
- **Waits on questions:** none
- **Fence:** `forks/pi-automode/extensions/auto-mode/**`, `forks/pi-session-search/src/**`, and their unit tests
- **Commit:** `fix(pi-automode,pi-session-search): fix semantic approval, timer leak, and FTS5 lock`
- **Gate:** `npm run test:fork-units -- --fork pi-automode` and `forks/pi-session-search` unit tests
- **Criteria:**
  - **c1:** All 5 findings across `forks/pi-automode` and `forks/pi-session-search` are fixed with regression tests and their unit test suites pass.
- **Findings (5: 0 Critical, 3 High, 0 Medium, 2 Low):**
  - **High (3):**
    1. `forks/pi-automode/extensions/auto-mode/matt-pi/manual.ts:42-51`, `donor-ui.ts:154` — `canUseDonorApproval` checks `uiCapabilities.overlays` without `components`, auto-denying all manual approvals on semantic-only RPC hosts.
    2. `forks/pi-session-search/src/index.ts:421-462, 483-487, 646-666` — repeated `session_start` leaks previous `syncTimer` `setInterval` (un-unref'd) and `pendingTimers`.
    3. `forks/pi-session-search/src/fts-index.ts:321-334, 490-564`, `sync-guard.ts:153-163` — `force: true` bypasses `.sync.lock`, allowing concurrent `rebuild()`/`sync()` to corrupt FTS5 rowids and desync `session_meta`.
  - **Low (2):**
    4. `forks/pi-session-search/src/index-lines.ts:88-91` — strips string-valued `"data"` in `custom` entries.
    5. `forks/pi-automode/extensions/auto-mode/extension.ts:1098-1102` — uncaught `promptForClassifierModel` rejection on non-semantic hosts.
