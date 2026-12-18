# Roadmap

**Reconciled:** 2026-12-18

Prioritize live route verification for cached compaction first, ahead of extension-point extraction/upstreaming and external cutover waits. Throughout every milestone, prefer minimal core changes and upstream-idiomatic Pi extension points so customizations can move out of the fork into extensions once proven working. This page owns ordering and the reasons for it; linked files own state, open questions, and verification.

## Compaction economics

1. [Probe and approve initial production routes for cached compaction](tools/cached-compaction-probe.mjs) —
   first, to validate live cache-read ratios on owner-selected routes before enabling cached compaction in production.

   - **Action:** run bounded manual live probes (`--live --route <provider/selectorId>`) on owner-selected routes, review the emitted content-free probe evidence, and record approved route fingerprints in `cached-compaction-routes.json`.
   - **First stop:** owner selects the first target route and runs `node tools/cached-compaction-probe.mjs --live --route <provider/selectorId>`.
   - **Evidence:** passing `probe` telemetry records (`>= 90%` cache-read ratio after a tool-result turn, `stop` termination, zero tool calls) and owner-recorded route approvals.

## Upstreaming and extension-point extraction

2. [Extract fork customizations into extensions behind upstreamable Pi core hooks](docs/design/upstream-extension-points.md) —
   after the compaction milestone, because we want every capability proven working end-to-end first before refactoring it into minimal, upstream-idiomatic core extension points.

   - **Action:** extend Pi's extension API in a way consistent with upstream's architecture, move custom behavior out of [`forks/pi`](forks/pi) into [`extensions/`](extensions/), and keep only minimal, clean extension-hook patches in the core fork for upstreaming.
   - **First stop:** rule the open questions in [`docs/design/upstream-extension-points.md`](docs/design/upstream-extension-points.md) (`patch/pi` vs upstream `v1.10.0` audit is complete).
   - **Evidence:** custom behaviors run identically from [`extensions/`](extensions/), the core diff shrinks to minimal upstream-idiomatic extension points, and product/fork suites pass.

## External waits

3. [Finish the consuming workspace cutover](yolo-packs/pi-fork-extensions/pack.json) — waiting
   on the external consumer workspace, because the product pack now owns all six fork declarations and the host-only guarded package list, so duplicated personal declarations and rollback copies can be retired after one verified consumer cycle.

   - **Action:** switch the external consumer from its duplicated fork entries to the product pack, remove its duplicate host-only guard list, and delete the legacy product copies and rollback paths once the consumer verification cycle passes.
   - **Wait:** keep rollback copies until the downstream adapter update below and final license/provenance sign-off clear; the consumer workspace owns the change.
   - **Evidence:** the external pack validates against [`yolo-packs/pi-fork-extensions/pack.json`](./yolo-packs/pi-fork-extensions/pack.json) with no duplicate fork declarations, a host launch still loads `pi-automode` only in the guarded posture, and no old product copies remain.

4. [Update the downstream automation adapter to product-owned manifests](bin/pi-forks.list) —
   after the cutover cleanup, because its two adapter paths are the last consumer that still reads the old pack locations.

   - **Action:** keep [`bin/pi-forks.list`](./bin/pi-forks.list) and `bin/pi-forks build-pi` compatible, and move the adapter's pack reads to [`extensions/pack.json`](./extensions/pack.json), [`yolo-packs/pi-fork-extensions/pack.json`](./yolo-packs/pi-fork-extensions/pack.json), [`yolo-packs/pi-fork/pack.json`](./yolo-packs/pi-fork/pack.json), and the product `patch/*` refs instead of the old personal pack paths.
   - **Wait:** paused with the external adapter owner until its campaign resumes; no product-side blocker.
   - **Evidence:** the adapter builds the same agent directory from the product manifests, reads all seven `patch/*` refs, and no longer references old pack paths.
