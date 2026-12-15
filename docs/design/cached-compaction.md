---
title: "Cached summaries extend the live request — on approved routes only"
date: 2026-12-15
status: in-review
stage: DESIGN
next: "Rule OQ-CC1, OQ-CC2 and OQ-CC3; then complete the plan in this repository."
tags: [pi, compaction, prompt-cache, telemetry, design]
summary: "Generate compaction summaries from a byte-identical continuation of the live request, as one trailing user instruction; enable only explicitly approved routes, keep the existing checkpoint and fallback safety, and record content-free evidence sufficient to tune and suspend behavior."
vantage:
  status-chip: true
---

# Cached summaries extend the live request — on approved routes only

**Status:** 2026-12-15. Design only; nothing is implemented. Based on the current Pi fork snapshot, upstream PR #10577, and source review of the candidate packages listed in [§6](#6-what-other-implementations-teach-us).

> **In short.** A compaction summary should read the conversation where the provider already cached it: same system prompt, tools, messages, model, thinking level and routing, with one user message asking for the summary. That is a core compaction strategy, not an extension takeover, and no route may use it until its exact request shape has been measured and the owner has approved that route.

**Why it matters.** Pi's built-in summary builds a separate prompt, drops the tools, flattens the history and disables cache writes. At the largest context in a session it therefore pays full input cost and sees only Pi's abbreviated rendering of tool output. Reusing the live prefix can cut the input cost substantially and let the summary retain the complete working context.

**The shape.** One pure eligibility decision and request plan inside the existing compaction path; one effectful summary attempt through the existing provider path; one validated checkpoint or the existing standalone fallback; one append-only, content-free evidence stream feeding a read-only report.

**Cost.** The core path becomes larger, failed cached attempts can add a paid request before fallback, and every provider route needs its own live verification. This design excludes early compaction, background summaries, tool-result stubbing, cache warming changes and provider-native checkpoints.

