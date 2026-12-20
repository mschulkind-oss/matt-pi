---
title: "Most of forks/pi is core runtime — extract the movable slice behind five thin hooks"
date: 2026-12-18
status: accepted
stage: DECIDED
next: "Complete docs/design/upstream-extension-points-plan.md against the repository tree, then execute Stages 1, 2, and 4."
tags: [pi, forks, extensions, upstream, architecture, design]
summary: "Complete audit of forks/pi against upstream v1.10.0 (patch/pi snapshot plus 15 post-snapshot main commits), classifying every customization into upstream-idiomatic core hooks, non-movable core runtime invariants, and movable extension logic with a staged extraction order."
vantage:
  status-chip: true
---

# Most of forks/pi is core runtime — extract the movable slice behind five thin hooks

**Status:** 2026-12-18. Design accepted ([`OQ-EP1`](#OQ-EP1)–[`OQ-EP3`](#OQ-EP3) ruled); extraction unbuilt. Verified against upstream `23b38e60d350` (`v1.10.0`), `patch/pi` (`054ad76e0`), and `main` (`a2bed00bb`, with CI auto-projection of `main:forks/*` onto `origin/patch/*` active since `343595046`).

> **In short.** Over 90% of `forks/pi`'s 566-file diff over upstream `v1.10.0` is genuine core runtime — session durability, compaction correctness, TUI rendering, provider compatibility, and already-thin extension hooks. Extracting the remaining feature logic into [`extensions/`](../../extensions/) and sibling forks requires four small, upstream-idiomatic core hooks (`H1`, `H2`, `H4`, `H5`), while keeping loop/repetition guards (`B6`) in core and extracting locally before opening upstream PRs.

**Why it matters.** Carrying feature logic inside `forks/pi` makes every upstream Pi release harder to rebase and creates inverted dependencies — core Pi currently copies `pi-subagents`'s workflow fence grammar and embeds agent-specific transcript heuristics.

**The shape.** Three classification buckets — upstream-idiomatic core hooks (A1), non-movable core invariants (A2), and movable feature logic (B) — connected by five additive hooks (`H1`–`H5`) and a five-stage extraction sequence.

**Cost.** Extracting feature logic adds five small core hooks to maintain and, depending on owner rulings, may remove some diagnostics or loop guards from `--no-extensions` sessions.

**Start at [§3](#3-full-audit-and-classification)** — the full subsystem inventory and classification. [§4](#4-the-five-new-core-hooks) specifies the five new hooks; [§5](#5-staged-extraction-order) sets the extraction order.

**Reads with:** [the plan seed](upstream-extension-points-plan.md) (to be completed against the repository tree now that [OQ-EP1](#OQ-EP1)–[OQ-EP3](#OQ-EP3) are ruled), [the roadmap](../../roadmap.md) (milestone ordering), [cached compaction](../reference/cached-compaction.md) (settled core boundary for compaction), [native TUI daily driver](../reference/native-tui-daily-driver.md) (settled semantic RPC hook), and [interactive frame budget](../reference/interactive-frame-budget.md) (settled `uiCapabilities` and render-overrun attribution).

---

## 1. Verdict and principles

Keep core invariants in `forks/pi`, keep existing thin extension hooks upstream-idiomatic, and move feature policy out of `forks/pi` into [`extensions/`](../../extensions/) (or the owning sibling fork) in five stages. Do not force core durability, compaction, TUI compositor, or provider-compatibility code into extensions — that breaks invariants already settled in [cached compaction](../reference/cached-compaction.md) and [interactive frame budget](../reference/interactive-frame-budget.md).

Four principles govern every boundary decision in this document:

- **P1. Core owns invariants; extensions own policy.** Persistence atomicity, context-window fit assertions, terminal I/O framing, and wire-protocol compatibility stay in `forks/pi`. Formatting heuristics, analytical recorders, slash-command inspectors, and domain-specific UX belong in extensions.
- **P2. Zero reverse dependencies.** `forks/pi` must never hardcode grammar, message shapes, or tool names owned by an extension or sibling fork. Where core currently duplicates `pi-subagents` syntax or tool heuristics, core exposes a generic hook and the extension registers itself.
- **P3. Upstream-idiomatic seams only.** Every hook added to `forks/pi` follows Pi's existing `ExtensionAPI` / `ExtensionUIContext` / `ModelRuntime` patterns: typed registration returning an idempotent unregister function, synchronous or bounded-async callbacks, and safe no-op defaults when no extension registers.
- **P4. Pure decision, effectful shell, one writer.** Every extracted feature separates its pure classification/planning step from its effectful sink (session append, file write, UI surface, or stream abort), and names the single writer for each piece of state.

## 2. Terms and audit baseline

### 2.1 Terms

- **Upstream base** — commit `23b38e60d350` (`Release v1.10.0`) of `earendil-works/pi`, recorded in [`yolo-packs/fork-pins/pi`](../../yolo-packs/fork-pins/pi). Not `main` of this repository.
- **Patch snapshot (`patch/pi`)** — commit `054ad76e0` (`fork: apply pi snapshot on 23b38e60d350`), the single squashed delivery commit on the `patch/pi` ref that `yolo-packs/pi-fork` builds.
- **Post-snapshot drift** *(coined here)* — the 15 commits landed directly under `forks/pi/` on `main` (`8b9e86d21..3fb8106ce`, after `ef81832e2`) that have not yet been exported onto `patch/pi`. Not a separate fork; it is unexported work on the same tree.
- **Core hook (Category A1)** *(coined here)* — a minimal, generic API surface in `forks/pi` that lets extensions observe or customize behavior without embedding extension-specific policy in core.
- **Core invariant (Category A2)** *(coined here)* — runtime correctness, durability, performance, TUI compositor, provider-compatibility, or fork-build code that cannot live in an extension without breaking safety or layering.
- **Movable feature logic (Category B)** *(coined here)* — domain policy, diagnostics, or presentation code currently in `forks/pi` that can live in [`extensions/`](../../extensions/) or a sibling fork once its hook exists.

### 2.2 Two-layer diff baseline

Auditing `patch/pi` alone misses 15 recent commits in `HEAD` under `forks/pi/` (including the semantic RPC protocol, scroll-stability fixes, wire request-ID capture, and cached-compaction route identity and pure planner). This audit covers both layers:

| Layer | Git range | Files changed | Line delta | Contents |
| :--- | :--- | ---: | ---: | :--- |
| **`patch/pi` snapshot** | `23b38e60d350..054ad76e0` | 550 | `+75,066 / -3,051` | 1 squashed commit covering all 6 packages plus `scripts/` and `docs/` |
| **Post-snapshot `main`** | `054ad76e0..HEAD:forks/pi` | 50 | `+4,188 / -147` | 15 commits (`8b9e86d21` through `3fb8106ce`) in `coding-agent` and `tui` only |
| **Combined total** | `23b38e60d350..HEAD:forks/pi` | 566 | `+79,175 / -3,119` | Full divergence between upstream `v1.10.0` and `HEAD:forks/pi` |

> [!NOTE]
> **CI auto-projects `patch/*` on push to `main`.** Commit `343595046` (`.github/workflows/publish-patch-branches.yml`) automatically projects `main:forks/*` onto `origin/patch/*` whenever `forks/**` changes on `main`. Stage 0 manual re-export is therefore satisfied by CI; only fork pins need updating when upstream bases change.

### 2.3 Current `extensions/` dependency surface

Of the 13 extensions in [`extensions/`](../../extensions/), **seven use only upstream `v1.10.0` APIs** (`bedrock-flex.ts`, `codex-cache-lifetime.ts`, `pi-inspector.ts`, `quota-resume.ts`, `todo-cleanup.ts`, `turn-bell.ts`, `usage-capture.ts` — the last reads the upstream `message.providerResponse` field populated by fork capture hooks). Only **six** consume fork-only core APIs or fields today:

| Extension | Fork-only core APIs / fields consumed |
| :--- | :--- |
| [`extensions/footer.ts`](../../extensions/footer.ts) | `ctx.ui.uiCapabilities?.semantic`, `ctx.ui.setSemanticSurface`, `SemanticNode` / `SemanticMetricItem` |
| [`extensions/or-route.ts`](../../extensions/or-route.ts) | `message.requestStartedAt`, `eventCtx.model.wireId` |
| [`extensions/perf-flight-recorder.ts`](../../extensions/perf-flight-recorder.ts) | `subscribeTuiResponsiveness` (`component_render_overrun` with `detail`) |
| [`extensions/queued-message-watch.ts`](../../extensions/queued-message-watch.ts) | `pi.registerEntryHints`, `pi.registerEntryActivity` (`ctx.getResponseMetrics?.()` removed in `ffe0cb5a7`, replaced by `pi.events` from [`extensions/response-metrics.ts`](../../extensions/response-metrics.ts)) |
| [`extensions/session-lifecycle.ts`](../../extensions/session-lifecycle.ts) | `pi.registerEntryHints`, `pi.registerEntryActivity` |
| [`extensions/working-stopwatch.ts`](../../extensions/working-stopwatch.ts) | `pi.registerEntryHints`, `ExtensionWidgetOptions.priority` (`ctx.getResponseMetrics?.()` removed in `ffe0cb5a7`, replaced by `pi.events` from [`extensions/response-metrics.ts`](../../extensions/response-metrics.ts)) |

Sibling forks (`forks/pi-subagents`, `forks/pi-background-tasks`, `forks/pi-manage-todo-list`, `forks/pi-automode`) additionally consume `getCompactHints`, `registerMessageActivity`, `registerToolActivity`, `holdSessionOpen`, `uiCapabilities.overlays`, `setSemanticSurface`, `onSemanticAction`, and `sendUserMessage(..., { display })`.

## 3. Full audit and classification

Every non-test customization across `packages/ai`, `packages/agent`, `packages/mcp`, `packages/chord`, `packages/tui`, `packages/coding-agent`, and `scripts/` is accounted for in one of the three tables below.

### 3.1 Minimal, upstream-idiomatic core extension hooks (Category A1)

These surfaces are already shaped as minimal, upstream-idiomatic hooks and primitives. Keep them in `forks/pi` and treat them as upstream PR candidates (cadence governed by [OQ-EP1](#OQ-EP1)).

| Subsystem | Layer | Primary files | Key hooks / symbols | Consumers |
| :--- | :--- | :--- | :--- | :--- |
| **RPC declarative UI & semantic extension bridge** | Post-main | [`core/extensions/types.ts`](../../forks/pi/packages/coding-agent/src/core/extensions/types.ts), [`core/extensions/runner.ts`](../../forks/pi/packages/coding-agent/src/core/extensions/runner.ts), [`modes/rpc/rpc-mode.ts`](../../forks/pi/packages/coding-agent/src/modes/rpc/rpc-mode.ts), [`modes/rpc/rpc-types.ts`](../../forks/pi/packages/coding-agent/src/modes/rpc/rpc-types.ts) | `uiCapabilities`, `setSemanticSurface`, `onSemanticAction`, `custom_overlay_*`, `RpcFrontendEvent` | `pi-native-tui`, `footer.ts`, `pi-subagents`, `pi-manage-todo-list`, `pi-automode` (settled in [OQ-NT3](../reference/native-tui-daily-driver.md#why-its-this-way) and [OQ-FB3](../reference/interactive-frame-budget.md#why-its-this-way)) |
| **Transcript activity & compact-hints API** | `patch/pi` | [`core/extensions/types.ts`](../../forks/pi/packages/coding-agent/src/core/extensions/types.ts), [`core/transcript-presentation.ts`](../../forks/pi/packages/coding-agent/src/core/transcript-presentation.ts), [`core/tools/renderers/compact-ownership.ts`](../../forks/pi/packages/coding-agent/src/core/tools/renderers/compact-ownership.ts) | `registerMessageActivity`, `registerToolActivity`, `registerEntryActivity`, `registerMessageHints`, `registerEntryHints`, `getCompactHints`, `renderShell: "inline"`, `ExtensionWidgetOptions.priority`, `ToolRenderContext.{startedAt,endedAt,result}` | `queued-message-watch.ts`, `session-lifecycle.ts`, `working-stopwatch.ts`, `pi-subagents`, `pi-background-tasks`, `pi-manage-todo-list` |
| **One-shot session holds & delivery promises** | `patch/pi` | [`core/extensions/types.ts`](../../forks/pi/packages/coding-agent/src/core/extensions/types.ts), [`core/extensions/runner.ts`](../../forks/pi/packages/coding-agent/src/core/extensions/runner.ts), [`modes/print-mode.ts`](../../forks/pi/packages/coding-agent/src/modes/print-mode.ts) | `holdSessionOpen(reason)`, `sendMessage(): Promise<void>`, `sendUserMessage(..., { display })`, `setThinkingSummaryProvider` | `pi-background-tasks`, print-mode wake extensions |
| **Provider header/payload parity & billing metadata** | Both | [`core/sdk.ts`](../../forks/pi/packages/coding-agent/src/core/sdk.ts), [`core/provider-response-capture.ts`](../../forks/pi/packages/coding-agent/src/core/provider-response-capture.ts), [`packages/ai/src/api/lazy.ts`](../../forks/pi/packages/ai/src/api/lazy.ts), [`packages/ai/src/utils/provider-usage.ts`](../../forks/pi/packages/ai/src/utils/provider-usage.ts) | Direct-stream `before_provider_headers`/`before_provider_request` parity, `Usage.provider`, `AssistantMessage.billing`, `UsageRecord` attribution (`api`, `responseId`, `providerResponse`, `advanceLeaf`) | `usage-capture.ts`, `or-route.ts`, `cache-warmer.ts`, compaction ledger |
| **Agent-loop & stream lifecycle primitives** | `patch/pi` | [`packages/agent/src/agent-loop.ts`](../../forks/pi/packages/agent/src/agent-loop.ts), [`packages/agent/src/agent.ts`](../../forks/pi/packages/agent/src/agent.ts), [`packages/ai/src/utils/event-stream.ts`](../../forks/pi/packages/ai/src/utils/event-stream.ts), [`core/producer-observation.ts`](../../forks/pi/packages/coding-agent/src/core/producer-observation.ts) | `request_start` + `requestStartedAt`, `requestStop`, `AgentToolResult.park`, `completePendingToolCalls`, `abandonActiveRun`, queue introspection, `StreamBodyCompletion`, `ProducerObservationCapability` | `agent-session.ts`, `print-mode.ts`, `or-route.ts` |
| **Model identity & working-window primitives** | `patch/pi` | [`packages/ai/src/models.ts`](../../forks/pi/packages/ai/src/models.ts), [`packages/ai/src/utils/model-operations.ts`](../../forks/pi/packages/ai/src/utils/model-operations.ts), [`core/model-config.ts`](../../forks/pi/packages/coding-agent/src/core/model-config.ts), [`core/provider-composer.ts`](../../forks/pi/packages/coding-agent/src/core/provider-composer.ts) | `BaseModel.wireId` / `toWireModel`, `workingContextWindow`, `sharedModels` + `extends`, `replaceModels`, `getConfiguredDefaultModel` | `model-runtime.ts`, `compaction.ts`, `codex-cache-lifetime.ts` |
| **TUI responsiveness & paste provenance hooks** | Both | [`packages/tui/src/responsiveness.ts`](../../forks/pi/packages/tui/src/responsiveness.ts), [`packages/tui/src/terminal.ts`](../../forks/pi/packages/tui/src/terminal.ts), [`packages/tui/src/editor-component.ts`](../../forks/pi/packages/tui/src/editor-component.ts), [`core/footer-data-provider.ts`](../../forks/pi/packages/coding-agent/src/core/footer-data-provider.ts) | `subscribeTuiResponsiveness` (`component_render_overrun`), `TerminalPasteHandler`, `EditorSubmitMetadata`/`PasteRange`, `FooterDataProvider.setTransientHint` (`getResponseMetrics` removed in `ffe0cb5a7`) | `perf-flight-recorder.ts`, `interactive-mode.ts`, `working-stopwatch.ts` (settled in [OQ-FB2](../reference/interactive-frame-budget.md#why-its-this-way)) |
| **MCP form elicitation & command-header refresh** | `patch/pi` | [`packages/mcp/src/client.ts`](../../forks/pi/packages/mcp/src/client.ts), [`src/extensions/mcp/elicitation.ts`](../../forks/pi/packages/coding-agent/src/extensions/mcp/elicitation.ts), [`src/extensions/mcp/runtime.ts`](../../forks/pi/packages/coding-agent/src/extensions/mcp/runtime.ts) | `McpClientOptions.onElicitation` (`elicitation/create`), `hasCommandHeader` 401 single-retry refresh | Built-in MCP client, `!yolo mcp-auth header` |

### 3.2 Core runtime invariants, bugfixes, and build infra (Category A2)

These customizations enforce durability, correctness, frame-budget performance, or provider compatibility. They do **not** move to [`extensions/`](../../extensions/); uncontroversial bugfixes and perf wins can be proposed upstream as standalone PRs.

| Subsystem | Package(s) | Layer | Why it stays in core |
| :--- | :--- | :--- | :--- |
| **Session persistence, atomic staging & O(1) projection cache** | `coding-agent` | Both | [`session-manager.ts`](../../forks/pi/packages/coding-agent/src/core/session-manager.ts) and [`usage-totals.ts`](../../forks/pi/packages/coding-agent/src/core/usage-totals.ts) own durable append semantics, bounded list scans, and memoized `buildSessionProjection()`. |
| **Activity facts & atomic invocation observer** | `coding-agent` | `patch/pi` | [`activity-facts.ts`](../../forks/pi/packages/coding-agent/src/core/activity-facts.ts) stages atomic activity entries with `SessionManager` and wraps `streamSimpleWithObserver`. |
| **Compaction correctness, summary recovery & context limit** | `coding-agent`, `ai` | Both | [`compaction.ts`](../../forks/pi/packages/coding-agent/src/core/compaction/compaction.ts), [`summary-recovery.ts`](../../forks/pi/packages/coding-agent/src/core/compaction/summary-recovery.ts), [`cached-route.ts`](../../forks/pi/packages/coding-agent/src/core/compaction/cached-route.ts), [`cached-planner.ts`](../../forks/pi/packages/coding-agent/src/core/compaction/cached-planner.ts), `ContextCapacityError`, and `contextLimit` enforce fit and cache-reuse invariants (explicitly kept in core per [cached compaction](../reference/cached-compaction.md#invariants-and-one-writer-rules)). |
| **TUI `renderVersion`, virtualization & scroll-anchor stability** | `tui`, `coding-agent` | Both | [`tui.ts`](../../forks/pi/packages/tui/src/tui.ts), [`layout.ts`](../../forks/pi/packages/tui/src/layout.ts), [`scroll-view.ts`](../../forks/pi/packages/tui/src/components/scroll-view.ts), [`tui-alt-screen.ts`](../../forks/pi/packages/tui/src/tui-alt-screen.ts), [`tui-main-screen.ts`](../../forks/pi/packages/tui/src/tui-main-screen.ts), and [`routine-tool-transcript.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/components/routine-tool-transcript.ts) implement O(1) layout/caching and stationary scrollback ([scroll stability](../reference/scroll-stability.md)). |
| **Terminal I/O: Kitty clipboard (OSC 5522), stray-output capture & image clamping** | `tui`, `coding-agent` | Both | [`kitty-clipboard.ts`](../../forks/pi/packages/tui/src/kitty-clipboard.ts), [`stray-output.ts`](../../forks/pi/packages/tui/src/stray-output.ts), [`stray-output-notice.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/components/stray-output-notice.ts), and [`image-resize-core.ts`](../../forks/pi/packages/coding-agent/src/utils/image-resize-core.ts) own raw TTY framing and main-thread-safe image encoding. |
| **Interactive control flow, retry-noise silencing & watchdogs** | `coding-agent`, `agent` | Both | `sendImmediately`, compaction queue, abortable `withUIPrompt`, turn/tool/hook liveness watchdogs, print-mode resume, empty-turn retry, `formatCompactProviderError`, and deferred lag warnings in [`interactive-mode.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/interactive-mode.ts) and [`agent-session.ts`](../../forks/pi/packages/coding-agent/src/core/agent-session.ts). |
| **Built-in tool bounds, sync accumulator & selectors** | `coding-agent` | `patch/pi` | 600s bash timeout, 250L/30KB truncation, sync backpressure in [`output-accumulator.ts`](../../forks/pi/packages/coding-agent/src/core/tools/output-accumulator.ts), async [`paths.ts`](../../forks/pi/packages/coding-agent/src/utils/paths.ts) / [`auth-storage.ts`](../../forks/pi/packages/coding-agent/src/core/auth-storage.ts), and deferred `/resume` scanning. |
| **Provider & runtime bugfixes** | `ai`, `agent`, `mcp`, `chord` | `patch/pi` | Bedrock stream/idle-timeout/GPT/reasoning hardening, strict-tool mixing fallback ([`strict-tool-limits.ts`](../../forks/pi/packages/ai/src/api/strict-tool-limits.ts)), overflow & HTTP 451 classification, `settleToolOrAbort`, MCP stateless discover fallback, Node 24 `AbortSignal.any` fix in [`admission.ts`](../../forks/pi/packages/chord/src/host/admission.ts), and cache-warmer failed-usage accounting. |
| **Fork offline/parallel build & runtime identity stamping** | `scripts/` | `patch/pi` | [`fork-build.mjs`](../../forks/pi/scripts/fork-build.mjs), [`parallel-build.mjs`](../../forks/pi/scripts/parallel-build.mjs), [`consumer-prune.mjs`](../../forks/pi/scripts/consumer-prune.mjs), [`stamp-runtime-build.mjs`](../../forks/pi/scripts/stamp-runtime-build.mjs), and `SECURITY.md` wording scrub. |

### 3.3 Movable feature logic and required hooks (Category B)

These eight subsystems (~3,355 non-test lines) contain policy, formatting heuristics, or analytical diagnostics that can move out of `forks/pi`. Four are ready with zero or minimal new hooks; the two largest (`api-performance` + `core-telemetry` and loop/repetition guards) depend on owner rulings on `--no-extensions` behavior.

| # | Subsystem | Current files in `forks/pi` | Approx. LOC | Target home | Required hook | Stage & gating |
| :--- | :--- | :--- | ---: | :--- | :--- | :--- |
| **B1** | **Hardcoded transcript heuristics & communication allowlists** | [`custom-message.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/components/custom-message.ts) (remaining `COMMUNICATION_MESSAGE_TYPES` sibling-fork allowlist; the originally audited [`tool-execution.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/components/tool-execution.ts) and watch/task formatting branches were already extracted) | ~200 | `pi-subagents`, `pi-background-tasks`, `pi-manage-todo-list` | None (existing `getCompactHints` & `register*Activity`, including `{ disposition: "communication", origin, reason }`) | Stage 1 (unblocked) |
| **B2** | **`/model-info` & `/runtime` inspectors** | Formerly core `model-info.ts` and `runtime-info.ts` ([`runtime-provenance.ts`](../../forks/pi/packages/coding-agent/src/core/runtime-provenance.ts) stays in core); now [`extensions/runtime-inspect.ts`](../../extensions/runtime-inspect.ts) | ~260 | [`extensions/runtime-inspect.ts`](../../extensions/runtime-inspect.ts) | Existing exports + `H5` (read-only runtime provenance snapshot) | Stage 1 (`/model-info`, **built** `45a44dbdb`), Stage 2 (`/runtime`, **built** `8455fde29`); unit-test backfill & README entry remaining ([Task s2c](upstream-extension-points-plan.md#task-s2c-add-h5-model_error-fallback-and-getruntimeprovenance-move-b2b-runtime-and-b5-modelfallbacks)) |
| **B3** | **Workflow-source fence folding** | Formerly core `workflow-source.ts` and `WorkflowSourceActivityItem` in [`assistant-message.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/components/assistant-message.ts); now [`workflow-source-folder.ts`](../../forks/pi-subagents/src/extension/workflow-source-folder.ts) in `forks/pi-subagents` | ~160 | `forks/pi-subagents` | `H1` (assistant-text block folder) | Stage 2 — **built** (`8cac0e82d`); reverse dependency removed |
| **B4** | **Response metrics & thinking timings** | Formerly core `response-metrics.ts` and `thinking-timings.ts`; now [`extensions/response-metrics.ts`](../../extensions/response-metrics.ts) | ~295 | [`extensions/response-metrics.ts`](../../extensions/response-metrics.ts) | `H4` (stream timing lifecycle events) | Stage 2 — **built** (`ffe0cb5a7`, backfill & README in `af681d13f`) |
| **B5** | **Content-policy model fallbacks** | Policy formerly in `_switchToModelFallback` in [`agent-session.ts`](../../forks/pi/packages/coding-agent/src/core/agent-session.ts); now [`extensions/model-fallback.ts`](../../extensions/model-fallback.ts) (`settings.json` `modelFallbacks` schema kept in core) | ~120 | [`extensions/model-fallback.ts`](../../extensions/model-fallback.ts) | `H5` (`model_error` fallback hook) | Stage 2 — **built** (`8455fde29`); unit-test backfill & README entry remaining ([Task s2c](upstream-extension-points-plan.md#task-s2c-add-h5-model_error-fallback-and-getruntimeprovenance-move-b2b-runtime-and-b5-modelfallbacks)) |
| **B6** | **Thinking repetition & repeated-tool-call guards** | [`thinking-repetition.ts`](../../forks/pi/packages/agent/src/thinking-repetition.ts), [`repeated-tool-calls.ts`](../../forks/pi/packages/coding-agent/src/core/repeated-tool-calls.ts), recovery wiring in `agent-session.ts` | ~480 | Stays in `forks/pi` core | None (`H3` skipped) | Ruled in core ([OQ-EP3](#OQ-EP3)) |
| **B7** | **Local API performance recording** | [`packages/ai/src/api/performance.ts`](../../forks/pi/packages/ai/src/api/performance.ts), [`api-performance-recorder.ts`](../../forks/pi/packages/coding-agent/src/core/api-performance-recorder.ts), [`performance-correlation.ts`](../../forks/pi/packages/coding-agent/src/core/performance-correlation.ts), [`transport-recording.ts`](../../forks/pi/packages/coding-agent/src/core/transport-recording.ts) | ~1,360 | [`extensions/`](../../extensions/) (new `api-performance.ts`) | `H2` (thin transport-attempt observer) | Stage 4 ([OQ-EP2](#OQ-EP2)) |
| **B8** | **Core responsiveness, lag & flight-recorder telemetry** | [`core-telemetry.ts`](../../forks/pi/packages/coding-agent/src/core/core-telemetry.ts), [`event-loop-lag.ts`](../../forks/pi/packages/coding-agent/src/core/event-loop-lag.ts), [`stream-gap-logger.ts`](../../forks/pi/packages/coding-agent/src/core/stream-gap-logger.ts), [`scroll-drift-logger.ts`](../../forks/pi/packages/tui/src/scroll-drift-logger.ts) | ~800 | [`extensions/perf-flight-recorder.ts`](../../extensions/perf-flight-recorder.ts) | Existing `subscribeTuiResponsiveness`, turn events, and thin stream/scroll hooks | Stage 4 ([OQ-EP2](#OQ-EP2)) |

*(Note: [`startup-perf.ts`](../../forks/pi/packages/coding-agent/src/core/startup-perf.ts) stays in core under Category A2 because it instruments process boot before extensions load.)*

## 4. The five new core hooks

Each hook below follows **P3** (upstream-idiomatic registration) and **P4** (pure decision vs effectful shell, named single writer). Defaults carry explicit units; every trigger, multi-handler ordering rule, and failure path is specified so an implementer does not have to guess.

| Hook | Core surface & trigger | Pure vs effectful split | Single writer & ordering | Degenerate, concurrency & failure behavior |
| :--- | :--- | :--- | :--- | :--- |
| **`H1` Assistant block folder** | `pi.registerAssistantBlockFolder(id, matcher)` returning `() => void`. Trigger: runs during `AssistantMessageComponent` render on both streaming and finalized text (memoized by `renderVersion` and text length). | Extension provides a pure, synchronous `split(text) -> Segment[]` matcher returning plain Markdown or folded segments (`{ kind: "folded", label, body, lineCount, closed }`); `AssistantMessageComponent` owns fold/expand TUI rendering and cache invalidation. | `AssistantMessageComponent` owns segment layout. First-owner wins on duplicate `id` (matching `registerMessageActivity`). Distinct registered matchers run in registration order over remaining Markdown segments only, never re-splitting an already-folded segment. | Unclosed tagged fences may fold with `closed: false` while streaming so scripts do not flash raw code; non-matching or empty text passes through as plain Markdown. A throwing matcher is caught once, logged, and bypassed for that render. Never performs I/O or blocks frame rendering. |
| **`H2` Transport-attempt observer** | `ModelRuntime.onTransportAttempt(observer)` + optional `onTransportPhase` in `packages/ai` transports (notably Codex WS `connect`/`reuse`/`fallback`). Trigger: fires once per completed or failed transport attempt (including every retry attempt, not once per turn) and on each transport phase transition. | `packages/ai` emits immutable, content-free `TransportAttemptEvent` structs (timings in ms, provider, api, outcome, usage); extension owns JSONL buffering, retention, and async disk writes. | Extension owns the JSONL file; `ModelRuntime` is read-only emitter. Observers run synchronously in registration order on immutable structs; disk writes run asynchronously in the extension. | Zero observers = zero allocation beyond one check. Observer exceptions are swallowed and never abort or retry a provider request. Extension preserves `LocalPerformanceRecorder` bounds (`maxQueued = 128` records, `256 KiB` line cap, drop-newest on backpressure with `dropped` counter, `8 MiB` rotation across `4` retained files, and a `250 ms` bounded asynchronous drain on `beforeExit` and `session_shutdown`; explicit `process.exit()` bypasses that drain and must not be wrapped — see `D-EP2`), never blocking the stream. |
| **`H3` Stream-abort-as-complete & loop recovery** *(only if [OQ-EP3](#OQ-EP3) chooses B)* | `ctx.abortStreamAsComplete(reason, diagnostic)` callable from `message_update`, plus `ctx.recoverBranch({ beforeToolCallId, compact })` callable after tool-call settlement. | Extension runs pure repetition/loop state machines; `agent-loop` and `AgentSession` execute the effectful stream abort, branch backup, and compaction. | `AgentSession` remains sole writer to the session tree and active `AbortController`. First caller in a turn wins; subsequent calls in the same turn are idempotent no-ops returning `false`. | Calling outside an active stream is a no-op returning `false`. If `beforeToolCallId` is absent or branch/compaction fails, `recoverBranch` returns `false`, leaves the session tree unmodified, and lets the turn terminate normally. Recovery runs at most once per user turn (`maxRecoveriesPerTurn = 1`) to prevent infinite recovery loops. |
| **`H4` Stream-timing lifecycle events** | Additive monotonic `performance.now()` timestamps (`requestStartedAtMs`, `responseAtMs`, `firstDeltaAtMs`, `answerAtMs`, `thinkingStartedAtMs`, `thinkingEndedAtMs`) on `request_start`, `message_update`, and `message_end` events. Trigger: stamped at each state transition (`answerAtMs` fires on first visible text or tool call, not reasoning deltas). | Core stamps monotonic timestamps at state transitions and forwards `thinking_delta` events; a single `response-metrics` extension counts non-empty `thinking_delta` reasoning deltas (`reasoningDeltas`), computes rolling rates (suppressing rates under `1000 ms`), wait labels, and display strings, publishes immutable snapshots on `pi.events` (`"response_metrics:update"`), and registers custom-message hints via `registerMessageHints("response-metrics", ...)`. | `agent-loop` is sole stamper of timing fields; the `response-metrics` extension is sole writer of the derived metrics snapshot. **Built** in `ffe0cb5a7`: `working-stopwatch.ts` and `queued-message-watch.ts` subscribe to `"response_metrics:update"` on `pi.events`, `AssistantMessageComponent` removed `responseMetricsProvider` and `applyThinkingTimings` (it does not subscribe to `"response_metrics:update"` or resolve message hints; `InteractiveMode` resolves registered message hints for custom messages, not assistant messages), and `ctx.getResponseMetrics()` was removed. | Missing timestamps (cached/synthetic messages, transports without connect events, or pre-token aborts) are `undefined`, never `0` or negative. If the `response-metrics` extension is absent, stopwatch/queue consumers degrade cleanly to elapsed wall-clock time without token rates. |
| **`H5` Model-error fallback & runtime provenance** | `pi.on("model_error", handler)` receiving `{ model, error, reason, visited }` and returning `{ fallbackModel }` / `{ fallbackModels }` or `undefined`; `ctx.getRuntimeProvenance()` returning a read-only snapshot of `runtimeBuildIdentity` plus loaded extension entry metadata (`name`, `path`, `version`, `commit`, `dirty`, `origin`, `entryDigest`, `uncertainty`). Trigger: `model_error` fires after built-in retries exhaust or on non-retryable errors (such as HTTP 451), before surfacing the error. | Extension maps a non-retryable error to ordered candidate fallback model(s); `AgentSession` validates and applies the first eligible candidate, omits the failed assistant turn from session projection, switches models, and retries. | `AgentSession` owns active model selection and emits `model_select` (`source: "fallback"`) and `model_fallback`. Multiple `model_error` handlers run in registration order; first handler yielding a valid, applicable fallback wins and remaining handlers are skipped. **Built** in `8455fde29`: `extensions/model-fallback.ts` handles `model_error` from `settings.json` (`modelFallbacks`), `extensions/runtime-inspect.ts` handles `/runtime` via `ctx.getRuntimeProvenance()`, and core `runtime-info.ts` was removed. | Core tracks a per-turn `visited` model set and caps retries at `maxFallbackHops = 3` (never revisiting a model tried in the same turn). Unknown, virtual, already-visited, or unapplicable (`_applyModel` fails) candidates are skipped; throwing handlers are caught, logged, and treated as `undefined` so the original provider error surfaces verbatim. `getRuntimeProvenance().extensions` is empty under `--no-extensions`. |

**Existing state and backward compatibility:**

- **Settings keys:** `modelFallbacks` and API-performance settings keep their existing `settings.json` keys and schemas; extracted extensions read the same keys without requiring user config migration.
- **On-disk telemetry and sessions:** Moving API performance recording preserves the existing JSONL path and record schema. Regardless of [OQ-EP2](#OQ-EP2), core's session projection, `/tree`, and HTML export keep filtering existing `pi.core-responsiveness` entries so older session files stay clean.
- **`/runtime` health sections:** `getRuntimeProvenance()` supplies build and extension provenance; transport and responsiveness health sections read from whichever layer owns them after [OQ-EP2](#OQ-EP2) (reporting `"unavailable"` when the corresponding extension is not loaded).

**Forbidden behaviors across all five hooks:**

- No hook may mutate provider request content, persisted session history, or settings files outside its documented return value.
- No hook may perform synchronous filesystem I/O on the TUI render path (enforcing the `fsSyncCalls === 0` invariant verified in [self-profiling harness](../reference/self-profiling-harness.md)).
- No hook may swallow provider billing or wire request-ID attribution (`provider-response-capture.ts` runs unconditionally in core).

## 5. Staged extraction order

Extraction proceeds in five stages so each slice lands independently, keeps `npm run test:fork-units` and `pi-native-tui` green at every step, and avoids blocking low-risk wins on open policy questions.

```mermaid
flowchart LR
    S0["Stage 0: CI patch/* sync (done)"] --> S1["Stage 1: Zero-hook extractions"]
    S1 --> S2["Stage 2: UI & diagnostic hooks (H1, H4, H5)"]
    S2 --> S4["Stage 4: Telemetry & perf (H2, B7 + B8)"]
```

1. **Stage 0 — CI `patch/*` sync (automated by `343595046`).** `.github/workflows/publish-patch-branches.yml` projects `main:forks/*` onto `origin/patch/*` automatically on every push to `main`.
2. **Stage 1 — Zero-new-hook extractions.**
   - Move hardcoded agent/watch/task transcript heuristics (**B1**) out of `tool-execution.ts` and `custom-message.ts` into `pi-subagents`, `pi-background-tasks`, and `pi-manage-todo-list` using existing `getCompactHints` / `register*Activity`.
   - Move `/model-info` (**B2a**) into [`extensions/`](../../extensions/) using existing `pi.registerCommand` and model-registry reads.
3. **Stage 2 — Small UI & diagnostic extractions (`H1`, `H4`, `H5`).**
   - Add `H1` (`registerAssistantBlockFolder`) and move `workflow-source.ts` (**B3**) into `forks/pi-subagents`, eliminating the reverse dependency. **Built** on trunk in `8cac0e82d`; the producer-side documentation is the only remaining piece ([plan Task s2a](upstream-extension-points-plan.md#task-s2a-add-h1-assistant-block-folder-and-move-b3-workflow-source-into-pi-subagents)).
   - Add `H4` (stream-timing timestamps) and move `response-metrics.ts` + `thinking-timings.ts` (**B4**) into [`extensions/response-metrics.ts`](../../extensions/response-metrics.ts), migrating `working-stopwatch.ts` and `queued-message-watch.ts` to `pi.events` snapshots (`"response_metrics:update"`), removing `responseMetricsProvider` and `applyThinkingTimings` from `AssistantMessageComponent`, and removing `ctx.getResponseMetrics()` from core. **Built** on trunk in `ffe0cb5a7` (unit-test backfill and `extensions/README.md` entry landed in `af681d13f`).
   - Add `H5` (`model_error` fallback + `getRuntimeProvenance`) and move `/runtime` (**B2b**) into [`extensions/runtime-inspect.ts`](../../extensions/runtime-inspect.ts) and `modelFallbacks` (**B5**) into [`extensions/model-fallback.ts`](../../extensions/model-fallback.ts). **Built** on trunk in `8455fde29`; backfilling the remaining unit-test coverage and listing `model-fallback` and `runtime-inspect` in `extensions/README.md` are the only remaining pieces ([plan Task s2c](upstream-extension-points-plan.md#task-s2c-add-h5-model_error-fallback-and-getruntimeprovenance-move-b2b-runtime-and-b5-modelfallbacks)).
4. **Stage 3 — Skipped per [OQ-EP3](#OQ-EP3).** Keep `thinking-repetition.ts` and `repeated-tool-calls.ts` (**B6**) in `forks/pi` core as safety rails; do not add `H3`.
5. **Stage 4 — Transport performance & diagnostic telemetry (`H2`, `B7` + `B8`, per [OQ-EP2](#OQ-EP2)).**
   - Add `H2` (thin transport-attempt observer) and move `api-performance-recorder.ts` + `packages/ai/src/api/performance.ts` (**B7**) into [`extensions/`](../../extensions/).
   - Move `core-telemetry.ts`, `event-loop-lag.ts`, `stream-gap-logger.ts`, and `scroll-drift-logger.ts` (**B8**) into [`extensions/perf-flight-recorder.ts`](../../extensions/perf-flight-recorder.ts) behind existing responsiveness/turn hooks and thin core observation seams. Only `startup-perf.ts` and `provider-response-capture.ts` remain unconditionally in core.

## 6. Non-goals, costs, and risks

### 6.1 Non-goals

- **No extraction of compaction, session persistence, TUI rendering, or provider bugfixes.** Category A2 stays in `forks/pi` until upstream accepts equivalent fixes.
- **No breaking changes to `pi-native-tui` or existing `extensions/`.** Every extracted feature preserves its slash commands, settings keys, and semantic/ANSI rendering.
- **No upstream PR submission in this design.** Upstreaming cadence is decided in [OQ-EP1](#OQ-EP1); actual PRs happen after acceptance.
- **No completed implementation plan yet.** Only the [plan seed](upstream-extension-points-plan.md) exists (`stage: DESIGN`, `status: draft`); per the design lifecycle, a planner completes it against the tree once [OQ-EP1](#OQ-EP1)–[OQ-EP3](#OQ-EP3) are ruled.

### 6.2 Risks and mitigations

| Risk | Mitigation |
| :--- | :--- |
| **R1. Behavior drift during extraction** — extracted extension subtly diverges from core formatting or settings defaults. | Keep existing `forks/pi` unit tests as behavioral specs and port them to `tests/extensions/` in the same commit as each extraction. |
| **R2. `--no-extensions` regression** — operators lose critical safety or stall diagnostics when debugging with `--no-extensions`. | Explicitly gate B6, B7, and B8 on [OQ-EP2](#OQ-EP2) and [OQ-EP3](#OQ-EP3) rather than guessing; keep `startup-perf.ts` and `provider-response-capture.ts` unconditionally in core. |
| **R3. Upstream API rejection** — upstream `earendil-works/pi` prefers a different hook shape than our `H1`–`H5`. | Keep `H1`–`H5` small, additive, and decoupled from internal state so adapting a hook signature touches only one adapter layer in [`extensions/`](../../extensions/). |
| **R4. `patch/pi` drift recurrence** — future commits land in `forks/pi/` without re-exporting `patch/pi`. | Execute Stage 0 first and verify `bin/pi-forks check` + `patch-branch verify` as part of every extraction PR. |

## 7. What done looks like

An extraction milestone is complete when all four observable outcomes hold:

1. **Zero `patch/pi` drift:** `git diff patch/pi HEAD:forks/pi` is empty after Stage 0 updates `patch/pi`, and [`yolo-packs/fork-pins/pi`](../../yolo-packs/fork-pins/pi) points to that tip.
2. **Zero reverse dependencies:** `rg 'workflow-source|reply-workflow-script|isAsyncAgentLaunch' forks/pi/packages/` returns zero matches.
3. **Behavioral parity:** Every moved feature runs identically from [`extensions/`](../../extensions/) (or its owning sibling fork) under both in-process `InteractiveMode` and out-of-process `pi-native-tui`, verified by `npm test`, `npm run test:fork-units`, and `npm run perf:profile` (`fsSyncCalls === 0`).
4. **Core diff shrinkage:** `forks/pi` retains only Category A1 hooks, Category A2 invariants (including `B6`), and the minimal `H1`, `H2`, `H4`, `H5` seams approved in [Decision Ledger](#decision-ledger).

---

## Decision Ledger

| ID | Ruling / Decision | Date | Settled in | Built |
| :--- | :--- | :--- | :--- | :--- |
| OQ-EP1 | **A — Extract locally first, then upstream hooks:** defer upstream PRs on `earendil-works/pi` until local extraction is proved end-to-end. | 2026-12-18 | [§5 Staged extraction order](#5-staged-extraction-order) | No |
| OQ-EP2 | **A — Move telemetry and diagnostics into `extensions/` as much as possible:** move `B7` (`api-performance-recorder.ts`, `packages/ai/src/api/performance.ts`) behind `H2` and `B8` (`core-telemetry.ts`, `event-loop-lag.ts`, `stream-gap-logger.ts`, `scroll-drift-logger.ts`) into `extensions/perf-flight-recorder.ts`, keeping only `startup-perf.ts` and `provider-response-capture.ts` unconditionally in core. | 2026-12-18 | [§3.3 Movable feature logic](#33-movable-feature-logic-and-required-hooks-category-b) | No |
| OQ-EP3 | **A — Keep runaway tool-loop and stuck-thinking guards (`B6`) in `forks/pi` core:** skip Stage 3 and do not add `H3`. | 2026-12-18 | [§5 Staged extraction order](#5-staged-extraction-order) | No |
| D-EP1 | *Designer decision (owner may overturn):* Remove `COMMUNICATION_MESSAGE_TYPES` from `custom-message.ts` under **P2** + **D-SU5**; sibling forks opt out of Pi core's default activity folding via `registerMessageActivity` / `registerEntryActivity` returning `{ disposition: "communication", origin, reason }` (including returning `{ disposition: "communication", origin: "supervisor", reason: "dialogue" }` for missing/malformed `subagent_supervisor_request` and `subagent_supervisor_reply` payloads so they stay readable while valid typed payloads fold as `receipt`) or per-message `details.transcriptPresentation: "communication"`, with zero hardcoded sibling-fork `customType` names in core. | 2026-12-20 | [§3.3 Movable feature logic](#33-movable-feature-logic-and-required-hooks-category-b) | No |
| D-EP2 | The API performance extension drains asynchronously for at most `250 ms` on `beforeExit` and `session_shutdown`. Direct `process.exit()` does not run that asynchronous drain. The extension must not wrap `process.exit` or introduce synchronous exit-path disk writes. | 2026-12-20 | [§4 Hook specifications (`H2`)](#4-hook-specifications) | No |
| — | Compaction stays in `forks/pi` core (not an extension) | 2026-12-16 | [cached-compaction.md](../reference/cached-compaction.md#invariants-and-one-writer-rules) | ✅ |
| — | `setSemanticSurface` / `semantic_action` RPC hook lives in core with ANSI fallback | 2026-12-17 | [native-tui-daily-driver.md](../reference/native-tui-daily-driver.md#why-its-this-way) | ✅ |
| — | `>4 ms` render overrun attribution and `uiCapabilities` handshake live in core | 2026-12-17 | [interactive-frame-budget.md](../reference/interactive-frame-budget.md#why-its-this-way) | ✅ |
