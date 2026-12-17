# Roadmap

**Reconciled:** 2026-12-17

Prioritize bringing [`pi-native-tui`](yolo-packs/pi-native-tui/pack.json) to daily-driver parity with calm 24-bit typography and a semantic extension protocol — building on the shipped Tier 1 hotspot ratchets, scroll-stability guarantees, and 60 FPS out-of-process RPC shell — ahead of compaction economics, license cleanup, extension-point extraction/upstreaming, and external cutover waits. Throughout every milestone, prefer minimal core changes and upstream-idiomatic Pi extension points so customizations can move out of the fork into extensions once proven working. This page owns ordering and the reasons for it; linked files own state, open questions, and verification.

## Native TUI daily driver and semantic extension protocol

1. [Bring pi-native-tui to daily-driver parity with 24-bit typography and a semantic extension protocol](docs/design/native-tui-daily-driver.md) —
   first, ahead of compaction economics, to turn the shipped 60 FPS out-of-process Go shell into a daily-driver TUI with Proto 3 (`bubbletea/v2` + our O(1) `internal/viewport`), backtick-free shaded code blocks, calm 24-bit typography, structured diffs/pickers, and an intent-based extension RPC protocol with minimal upstreamable core hooks (with Mermaid rendering deferred to the bottom of the backlog).

   - **Action:** execute Tasks `n1`–`n6` in [`native-tui-daily-driver-plan.md`](docs/design/native-tui-daily-driver-plan.md) via `tillr` at `2/1` concurrency (grounded in [`native-tui-ux-and-protocol.md`](docs/research/native-tui-ux-and-protocol.md)).
   - **First stop:** run Task `n1` in [`docs/design/native-tui-daily-driver-plan.md`](./docs/design/native-tui-daily-driver-plan.md) (offline vendoring + `-mod=vendor` build wiring).
   - **Evidence:** `pi-native-tui` passes `60fps-pass` with daily-driver Markdown/diffs/pickers and runs forked extensions via semantic primitives (with ANSI-line fallback for unported extensions).

## Compaction economics

2. [Add cache-preserving compaction summaries on approved routes](docs/design/cached-compaction.md) —
   after the native TUI daily-driver milestone so compaction changes land on top of a fast,
   daily-driver UI.

## Publication cleanup

3. [Reimplement the footer pieces derived from pi-archimedes](extensions/footer.ts) — after the
   active UX/perf work (and aligned with the semantic footer primitive in milestone 1), because the repository removed the `pi-archimedes` fork tree and keeps
   only its MIT attribution for the ported footer, so a clean-room rewrite retires that port
   while preserving behavior.

   - **Action:** rewrite the footer code that came from `pi-archimedes` in
     [`extensions/footer.ts`](./extensions/footer.ts) (including the inlined helpers, the `PI_ARCHIMEDES_LOG` compatibility
     hook, and the legacy `archimedes.sessionName` reading noted in [`extensions/turn-bell.ts`](./extensions/turn-bell.ts)),
     keeping observable behavior covered by the footer tests and the new footer memoization.
   - **First stop:** compare the footer's behavior tests in `tests/extensions/` with the ported
     pieces and write failing tests for any behavior that must stay.
   - **Evidence:** footer tests pass against the clean-room implementation, the removed upstream
     tree is no longer referenced in active code, and [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md) keeps the historical
     attribution required for copies published before the rewrite.

## Upstreaming and extension-point extraction

4. [Extract fork customizations into extensions behind upstreamable Pi core hooks](extensions/) —
   after the UI, compaction, and publication milestones, because we want every capability proven
   working end-to-end first before refactoring it into minimal, upstream-idiomatic core
   extension points.

   - **Action:** extend Pi's extension API in a way consistent with upstream's architecture, move
     custom behavior out of [`forks/pi`](forks/pi) into [`extensions/`](extensions/), and keep
     only minimal, clean extension-hook patches in the core fork for upstreaming.
   - **First stop:** audit [`forks/pi`](forks/pi) patch commits to separate upstreamable core
     extension hooks from feature logic that can live in extensions.
   - **Evidence:** custom behaviors run identically from [`extensions/`](extensions/), the core
     diff shrinks to minimal upstream-idiomatic extension points, and product/fork suites pass.

## External waits

5. [Finish the consuming workspace cutover](yolo-packs/pi-fork-extensions/pack.json) — waiting
   on the external consumer workspace, because the product pack now owns all six fork
   declarations and the host-only guarded package list, so duplicated personal declarations and
   rollback copies can be retired after one verified consumer cycle.

   - **Action:** switch the external consumer from its duplicated fork entries to the product
     pack, remove its duplicate host-only guard list, and delete the legacy product copies and
     rollback paths once the consumer verification cycle passes.
   - **Wait:** keep rollback copies until the downstream adapter update below and final
     license/provenance sign-off clear; the consumer workspace owns the change.
   - **Evidence:** the external pack validates against
     [`yolo-packs/pi-fork-extensions/pack.json`](./yolo-packs/pi-fork-extensions/pack.json) with no duplicate fork declarations, a host launch
     still loads `pi-automode` only in the guarded posture, and no old product copies remain.

6. [Update the downstream automation adapter to product-owned manifests](bin/pi-forks.list) —
   after the cutover cleanup, because its two adapter paths are the last consumer that still
   reads the old pack locations.

   - **Action:** keep [`bin/pi-forks.list`](./bin/pi-forks.list) and `bin/pi-forks build-pi` compatible, and move the
     adapter's pack reads to [`extensions/pack.json`](./extensions/pack.json),
     [`yolo-packs/pi-fork-extensions/pack.json`](./yolo-packs/pi-fork-extensions/pack.json), [`yolo-packs/pi-fork/pack.json`](./yolo-packs/pi-fork/pack.json), and the product
     `patch/*` refs instead of the old personal pack paths.
   - **Wait:** paused with the external adapter owner until its campaign resumes; no product-side
     blocker.
   - **Evidence:** the adapter builds the same agent directory from the product manifests, reads
     all seven `patch/*` refs, and no longer references old pack paths.
