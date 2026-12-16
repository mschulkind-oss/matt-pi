# Roadmap

**Reconciled:** 2026-12-16

Prioritize work that keeps the published product self-contained, license-clean, and easy to
consume. This page owns ordering and the reasons for it; linked files own details and verification.

## Publication cleanup

1. [Reimplement the footer pieces derived from pi-archimedes](extensions/footer.ts) — first
   because the repository removed the `pi-archimedes` fork tree and keeps only its MIT attribution
   for the ported footer, so a clean-room rewrite retires that port while preserving behavior.

   - **Action:** rewrite the footer code that came from `pi-archimedes` in
     `extensions/footer.ts` (including the inlined helpers, the `PI_ARCHIMEDES_LOG` compatibility
     hook, and the legacy `archimedes.sessionName` reading noted in `extensions/turn-bell.ts`),
     keeping observable behavior covered by the footer tests.
   - **First stop:** compare the footer's behavior tests in `tests/extensions/` with the ported
     pieces and write failing tests for any behavior that must stay.
   - **Evidence:** footer tests pass against the clean-room implementation, the removed upstream
     tree is no longer referenced in active code, and `THIRD_PARTY_NOTICES.md` keeps the historical
     attribution required for copies published before the rewrite.

## Cutover follow-up

2. [Finish the consuming workspace cutover](yolo-packs/pi-fork-extensions/pack.json) — next
   because the product pack now owns all six fork declarations and the host-only guarded package
   list, so the remaining duplicated personal declarations and rollback copies can be retired
   after one verified consumer cycle.

   - **Action:** switch the external consumer from its duplicated fork entries to the product
     pack, remove its duplicate host-only guard list, and delete the legacy product copies and
     rollback paths once the consumer verification cycle passes.
   - **Wait:** keep rollback copies until the downstream adapter update below and final
     license/provenance sign-off clear; the consumer workspace owns the change.
   - **Evidence:** the external pack validates against
     `yolo-packs/pi-fork-extensions/pack.json` with no duplicate fork declarations, a host launch
     still loads `pi-automode` only in the guarded posture, and no old product copies remain.

3. [Update the downstream automation adapter to product-owned manifests](bin/pi-forks.list) —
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
