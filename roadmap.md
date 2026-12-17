# Roadmap

**Reconciled:** 2026-12-17

Prioritize finishing [`pi-native-tui`](yolo-packs/pi-native-tui/pack.json) daily-driver parity and fixing the high-priority `pi-session-search` worker CPU spin (`MATT-PI-2`), then design and ship our own purpose-built [status bar](docs/design/status-bar.md) alongside a generic [UI Storybook](docs/design/ui-storybook.md) visual review harness — ahead of compaction economics, extension-point extraction/upstreaming, and external cutover waits. Throughout every milestone, prefer minimal core changes and upstream-idiomatic Pi extension points so customizations can move out of the fork into extensions once proven working. This page owns ordering and the reasons for it; linked files own state, open questions, and verification.

## Native TUI daily driver and semantic extension protocol

1. [Bring pi-native-tui to daily-driver parity with 24-bit typography and a semantic extension protocol](docs/design/native-tui-daily-driver.md) —
   first, to finish turning the shipped 60 FPS out-of-process Go shell into a daily-driver TUI with Proto 3 (`bubbletea/v2` + our O(1) `internal/viewport`), backtick-free shaded code blocks, calm 24-bit typography, structured diffs/pickers, and an intent-based extension RPC protocol with minimal upstreamable core hooks (with Mermaid rendering deferred to the bottom of the backlog).

   - **Action:** execute Tasks `n1`–`n6` in [`native-tui-daily-driver-plan.md`](docs/design/native-tui-daily-driver-plan.md) via `tillr` at `2/1` concurrency (grounded in [`native-tui-ux-and-protocol.md`](docs/research/native-tui-ux-and-protocol.md)).
   - **First stop:** finish remaining Tasks `n4`–`n6` in [`docs/design/native-tui-daily-driver-plan.md`](./docs/design/native-tui-daily-driver-plan.md).
   - **Evidence:** `pi-native-tui` passes `60fps-pass` with daily-driver Markdown/diffs/pickers and runs forked extensions via semantic primitives (with ANSI-line fallback for unported extensions).

## Worker CPU spin fix (`MATT-PI-2`)

2. [Bound Buffer.indexOf scans in pi-session-search readIndexLines](forks/pi-session-search/src/index-lines.ts) —
   queued at the top of the `tillr` drain (`MATT-PI-2`), because `readIndexLines` scans the full 64 KiB buffer per quoted string (`__memchr_avx2`), burning ~2%+ of jail CPU in `WorkerThread`s.

   - **Action:** bound `buf.indexOf` calls to `buf.subarray(i, count)` / `buf.subarray(i, end)` in [`forks/pi-session-search/src/index-lines.ts`](forks/pi-session-search/src/index-lines.ts) and add linear-scaling + tail-read regression tests.
   - **Evidence:** `forks/pi-session-search` unit tests pass with `O(count)` scanning verified.

## Purpose-built status bar and UI Storybook

3. [Design and build our own purpose-built status bar](docs/design/status-bar.md) —
   using `pi-archimedes`, Starship, and `tmux`/`lualine` as inspiration rather than a 1:1 clean-room port of the 1,830-line [`extensions/footer.ts`](./extensions/footer.ts), emitting semantic `metricsBar` primitives for `pi-native-tui` and calm ANSI lines for classic Pi.

   - **Action:** review [status-bar-preview.html](docs/storybook/status-bar-preview.html), settle [`OQ-SB1`](docs/design/status-bar.md#OQ-SB1)–[`OQ-SB3`](docs/design/status-bar.md#OQ-SB3), then implement and retire the `pi-archimedes` port in [`extensions/footer.ts`](./extensions/footer.ts) (while keeping historical attribution in [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md) if required for prior releases).
   - **Evidence:** pure `planStatusBar` tests pass, both `pi-native-tui` and classic Pi render cleanly, and `pi-archimedes` code is gone from active source.

4. [Build a generic UI Storybook and visual review harness](docs/design/ui-storybook.md) —
   alongside the status bar work, so every UI surface (`status-bar`, `pi-native-tui` Markdown/diffs/pickers, `pi-subagents`, `pi-manage-todo-list`) can be reviewed visually in SVG/HTML and optional PNG screenshots from real renderers.

   - **Action:** settle [`OQ-US1`](docs/design/ui-storybook.md#OQ-US1)–[`OQ-US2`](docs/design/ui-storybook.md#OQ-US2) and build the Go/TS fixture runners + `docs/storybook/index.html` generator.
   - **Evidence:** `npm run storybook:build` regenerates `docs/storybook/index.html` from real Go and TS renderers with deterministic stories across `80`/`120`/`160` columns.

## Compaction economics

5. [Add cache-preserving compaction summaries on approved routes](docs/design/cached-compaction.md) —
   after the status bar and UI Storybook milestones so compaction changes land on top of a fast, daily-driver UI.

## Upstreaming and extension-point extraction

6. [Extract fork customizations into extensions behind upstreamable Pi core hooks](extensions/) —
   after the UI and compaction milestones, because we want every capability proven working end-to-end first before refactoring it into minimal, upstream-idiomatic core extension points.

   - **Action:** extend Pi's extension API in a way consistent with upstream's architecture, move custom behavior out of [`forks/pi`](forks/pi) into [`extensions/`](extensions/), and keep only minimal, clean extension-hook patches in the core fork for upstreaming.
   - **First stop:** audit [`forks/pi`](forks/pi) patch commits to separate upstreamable core extension hooks from feature logic that can live in extensions.
   - **Evidence:** custom behaviors run identically from [`extensions/`](extensions/), the core diff shrinks to minimal upstream-idiomatic extension points, and product/fork suites pass.

## External waits

7. [Finish the consuming workspace cutover](yolo-packs/pi-fork-extensions/pack.json) — waiting
   on the external consumer workspace, because the product pack now owns all six fork declarations and the host-only guarded package list, so duplicated personal declarations and rollback copies can be retired after one verified consumer cycle.

   - **Action:** switch the external consumer from its duplicated fork entries to the product pack, remove its duplicate host-only guard list, and delete the legacy product copies and rollback paths once the consumer verification cycle passes.
   - **Wait:** keep rollback copies until the downstream adapter update below and final license/provenance sign-off clear; the consumer workspace owns the change.
   - **Evidence:** the external pack validates against [`yolo-packs/pi-fork-extensions/pack.json`](./yolo-packs/pi-fork-extensions/pack.json) with no duplicate fork declarations, a host launch still loads `pi-automode` only in the guarded posture, and no old product copies remain.

8. [Update the downstream automation adapter to product-owned manifests](bin/pi-forks.list) —
   after the cutover cleanup, because its two adapter paths are the last consumer that still reads the old pack locations.

   - **Action:** keep [`bin/pi-forks.list`](./bin/pi-forks.list) and `bin/pi-forks build-pi` compatible, and move the adapter's pack reads to [`extensions/pack.json`](./extensions/pack.json), [`yolo-packs/pi-fork-extensions/pack.json`](./yolo-packs/pi-fork-extensions/pack.json), [`yolo-packs/pi-fork/pack.json`](./yolo-packs/pi-fork/pack.json), and the product `patch/*` refs instead of the old personal pack paths.
   - **Wait:** paused with the external adapter owner until its campaign resumes; no product-side blocker.
   - **Evidence:** the adapter builds the same agent directory from the product manifests, reads all seven `patch/*` refs, and no longer references old pack paths.
