# Roadmap

**Reconciled:** 2026-12-15

Prioritize work that keeps the published product self-contained and license-clean. This page owns
ordering and the reasons for it; linked documents own their details and verification.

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
