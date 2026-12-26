---
title: "Plan: make the native TUI lockstep gate usable and close the remaining parity gaps"
status: accepted
stage: DECIDED
planning-actions: none
date: 2026-12-25
next: "Build Task s1 (readiness, bounded holds, sound waits) and Task s4 (startup diagnostics); they are independent"
depends-on:
  - native-tui-lockstep-parity-audit.md
summary: "Most of the audit has shipped. Repair the lockstep harness, which fails all 28 scenarios today, close the native gaps that remain, then classify every difference the gate reports."
---

# Plan: native TUI lockstep parity

Written against `fbd95e52ed`, 2026-12-25. Design: [`native-tui-lockstep-parity-audit.md`](./native-tui-lockstep-parity-audit.md).

**Precedence.** The design wins on behavior, the tree wins on fact, and this file is advice: it is the first thing to be wrong. Never twist the code to match the plan.

**Stop and report, without committing,** when a red test does not fail as described, a named symbol is gone, a file in the task is dirty with someone else's work, the fix needs a file outside the task's fence, or a gate fails outside the task's scope. A renamed helper or moved line is not a reason to stop: follow the tree and say so.

Terms: **Core** is Pi's own interactive TUI (`forks/pi/packages/coding-agent/src/modes/interactive/`). **Native** is the Go front end (`yolo-packs/pi-native-tui/src/`). The **harness** is `tools/storybook/lockstep-parity.mjs` and `tools/storybook/lockstep/`. A **gate** in a fixture is a named pause in a scripted model response.

## What has shipped, and what is left

Do not rebuild these. Each has code and tests at the commit above.

| Design section | State |
| :--- | :--- |
| 1.1 notice events, `queue_update.notice`, `model_fallback` | Shipped: `wire_notices.go`, `parity_p0_test.go` |
| 1.2 working default, ticks, single spinner, `Esc` for compaction and retry, summary hydration | Shipped: `app_status_indicator_test.go`, `app_summary_hydration_test.go` |
| 1.3 `Ctrl+C`, `Esc`, `Ctrl+B` feedback, `Alt+Up` | Shipped: `parity_p0_test.go`, `streaming_queue_test.go` |
| H1, H2, H3–H7, H8 dialogs, M1, M2 | Shipped, each with tests |
| Slices 1–3 (PTY bridge, scripted server, runner and diff) | Landed, but the gate does not work: see below |

Left to build:

| Gap | How it was confirmed | Task |
| :--- | :--- | :--- |
| All 28 lockstep scenarios fail | Every scenario run on its own; see the next table | s1, s2, s3 |
| Startup diagnostics never shown | Live: Core shows `Could not restore model`, native shows nothing. `App.Run` reads only `res.ProtocolVersion` | s4 |
| A message sent during `/compact` is not queued | Live: it goes straight into native's transcript, and no strip appears. `/compact` still blocks `sendCh` | s5 |
| Follow-up key ignores remapping | `keyStr == "alt+enter"` in `app.go` | s5 |
| Send-now has no pending or failed state | No such state in the Go code; the `prompt` result is discarded | s6 |
| Nested calls, `durationMs`, `toolcall_*`, `request_start`, `context_limit_changed` and three `entry_appended` types | No handler in `handleRPCEvent` | s7 |
| `/tree` does not scroll sideways | Red test: every row in view of a 40-deep tree is blank | s8 |

Why the gate fails today:

| Cause | Scenarios | Evidence |
| :--- | :--- | :--- |
| Keys are sent before the program has painted, and are lost | Most of A and C, B02, B03, B08 | Core's final frame has no editor. The same keys work once `(auto)` is on screen (1.6–5.3 s on a loaded machine) |
| `awaitHold` has no timeout | A03, A07, A08 | The runner hangs forever and writes no report |
| A `wait` matches text the scenario typed itself, or text one side never prints | C01–C10, A05; A01, A02 | `wait: "resume"` matches the typed `/resume`; Core lists `model`, not `/model`; C10 sends `/theme`, which Core does not register (both products open the theme picker via `/settings` → `theme` → `Enter`) |
| The fixture cannot reach the state | A06, A07, A08, B01 | `!sleep` is not a backgroundable tool call, and no task owner is registered; `/compact` answers `Nothing to compact (session too small)`; the saved model always resolves |
| Only the last screen is compared | B03 and all others | B03 ends after `Ctrl+End`, so the scrolled-up screen is never checked |

## Map

| Path | Change | Task |
| :--- | :--- | :--- |
| `tools/storybook/lockstep/sse-server.mjs` | Time limit on `awaitHold` | s1 |
| `tools/storybook/lockstep/scenarios.mjs` | Waits (s1), fixtures (s2), captures (s3) | s1–s3 |
| `tools/storybook/lockstep-parity.mjs` | Readiness, incremental report (s1); fixture options (s2); captures, workers (s3); pass capture `state` to `gateScenario` (s9) | s1–s3, s9 |
| `tools/storybook/lockstep/session-fixtures.mjs` | New: per-scenario session and settings files | s2 |
| `tools/storybook/lockstep/{fixtures,harness-ext}.mjs` | Bash tool-call fixture and gate; task owner | s2 |
| `tools/storybook/lockstep/{normalize-diff.mjs,accepted-diffs.json}` | Masking and rule scope (s3); narrowed `match` contract and settled rules (s9) | s3, s9 |
| `tests/tools/lockstep-{parity,sse-server}.test.mjs` | Tests | s1–s3, s9 |
| `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go` | Native gaps | s4–s7 |
| `.../compaction_queue.go`, `.../send_now.go` | New, small files beside `queued_messages.go` | s5, s6 |
| `.../{picker,session_branch}.go` | Sideways scrolling | s8 |
| `tools/storybook/lifecycle-parity.mjs`, `tests/tools/lifecycle-parity.test.mjs` | Wait for the ready screen; run the same Pi CLI on both sides | s9 |
| `docs/research/native-tui-lockstep-baseline.md` | New: result of the first full run | s9 |
| `docs/reference/` pages | Behavior that changed | s10 |

