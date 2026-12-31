---
name: automode-diagnostics
description: Diagnose unexpected pi-automode decisions from active state, effective rules, and observability logs. Use when auto mode blocks a safe action, allows an unsafe action, or needs a narrowly scoped rule correction.
---

# Automode diagnostics

Use this skill to investigate a pi-automode decision. Read [Agent diagnostics](../../docs/diagnostics.md), [Classifier flow](../../docs/automode-classifier-flow.md), [Defaults](../../docs/defaults.md), and [Observability logging](../../docs/observability-logging.md) before you change configuration.

## Safety rules

- Investigate before you edit configuration.
- Do not evade a denial with another tool, path, or disabled safety control.
- Do not weaken a rule only to make one action pass.
- Do not print credentials, tokens, private keys, signed URLs, or sensitive tool input.
- Preserve unrelated working-tree and configuration changes.
- Do not run an unsafe rejected action because auto mode is off.

`automode_inspect` is read-only. It cannot change auto mode or configuration. Its output is model-visible and omits denial reasons and action payloads. Treat truncated output as incomplete.

## Investigation

1. Call `automode_inspect` with `status`, `config`, and `denials`.
2. Read the reported log path only when observability logging is enabled.
3. Use the denial timestamp, enforcement kind, and tool name to locate the relevant decision entry.
4. Inspect a decision reason only after you verify that it cannot contain sensitive input.
5. Identify the enforcement layer before you propose a change:
   - `permissions.deny` and `permissions.ask` are local rules.
   - `deterministic-hard-deny` is extension code.
   - `read-only` is a local allow.
   - `classifier` is a model decision.
6. Do not tune classifier rules to solve a permission or deterministic denial.

For a classifier decision, use the effective configuration and the logged classifier metadata when available. Do not dump full prompts or raw responses. They can contain session context and tool input.

## Configuration correction

Only change configuration when the user explicitly requests a correction.

1. Explain the proposed narrow change and ask the user to edit safety-control settings themselves.
2. Do not attempt these writes with model tools: hard denials apply even in manual mode.
3. Ask the user to validate JSON and the exact diff, then run `/automode reload`.
4. Inspect status/config; retry a safe action only when explicitly requested.

When a correction replaces a rule list, check whether it retains `$defaults`. Keep unrelated protections. Test the corrected non-secret case, the secret-bearing variant, an unapproved destination, and an unrelated hard-deny case.

## Report

Report:

- the active configuration and log paths;
- the decision timestamp, ID, and enforcement layer;
- the evidence for the decision;
- the proposed or applied narrow change;
- validation performed and expected regression cases;
- remaining uncertainty; and
- whether auto mode is enabled.

Report OFF as manual approval, not disabled protection. ON restores automatic review.