**Start at [§3](#3-mechanism)** — the request shape and its guards. [§4](#4-route-approval) defines what an approval means; [§5](#5-evidence-and-logging) defines the evidence used to revise behavior.

**Needs your ruling:** [OQ-CC1](#OQ-CC1), [OQ-CC2](#OQ-CC2), [OQ-CC3](#OQ-CC3).

**Reads with:** [the plan seed](cached-compaction-plan.md) (implementation notes, incomplete until this design is accepted) and [compaction package research](../research/pi-compaction.md) (prior-art measurements and the blocked upstream shape). Broader context-management strategies are deliberately out of scope.

## 1. Recommendation

Put cache-preserving summaries in Core's existing compaction path behind a default-off, per-route approval. The path is:

1. Start from the exact successful request the session already made.
2. Keep every cache-key field identical and append one user message holding the summary instructions.
3. Send it once on the same route and model; accept only a normal, nonempty, non-tool summary.
4. Otherwise fall back to the existing standalone bounded compaction.

An extension is not the production home. A `session_before_compact` result bypasses the fork's default compaction preflight, truncation and tool-call rejection, bounded summary recovery and summary settings. Core already owns the request projection, model routing, retries, tool declarations and checkpoint persistence, so only core can reproduce the cached request and still enforce those rules.

## 2. Goals and non-goals

**Goals.**

- **G1 — Reuse the live cache.** The summary request must match the last successful request up to the appended instruction, without changing tools, system messages, thinking or route.
- **G2 — Preserve more working context.** The cached summary sees the full conversation and full tool output instead of the standalone serializer's 2,000-character excerpts, while the retained recent tail stays byte-identical.
- **G3 — Never trade correctness for speed.** Every uncertain condition skips before sending; every malformed response is discarded and falls back; raw history is never rewritten by a failed attempt.
- **G4 — Measure before and after enabling.** A route is approved from explicit live evidence, and routine use emits enough content-free performance and correctness data to revise thresholds or withdraw a route.
- **G5 — Keep control incremental.** Approval and suspension are per exact route, not per provider family or model name.

**Non-goals.**

- **No mid-conversation system messages.** The only appended item is one trailing user message. System prompts, tool declarations and tool choice are not edited to make caching work.
- **No extension-managed compaction**, no provider-wrapper monkeypatching, no direct HTTP replacement for Pi's provider path and no settings-prototype patching.
- **No early, idle, background or pre-expiry summaries.** The existing trigger policy decides when compaction is due; this design changes only how an eligible summary is generated.
- **No tool-result stubbing, context pruning, append-only preserved-dialogue checkpoints or semantic-memory tools** in this design.
- **No provider-native opaque checkpoints** in the first release; they have different replay, portability and privacy rules and need a separate design.
- **No automatic paid probes, automatic provider fallback or automatic approval.** A person invokes verification and approves each route.
- **No request content in logs or reports.** No prompts, messages, tool arguments/results, summaries, headers, credentials, raw provider errors or content-derived hashes.

## 3. Mechanism

### 3.1 Terms and ownership

| Term | Meaning here |
| :--- | :--- |
| **Route** | The exact configured provider, selector id, wire model, API protocol and cache-affecting request settings (including endpoint order and disabled fallback) used for a session model. A base model name alone is not a route. |
| **Approved route** | A route with a recorded owner approval bound to its exact fingerprint, build and strategy version. Unlisted routes are not eligible. |
| **Warm evidence** | A successful response on the same route and thinking level that reported prompt-cache read or write activity, with no invalidating branch, model or request change since it. |
| **Boundary anchor** | Text that uniquely identifies the first message Pi keeps verbatim after compaction, so the instruction can say where the summary stops. |
| **Cached summary attempt** | One request continuing the live conversation with the summary instruction as a user turn. |

| Component | Owns | Must never |
| :--- | :--- | :--- |
| **Compaction controller** (existing core path) | The pure eligibility decision, request plan, one summary attempt, validation, fallback and checkpoint write. | Approve a route, edit persisted settings, run a tool from a summary response or persist an invalid summary. |
| **Route approval configuration** | The owner-edited list of approved routes and their exact fingerprint and evidence reference. | Be written automatically by the runtime. |
| **Telemetry recorder** | Append-only, content-free attempt and decision records. | Block, alter or retry compaction; contain conversation content. |
| **Open methodology/status report** | Read-only joins over telemetry, session checkpoint details and existing transport timing records. | Mutate approval state, compute billing from estimates as if they were invoices, or rank routes on incomparable workloads. |

### 3.2 Request shape

The cached request is a strict continuation of the last successful request on the current branch:

- Same provider, selector route, wire model, API protocol, system prompt, tool declarations, message prefix, thinking/reasoning setting, cache-retention setting and provider routing. Custom `wire_id` selectors compare the physical route as well as the configured selector; switching between two routes with the same wire id invalidates warmth.
- Append exactly one trailing user message containing the existing summary contract, the boundary anchor, and any user-supplied focus. It carries the same role as a normal user instruction; no additional system or developer message is inserted.
- Keep the existing tools in the request because their serialized bytes are part of the cached prefix. Do not add `toolChoice: "none"` as a general rewrite; it can alter request formatting for some providers. The instruction tells the model not to call tools, and any tool call in the response is discarded without execution.
- Keep the output cap within the existing summary budget and remaining window. Any output-only parameter the approved route's probe did not exercise is not changed. If a provider treats a changed output parameter as part of the cache key, that route's probe fails and the route is not approved.
- The instruction summarizes only the region before the boundary. Messages at and after the anchor remain verbatim; the summary must not claim them as already summarized. If no unique text anchor exists (for example, an image-only first kept message), the cached path skips.

The request is built from the real next-turn projection, including the same transform pipeline and payload hooks that produced the prior request. Before sending, Core compares its serialized prefix with the captured successful request. A mismatch in any cache-affecting field skips the cached path before a request is sent. Only a boolean match result and a difference category may be logged, never the payload.

### 3.3 Pure eligibility decision

The controller evaluates these conditions without sending or mutating anything. First failing condition is the skip reason.

| Condition | Required state |
| :--- | :--- |
| Feature enabled | Global setting is on and the trigger is enabled for this route. |
| Trigger | Manual or threshold compaction. Overflow recovery uses the standalone path. |
| Route approved | Exact route fingerprint matches an owner approval for this build and strategy version; route is not suspended. |
| Last request | A successful captured request exists for the current branch and the same route and thinking level. |
| Warm evidence | Last response reported cache read or write activity, and any warm refresh belongs to the same route. Missing usage is not warm evidence. |
| Freshness | Age since last cache activity is within the route's TTL or approved freshness window. A known expired lifetime fails. |
| Branch and tail | No branch, model, thinking, tool-set, prompt or payload change invalidates the prefix; no unfinished tool turn or intervening user message sits between the captured request and the summary continuation. |
| Room | Estimated full prompt plus the existing summary output budget fits the selected working window. |
| Anchor | A unique boundary anchor exists for the first kept message. |
| Economics | Route prices are complete enough to compare estimates, and expected cached-prefix summary prompt cost is lower than the current standalone summary estimate. |
| Pricing/limits | No unknown or zero prices are treated as free; missing data skips. |

### 3.4 Effectful attempt and outcome

1. Build the final request and verify the prefix match.
2. Send one cached-summary request through the normal provider path. Do not start a second cached-summary retry at this layer; transient transport policy stays as configured, and any retry usage is recorded per transport attempt. User abort aborts compaction as it does today.
3. Validate the response: `stop` is the only accepted termination; no tool-call block may exist; summary text must be nonempty; it must fit the retained-window validation; no truncation or clipping is accepted. A missing usage report does not make a valid summary unsafe, but counts as unverifiable cache health for route evaluation.
4. On success, persist through the existing checkpoint path with unchanged `firstKeptEntryId`, retained window and raw session records. Store a structured `cachedSummary` outcome in checkpoint details for later reports.
5. On any skip before send, run the existing standalone compaction with no extra request. On any failed or invalid attempt after send, retain its reported usage, run the existing bounded standalone summary, and record the fallback and combined usage. If standalone also fails, keep the existing failure semantics and raw history.
6. A provider error or timeout never causes a route switch or a provider retry loop inside this feature. It falls through to the current standalone path, whose retry and recovery rules are unchanged.

### 3.5 Concurrency and crash behavior

The existing session compaction path remains the single owner of checkpoint writes and serialization. Only one compaction attempt can be in flight for a session; a second trigger follows the existing compaction lifecycle rather than starting a parallel summary. A crash or abort leaves no new checkpoint and no rewritten history. An orphaned attempt record is visible as incomplete and is never replayed automatically on restart.

## 4. Route approval

A verified model means a measured **route**, not a provider family, a model nickname or a catalog row. Our OpenRouter DeepSeek rows demonstrate why: eleven selectors share one wire model but pin different endpoints.

### 4.1 Approval record

An approval binds the exact route descriptor to the evidence that justified it:

- provider, API protocol, selector id and wire model id;
- endpoint order, fallback setting and any other cache-affecting compatibility setting;
- Pi build, compaction strategy version and request-payload serializer version;
- declared or assumed cache lifetime and its source;
- enabled triggers, maximum context tested and minimum observed cache-read ratio;
- evidence record id, verification time and owner approval.

Any change to the route descriptor or serializer version invalidates the approval. Prices do not alter cache identity but still gate estimated economics; missing prices skip regardless of approval. No wildcard, provider-wide or base-model inheritance grants approval. A sibling selector uses the same evidence only if its exact descriptor matches and the evidence explicitly references it.

### 4.2 Verification before approval

Verification is explicit, paid only when the owner runs it, and never uses the production conversation. It runs a disposable/targeted session with a tool-using turn and native reasoning at a meaningful context size on the exact pinned route. It compares the ordinary warm continuation with the summary continuation and records only metadata.

A route passes when the summary request:

- keeps an exactly matching prefix with the same tools, system content, thinking and routing;
- reports at least 90% of the prior prompt tokens as cache reads and has reported usage;
- ends with the accepted stop reason and no tool call, with nonempty fitting output;
- passes after a tool result has been added, not only on a synthetic text-only history.

The probe may compare cold/warm controls and shape variants, but only the production user-message shape can approve a route. Failed probes are recorded and do not create an approval. No probe runs automatically at startup, on a timer, or from routine compaction.

### 4.3 Runtime suspension and reapproval

Approvals live in owner configuration; runtime never edits them. While a process runs, a route is suspended after two consecutive warm-eligible cached-summary attempts that report a cache-read ratio below 80% or no usable usage. The suspension stops further cached attempts in that process; compaction still works through standalone summaries. The report flags the route with the samples and reason. Reapproval or re-verification is an owner action; starting a new process without fixing the evidence is allowed but visible as repeated suspension in reports.

Validation failures such as length stops, tool calls or empty output do not automatically suspend a route; they are counted separately and prominently reported because repeated failures may indicate that the route cannot follow the summary instruction.

## 5. Evidence and logging

The system must let us answer, without reading conversation content: how often the path was eligible, why it was skipped, what the cache and token cost really were, where time went, how often fallback ran, and whether a route is still safe to approve. Telemetry is diagnostic, not billing. Existing session usage accounting remains the source of recorded usage.

### 5.1 Record families

All records are append-only JSONL with a schema version, monotonic timing plus UTC timestamp, process/build identity, random request/attempt ids and fixed enums. No content-derived hashes.

| Record | Required fields |
| :--- | :--- |
| **Plan** | schema/build/strategy/serializer versions; session id; route id; trigger; approval id/version; `eligible` or first `skipped` reason; prefix/trailing/retained-tail token estimates; prior response usage and age; TTL value/source/warm-refresh age; route prices snapshot id; predicted cached and standalone token counts and fixed-point micro-dollar cost; boundary-anchor present; room check; payload-prefix check result and mismatch category if applicable. |
| **Attempt** | attempt/operation id; route; one-user-message shape id; start/end timestamps; request-build ms; headers/first-content/terminal ms from the existing transport record when supported; transport attempt count and protocol; provider/API/model; stop reason enum; tool-call-attempt boolean; validation result; summary character and estimated token counts only; usage input/cacheRead/cacheWrite/output/reasoning/total; computed cached-prefix ratio and denominator; reported vs estimated cost flag; error/timeout category with no raw error text. |
| **Outcome** | outcome (`committed_cached`, `committed_standalone`, `fallback_failed`, `skipped`, `aborted`); skip or fallback reason; final checkpoint id; `tokensBefore` and estimated `tokensAfter`; attempt usage and combined session usage; committed summary size; route suspension change. |
| **Probe** | owner-invoked verification id; exact route fingerprint; build/serializer; shape variant; cold/warm control status; prior prompt tokens; cache-read tokens/ratio; latency fields; stop/tool/empty result; pass/fail class; no test content. |

Stable outcome reasons cover at least: disabled; trigger not enabled; route unapproved/unchanged/suspended; stale build or serializer; overflow; no successful request; no cache evidence; route or thinking mismatch; branch or tail invalidated; cache too old; no unique anchor; insufficient room; incomplete pricing; cached cost not lower; payload capture unavailable; prefix mismatch; provider error/timeout; abort; length stop; tool call returned; empty output; invalid stop reason; summary too large; usage unreported.

### 5.2 Performance measurements

- **Token and cost evidence:** always record provider-reported token counts separately from estimates. Show the cache-read ratio as `cacheRead / (input + cacheRead + cacheWrite)` over **warm-eligible attempts only**, alongside the wider attempt count and all skips; never present one aggregate hit-rate number for a mixed route or workload. Show predicted standalone cost, observed cached-attempt cost and the actual standalone fallback cost when it ran.
- **Latency:** record total summary elapsed and, through the existing transport recorder, headers, first content, provider terminal and observation-closed timings for supported transports. Unsupported transports record a coverage gap, not invented timing. Show request-building, validation and persistence time separately.
- **Requests and money:** distinguish logical compaction operations, summary requests and wire transport attempts; report retries separately. Include failed-attempt usage in the outcome total even when fallback successfully commits. Estimates are labelled estimates, not invoices.
- **Route health:** per route, build, trigger, context-size bucket and outcome, compute counts first, then p50/p90/p99 latency only when sample counts are shown. Keep counts and failures visible when samples are too small for percentiles. Report unexpected misses on warm-eligible turns separately from cold starts and known expiry.
- **Cross-jail viewing:** each process writes locally with bounded rotation and age pruning; the report reads one or more specified log files/directories, deduplicating by process id, boot id and record id. No database, daemon or network collector is required.

### 5.3 Privacy, failure, and limits

- Never log prompts, messages, tool names/arguments/results, summary text, headers, URLs with query strings, credentials, workspace paths, cwd or raw provider error messages. Fixed enums, lengths, token counts, timings, configured route ids and random ids are allowed.
- A logging or report failure is fail-open for compaction and never changes its decision. An unavailable or unwritable log records at most a process-local warning.
- Records use one writer per process and rotate with a fixed byte cap and retention window. Session details are written once with the checkpoint; telemetry is not the ledger for usage totals.
- `details.cachedSummary` in the session records the final strategy, route/approval, attempt outcome, fallback reason and combined usage without content. It remains readable after log rotation.

## 6. What other implementations teach us

Primary sources reviewed for the leading package releases:

`@nijaru/pi-provider-compaction 0.0.23`, `pi-cached-compaction 0.2.0`, `pi-cache-keeper 0.13.5`, `pi-prefix-cache-compaction 0.6.1`, `pi-hot-idle-compaction 0.1.1`, `pi-cc-compaction 0.3.1`, `pi-cache-compact-preserved-messages 1.3.4`, `pi-compaction-cache 0.1.1`, `pi-cachepoint 0.1.1`, `@nothumanwork/pi-background-compaction 0.1.1`, `@nothumanwork/pi-idle-compaction 0.1.0`, `pi-lossless 0.1.3` and `billion-context-pi 0.1.83`.

| Implementation | Distinct feature or lesson | Recommendation |
| :--- | :--- | :--- |
| Upstream PR #10577 | Reconstruct next-turn request; warm-cache/room/cost gates; reject bad output; fall back; record outcome and usage. | **Borrow the gauntlet and fallback, not the request shape.** Its appended mid-conversation system message and fixed catalog verification are excluded. |
| @nijaru/pi-provider-compaction | Strongest validation and accounting: exact serializer validation, one fallback, failed-attempt usage combined, branch/route revocation, no-content diagnostics. Also native Codex checkpoints. | **Borrow validation and accounting; defer native checkpoints.** Its provider-method leases, size and opaque provider state are too much for this first release. |
| pi-cached-compaction | Capture live payload, byte-check the rebuilt prefix, quote the first kept message, preserve full tool output, reject error/length/tool/empty, fall back to Pi. | **Closest prototype and main source of the request plan.** Reject its default pre-expiry compaction, environment mutation and content snippets in mismatch traces. |
| pi-cache-keeper | Cache countdown, published-price gating, deterministic route identity, no DeepSeek/Codex/Bedrock support. | **Borrow cost/lifetime gating ideas; reject catalog/model-file writes and its provider-specific scope.** |
| pi-prefix-cache-compaction | Exact captured request replay and optional background/warm-up; own HTTP transport; request persistence; accepts some tool-calling summaries. | **Reject transport replacement and request persistence; no value for Responses.** |
| pi-hot-idle-compaction | Threshold/idle summaries, tool-result stubbing, keepalive budget, cost model, persisted stubs. | **Reject for this design.** Its summary path omits captured tools/payload and accepts invalid outputs; stubbing/keepalive are separate decisions. |
| pi-cc-compaction | Claude-style summary tags, file restoration, idle trigger, failure breaker, settings monkeypatching. | **Reject for v1.** Accepting length-stopped summaries, changing retained-tail policy and patching settings violate the safety and ownership rules here. |
| pi-cache-compact-preserved-messages | Preserve every human/assistant message verbatim and summarize only technical tool traffic as append-only checkpoints; delta-only fallback. | **Defer as a separate context-architecture design.** Useful idea for a later quality experiment, not the cached standard-checkpoint path. |
| pi-compaction-cache | Learned to require the provider's `onPayload` to actually fire, expose resolved settings/provenance, and activate only where caching is expected. | **Borrow the verification idea; reject the zero-price default heuristic for paid routes.** |
| pi-cachepoint | Provider-specific TTL schedules, idle cancellation, native tool-call disabling; warns that cache hits are not guaranteed. | **Borrow explicit TTL metadata and no-fallback-on-expiry logic; reject automatic early summaries and tool-choice rewrites.** |
| pi-background-compaction | Background summary at a fraction of threshold, stale checks, durable jobs, swap boundary and deferred compaction. | **Reject for v1.** It changes timing and can hold stale or unused summaries; a future optimization after cached summaries are proven. |
| pi-idle-compaction | Idle-only compaction after cache expiry using unmodified Pi compaction. | **Out of scope.** It trades a cold next prompt for a cold summary; not prefix reuse. |
| pi-lossless | Verbatim SQLite/FTS5 store, recall tools, async projection swaps, DAG summaries; plaintext secrets stored. | **Reject for v1.** A different recoverability architecture with its own privacy and complexity. |
| billion-context-pi | Model-driven `compress` tool, protected regions, selective layered summaries, sidecar state. | **Reject for v1.** It takes over context management and adds model-facing tools; evaluate separately. |

**Feature decisions distilled.**

- **Adopt:** exact captured prefix check; boundary anchor; trailing user-only instruction; no prefix-changing tool choice; hard rejection of length/error/tool/empty; unmodified retained tail; one fallback; combined usage; branch/route/build fingerprints; explicit per-route verification and suspension; metadata-only evidence and offline report.
- **Defer:** background summaries and swaps, provider-native checkpoints, append-only preserved-dialogue checkpoints, tool-result stubbing, external recall stores and proactive idle/pre-expiry compaction.
- **Reject:** runtime approval, wildcard/multi-route approval, mid-conversation system messages, tool-choice or retained-tail policy rewrites, model-file edits, content-bearing logs, request persistence, automatic provider retry loops inside the cached path, settings monkeypatching and extensions supplying the production checkpoint.

## 7. Costs and risks

| Risk | Mitigation |
| :--- | :--- |
| Full-context summary costs more if the cache missed or expired. | Require warm evidence, freshness bound, cost comparison, one attempt and rate-limited fallback; suspend repeatedly missing routes. |
| A provider silently changes cache behavior or retires an endpoint. | Exact route fingerprint and probe evidence; runtime miss detection; report flags; fresh verification before reapproval. |
| The cached summary is truncated, empty, malformed or calls a tool. | Accept `stop` only, no tool calls, nonempty and fitting; never clip; discard and use standalone fallback. |
| Summary sees retained tail and incorrectly summarizes it as done. | Quote a unique boundary anchor and state that retained messages remain verbatim; skip if the boundary cannot be identified. |
| Reconstructed request diverges from the real last request because of an extension or prompt change. | Capture and compare the effective serialized prefix; mismatch skips before sending and logs only the differing field class. |
| Failed cached attempt plus fallback double-bills. | One cached attempt, existing bounded fallback only, full reported usage in the checkpoint and failure record; never hide the extra cost. |
| Route configuration/approval becomes stale or overly broad. | Approval is exact per route and build; any descriptor/serializer change invalidates it; no inheritance or wildcards. |
| Core grows and maintenance burden rises. | Isolate as one optional strategy on the existing compaction path; no provider wrappers or extra extensions; acceptance tests target invariants and fake-provider runs. |
| Telemetry leaks conversation content or slows compaction. | Strict field allowlist, no content hashes, fail-open writer, bounded rotation, offline report only. |

## 8. Acceptance and sequence

**Done looks like.**

- With the feature off or a route unapproved, compaction behavior and requests are identical to today.
- For an approved route, a cached summary is sent only when an exact prefix is verified, the one trailing user message is the only request-shape change, and the forbidden mid-conversation system message never appears.
- Every skip is classified before send; every post-send failure discards invalid output, records reported usage and falls back to the existing bounded standalone path; raw history and the retained tail remain intact.
- An owner can run a bounded route probe, read the content-free evidence, approve one exact route, observe decisions/outcomes/timing/cost/cache ratios in a report, and see automatic suspension with a reason after repeated warm misses.
- Session accounting includes successful and failed attempt usage; telemetry never becomes billing truth; no content appears in logs.
- Invalid models/routes by wire id, selector, endpoint, thinking level, branch edit or build do not silently inherit another route's approval.

**Sequence.**

1. Rule [OQ-CC1](#OQ-CC1), [OQ-CC2](#OQ-CC2) and [OQ-CC3](#OQ-CC3).
2. The Pi product lives in this repository; implementation starts here.
3. Complete the implementation plan against that tree, including the telemetry schema, request capture point, route-approval storage and probe harness.
4. Build it disabled by default with fake-provider correctness tests and all safety gates, then test the report and route-probe workflow without enabling a production route.
5. Run a bounded probe on one owner-selected route, review the evidence, approve only that route, and observe its records before approving another.

## Open Questions

1. 💬 **OQ-CC1: Should the first release change only how summaries are generated, or also what survives compaction?**

   A user runs a long session and reaches compaction. The cached summary can cut the cost of writing the checkpoint and preserve full tool output, but the checkpoint still replaces old messages with one text summary and keeps only Pi's recent tail. Some reviewed designs instead preserve all human or assistant dialogue as append-only checkpoints, or use opaque provider-native context checkpoints. Those choices change what the model sees after compaction, not merely how the summary is produced.

   - **A — Standard checkpoints only.** The first release keeps Pi's current compaction result, retained tail, branch behavior and restore surfaces; only the summary request becomes cache-preserving. The other context architectures remain separate designs. (recommended)
   - **B — Add append-only preserved-dialogue checkpoints.** Keep all human and assistant text verbatim and summarize only technical tool traffic; this changes checkpoint content, retention and the amount of design work.
   - **C — Add provider-native checkpoints.** Use opaque provider state for eligible Codex/Responses routes in the first release; nonportable semantics and replay privacy become part of this design.

   <!-- vantage: question id=OQ-CC1 leaning="A (Standard checkpoints only) — it fixes the summary's cost and fidelity without changing what survives compaction." -->

   _Leaning:_ A (Standard checkpoints only) — it fixes the summary's cost and fidelity without changing what survives compaction.

   **Answer:**
   > _(empty — fill in when decided)_

2. 💬 **OQ-CC2: What freshness window should govern routes with no declared cache lifetime?**

   A model's last response can report a cache read even though the provider does not publish how long an idle cache survives; DeepSeek and OpenRouter routes expose no exact expiry. Reusing a stale prefix sends a full-price summary instead of saving money. Refusing every undeclared lifetime would leave the main DeepSeek routes unusable for automatic compaction, while trusting any prior cache read risks paying full price after a long pause.

   - **A — Conservative per-route freshness window.** Approve a maximum idle age (default five minutes) from the last cache activity; longer is allowed only from route evidence or a declared TTL. A confirmed cache warm refresh extends it on the same route. (recommended)
   - **B — Require a known TTL.** Disable cached summaries on every route without a declared or measured lifetime; unknown-TTL routes always use standalone compaction.
   - **C — Trust the last observed cache read regardless of age.** Use the cached path until a miss is observed, relying on reporting and suspension to correct it. This risks expensive misses after every pause.

   <!-- vantage: question id=OQ-CC2 leaning="A (Conservative per-route freshness window) — immediate post-turn compactions stay safe while stale pauses skip." -->

   _Leaning:_ A (Conservative per-route freshness window) — immediate post-turn compactions stay safe while stale pauses skip.

   **Answer:**
   > _(empty — fill in when decided)_

3. 💬 **OQ-CC3: Once a route is approved, should cached summaries run on manual and automatic threshold compaction?**

   After a route passes its probe and the owner approves it, Pi can use the cached summary when the user runs `/compact` and when a long turn crosses the automatic threshold. Automatic threshold compaction is where most savings occur, while starting manual-only lets the owner inspect a few compactions before letting routine threshold compaction invoke the path. Overflow recovery cannot use it because the overflowing request cannot be resent.

   - **A — Manual and automatic threshold compaction.** Overflow still falls back to standalone; approval applies to both normal triggers. (recommended)
   - **B — Manual compaction first.** The owner can promote the route to automatic threshold after observing records; automatic compaction stays standalone meanwhile.
   - **C — Automatic threshold only.** Manual `/compact` keeps using the familiar standalone path; user-requested summaries never use the cached path.

   <!-- vantage: question id=OQ-CC3 leaning="A (Manual and automatic threshold) — automatic threshold is where routine savings are, and the same strict gates cover both." -->

   _Leaning:_ A (Manual and automatic threshold) — automatic threshold is where routine savings are, and the same strict gates cover both.

   **Answer:**
   > _(empty — fill in when decided)_