## Reuse

- `spawnPty` in `tools/storybook/pty-bridge.mjs`: `waitFor` already has a timeout and reports an early exit.
- `writeMenuParityFixture` in `menu-parity.mjs` builds the agent dir, trust file and sessions. Call it, then adjust its output. **Constraint:** `menu-parity.mjs` and `lifecycle-parity.mjs` depend on it, so do not change what it writes.
- `submitBashLocked` in `bash_execution.go` is the pattern for running a long call off `sendCh`.
- `restoreQueuedToEditorLocked` and `takeQueuedLocked` in `queued_messages.go`.
- `appendTranscriptNoticeLocked(text, level)`, `refreshFooterStatsLocked()`, `findToolCardLocked`, `updateToolCardLocked`.
- Go test helpers: `newSizedApp`, `newTestRPCApp`, `queueApp`, `waitForFrame`, `drainSendCh`, `typeText`, `renderedView`, `treeMsg`, `newTreePicker`.

## Traps

- **`prompt` fails during compaction.** `AgentSession.prompt` throws `Cannot submit a prompt while compaction is in progress`, and native discards the error. Moving `/compact` off `sendCh` without the queue in s5 would therefore lose messages. The two must land together.
- **`queue_update` overwrites `queuedSteer` and `queuedFollowUp`,** and `agent_end` clears them. Messages held for compaction need their own list.
- **Run at most a few scenarios at once.** Each starts two Pi processes. Seven at once worked on 30 cores.
- **`resolveOriginalPiCli` falls back to the installed Pi,** not this tree's source. A `forks/pi` change is not under test until it is built. No task here changes `forks/pi`.
- **Several tasks edit `app.go`.** Their order below avoids conflicts.
- The design says 27 steps. The table has 28, because `B08-hide-thinking-collapsed` was added when hidden thinking was settled. Trunk has since added `B09-product-extensions-working`, which makes 29. Take the count from `SCENARIOS` in `tools/storybook/lockstep/scenarios.mjs`, and never remove a scenario to match a number in this plan.
- Never put scratch files in `/tmp`; the runner already uses its `--out` directory.

## Tasks

Build order: s1 → s2 → s3, and s4 → s5 → s6 → s7. The two chains and s8 are independent of each other. s9 needs all of them, and s10 follows s9.

### Task s1: Make the lockstep runner reliable

