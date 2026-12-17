# Roadmap

**Reconciled:** 2026-12-17

Prioritize interactive UI reliability and performance foundations first — local self-profiling,
rock-solid scroll stability, and a 60 FPS frame budget (with native acceleration / event-loop
isolation evaluated on hard numbers) — ahead of compaction economics, license cleanup,
extension-point extraction/upstreaming, and external cutover waits. Throughout every milestone,
prefer minimal core changes and upstream-idiomatic Pi extension points so customizations can
move out of the fork into extensions once proven working. This page owns ordering and the
reasons for it; linked files own state, open questions, and verification.

## UI responsiveness and reliability

1. [Ratchet down the four temporary Tier 1 hotspot ceilings](tests/perf/budgets.mjs) — first so
   the self-profiling harness enforces its strict zero-waste targets (`0`/`1`) rather than
   temporary baseline ceilings.

   - **Action:** eliminate the four pre-existing hotspots guarded by `TIER1_BASELINE_CEILINGS`
     in [`tests/perf/budgets.mjs`](./tests/perf/budgets.mjs) (idle `fs.*Sync`/`readdir` calls,
     `childRenderVersionCalls` on transcript updates, `resolveModelDisplayName` hot-path
     `statSync` calls, and redundant `buildSessionProjection` calls per turn boundary) and
     remove each override as it reaches `TIER1_BUDGETS`.
   - **First stop:** inspect `TIER1_BASELINE_CEILINGS` in
     [`tests/perf/budgets.mjs`](./tests/perf/budgets.mjs) and the four scenarios in
     [`tests/perf/tier1-scenarios.test.mjs`](./tests/perf/tier1-scenarios.test.mjs).
   - **Evidence:** `TIER1_BASELINE_CEILINGS` is empty or removed and `npm run test:perf` passes
     against `TIER1_BUDGETS` alone.

2. [Guarantee scroll-position stability under every concurrent mutation](docs/design/scroll-stability.md) —
   **BUILT** (`215f14d6f` promoted the permanent 12-mutation chaos-matrix test [`tests/perf/scroll-stability-chaos.test.mjs`](./tests/perf/scroll-stability-chaos.test.mjs) into `npm test` and fixed resume/notice edge cases). Remaining: graduate to a system doc.

3. [Hit the interactive 60 FPS frame budget via structural UI isolation](docs/design/interactive-frame-budget.md) —
   `>4ms` per-component render attribution and 60/30 FPS budget evaluation landed (`6693001e7`); next is completing `interactive-frame-budget-plan.md` and building the out-of-process native RPC TUI, because component-level JS fixes alone cannot prevent main-thread extension blocking or 700 MB V8 GC pauses from freezing typing and scrolling (see the 4 parallel spike results in
   [native TUI architecture research](docs/research/native-tui-architecture.md#4-measured-parallel-spike-results-2026-12-16):
   Spike 3 out-of-process native RPC TUI held `0.27ms` p95 with `0` stalls and zero V8 GC during
   4×250ms Node freezes; Spike 2 `worker_threads` dropped p99 `250.7ms → 18.4ms` with `0` stalls
   but kept V8 GC on the UI thread; Spike 1 N-API paint alone does not isolate stalls).

## Compaction economics

4. [Add cache-preserving compaction summaries on approved routes](docs/design/cached-compaction.md) —
   after the UI responsiveness milestone so compaction changes land on top of a fast,
   regression-guarded TUI.

## Publication cleanup

5. [Reimplement the footer pieces derived from pi-archimedes](extensions/footer.ts) — after the
   active UX/perf work, because the repository removed the `pi-archimedes` fork tree and keeps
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

6. [Extract fork customizations into extensions behind upstreamable Pi core hooks](extensions/) —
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

7. [Finish the consuming workspace cutover](yolo-packs/pi-fork-extensions/pack.json) — waiting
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

8. [Update the downstream automation adapter to product-owned manifests](bin/pi-forks.list) —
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
