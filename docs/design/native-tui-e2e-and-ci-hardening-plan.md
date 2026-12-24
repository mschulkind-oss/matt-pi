---
title: "Plan: Native TUI real-RPC E2E testing, chaos verification, and CI parity hardening"
status: accepted
stage: DECIDED
stage-since: 2026-12-24
planning-actions: none
depends-on:
  - native-tui-e2e-and-ci-hardening.md
tags: [pi, tui, native-tui, e2e, chaos, testing, storybook, ci, plan]
summary: "Close D5 by adding and guarding Storybook pull-request coverage, verify the targeted workflow contract, and reconcile the design record with the resulting shipped evidence."
---

# Plan: Native TUI E2E and CI hardening

## Scope

The parent design records decisions D1-D4 as shipped and verified. This plan does not recreate or modify those layers. It implements the only remaining design decision, D5: make a pull request that changes only the committed Storybook gallery run the authoritative Native TUI gate, and make the workflow regression test fail if that coverage is removed.

The coverage is specifically `pull_request.paths`, not a repository-wide or substring match against the workflow. Main-branch `push.paths`, `workflow_dispatch`, the five ordered gate commands, process cleanup, race testing, and durable artifact behavior remain unchanged. Task dependencies are explicit so the regression test is written before the workflow is repaired and the design is updated only after verification. Because the repository's `before-merge` landing gate (`config/tillr/gate-policy.json`) runs `forks-meta-tests` (`npm run test:forks`, including `tests/test_ci_workflows.py`) on every landed commit, this plan adopts a **designer staging decision (owner may overturn)** recorded under `D5` in the parent design: Task s1 marks the new live-workflow assertion with `@unittest.expectedFailure` so the red pre-fix state is proven without breaking trunk, and Task s2 removes `@unittest.expectedFailure` in the same commit that adds `'docs/storybook/**'` to `pull_request.paths` (chosen by the designer over exempting a red commit from the `before-merge` gate or collapsing Task s2 into Task s1).

## Tasks

### Task s1: Add a scoped failing PR-trigger regression assertion

- **After:** item-design-design-native-tui-e2e-and-ci-hardening
- **Seat:** test-write
- **Waits on questions:**
- **Criteria:**
  - **c1:** Update `tests/test_ci_workflows.py` with an assertion that isolates the `pull_request:` block in `.github/workflows/native-tui-visual.yml` and requires `'docs/storybook/**'` inside that block, decorated with `@unittest.expectedFailure` until Task s2 adds the path to `pull_request.paths` (designer staging decision under `D5`; owner may overturn).
  - The assertion must reject a workflow where the path exists only under `push.paths`; a whole-file `assertIn` is insufficient.
  - Keep the existing checks for the single authoritative workflow, its five gate commands, Chromium setup, Storybook tooling trigger, and artifact upload intact.
  - Verify with `python3 -m unittest tests/test_ci_workflows.py -v` that the new assertion fails as an expected failure (`expected failures=1`) against the current workflow while the module exits 0 so the `before-merge` `forks-meta-tests` gate passes (`unittest` fails with `unexpected success` if the assertion passes prematurely).
  - Do not edit `.github/workflows/native-tui-visual.yml` in this task, do not change unrelated CI tests, and do not introduce a YAML dependency solely for this structural guard.

### Task s2: Close the Storybook-only pull-request trigger gap

- **After:** s1
- **Seat:** edit
- **Waits on questions:**
- **Criteria:**
  - **c1:** Add `'docs/storybook/**'` to `pull_request.paths` in `.github/workflows/native-tui-visual.yml`, matching the existing entry under `push.paths`, and remove the temporary `@unittest.expectedFailure` decorator from the `pull_request:` Storybook gallery assertion in `tests/test_ci_workflows.py` in the same commit so the guard passes strictly (`unittest` would otherwise fail with `unexpected success`).
  - Preserve every other trigger, the workflow concurrency policy, the five ordered checks, and artifact upload behavior.
  - Keep `native-tui-visual.yml` as the sole Native TUI workflow; do not recreate `native-tui-qa.yml`.

### Task s3: Verify the D5 workflow contract

- **After:** s2
- **Seat:** test-run
- **Waits on questions:**
- **Criteria:**
  - **c1:** Run the targeted Python workflow regression module (`python3 -m unittest tests/test_ci_workflows.py -v`) and report that all tests pass with zero expected failures and zero skipped tests.
  - Inspect the resulting `push:` and `pull_request:` path blocks to confirm both contain `docs/storybook/**`, while the workflow still contains all five required commands and the artifact upload step.
  - Do not rerun the whole Native TUI suite: D1-D4 are already recorded as verified in the parent design, and this change is workflow structure plus its structural test.

### Task s4: Reconcile and graduate the design record

- **After:** s3
- **Seat:** docs
- **Waits on questions:**
- **Criteria:**
  - **c1:** Update `docs/design/native-tui-e2e-and-ci-hardening.md` from a mixed shipped/intended account to the verified result: D5 is built, the `pull_request.paths` warning is removed or rewritten as resolved, and the shipped PR coverage explicitly includes `docs/storybook/**`.
  - Record the targeted verification used for D5 and retain the existing D1-D4 evidence rather than inventing new results.
  - Advance the design only through the repository's established graduation convention after the workflow and regression test prove the final tree; do not claim `BUILT` or graduation before verification.
  - Keep this companion plan at `status: accepted`, `stage: DECIDED`, with `planning-actions: none` and its dependency on the parent design.

## Verification

The required D5 check is the workflow regression module:

```bash
python3 -m unittest tests/test_ci_workflows.py -v
```

Task s3 also performs a focused structural read of the final workflow. The parent design's recorded real-RPC PTY, Go `-race`, and Storybook parity checks are accepted baseline evidence; they are not repeated merely to validate the pull-request path filter.