- **After:** item-design-design-native-tui-lockstep-parity-audit
- **Seat:** build
- **Waits on questions:** none
- **Criteria:**
  - **c1:** Every scenario ends with a recorded verdict; none hangs, and none loses its first keys.
  - `awaitHold(side, name, { timeoutMs = 20_000 })` rejects with an error naming the side and the gate, and clears its timer when the gate is reached.
  - Before the first step, the runner waits on both sides for the footer's `(auto)`, then settles for 300 ms. A failure names the side that was not ready.
  - A `drive error` names the side and the step, and keeps both last screens so the HTML report shows them. Today `driveScenario` returns null frames.
  - `report.json` is rewritten after each scenario, so an interrupted run keeps its results. It passes only when all 28 scenarios have run.
  - `validateScenarios` rejects a `wait` that matches text sent earlier in the same scenario. Fix every scenario it rejects by waiting for text only the opened screen shows. A pattern may use `|` where the two products word it differently, as in `Transcript presentation|Activity view` for `/settings`. Also fix A01 and A02, whose patterns Core never prints. Until s2 replaces A05, have it type `!printf 'lockstep-%s' done` and wait for `lockstep-done`.
  - Fix `C10-theme-menu` in `tools/storybook/lockstep/scenarios.mjs` to open the theme picker through the shared `/settings` path rather than `/theme` (per the designer decision in `native-tui-lockstep-parity-audit.md` §3). Core has no `/theme` command (`settings-selector.ts:852-860` opens `ThemeSubmenu` from `/settings`'s searchable `SettingsList`), and native **already** has the matching `Theme` row at the end of `buildSettingsPickerItems` (`yolo-packs/pi-native-tui/src/cmd/pi-native-tui/picker.go:773-779`, handled by `sel.setting == "theme"` in `app.go:2597-2602` to open `pickerTheme` / `"Select Theme"`). Use the shared steps `[{ send: "/settings\r" }, { wait: "Transcript presentation|Activity view" }, { send: "theme" }, { settle: 200 }, { send: "\r" }, { wait: "Select a theme|Select Theme" }, { settle: 300 }]`. Keep the scenario schema single-stream (no per-side steps) and leave `forks/pi` and native Go code unchanged.
- **Tests first:** add to `tests/tools/lockstep-sse-server.test.mjs` and `tests/tools/lockstep-parity.test.mjs`, then run `node --test tests/tools/lockstep-sse-server.test.mjs tests/tools/lockstep-parity.test.mjs`. Both fail today: the first by its own race, the second with no exception thrown.

  ```js
  test("awaitHold gives up and names the side and gate", async () => {
      const server = await startSseServer();
      try {
          const late = new Promise((resolve) => setTimeout(() => resolve("still waiting"), 500));
          const held = server.awaitHold("pi", "hold-never", { timeoutMs: 50 }).then(() => "reached", (e) => e.message);
          assert.match(await Promise.race([held, late]), /pi.*hold-never/);
      } finally {
          await server.close();
      }
  });

  test("a wait may not match text the scenario typed itself", () => {
      const bad = { id: "X", group: "C", steps: [{ send: "/resume\r" }, { wait: "resume" }] };
      assert.throws(() => validateScenarios([bad]), /wait .* matches typed text/);
      assert.doesNotThrow(() => validateScenarios(SCENARIOS));
  });
  ```

- **Gates:** the two test files, then `npm run storybook:lockstep -- --only C`. The C scenarios must reach a comparison with no drive error. They will still fail on differences; that is expected.
- **Fences:** harness and its tests only. Do not add accepted differences.
- **Commit:** `fix(storybook): stop lockstep scenarios hanging and losing keys`

### Task s2: Give each lockstep scenario a fixture that reaches its state

- **After:** s1
- **Seat:** build
- **Waits on questions:** none
- **Criteria:**
  - **c1:** On Core's side, every scenario reaches the state its title names. Native must too, except B01, which needs s4, and A07, which needs s5.
  - **Fresh session:** Group A opens a new session, as the design says. Today `driveScenario` passes `--session` with a finished conversation to every scenario. A07 and A08 are the exception, because compaction needs history.
  - **Compaction:** A07 and A08 use the saved session with `"compaction": {"keepRecentTokens": 1}` in `settings.json`. This was tried: both products then hold at `Compacting context...`.
  - **Restore warning:** B01's session file has `claude-sonnet-4-6` replaced by `claude-gone-0-0`. This was tried: Core prints `Could not restore model anthropic/claude-gone-0-0. Using …`.
  - **Bash gate:** add a `bash-tool-call` fixture in which the model calls `bash` with a command that prints a line, then loops until a file named `gate` exists in the workspace. Add a `{ touch: "gate" }` step that creates it on that side. A05 uses it for a foreground command with a queued steer. A06 uses it with `Ctrl+B` and waits for `Moved bash command to background task`. The loop must also end by itself after 30 seconds.
  - **Task owner:** `Ctrl+B` needs an owner, or Pi answers `no background task owner is registered`. The harness extension calls `setForegroundBashAdopter`, exported by the Pi package, returns the fixed id `lockstep-task`, and ends the child process on shutdown. Do not load `forks/pi-background-tasks`: its ids and widgets differ between runs.
  - **Same paths on both sides:** start each side with `HOME` set to its own root, with the workspace at `~/workspace`, so both footers print the same path.
- **Tests first:** in `tests/tools/lockstep-parity.test.mjs`, check the files written for A07 and B01, that Group A scenarios other than A07 and A08 ask for a fresh session, and that A05 and A06 use `bash-tool-call`. In `tests/tools/lockstep-sse-server.test.mjs`, check that the new fixture gives both sides equal, independent scripts.
- **Gates:** both test files; then `--only A` and `--only B` runs with no drive error except the two named above.
- **Fences:** do not change `writeMenuParityFixture`, `menu-parity.mjs` or `forks/`.
- **Commit:** `feat(storybook): reach every lockstep state with its own fixture`

### Task s3: Compare every state, ignore clocks, and narrow the accepted-difference rules

- **After:** s2
- **Seat:** build
- **Waits on questions:** none
- **Criteria:**
  - **c1:** A `{ capture: "<state>" }` step compares both screens at that point, and a scenario passes only if every captured state and the final screen pass. Reports and SVG files are named by scenario and state.
  - Add captures where a scenario passes through the state it is named for: A03 at both gates, A05 while the command runs, A07 while compaction is held, A09 during the countdown, B03 while scrolled up.
  - Both sides reach a capture before either continues, so a held state is compared with the same held state.
  - Before comparing, mask only what changes from run to run, on both frames and at the same width: clock times, elapsed times, spinner glyphs, the retry countdown's number, and the date in `Resumed at …`. Colors and attributes are still compared. A perturb test must show that a changed word beside a masked clock still fails.
  - Bands are found when a native overlay covers the editor. In C03, `isRuleRow` takes the picker's own divider for an editor rule. A rule row must start in column 0 with `─` or `═`. When an overlay hides the editor on either side, compare the whole screen as `transcript` and record that in the verdict.
  - An accepted-difference rule must also name its `scenarios` (a non-empty list of ids; no wildcard) and `decision` (a link to the design section or reference page that settles it). `validateAllowList` rejects a rule without them. Today one `transcript` and `glyph` rule would accept any text change in every scenario.
  - Groups A, B and C run at the same time, one scenario per group, and the summary prints the wall time. The design estimates 15–25 seconds; report the time, but do not fail on it.
- **Tests first:** extend the perturb and allow-list tests in `tests/tools/lockstep-parity.test.mjs`. This one fails today because the rule is accepted:

  ```js
  test("allow-list rejects a rule without scenarios or a decision link", () => {
      const rule = { id: "x", band: "footer", kind: "fg", reason: "r", owner: "o" };
      assert.throws(() => validateAllowList([rule]), /needs scenarios/);
      assert.throws(() => validateAllowList([{ ...rule, scenarios: ["*"] }]), /needs scenarios/);
      assert.throws(() => validateAllowList([{ ...rule, scenarios: ["A01-welcome"] }]), /needs a decision/);
  });
  ```

  Existing allow-list tests build rules without these fields. Rewrite them to the new shape; do not relax the validator.
- **Gates:** `node --test tests/tools/lockstep-parity.test.mjs`, then one full `npm run storybook:lockstep`.
- **Fences:** leave `accepted-diffs.json` with no rules; s9 fills it.
- **Commit:** `feat(storybook): compare every lockstep state with scoped rules`

### Task s4: Show Pi's startup diagnostics in native

- **After:** item-design-design-native-tui-lockstep-parity-audit
- **Seat:** build
- **Waits on questions:** none
- **Criteria:**
  - **c1:** Each `preAttachDiagnostics` entry is added to the transcript at its own level (`error`, `warning` or `info`), and stays there after a resumed transcript hydrates. Do not re-open.
  - When `droppedDiagnostics` is above zero, add one warning: `N earlier startup notices were dropped` (`1 earlier startup notice was dropped` for one).
  - Hydration order does not matter: test both diagnostics first and hydration first. `handleSessionHydrated` already keeps lines added before a startup hydration.
- **Tests first:** `startup_diagnostics_test.go`. Red today: the transcript holds only the welcome header.

  ```go
  func transcriptText(app *App) string {
      app.mu.Lock()
      defer app.mu.Unlock()
      return ansi.Strip(strings.Join(app.vp.Lines(), "\n"))
  }

  func TestStartupDiagnosticsReachTranscript(t *testing.T) {
      app, cleanup := newTestRPCApp(t, t.TempDir(), t.TempDir(), func(msg map[string]any, writeResp func(any)) {
          if msg["type"] != "ui_attach" {
              return
          }
          writeResp(map[string]any{
              "id": msg["id"], "type": "response", "command": "ui_attach", "success": true,
              "data": map[string]any{
                  "protocolVersion": 1,
                  "preAttachDiagnostics": []any{map[string]any{
                      "level": "warning", "source": "startup",
                      "message": "Could not restore model anthropic/claude-gone. Using anthropic/claude-opus-5-5",
                  }},
                  "droppedDiagnostics": 3,
              },
          })
      })
      defer cleanup()
      inR, inW := io.Pipe()
      defer inW.Close()
      app.cfg.In, app.cfg.Out = inR, &bytes.Buffer{}
      ctx, cancel := context.WithCancel(context.Background())
      done := make(chan error, 1)
      go func() { done <- app.Run(ctx) }()
      defer func() { cancel(); <-done }()

      deadline := time.Now().Add(3 * time.Second)
      for time.Now().Before(deadline) {
          got := transcriptText(app)
          if strings.Contains(got, "Could not restore model") && strings.Contains(got, "3 earlier startup notices were dropped") {
              return
          }
          time.Sleep(20 * time.Millisecond)
      }
      t.Fatalf("startup diagnostics never reached the transcript:\n%s", transcriptText(app))
  }
  ```

  Add a second test that calls `handleSessionHydrated` with messages, as `TestStartupContinueHydratesEvenAfterStartupWarnings` does, and still finds the diagnostic.
- **Change:** the `ui_attach` closure in `App.Run` (`app.go` ~549), after a successful attach, under `a.mu`.
- **Gates:** `cd yolo-packs/pi-native-tui/src && go test -mod=vendor -race ./cmd/pi-native-tui -run 'Startup|Hydrat'`, then `npm run test:native-tui`.
- **Fences:** no change to `forks/pi` or to the RPC types.
- **Commit:** `fix(native-tui): show startup diagnostics in the transcript`

### Task s5: Hold messages during compaction and stop `/compact` blocking the queue

- **After:** s4
- **Seat:** tricky
- **Waits on questions:** none
- **Criteria:**
  - **c1:** While `isCompacting`, `Enter` and the follow-up key hold the message in a new list, as Core's `queueCompactionMessage` does. The editor clears, the queued strip shows it, and it enters the transcript only when it is sent. A brief notice says `Queued message for after compaction`.
  - `/compact` runs off `sendCh`, as `submitBashLocked` does for `bash`. A failed call with no `compaction_end` event still shows its error. `Esc` during a held `/compact` sends `abort` before the `compact` response arrives.
  - `compaction_end` sends the held messages in every outcome, including cancelled and failed, following Core's `flushCompactionQueue`:
    - with `willRetry: true`, send each as `steer` or `follow_up`;
    - otherwise send the first as `prompt` with `streamingBehavior` (`steer` or `followUp`), and the rest as `steer` or `follow_up`, in order.
  - If a send fails, put all unsent messages back in the held list, show `Failed to send queued message: <reason>` as an error, and try once more at the next `agent_settled`.
  - Slash commands from extensions (`Source` `extension` in `a.remoteCommands`) run at once instead of being held. Built-in commands and `!` commands behave as they do today.
  - Held messages keep their pasted images. `Alt+Up` returns them to the editor with the others and `queue_update` does not remove them. Loading another session clears them.
  - The follow-up key is whatever `app.message.followUp` is bound to.
  - `Ctrl+Enter` during compaction still does nothing, and the strip keeps its `Waiting for compaction` hint.
- **Tests first:** `compaction_queue_test.go`. The first test fails today on all three checks; the second finds no `follow_up` frame.

  ```go
  func TestEnterDuringHeldCompactIsQueuedThenPrompted(t *testing.T) {
      frames := make(chan map[string]any, 64)
      app, cleanup := newTestRPCApp(t, t.TempDir(), t.TempDir(), func(msg map[string]any, writeResp func(any)) {
          frames <- msg
          if id := msg["id"]; id != nil && msg["type"] != "compact" {
              writeResp(map[string]any{"id": id, "type": "response", "command": msg["type"], "success": true, "data": map[string]any{}})
          }
      })
      defer cleanup()
      ctx, cancel := context.WithCancel(context.Background())
      defer cancel()
      app.mu.Lock()
      app.runCtx = ctx
      app.mu.Unlock()
      go func() {
          for {
              select {
              case <-ctx.Done():
                  return
              case fn := <-app.sendCh:
                  fn()
              }
          }
      }()

      typeText(app, "/compact")
      app.Update(tea.KeyPressMsg{Code: tea.KeyEnter})
      waitForFrame(t, frames, "compact")
      app.handleRPCEvent(rpc.Event{Type: "compaction_start", Raw: []byte(`{"type":"compaction_start","reason":"manual"}`)})
      typeText(app, "steer me")
      app.Update(tea.KeyPressMsg{Code: tea.KeyEnter})
      if strings.Contains(transcriptText(app), "steer me") {
          t.Errorf("a message queued during compaction must not enter the transcript yet")
      }
      if !strings.Contains(renderedView(app), "Steering: steer me") {
          t.Errorf("the queued strip must show the message during compaction")
      }
      app.handleRPCEvent(rpc.Event{Type: "compaction_end", Raw: []byte(`{"type":"compaction_end","reason":"manual","aborted":false,"willRetry":false,"result":{"summary":"S","tokensBefore":10}}`)})
      waitForFrame(t, frames, "prompt") // the compact response has still not arrived
  }

  func TestRemappedFollowUpKeyQueuesFollowUp(t *testing.T) {
      app, frames, cleanup := queueApp(t)
      defer cleanup()
      app.kb = defaultKeybindingTable()
      app.kb.keys["app.message.followUp"] = []string{"ctrl+y"}
      setStreaming(app, true)
      typeText(app, "later")
      app.Update(tea.KeyPressMsg{Code: 'y', Mod: tea.ModCtrl})
      drainSendCh(app)
      if findFrame(t, takeFrames(frames), "follow_up") == nil {
          t.Fatalf("a remapped app.message.followUp key must send follow_up")
      }
  }
  ```

  Add cases for `willRetry: true`, two messages in order, a failed `prompt` followed by `agent_settled`, a cancelled compaction, `Alt+Up`, and `Esc` during a held `/compact`.
- **Change:** new `compaction_queue.go`; in `app.go`, the `/compact` case (~1928), the submit path (~1945), the dequeue key (~1617), `compaction_end` (~3387) and `queuedStripLinesLocked` (~3960). Add an `agent_settled` case.
- **Gates:** `go test -mod=vendor -race ./cmd/pi-native-tui -run 'Compact|Queue|FollowUp|AltUp|Esc'`, `npm run test:native-tui`, `npm run test:native-tui-e2e`.
- **Fences:** no new RPC command and no `forks/pi` change.
- **Commit:** `fix(native-tui): hold messages sent during compaction`

### Task s6: Show whether a send-now is pending or failed

- **After:** s5
- **Seat:** build
- **Waits on questions:** none
- **Criteria:**
  - **c1:** From `Ctrl+Enter` until the `prompt` response, the strip shows, in the `warning` color, `↳ Cancelling current turn to send queued messages…` while streaming, or `↳ Waiting for session to settle before sending queued messages…` otherwise. It replaces the key hints.
  - The state ends when `prompt` succeeds, not when the new turn ends. When a running `bash` was moved to the background and the text was steered, the `steer` response ends it.
  - If delivery fails, no text is lost. Messages that were queued return to the held list from s5, the draft returns to the editor in front of anything typed since, and an error says `Failed to send immediate prompt: <reason>`. If messages remain held, the strip shows `↳ Send-now did not deliver — messages are still queued. Press Ctrl+Enter to retry.`
  - After 60 seconds without an answer, the pending line gives way to `↳ Send-now has not settled and no queued message is left, so whether it delivered is unknown.` A later answer still clears it. Use this wording because native empties Pi's queue before sending.
  - `Ctrl+Enter` with an empty editor and held messages sends them. A second `Ctrl+Enter` while one is pending does not send twice.
  - The user message is drawn once, even when a failed send is retried.
- **Tests first:** `send_now_test.go`, using `newTestRPCApp` with a handler that withholds the `prompt` response: pending line shown, then cleared on success; an error response restores the draft and the held messages; two presses send one `prompt`; the 60-second state with an injected clock, not a real wait. Red today: the strip has none of these lines.
- **Change:** new `send_now.go`; the `kbMessageSendNow` case in `app.go` (~1707) and `queuedStripLinesLocked`.
- **Gates:** `go test -mod=vendor -race ./cmd/pi-native-tui -run 'SendNow|CtrlEnter|Queue'`, then `npm run test:native-tui`.
- **Fences:** keep the background-then-steer path in `backgroundRunningTool` as it is.
- **Commit:** `feat(native-tui): show pending and failed send-now states`

### Task s7: Handle the remaining session events

- **After:** s6
- **Seat:** build
- **Waits on questions:** none
- **Criteria:**
  - **c1:** Native handles each event as follows.

    | Event | Behavior |
    | :--- | :--- |
    | `tool_execution_*` with `parentToolCallId` | Draw no row; the call belongs to its parent's row |
    | `tool_execution_end` with `durationMs` | Use it as the row's elapsed time; fall back to native's clock when absent |
    | `message_update` with `toolcall_start`, `toolcall_delta`, `toolcall_end` | Show the tool row while its arguments stream, keyed by call id. `tool_execution_start` then updates that row instead of adding one |
    | `message_end`, `stopReason` `aborted` or `error` | End any row above that never started executing, as failed, so none stays `running` |
    | `request_start` | Remember `timestamp` as the start time of the next thinking or tool row |
    | `context_limit_changed`, `entry_appended` of type `usage` | Refresh the footer figures |
    | `entry_appended` of type `custom_message` with `display` | Draw it once, through `appendCustomMessageLocked` |
    | `entry_appended` of type `compaction` | Draw no second card when `compaction_end` already drew one for it |
    | `compaction_end` with neither a result, an error nor `aborted` | Draw nothing |
    | `compaction_end` with `errorMessage` | Do not add `Compaction failed: ` when Pi's text already starts with it |

  - Out of scope: the cache-warming cost line (`notices.cacheWarming`, off by default in Pi), live token counts during `message_update` (the footer refresh rule is settled as `message_end` and `compaction_end`), and marking rows that did start executing as failed.
- **Tests first:** `session_events_test.go`. All four fail today.

  ```go
  func TestNestedToolCallsStayInsideParent(t *testing.T) {
      app := newSizedApp(100, 24)
      for _, raw := range []string{
          `{"type":"tool_execution_start","toolCallId":"p","toolName":"codemode","args":{}}`,
          `{"type":"tool_execution_start","toolCallId":"n","toolName":"read","args":{"path":"x"},"parentToolCallId":"p"}`,
          `{"type":"tool_execution_end","toolCallId":"n","toolName":"read","isError":false,"result":{},"parentToolCallId":"p"}`,
          `{"type":"tool_execution_end","toolCallId":"p","toolName":"codemode","isError":false,"durationMs":4200,"result":{}}`,
      } {
          typ := strings.Split(raw, `"`)[3]
          app.handleRPCEvent(rpc.Event{Type: typ, Raw: []byte(raw)})
      }
      app.mu.Lock()
      defer app.mu.Unlock()
      if len(app.toolCards) != 1 {
          t.Fatalf("tool rows = %d, want only the parent row", len(app.toolCards))
      }
      if got := app.toolCards[0].card.ElapsedMs; got == nil || *got != 4200 {
          t.Fatalf("elapsed = %v, want Pi's durationMs 4200", got)
      }
  }

  func TestToolCallRowAppearsWhileArgumentsStream(t *testing.T) {
      app := newSizedApp(100, 24)
      app.handleRPCEvent(rpc.Event{Type: "message_update", Raw: []byte(`{"type":"message_update","message":{"role":"assistant","content":[{"type":"toolCall","id":"c1","name":"read","arguments":{"path":"notes.txt"}}]},"assistantMessageEvent":{"type":"toolcall_start","contentIndex":0}}`)})
      app.handleRPCEvent(rpc.Event{Type: "tool_execution_start", Raw: []byte(`{"type":"tool_execution_start","toolCallId":"c1","toolName":"read","args":{"path":"notes.txt"}}`)})
      app.mu.Lock()
      n := len(app.toolCards)
      app.mu.Unlock()
      if n != 1 {
          t.Fatalf("rows after start = %d, want 1", n)
      }
      app2 := newSizedApp(100, 24)
      app2.handleRPCEvent(rpc.Event{Type: "message_update", Raw: []byte(`{"type":"message_update","message":{"role":"assistant","content":[{"type":"toolCall","id":"c1","name":"read","arguments":{"path":"notes.txt"}}]},"assistantMessageEvent":{"type":"toolcall_start","contentIndex":0}}`)})
      app2.mu.Lock()
      defer app2.mu.Unlock()
      if len(app2.toolCards) != 1 {
          t.Fatalf("no row while arguments stream")
      }
  }

  func TestManualCompactionFailureTextIsNotDoubled(t *testing.T) {
      app := newSizedApp(100, 24)
      app.handleRPCEvent(rpc.Event{Type: "compaction_end", Raw: []byte(`{"type":"compaction_end","reason":"manual","aborted":false,"errorMessage":"Compaction failed: Nothing to compact (session too small)"}`)})
      if got := strings.Count(transcriptText(app), "Compaction failed:"); got != 1 {
          t.Fatalf("prefix appears %d times, want 1", got)
      }
  }

  func TestCompactionEndWithoutResultDrawsNoCard(t *testing.T) {
      app := newSizedApp(100, 24)
      app.handleRPCEvent(rpc.Event{Type: "compaction_end", Raw: []byte(`{"type":"compaction_end","reason":"threshold","aborted":false}`)})
      app.mu.Lock()
      defer app.mu.Unlock()
      if len(app.toolCards) != 0 {
          t.Fatalf("a compaction_end without a result must draw no card")
      }
  }
  ```

  Add cases for `request_start`, an aborted message with an unstarted row, both footer refreshes (a `get_session_stats` frame), a single custom message, and `compaction_end` plus `entry_appended` giving one card.
- **Change:** `handleRPCEvent` in `app.go`. **Trap:** `findToolCardLocked` falls back to the newest running row with the same name, so an ignored nested `tool_execution_update` or `_end` must return before that lookup, or it changes an unrelated row.
- **Gates:** `go test -mod=vendor -race ./cmd/pi-native-tui`, then `npm run test:native-tui` and `npm run storybook:check`.
- **Fences:** `app.go`, tests, and storybook output the check reports as stale.
- **Commit:** `fix(native-tui): handle nested tools, durations and remaining session events`

### Task s8: Scroll the `/tree` list sideways to the selected entry

- **After:** item-design-design-native-tui-lockstep-parity-audit
- **Seat:** build
- **Waits on questions:** none
- **Criteria:**
  - **c1:** The selected entry's text stays readable at any depth, using the rule in Core's `renderHorizontalViewport` (`tree-selector.ts`). All rows shift left together, and only when the selected row's text would start too far right. The two-column cursor gutter stays in place.
  - Copy Core's limits. With `w` as the row width less the gutter, keep `min(20, max(4, floor(w/3)))` columns of text visible, and after a shift leave `min(12, max(2, floor(w/4)))` columns before the text.
  - Search, folding, labels, copying and mouse clicks still act on the right row. Measure in display columns, so wide characters are not split.
  - Other pickers do not change.
- **Tests first:** add to `tree_actions_test.go`. Red today: every row in view is blank between the borders.

  ```go
  func TestTreePansToKeepDeepSelectionReadable(t *testing.T) {
      st := &sessionTreeState{nodes: deepTree(40), leafID: "n39"}
      p := newTreePicker(st)
      p.SetSize(60, 20)
      p.selectID(p.filtered[len(p.filtered)-1].id)
      if view := ansi.Strip(p.View(ThemePalette{})); !strings.Contains(view, "deep 39") {
          t.Fatalf("the selected entry's text is off the right edge:\n%s", view)
      }
  }

  // deepTree is a single chain of n user messages: n0 → n1 → … Each step is one level deeper.
  func deepTree(n int) []rpc.SessionTreeNode {
      var next []rpc.SessionTreeNode
      for i := n - 1; i >= 0; i-- {
          node := treeMsg(fmt.Sprintf("n%d", i), "user", fmt.Sprintf("deep %d", i), "2024-05-01T10:00:00Z")
          node.Children = next
          next = []rpc.SessionTreeNode{node}
      }
      return next
  }
  ```

  Add cases for a shallow tree that must not shift, and for moving back to the root, which returns the list to its original position.
- **Change:** the row loop in `pickerOverlay.View` (`picker.go` ~528), and `buildTreePickerItems` in `session_branch.go`, which must report the column where each row's text starts.
- **Gates:** `go test -mod=vendor -race ./cmd/pi-native-tui -run 'Tree|Picker'`, `npm run test:native-tui`, and `node tools/storybook/menu-parity.mjs --check`.
- **Fences:** `picker.go`, `session_branch.go` and their tests.
- **Commit:** `feat(native-tui): scroll the session tree sideways to the selection`

### Task s9: Run the full gate and classify every difference

- **After:** s3, s7, s8
- **Seat:** verify
- **Waits on questions:** none
- **Criteria:**
  - **c1:** First narrow the lockstep allow-list matcher (per the designer decision in [`native-tui-lockstep-parity-audit.md`](./native-tui-lockstep-parity-audit.md), [§3](./native-tui-lockstep-parity-audit.md#3-lockstep-side-by-side-state-driver-harness-design--rollout)) so settled differences can be accepted without masking defects or unsettled differences, then run every scenario in `SCENARIOS` (29 on trunk) with no drive error and put every reported difference in one of three classes:
    1. **Settled:** a design decision or reference page already chooses native's look. Add a narrowed rule in `tools/storybook/lockstep/accepted-diffs.json` limited to those scenarios and cells/rows, with its `decision` link.
    2. **Defect:** the design asks for Core's look and native differs. Fix it with a failing Go test first when the fix is small; otherwise list it.
    3. **Not settled:** nothing decides it. Add no rule. List it with both screens, so the scenario keeps failing until the designer or owner rules.
  - **Narrowed rule contract (`tools/storybook/lockstep/normalize-diff.mjs` and `tools/storybook/lockstep-parity.mjs`):**
    - Update `runOne` in `tools/storybook/lockstep-parity.mjs` to pass `state` (`"final"` or the capture name) to `gateScenario`, and have `gateScenario` default `state = "final"` and forward `{ state, piRows, nativeRows }` (masked plain-text rows from `maskFrame`) to `applyAllowList`.
    - Support a strict `match` object on rules in `validateAllowList` and `applyAllowList`, allowing only `states` (non-empty string list, no `*`), `rows` (`[min, max]` inclusive 0-based integers), `cols` (`[min, max]` inclusive 0-based integers), `piChars` / `nativeChars` (non-empty string lists matched against `diff.pi.ch` / `diff.native.ch`), and `piRow` / `nativeRow` (non-empty regex strings matched against the masked row text at `diff.row`; must compile with `new RegExp` and reject catch-all patterns that match both an arbitrary sentinel string and a blank row). AND all present predicates; reject unknown `match` keys, empty `match: {}`, and cell-only keys (`cols`, `piChars`, `nativeChars`, `piRow`, `nativeRow`) on `kind: "layout"`.
    - Require `match` with at least one cell, position, or row-text predicate (`rows`, `cols`, `piChars`, `nativeChars`, `piRow`, or `nativeRow`; `states` alone is not enough) on every `kind: "glyph"` rule (any band) and every cell-diff rule (`glyph`, `column`, `fg`, `bg`, `attr`) in `band: "transcript"` — so overlay scenarios such as `C02-model-menu` (compared wholly as `transcript`) can accept settled chrome (for example `─`→`═` or `native` border rows) while keeping picker-border glyphs (`╭`, `╮`, `╰`, `╯`, `│`, `─`, `┌`, `┐`, `└`, `┘`, `├`, `┤`) unaccepted.
    - Write failing unit tests first in `tests/tools/lockstep-parity.test.mjs` covering: validator rejection of unnarrowed `glyph`/`transcript` rules, unknown `match` keys, catch-all regexes, and cell-only keys on `layout`; overlay (`comparedAs: "transcript"`) filtering where a settled `─`→`═` / `native` rule accepts settled border chrome while leaving picker-border glyphs and unrelated text unaccepted; and `states` restricting a rule to one captured state.
  - Known settled differences: the double-line border and `native` badges (H1), status wording such as `Working...` (H1), the resting activity view (M1), category wording (M1), redacted and hidden thinking (M2), and `confirm` as a `y`/`n` prompt (H8). For the welcome header and overlay pickers, link the native daily-driver reference if it settles them; otherwise they belong in class 3. Picker borders are class 2: the owner ruled that native draws its pickers inline by default ([`OQ-SB1`](./owner-decisions.md#decision-ledger)). That build is specified in [`owner-decisions.md`](./owner-decisions.md) and is not part of this task, so list them as a known defect and match them with no rule.
  - Record the commit, wall time, a pass or fail line per scenario, and the class 2 and 3 lists in `docs/research/native-tui-lockstep-baseline.md`. Name any scenario that still fails; never describe a partial pass as parity.
  - Run the gate twice. A difference that appears in only one run (including run-to-run count variance in scenarios such as `A07-mid-compaction-steer`, `B04-dialog-select`, and `B05-dialog-confirm`) is a harness defect to fix, not a rule to add.
  - Do not add the gate to `storybook:check` or CI. The design makes it a separate command.
  - Measure a tree that contains `29b3c49011`. Trunk changed native's block spacing, welcome header, resting summary and activity spinner between `74af97dcd0` and that commit, so an older baseline would list differences that are already fixed. If the lane lacks it, report the missing base commit as a staging fault.
- **A red `storybook:check` is part of this task, not a reason to stop** (designer decision in [`native-tui-lockstep-parity-audit.md`](./native-tui-lockstep-parity-audit.md), [§3](./native-tui-lockstep-parity-audit.md#3-lockstep-side-by-side-state-driver-harness-design--rollout)). Repair `tools/storybook/lifecycle-parity.mjs` first, because the final gate needs it:
  1. **Record it.** Run `node tools/storybook/lifecycle-parity.mjs --check` before editing. Keep the full failure list, which names the side (`Original Pi` or `native`) on each line, and the CLI path that `resolveOriginalPiCli` picks.
  2. **Wait for the ready screen.** `PYTHON_STEP_DRIVER` boots with `drain(1.6, 6.0, quiet=0.35)`, which returns after 1.6 s even when the program has printed nothing. Startup takes 1.6–5.3 s on a loaded machine, so the first frame can be empty and the first keys lost. That would explain missing resume markers, startup warnings and history recall together. This cause is read from the code, not measured; step 1 and the rerun after the fix confirm or refute it. `menu-parity.mjs` already solves it with `BOOT_READY` and `wait_for_text`: wait up to 15 s for the footer's `Claude Sonnet`, then settle.
  3. **Wait before each snapshot too,** with a time limit, for what that snapshot checks: the `Resumed at` marker and the startup warning (or Core's collapsed `? warning notice`), the submitted prompt, the recalled prompt, the `lifecycle parity ack` reply and its notice, and the compaction label. Capture the compaction label before the mock's 4 s reply ends it. When a wait runs out, still take the snapshot, so `checkLifecycleParity` reports what is missing. Do not remove or loosen any of its checks.
  4. **Test the same Pi on both sides.** Pass native a `PI_BIN` wrapper around `piCli`, as `captureMenuParity` does. Today `captureLifecycleParity` sets none, so native may start a different Pi from the one under test.
  5. **Red test first,** in `tests/tools/lifecycle-parity.test.mjs`: export `runSteps` and drive a small stub program that prints nothing for 3 s, discards input that arrived before then, paints `Claude Sonnet`, and echoes later keys. Assert that the first snapshot shows the footer and that the first key sent is echoed. It fails today because the driver stops waiting at 1.6 s.
  6. **Sort what is still red.** A failure on `native` alone is a class 2 defect that must be fixed here, with a failing Go test first, because this gate must pass. If `Original Pi` fails, build this tree's CLI as `.github/workflows/native-tui-visual.yml` does (`npm ci --ignore-scripts --no-audit --no-fund`, then `node scripts/fork-build.mjs`, in `forks/pi`) and run again. If one of the other three `storybook:check` commands is red, fix it when the cause is inside the fences.
  7. **Report a `trunk` obstacle only** when a failure remains whose fix is outside the fences. Give the failing lines, the side, the CLI path and the commit. A red check on the unchanged tree is not enough by itself.
- **Gates:** two consecutive full `npm run storybook:lockstep` runs with zero drive errors and identical diff counts per scenario (the command exits 0 only when every scenario passes; non-zero exit is expected while class-3 unsettled diffs or listed class-2 defects, such as the picker borders in [`OQ-SB1`](./owner-decisions.md#decision-ledger), remain), plus passing `node --test tests/tools/lockstep-parity.test.mjs tests/tools/lifecycle-parity.test.mjs`, `npm run test:native-tui`, and `npm run storybook:check`.
- **Fences:** no change to Core's appearance, no edit under `forks/pi`, and no design-document edits in the implementation commit. The verify seat may edit the matcher, its state plumbing and tests, the accepted-difference rules and baseline, `tools/storybook/lifecycle-parity.mjs` and its test, storybook output the check reports as stale, and the harness or Native code and tests needed to resolve defects found by the runs.
- **Commit:** `test(storybook): record the first full lockstep parity baseline`

### Task s10: Update the reference pages

- **After:** s9
- **Seat:** docs
- **Waits on questions:** none
- **Criteria:**
  - **c1:** These pages match the shipped behavior:
    - `docs/reference/native-tui-daily-driver/daily-driver-workflows.md`: messages held during compaction, send-now states, the remappable follow-up key and startup diagnostics. Its queueing section is already out of date: it says `Alt+Up` is ignored when the editor has text, and that `Esc` leaves the queue alone. Correct both, and check the page's symbol names.
    - `docs/reference/native-tui-daily-driver/activity-and-mouse.md`: rows that appear while arguments stream, nested calls, and Pi's durations.
    - `docs/reference/native-tui-daily-driver/power-user-navigation.md`: sideways scrolling in `/tree`.
    - `docs/reference/ui-storybook.md`: a section on the lockstep gate, which the page does not mention: its command, output, captures, masking, rule fields, and how to run one scenario with `--only`.
  - Do not edit `docs/design/` or `roadmap.md`. Retiring the design and this plan, and updating the roadmap, belong to the design seat.
- **Gates:** every relative link resolves, and every symbol named exists (`rg`).
- **Commit:** `docs(reference): describe the lockstep gate and native queueing`

## Don't

- Don't add an `abort_compaction` command or any other RPC change. The design rejects it, and `abort` already cancels compaction.
- Don't raise timeouts to fix lost keys. Wait for the ready screen instead: startup time varied threefold between runs.
- Don't accept a difference to turn a scenario green. A rule needs a decision that already exists.

Cheap choices, left to the implementer: helper names, how masking is written, the text of the bash gate's printed line, and the layout of the baseline document.
