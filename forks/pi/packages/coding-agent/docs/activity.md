# Transcript activity

**Transcript activity** *(coined here)* is display-only classification of a recorded
message or tool result for a compact interactive block. It is not new tool
execution, model content, a task, or permission to discard the original record.

## Register a producer

This fork exposes `pi.registerMessageActivity(customType, provider)`,
`pi.registerEntryActivity(customType, provider)` and
`pi.registerToolActivity(toolName, provider)`. Each returns an idempotent unregister
function. These methods are separate from `registerMessageHints` and
`getCompactHints`: legacy compact labels are not evidence of activity support.

Capability-check the actual runtime before registering. Stock releases identified
as 0.87.0 or 1.0.4 do not supply this contract; this fork keeps its existing version
metadata, so the version string is not a capability check. Producers must wait for
a matching, independently accepted fork build and patch export before adoption.

```typescript
import type {
  ExtensionAPI,
  MessageActivityProvider,
} from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  if (typeof pi.registerMessageActivity !== "function" ||
      typeof pi.registerToolActivity !== "function") return;

  const classify: MessageActivityProvider<{ label: string; actionable: boolean }> =
    message => {
      const details = message.details;
      if (!details) return undefined;
      return details.actionable
        ? { disposition: "communication", origin: "extension", reason: "actionable" }
        : {
            disposition: "activity",
            origin: "extension",
            reason: "observation",
            label: details.label,
          };
    };

  pi.registerMessageActivity("example-observation", classify);
}
```

