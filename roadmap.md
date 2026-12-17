# Roadmap

**Reconciled:** 2026-12-17

Prioritize fixing the high-priority `pi-session-search` worker CPU spin (`MATT-PI-2`), then ship a generic [UI Storybook](docs/design/ui-storybook.md) visual review harness — ahead of compaction economics, extension-point extraction/upstreaming, and external cutover waits. Throughout every milestone, prefer minimal core changes and upstream-idiomatic Pi extension points so customizations can move out of the fork into extensions once proven working. This page owns ordering and the reasons for it; linked files own state, open questions, and verification.

## Worker CPU spin fix (`MATT-PI-2`)

1. [Bound Buffer.indexOf scans in pi-session-search readIndexLines](forks/pi-session-search/src/index-lines.ts) —
   queued at the top of the `tillr` drain (`MATT-PI-2`), because `readIndexLines` scans the full 64 KiB buffer per quoted string (`__memchr_avx2`), burning ~2%+ of jail CPU in `WorkerThread`s.

   - **Action:** bound `buf.indexOf` calls to `buf.subarray(i, count)` / `buf.subarray(i, end)` in [`forks/pi-session-search/src/index-lines.ts`](forks/pi-session-search/src/index-lines.ts) and add linear-scaling + tail-read regression tests.
   - **Evidence:** `forks/pi-session-search` unit tests pass with `O(count)` scanning verified.

## UI Storybook

2. [Build a generic UI Storybook and visual review harness](docs/design/ui-storybook.md) —
   so every UI surface (`status-bar`, `pi-native-tui` Markdown/diffs/pickers, `pi-subagents`, `pi-manage-todo-list`) can be reviewed visually in SVG/HTML and optional PNG screenshots from real renderers.

   - **Action:** settle [`OQ-US1`](docs/design/ui-storybook.md#OQ-US1)–[`OQ-US2`](docs/design/ui-storybook.md#OQ-US2) and build the Go/TS fixture runners + [`docs/storybook/index.html`](./docs/storybook/index.html) generator.
   - **Evidence:** `npm run storybook:build` regenerates [`docs/storybook/index.html`](./docs/storybook/index.html) from real Go and TS renderers with deterministic stories across `80`/`120`/`160` columns.

## Compaction economics

3. [Add cache-preserving compaction summaries on approved routes](docs/design/cached-compaction.md) —
   after the UI Storybook milestone so compaction changes land on top of a fast, daily-driver UI.

## Upstreaming and extension-point extraction

4. [Extract fork customizations into extensions behind upstreamable Pi core hooks](extensions/) —
   after the UI and compaction milestones, because we want every capability proven working end-to-end first before refactoring it into minimal, upstream-idiomatic core extension points.

   - **Action:** extend Pi's extension API in a way consistent with upstream's architecture, move custom behavior out of [`forks/pi`](forks/pi) into [`extensions/`](extensions/), and keep only minimal, clean extension-hook patches in the core fork for upstreaming.
   - **First stop:** audit [`forks/pi`](forks/pi) patch commits to separate upstreamable core extension hooks from feature logic that can live in extensions.
   - **Evidence:** custom behaviors run identically from [`extensions/`](extensions/), the core diff shrinks to minimal upstream-idiomatic extension points, and product/fork suites pass.

## External waits

5. [Finish the consuming workspace cutover](yolo-packs/pi-fork-extensions/pack.json) — waiting
   on the external consumer workspace, because the product pack now owns all six fork declarations and the host-only guarded package list, so duplicated personal declarations and rollback copies can be retired after one verified consumer cycle.

   - **Action:** switch the external consumer from its duplicated fork entries to the product pack, remove its duplicate host-only guard list, and delete the legacy product copies and rollback paths once the consumer verification cycle passes.
   - **Wait:** keep rollback copies until the downstream adapter update below and final license/provenance sign-off clear; the consumer workspace owns the change.
   - **Evidence:** the external pack validates against [`yolo-packs/pi-fork-extensions/pack.json`](./yolo-packs/pi-fork-extensions/pack.json) with no duplicate fork declarations, a host launch still loads `pi-automode` only in the guarded posture, and no old product copies remain.

6. [Update the downstream automation adapter to product-owned manifests](bin/pi-forks.list) —
   after the cutover cleanup, because its two adapter paths are the last consumer that still reads the old pack locations.

   - **Action:** keep [`bin/pi-forks.list`](./bin/pi-forks.list) and `bin/pi-forks build-pi` compatible, and move the adapter's pack reads to [`extensions/pack.json`](./extensions/pack.json), [`yolo-packs/pi-fork-extensions/pack.json`](./yolo-packs/pi-fork-extensions/pack.json), [`yolo-packs/pi-fork/pack.json`](./yolo-packs/pi-fork/pack.json), and the product `patch/*` refs instead of the old personal pack paths.
   - **Wait:** paused with the external adapter owner until its campaign resumes; no product-side blocker.
   - **Evidence:** the adapter builds the same agent directory from the product manifests, reads all seven `patch/*` refs, and no longer references old pack paths.
