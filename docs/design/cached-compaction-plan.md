---
title: "Plan seed: cache-preserving compaction"
date: 2026-12-15
status: draft
stage: DESIGN
depends-on:
  - cached-compaction.md
next: "Complete this plan against the repository tree, then implement."
tags: [pi, compaction, prompt-cache, telemetry, plan]
summary: "Seed only: implementation facts and checks that surfaced while designing cache-preserving compaction; not a hand-off while the design is open."
---

# Plan seed: cache-preserving compaction

**Status:** 2026-12-15 — seeded during design; not a hand-off, and incomplete until the
[cached-compaction design](cached-compaction.md) is accepted and a planner has completed the seed.
The design wins on behavior; this seed holds only material that surfaced while arguing it.

## What surfaced

- **Core injection point.** Manual, threshold and overflow compaction currently meet in the
  coding-agent core's default compaction path. Extension-provided summaries return through
  `session_before_compact`, bypassing the default preflight, bounded recovery and summary
  settings; the new strategy therefore belongs inside the default path.
- **Current summary machinery differs from PR #10577.** The fork has `SummaryRequestBudget`,
  bounded/multi-stage recovery, `targetTokens`, `summaryMaxTokens`, summary thinking settings
  and output-cap recovery. The old PR's single request, `0.8 × reserveTokens` cap and cost
  estimate cannot be copied unchanged; the plan must fit the current settings and lifecycle.
- **Exact-request capture.** The core builds the next-turn request through the projection,
  transform context hooks, forced system prompt projection, hidden tool declarations and
  provider payload hooks. The plan should identify where the last successful provider payload
  can be captured in memory and compared with the rebuilt summary request without persisting
  content. Extension ordering can change the payload after an early capture.
- **Wire identity.** Custom model selectors send a `wire_id` and responses record the base
  model. Existing response matching uses `(model.wireId ?? model.id)`, but selector changes
  between two routes sharing a wire id may not appear in model-change entries. A route identity
  separate from the wire model is needed for warm evidence and approvals.
- **No generic model compatibility field.** Current model configuration lowers only
  `strict_tools` and `openrouter_routing` into Pi compat. The plan must choose where approved
  route records live and how they reach the model runtime; modifying the built-in catalog could
  also apply one flag to every endpoint selector, which the design forbids. Check the model-list
  merge and settings-overlay path before deciding.
- **Four current route families.** The active configuration has multiple OpenRouter selectors
  plus the fixed Floor, Codex models on `openai-codex-responses`, meta models on
  `openai-responses`, and Bedrock models. The first release's warm-evidence and exact-prefix
  checks must be tested against their real adapters; a provider name is not proof of cache
  behavior or lifetime. Current OpenRouter rows do not declare a prompt-cache lifetime.
- **Existing telemetry.** The fork's performance log has producer `summary_*` marks and the API
  performance recorder has transport attempt timings/usage; their compaction operation ids do
  not yet join cleanly. The plan needs one correlation id across plan, summary attempt,
  transport attempt and checkpoint details without logging content. Unsupported transports
  already emit coverage gaps and must not be reported as timed.
- **Session and history ownership.** Existing compaction code owns checkpoint persistence,
  raw-record retention, fit validation and extension result usage. Any new failed-attempt usage
  must enter the existing checkpoint/system accounting once; telemetry remains diagnostic.
- **Existing cache warming.** The fork already has cache-warming decisions and refreshes. A
  warmed cache event must identify the same route to extend freshness; do not add a second
  warmer or timer.

## Candidate source notes

The design reviewed extracted npm sources for the candidate versions named in
[cached-compaction.md §6](cached-compaction.md#6-what-other-implementations-teach-us). Useful
implementation references to re-open while planning:

- `pi-cached-compaction`: captured transcript/payload and `onPayload` byte-prefix comparison,
  boundary quoting of the first kept message, and fallback to the default path. Its mismatch
  trace includes content and must not be copied.
- `@nijaru/pi-provider-compaction`: strict serializer/prefix validation, summary output checks,
  failed-attempt usage combination and branch/route invalidation; its provider leases and native
  checkpoint layers are deferred.
- `pi-prefix-cache-compaction` and `pi-compaction-cache`: explicit request-shape verification and
  provider transport trade-offs; neither transport replacement nor request persistence is
  adopted.
- `pi-cache-keeper`, `pi-cachepoint` and `pi-cached-compaction`: cache-lifetime assumptions,
  pre-expiry timers and provider schedules. Only the TTL metadata and no-fallback-on-expiry
  ideas survive into this design.

## Checks for the planner

- Locate the exact core point where a compaction preparation, selected route, thinking level,
  last captured provider request and current projection are all available together.
- Check how forced prompts, hidden tool declarations, provider payload hooks and extension
  ordering affect the last-request capture and comparison; determine how to test mismatch
  without content logging.
- Design the route descriptor/fingerprint and approval lookup against current model lists
  and Pi settings; resolve how custom `wire_id` selectors and the Floor alias are represented.
- Plan the telemetry schema, correlation id, bounded writer/rotation and report command together
  with existing `summary_*` and API attempt records. Decide whether session `details` needs a
  new schema version.
- Plan the manual route-probe harness with a fake cached provider for deterministic tests and a
  small real-provider path that is explicitly invoked, records no content, and cancels safely.
- Test the invariants in the design: unapproved route never sends; request-prefix mismatch skips
  before send; no system message is inserted; output validation rejects each bad terminal
  shape; failed usage combines once; branch/model/build changes invalidate; warm misses suspend
  a route; report grouping never conflates warm-eligible and all attempts.
- Check whether this implementation lives on the core fork series or an extracted package before
  planning the code layout.

## Boundaries

No behavior decision lives in this seed. It approves no implementation, route probe, provider
call or fork move. The design rulings are recorded in [cached-compaction.md](cached-compaction.md#decision-ledger), and this seed is ready for a planner to complete against the tree.