`MessageActivityProvider<TDetails>` receives a copy of the complete
[custom message](message-types.md#custommessage). `ToolActivityProvider<TArgs,
TDetails>` receives the same typed fields as
[`ToolCompactHintsProvider`](extensions.md#compact-display-data): arguments,
optional latest result, call ID, working directory, argument completeness,
execution-started state, partial-result state, and error state. A tool provider can
classify a control result as a receipt without pretending it is a model call.

`EntryActivityProvider<TData>` receives a structured copy of a persisted custom
entry, including its data and identity. Classification is cached at construction
because entries are immutable; rebuilding history constructs a new consumer. It
uses the same unique-registration ownership and validated activity output as
messages and tools. Entry renderers still authorize visibility and preserve full
inspection. Actor names or direction arrows are never classification evidence.

Callbacks are synchronous and run on accepted input updates, not terminal frames.
Do not perform I/O, call models, start timers, or mutate inputs. Core isolates
callback mutations from canonical input with a structured copy, then validates
and freezes its own bounded output. Custom-message updates and tool
argument/result/lifecycle updates replace the cached classification. Resize,
hover, expansion, and theme invalidation reuse it.

## Classification contract

The public `TranscriptActivity` union has two dispositions:

| Disposition | Required fields | Optional fields |
| --- | --- | --- |
| `activity` | `origin`, `reason`, nonempty `label` | `summary`, `status`, `elapsedMs` |
| `communication` | `origin`, `reason` | None |

- `origin`: `extension`, `async`, `background`, `workflow`, or `supervisor`.
- Activity `reason`: `observation`, `receipt`, or `event`.
- Communication `reason`: `actionable`, `infrastructure`, or `dialogue`.
- `label` and `summary`: each at most 160 UTF-16 code units before sanitation.
- `status`: `info`, `warning`, `error`, `running`, `completed`, or `cancelled`.
- `elapsedMs`: finite, nonnegative, at most the largest safe integer; use a recorded
  duration, never infer one from a timestamp.

Only plain objects with own data fields are accepted. Known-field accessors,
unknown enum values, oversized text, malformed values, and throwing callbacks
invalidate the classification. Unknown keys are ignored without traversal.
Terminal commands, ANSI/OSC 8 sequences, line breaks, controls, and bidirectional
overrides are removed or flattened; ordinary Unicode is retained. Producer-owned
label and summary are the only generic description disclosed in activity rows.

Names must be nonempty, at most 256 code units, and contain no ASCII whitespace or
control characters. Registering a duplicate name within one extension throws.
Cross-extension collisions classify neither owner's data, including consumers
that obtained their callbacks before a late registration. On each accepted input
update, a held callback rechecks uniqueness and remains bound to its original
registration and runtime. It can recover after a collision clears only if that
original registration is still the unique active owner. It never adopts another
owner or a replacement registration. A consumer created while ambiguous remains
unclassified after the collision clears; a new lookup is needed to bind an owner.
These checks do not run providers on frames, resize, hover, or invalidation.
Unregister only removes its own registration and stops held callbacks from
classifying subsequent input updates. Invalidated extension runtimes cannot
execute or register stale callbacks.

Explicit `communication` stays outside activity. A registered callback returning
`undefined`, invalid data, or throwing also stays outside activity; it does not
silently fall back to native tool grouping. Without a registration, existing native
tool grouping is unchanged, including ordinary failures and unknown tools.
Unclassified custom content retains its existing safe compact/expand renderer,
not a forced raw-content dump. Legacy hints cannot classify a custom observation.
An unregistered idle control notice is not guessed to be activity from its prose,
type name, or event reason.

The original custom-message/tool renderers remain available on expansion. These
registrations do not change session records, signatures, images, provider/model
projections, tool outcomes, history, or cancellation.

## Read the block

The left anchor is `· activity ·`. Counts have reserved numeric and plural-label
cells; larger counts may increase that group's remembered width without capping
true numbers. Native calls, task results, wake-ups, observations, receipts, events,
and compactions have separate totals. Generic observations and receipts do not
inflate calls, tasks, completions, or a pending fraction.

Categories are selected in fixed order: file, code, todo, shell, background,
memory, agent, other. At most three appear, followed by the exact remaining count.
They are not reordered by frequency. The right suffix reserves terminal cells for
native-call lifecycle and progress; the progress fraction counts only native
calls. Narrow widths clip honestly with an ellipsis and keep the left identity
rather than substituting a state fragment. Expansion reveals every original item.

Click a summary to inspect that block; click an item to inspect its original
detail. Local choices remain separate from global summary/list/full controls.
See [keybindings](keybindings.md#compact-transcript-expansion).

Native compaction summaries join the block as distinct compaction items.
Their event clock is the actual recorded message timestamp when valid; there is no
invented start or duration. Reload does not add a second compaction-count notice.
Inspection shows the original `tokensBefore`; expansion shows the original
summary. They are not duplicate standalone cards, tool calls, or durations.
[Branch summaries and failed compactions](compaction.md) retain their existing
separate attention and lifecycle behavior.

Recorded codemode child rows retain their real tool names and use a measured
parent-origin cell. See [recorded codemode activity](codemode.md#recorded-activity).

Head-tail sampling budgets visual items, including live waiting/streaming and
recorded compactions. The live response occupies a sampled slot rather than a
third tail row; it never contributes a recorded call/event count. Empty assistant
envelopes use the same path, and original full inspection remains available.
Actual assistant narration keeps exactly one ordinary-background blank boundary
before activity; user and external spacing retain their existing behavior.

The built-in fallback footer has exactly two lines. Width breakpoints reserve
numeric slots, and extension statuses share the path/hint line rather than adding
a third line. Its existing context glyph is followed by `↻N`: successful recorded
compaction entries on the active branch, deduplicated by entry identity. An
unavailable branch is `↻?`, not an invented zero. Other branches and failed attempts
are not included. Narrow screens omit complete numeric fields. This does not
change extension-provided custom footers.

Transient inspection hints use the active configured bindings. A disabled
inspection action advertises no shortcut.

Head-tail mouse hit-testing uses the actual rendered sampled rows, including
omission and live-response slots; neither can select a hidden item. Recorded
end-only event clocks reserve their own cells at clock-enabled widths without an
invented start. Narrow descriptions may clip, but inspection preserves full facts.

New native/manual compactions capture numeric before/after context provenance on
the actual compaction entry. After is the SDK message estimator over the entire
prospective retained projection, including summary, retained messages and system
context, not only summary tokens or stale footer usage. Estimated values display
`~`; before distinguishes provider usage from mixed/full estimation. These optional
facts do not change summary text sent to the model. Invalid or historical missing
facts remain omitted, with no inferred historical after count. Full inspection
preserves exact values, basis and the original `tokensBefore`. Notifications resolve
the persisted checkpoint by identity, even when two summaries have identical text.
