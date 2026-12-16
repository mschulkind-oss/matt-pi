# Roadmap

**Reconciled:** 2026-12-16

Prioritize interactive UI reliability and performance foundations first — local self-profiling,
rock-solid scroll stability, and a 60 FPS frame budget (with native acceleration / event-loop
isolation evaluated on hard numbers) — ahead of compaction economics, license cleanup, and
external cutover waits. This page owns ordering and the reasons for it; linked files own
state, open questions, and verification.

## UI responsiveness and reliability

1. [Build the self-profiling and perf-regression harness](docs/design/self-profiling-harness.md) —
   first because exercising the real TUI together with every shipped extension locally (Tier 1
   deterministic resource/scaling guards plus Tier 2 `node:inspector` + `pi-profiler` runs)
   unblocks every performance fix and stops regressions from escaping to live sessions.

   Waiting on rulings for `OQ-SP1` (CI placement for Tier 2) and `OQ-SP2` (wiring fork unit
   suites).

2. [Guarantee scroll-position stability under every concurrent mutation](docs/design/scroll-stability.md) —
   next because scroll jumps while reading earlier output are a high-friction live defect, and
   the 12-mutation chaos-matrix test plugs directly into the harness above.

   Waiting on rulings for `OQ-SS1` (`TuiMainScreen` boundary) and `OQ-SS2` (pinning ceiling).

3. [Hit the interactive 60 FPS frame budget via structural UI isolation](docs/design/interactive-frame-budget.md) —
   next because component-level JS fixes alone cannot prevent main-thread extension blocking or
   700 MB V8 GC pauses from freezing typing and scrolling (see the 4 parallel spike results in
   [native TUI architecture research](docs/research/native-tui-architecture.md#4-measured-parallel-spike-results-2026-12-16):
   Spike 3 out-of-process native RPC TUI held `0.27ms` p95 with `0` stalls and zero V8 GC during
   4×250ms Node freezes; Spike 2 `worker_threads` dropped p99 `250.7ms → 18.4ms` with `0` stalls
   but kept V8 GC on the UI thread; Spike 1 N-API paint alone does not isolate stalls).

   Waiting on rulings for `OQ-FB1` (60 vs. 30 FPS gate), `OQ-FB2` (slow-extension attribution
   vs. auto-throttling), and `OQ-FB3` (Spike 3 out-of-process native RPC TUI vs. Spike 2
   `worker_threads` split).

## Compaction economics

4. [Add cache-preserving compaction summaries on approved routes](docs/design/cached-compaction.md) —
   after the UI responsiveness milestone so compaction changes land on top of a fast,
   regression-guarded TUI.

   Waiting on rulings for `OQ-CC1`, `OQ-CC2`, and `OQ-CC3`.

## Publication cleanup

5. [Reimplement the footer pieces derived from pi-archimedes](extensions/footer.ts) — after the
   active UX/perf work, because the repository removed the `pi-archimedes` fork tree and keeps
   only its MIT attribution for the ported footer, so a clean-room rewrite retires that port
   while preserving behavior.

   - **Action:** rewrite the footer code that came from `pi-archimedes` in
     `extensions/footer.ts` (including the inlined helpers, the `PI_ARCHIMEDES_LOG` compatibility
     hook, and the legacy `archimedes.sessionName` reading noted in `extensions/turn-bell.ts`),
     keeping observable behavior covered by the footer tests and the new footer memoization.
   - **First stop:** compare the footer's behavior tests in `tests/extensions/` with the ported
     pieces and write failing tests for any behavior that must stay.
   - **Evidence:** footer tests pass against the clean-room implementation, the removed upstream
     tree is no longer referenced in active code, and `THIRD_PARTY_NOTICES.md` keeps the historical
     attribution required for copies published before the rewrite.

## External waits

6. [Finish the consuming workspace cutover](yolo-packs/pi-fork-extensions/pack.json) — waiting
   on the external consumer workspace, because the product pack now owns all six fork
   declarations and the host-only guarded package list, so duplicated personal declarations and
   rollback copies can be retired after one verified consumer cycle.

   - **Action:** switch the external consumer from its duplicated fork entries to the product
     pack, remove its duplicate host-only guard list, and delete the legacy product copies and
     rollback paths once the consumer verification cycle passes.
   - **Wait:** keep rollback copies until the downstream adapter update below and final
     license/provenance sign-off clear; the consumer workspace owns the change.
   - **Evidence:** the external pack validates against
     `yolo-packs/pi-fork-extensions/pack.json` with no duplicate fork declarations, a host launch
     still loads `pi-automode` only in the guarded posture, and no old product copies remain.

7. [Update the downstream automation adapter to product-owned manifests](bin/pi-forks.list) —
   after the cutover cleanup, because its two adapter paths are the last consumer that still
   reads the old pack locations.

   - **Action:** keep `bin/pi-forks.list` and `bin/pi-forks build-pi` compatible, and move the
     adapter's pack reads to `extensions/pack.json`,
     `yolo-packs/pi-fork-extensions/pack.json`, `yolo-packs/pi-fork/pack.json`, and the product
     `patch/*` refs instead of the old personal pack paths.
   - **Wait:** paused with the external adapter owner until its campaign resumes; no product-side
     blocker.
   - **Evidence:** the adapter builds the same agent directory from the product manifests, reads
     all seven `patch/*` refs, and no longer references old pack paths.
