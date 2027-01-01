# Session File Format

Sessions are stored as JSONL (JSON Lines) files. Each line is a JSON object with a `type` field. Session entries form a tree structure via `id`/`parentId` fields, enabling in-place branching without creating new files.

For programmatic creation, persistence, and tree navigation, see the [`SessionManager` API](sdk.md#sessionmanager-api). For append phases, failed writes, and unknown outcomes, see [Session append persistence](session-persistence.md).


## File Location

```
~/.pi/agent/sessions/--<path>--/<timestamp>_<session-id>.jsonl
```

By default, `<session-id>` is a UUID. Callers can supply a custom ID through the SDK or `--session-id`. For `<path>`, Pi removes the leading path separator and replaces `/`, `\\`, and `:` with `-`.

## Deleting Sessions

Sessions can be removed by deleting their `.jsonl` files under `~/.pi/agent/sessions/`.

Pi also supports deleting sessions interactively from `/resume` (select a session and press `Ctrl+D`, then confirm). When available, pi uses the `trash` CLI to avoid permanent deletion.

## Session Version

Sessions have a version field in the header:

- **Version 1**: Linear entry sequence (legacy, auto-migrated on load)
- **Version 2**: Tree structure with `id`/`parentId` linking
- **Version 3**: Renamed `hookMessage` role to `custom` (extensions unification)

Existing sessions are automatically migrated to the current version (v3) when loaded.

## Source Files

Source on GitHub ([pi](https://github.com/earendil-works/pi)):
- [`packages/coding-agent/src/core/session-manager.ts`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/session-manager.ts) - Session entry types and SessionManager
- [Message Types](message-types.md) - Shared message and content-block reference
- [`packages/coding-agent/src/core/messages.ts`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/messages.ts) - Extended message types
- [`packages/ai/src/types.ts`](https://github.com/earendil-works/pi/blob/main/packages/ai/src/types.ts) - Base message and content-block types
- [`packages/agent/src/types.ts`](https://github.com/earendil-works/pi/blob/main/packages/agent/src/types.ts) - Extensible `AgentMessage` union

For TypeScript definitions in your project, inspect `node_modules/@earendil-works/pi-coding-agent/dist/` and `node_modules/@earendil-works/pi-ai/dist/`.

## Messages

A `message` entry stores an [`AgentMessage`](message-types.md). Message content blocks, roles, usage, and message timestamps are defined in [Message Types](message-types.md).

A user message may carry `pasteRanges`: an array of `{ start, end }` UTF-16 offsets (end exclusive) into its joined text, marking regions the editor showed as large-paste markers. The field is display-only, so the TUI folds those regions in the transcript. The model sees `content` only, and providers never receive `pasteRanges`. Messages from older sessions, or from input that had no large pastes, have no `pasteRanges`.

Session entry timestamps are ISO 8601 strings. The nested message timestamp is a Unix timestamp in milliseconds.

## Entry Base

All entries (except `SessionHeader`) extend `SessionEntryBase`:

```typescript
interface SessionEntryBase {
  type: string;
  id: string;           // Usually an 8-char hex ID; may fall back to a full UUID
  parentId: string | null;  // Parent entry ID (null for a root entry)
  timestamp: string;    // ISO timestamp
}
```

## Entry Types

### SessionHeader

First line of the file. Metadata only, not part of the tree (no `id`/`parentId`).

```json
{"type":"session","version":3,"id":"uuid","timestamp":"2024-12-03T14:00:00.000Z","cwd":"/path/to/project"}
```

For sessions with a parent (created via `/fork`, `/clone`, or `newSession({ parentSession })`):

```json
{"type":"session","version":3,"id":"uuid","timestamp":"2024-12-03T14:00:00.000Z","cwd":"/path/to/project","parentSession":"/path/to/original/session.jsonl"}
```

#### Launcher-supplied facts

A launcher can set `NewSessionOptions.launch` when calling `SessionManager.create`,
`SessionManager.inMemory`, `SessionManager.newSession`, or `SessionManager.forkFrom`.
An SDK launcher passes that manager as `createAgentSession({ sessionManager })`.
These facts are written directly on the header, not nested under `launch`:

| Field | Meaning |
| :--- | :--- |
| `parentSessionId` | Parent's session identifier, not a transcript path. |
| `parentRunId` | Parent launcher run identifier, when there is one. |
| `agentType`, `depth` | Launcher-defined agent kind and nesting depth. |
| `requestedModel`, `requestedEffort` | Model spelling (including an alias) and effort requested at launch, not the resolved model or a later selection. |
| `launchedAt` | Launcher-supplied [RFC 3339](https://www.rfc-editor.org/rfc/rfc3339) UTC time, preferably with milliseconds. |

```typescript
const sessionManager = SessionManager.create(cwd, sessionDir, {
  launch: {
    parentSessionId: "parent-session-id",
    parentRunId: "run-id",
    agentType: "worker",
    depth: 1,
    requestedModel: "worker-alias",
    requestedEffort: "medium",
    launchedAt: new Date().toISOString(),
  },
});
```

Only those seven fields are copied; extra properties cannot replace core header fields
such as `id`, `type`, or `parentSession`. Unspecified facts are absent. Pi does not
infer them from environment variables,
paths, the selected model, or inherited headers. Opening a session preserves the
recorded facts; creating another session requires another explicit `launch` option.
The existing `parentSession` remains the parent transcript path with unchanged
fork behavior. Supply identifiers and requested settings only, never prompt content,
credentials, or account ids.

### SessionMessageEntry

A message in the conversation. The `message` field contains an `AgentMessage`. System messages carry the prompt and tool loadout: the first request of a session persists one with every prompt section and tool declaration, and later changes persist as system messages that patch `sections` by name (`null` removes one) and list `toolsAdded`/`toolsRemoved`. Replaying them in order yields the current prompt and tools; there is no separate prompt state entry.

```json
{"type":"message","id":"a0b1c2d3","parentId":null,"timestamp":"2024-12-03T14:00:00.000Z","message":{"role":"system","content":"","sections":{"preamble":"You are an expert coding assistant...","tools":"<tools>\n- read: ...\n</tools>","cwd":"/project"},"toolsAdded":[{"name":"read","description":"...","parameters":{}}],"timestamp":1733234400000}}
{"type":"message","id":"d4e5f6g7","parentId":"c3d4e5f6","timestamp":"2024-12-03T14:04:00.000Z","message":{"role":"system","content":"","sections":{"skills":"<skills>...</skills>"},"toolsRemoved":[{"name":"write"}],"timestamp":1733234640000}}
```

Sessions created before system messages existed have no leading system message; the first request declares the current prompt as a later system message, which replays the same way.

```json
{"type":"message","id":"a1b2c3d4","parentId":"prev1234","timestamp":"2024-12-03T14:00:01.000Z","message":{"role":"user","content":"Hello","timestamp":1733234401000}}
{"type":"message","id":"b2c3d4e5","parentId":"a1b2c3d4","timestamp":"2024-12-03T14:00:02.000Z","message":{"role":"assistant","content":[{"type":"text","text":"Hi!"}],"api":"anthropic-messages","provider":"anthropic","model":"claude-sonnet-4-5","usage":{...},"stopReason":"stop","timestamp":1733234402000}}
{"type":"message","id":"c3d4e5f6","parentId":"b2c3d4e5","timestamp":"2024-12-03T14:00:03.000Z","message":{"role":"toolResult","toolCallId":"call_123","toolName":"bash","content":[{"type":"text","text":"output"}],"isError":false,"timestamp":1733234403000}}
```

Assistant messages name the model that produced them. Newer messages also record `thinkingLevel`, the Pi thinking level requested for that response.

#### Assistant billing facts

Built-in provider APIs add `message.billing`. It is independent of normalized `usage`:
no existing message field changes, including `model` when it contains an account-bearing
[Amazon Resource Name (ARN)](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference-arns.html).
Older sessions may omit `billing`. New assistant session entries always carry
`responseId`, `attempt`, and `awsRequestId` under `billing`, even for custom adapters
with no other billing facts. Every field remains optional in the reader types;
unknown values are written as `null`, not estimated.

| Field | Meaning |
| :--- | :--- |
| `responseId` | Provider's stable response/message id, when the built-in adapter exposes it. Converse has no separate response id, so it is `null`; an AWS request id is not substituted. |
| `attempt` | 1-based count of observed tries for a logical request, as defined in [Attempt persistence and retry visibility](#attempt-persistence-and-retry-visibility). Directly appended messages without invocation facts use `null`. |
| `awsRequestId` | Converse's header-derived request id from the SDK response or exception, otherwise `null`. It undergoes the same privacy check as other billing strings. |
| `tierRequested` | Tier in the effective request body after all request hooks: `serviceTier.type` for Converse, `service_tier` for OpenAI/Anthropic. Absent tier is `null`. |
| `tierApplied` | Only a tier reported by the response, never a fallback to the requested tier. Sources are listed below. |
| `cacheWrites` | Provider-reported cache-write counts grouped by cache lifetime, using the provider's spelling. Duplicate Converse `cacheDetails` lifetimes are summed; zero is retained. Anthropic retains the field names in `cache_creation` (for example, `ephemeral_5m_input_tokens`). No reported split means `null`. |
| `rawUsage` | The whole final provider usage object, parsed as JSON and copied before normalization. Unknown fields and nesting are retained. For Anthropic, the final delta can be a partial object: it is not merged with the start event. |
| `rawUsageWithheld` | `true` only when the privacy check withholds the whole object; otherwise `false`, including when no usage arrived. |
| `modelRequested`, `modelId` | Configured model id and effective wire model id, respectively. An ARN is reduced to the model id in its `foundation-model/` or `inference-profile/` resource text. An opaque `application-inference-profile/` resource yields `null`; nothing is looked up. |
| `inferenceProfile` | `global.` or `us.` when the wire model id explicitly starts with that prefix; otherwise `null`. |
| `region`, `endpoint` | Resolved SDK request region for Converse (not the eventual serving region), otherwise `null`; endpoint is `bedrock` for Converse, otherwise the provider name, never a URL or header. |
| `startedAt`, `endedAt` | [RFC 3339](https://www.rfc-editor.org/rfc/rfc3339) UTC strings with milliseconds. Start is the provider stream invocation; end is observation of the final usage event, before caller event hooks run, not stream termination. Without usage, end is `null`. |

The capture follows built-in provider dispatch, including `streamSimple` and deferred
response retrieval. The low-level implementation modules do not independently add
billing facts; custom adapters must provide their own provider facts or leave them
unknown. Session persistence fills only the three required attempt fields with `null`
when no facts were supplied.

| API | Raw usage source | Applied tier source | Is existing `usage.provider.raw` the same usage object? |
| :--- | :--- | :--- | :--- |
| Bedrock ConverseStream | `metadata.usage` | `metadata.serviceTier.type` ([AWS response metadata](https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_ConverseStreamMetadataEvent.html)) | Yes, final metadata usage. |
| Anthropic Messages | Last `message_delta.usage`, or `message_start.message.usage` if no delta usage arrived | `usage.service_tier` | No in a normal completed stream: existing raw preserves start usage; billing preserves final delta usage. Lifetime counts can come from the start event when absent from the delta. |
| OpenAI Chat Completions | Final `usage`, or the first choice's `usage` for compatible providers | Chunk `service_tier` | Yes. |
| OpenAI Responses, Azure Responses | Last `response.usage` | `response.service_tier` | Yes for completed responses; billing can also observe usage on failed events. |
| OpenAI Codex Responses | Last `response.usage`, before event/status normalization | `response.service_tier` | Yes for completed responses. |
| Google Generative AI, Vertex | Final `usageMetadata` | None | Yes. |
| Mistral Conversations | Final `usage` | None | Yes. |
| Pi Messages | None: transports normalized Pi messages, not provider usage | None | No provider usage object is captured. |

"Same" above means equal JSON values, not object identity. Billing snapshots before
caller stream observers run; a caller that modifies an event can change the old raw
field but not the billing snapshot. Privacy withholding is the other exception.

The privacy check reads every key and string value at every depth, never a number.
It rejects a string containing an ARN with a 12-digit account field, an account id
from the configured model ARN, any known request credential value, or an
AWS access key id by shape (`AKIA` or `ASIA` followed by 16 uppercase letters or digits).
Known credentials include the API key, authentication header credentials, SDK-client
API keys/tokens, and Bedrock's selected AWS identity or bearer token. No other privacy
property is inferred. A rejected object is withheld whole, never redacted. Numeric
cache counts remain available even when raw usage is withheld. Non-usage billing
strings undergo the same private-string check; request metadata, content, headers,
credential values, and endpoint URLs are never copied into billing.

#### Attempt persistence and retry visibility

A **logical request** here means one assistant response Pi asks for, including retries
of that response. A new user request or a continuation after a successful tool response
starts its count again. The count describes observed tries, not an estimate of requests
that may have been billed.

Pi appends the terminal assistant response before scheduling its agent-level retry.
A stream that reports usage and then fails therefore retains its own assistant line
with `stopReason: "error"`, normalized usage, and billing facts. On retry, the existing
[context edit](#contexteditentry) omits the failed response from future model context,
including after resume. Raw history is not removed. Session statistics count each raw
assistant entry once, including omitted failures. No duplicate usage entry is created.

| Layer | What Pi observes and counts | What remains unknown |
| :--- | :--- | :--- |
| Agent-level retries and compact-and-retry recovery | Combines an adapter's observed send count with preceding failed sends; the next observed try continues the logical request's count. | A stream invocation alone proves no send. Missing adapter counts and preparation errors have `attempt: null`. |
| Converse strict-tool schema fallback | Each explicit SDK send, counted immediately before calling `client.send`, after command construction and request hooks. Its successful response can have attempt 2 even without an earlier usage line. | A preparation failure adds no try: before the first send, `attempt` stays `null`; before a fallback send, the count stays at the first send. The rejected schema starts no stream and returns no usage, so no failed usage is invented. |
| Bedrock SDK internal retries | One outcome of `client.send`, not individual internal tries. | **Gap for the usage-ledger requester:** per-try response ids and usage are unavailable to this capture. SDK `$metadata.attempts` is not used to fill `billing.attempt` or manufacture usage lines. |
| Other provider SDKs, adapter-local retry loops, and custom adapters | No send boundary is instrumented here; `attempt` stays `null` unless the adapter supplies an observed count. | **Gap for the usage-ledger requester:** send counts and individual retry outcomes are not instrumented outside Converse. Entering a stream function or preparing a request is never substituted for a send. |

Converse's first observed send starts at 1. The coding-agent session combines the
observed local count with preceding failed sends when it retries. A preparation-only
failure does not erase those preceding sends or consume another number. Counts that
cannot be observed remain `null`. No prompt or response content is copied into the new facts.

For Converse, the AWS SDK exposes `x-amzn-requestid` as
`ConverseStreamCommandOutput.$metadata.requestId`; thrown SDK service exceptions also
carry `$metadata.requestId`. The installed Smithy HTTP protocol's `deserializeMetadata`
reads that header, falling back to `x-amzn-request-id` and `x-amz-request-id`. This was
confirmed against the installed SDK source on 2026-11-18, including its
`ResponseMetadata` declaration, which separately exposes `attempts` and `totalRetryDelay`.
See the [AWS SDK output type](https://docs.aws.amazon.com/AWSJavaScriptSDK/v3/latest/Package/-aws-sdk-client-bedrock-runtime/Interface/ConverseStreamCommandOutput/)
and [Converse adapter](../../ai/src/api/bedrock-converse-stream.ts). A stream-event
exception without its own metadata keeps the opening response's request id. If neither
source provides one, the field is `null`.

### ModelChangeEntry

Emitted when the user switches models mid-session. The latest entry is the selected model, which may be a [virtual model](virtual-models.md); assistant messages then name the physical model that answered.

```json
{"type":"model_change","id":"d4e5f6g7","parentId":"c3d4e5f6","timestamp":"2024-12-03T14:05:00.000Z","provider":"openai","modelId":"gpt-4o"}
```

### ThinkingLevelChangeEntry

Emitted when the user changes the thinking/reasoning level.

```json
{"type":"thinking_level_change","id":"e5f6g7h8","parentId":"d4e5f6g7","timestamp":"2024-12-03T14:06:00.000Z","thinkingLevel":"high"}
```

### ContextLimitChangeEntry

Records the working-context ceiling chosen for this session. The latest entry on the branch wins, and `null` returns the session to the model's own working window. The value is history policy, not a model fact: it drives automatic compaction and context reporting, while provider requests still fit against the model's physical `contextWindow`. It is restored at launch as `contextLimit`.

```json
{"type":"context_limit_change","id":"h8i9j0k1","parentId":"g7h8i9j0","timestamp":"2024-12-03T14:07:30.000Z","context_limit":200000}
```

### UsageEntry

Records model-attributed usage that is not an assistant message and does not participate in LLM context. `kind` is an arbitrary string identifying the operation; for example, cache warming uses `"cache_warm"`. Extensions write usage entries with [`pi.appendUsage()`](extensions.md#piappendusagerecord).

```json
{"type":"usage","id":"f6g7h8i9","parentId":"e5f6g7h8","timestamp":"2024-12-03T14:08:00.000Z","kind":"cache_warm","provider":"anthropic","model":"claude-sonnet-4-5","usage":{"input":0,"output":0,"cacheRead":50000,"cacheWrite":0,"totalTokens":50000,"cost":{"input":0,"output":0,"cacheRead":0.015,"cacheWrite":0,"total":0.015}}}
```

Usage entries contribute to session token and cost totals. Pi hides them from the conversation tree. Failure records (`compaction_failed`, `branch_summary_failed`) are attached to the current leaf without moving it, so an aborted or failed compaction or tree navigation leaves the session position unchanged; `cache_warm` entries advance the leaf. Consumers should treat unknown `kind` values as normal usage rather than rejecting them.

Built-in `kind` values:

- `cache_warm`: a successful cache warm.
- `cache_warm_failed`: a cache warm that errored or aborted; the provider-reported usage is kept, and the warm shows no notice.
- `compaction_failed`: a summary for compaction that failed, aborted, or completed but was then discarded, so no compaction entry kept its usage.
- `branch_summary_failed`: a branch summary that failed, aborted, or was discarded, for the same reason.

The failure kinds record provider-reported usage from requests whose result was not kept. Their `note` says `aborted after N request(s)`, `error after N request(s): <message>`, or `discarded: <message>`. A missing record means the provider reported no usage, not zero.

### CompactionEntry

Created when context is compacted. Stores a summary of earlier messages and a complete system prompt/tool checkpoint.

```json
{"type":"compaction","id":"f6g7h8i9","parentId":"e5f6g7h8","timestamp":"2024-12-03T14:10:00.000Z","summary":"User discussed X, Y, Z...","firstKeptEntryId":"c3d4e5f6","tokensBefore":50000,"systemMessage":{"role":"system","content":"You are a coding assistant.","toolsAdded":[],"timestamp":1733235000000}}
```

`firstKeptEntryId` is required. It identifies the first entry retained from before the compaction entry. When rebuilding context, Pi replaces older summarized entries with the compaction summary and keeps the range beginning at this entry. A retain-none compaction stores its own ID in this field, so no preceding entries are retained.

Optional fields:
- `systemMessage`: The replayed prompt sections and tool declarations at the compaction boundary; it becomes the leading system message of the compacted context, and system messages among the kept entries are dropped in its favor. It is absent on older session entries.
- `usage`: LLM usage from generating the summary; included in session token and cost totals
- `details`: Implementation-specific data (e.g., `{ readFiles: string[], modifiedFiles: string[] }` for default, or custom data for extensions)
- `fromHook`: `true` if generated by an extension, `false`/`undefined` if pi-generated (legacy field name)

### ContextEditEntry

Append-only edit of one earlier context-producing entry. It changes only future model context; the target entry and its metadata remain unchanged in raw history, UI, exports, and session accounting.

```json
{"type":"context_edit","id":"g6h7i8j9","parentId":"f6g7h8i9","timestamp":"2024-12-03T14:11:00.000Z","targetId":"c3d4e5f6","replacement":null}
```

Targets may be user, assistant, tool-result, or custom-message entries. `replacement: null` omits the target from model context. A non-null `replacement` replaces only the target message content. String replacements for assistant and tool-result entries are normalized to one text block because those roles require content arrays. If several edits target the same entry, the latest edit on the active branch wins. Edits are branch-relative: navigating to a point before the edit reveals the target's original contribution again.

### BranchSummaryEntry

Created when switching branches via `/tree` with an LLM generated summary of the left branch up to the common ancestor. Captures context from the abandoned path.

```json
{"type":"branch_summary","id":"g7h8i9j0","parentId":"a1b2c3d4","timestamp":"2024-12-03T14:15:00.000Z","fromId":"f6g7h8i9","summary":"Branch explored approach A..."}
```

`parentId` is the entry from which the new branch continues. `fromId` is the previous leaf whose abandoned path was summarized.

Optional fields:
- `usage`: LLM usage from generating the summary; included in session token and cost totals
- `details`: File tracking data (`{ readFiles: string[], modifiedFiles: string[] }`) for default, or custom data for extensions
- `fromHook`: `true` if generated by an extension, `false`/`undefined` if pi-generated (legacy field name)

### CustomEntry

Extension state persistence. Does NOT participate in LLM context.

```json
{"type":"custom","id":"h8i9j0k1","parentId":"g7h8i9j0","timestamp":"2024-12-03T14:20:00.000Z","customType":"my-extension","data":{"count":42}}
```

Use `customType` to identify your extension's entries on reload. Interactive mode can render custom entries via `pi.registerEntryRenderer(customType, renderer)`, but they still do not participate in LLM context.

Pi stores [virtual model](virtual-models.md) router state as custom entries with `customType` `pi.virtual-model-state` and `data` `{ provider, modelId, state }`.

### CustomMessageEntry

Extension-injected messages that DO participate in LLM context.

```json
{"type":"custom_message","id":"i9j0k1l2","parentId":"h8i9j0k1","timestamp":"2024-12-03T14:25:00.000Z","customType":"my-extension","content":"Injected context...","display":true}
```

Fields:
- `content`: String or `(TextContent | ImageContent)[]` (same as UserMessage)
- `display`: `true` = show in TUI with distinct styling, `false` = hidden
- `details`: Optional extension-specific metadata (not sent to LLM)

### LabelEntry

User-defined bookmark/marker on an entry.

```json
{"type":"label","id":"j0k1l2m3","parentId":"i9j0k1l2","timestamp":"2024-12-03T14:30:00.000Z","targetId":"a1b2c3d4","label":"checkpoint-1"}
```

Set `label` to `undefined` to clear a label.

### SessionInfoEntry

Session metadata (e.g., user-defined display name). Set via `/name`, `--name` / `-n`, or `pi.setSessionName()` in extensions.

```json
{"type":"session_info","id":"k1l2m3n4","parentId":"j0k1l2m3","timestamp":"2024-12-03T14:35:00.000Z","name":"Refactor auth module"}
```

The session name is displayed in the session selector (`/resume`) instead of the first message when set.

## Tree Structure

Entries normally form one tree, but navigation APIs can create multiple roots:
- A root entry has `parentId: null`; the first entry is initially the root
- Each non-root entry points to its parent via `parentId`
- Branching creates new children from an earlier entry
- The "leaf" is the current position in the tree
- Calling `resetLeaf()` or `branchWithSummary(null, ...)` allows a later entry to become another root

```
[user msg] ─── [assistant] ─── [user msg] ─── [assistant] ─┬─ [user msg] ← current leaf
                                                            │
                                                            └─ [branch_summary] ─── [user msg] ← alternate branch
```

## Context Building

`buildContextEntries()` walks from the current leaf to the root, producing the active entry list while honoring compaction:

1. Collects all entries on the path
2. If one or more `CompactionEntry` values are on the path, uses the latest one:
   - Includes the compaction entry first
   - Includes non-system entries from `firstKeptEntryId` up to, but not including, the compaction entry
   - Includes entries after the compaction entry
3. Preserves non-message entries in the selected range so interactive mode can render them

`buildSessionProjection()` then applies the latest `context_edit` for each selected target. It returns the model-visible messages together with their source entries. Omitted targets produce no message; replacements retain the source entry's role and metadata while changing only content. The raw selected entries are not modified.

`buildSessionContext()` builds on that projection to produce the message list for the LLM:

1. Extracts current model and thinking level settings from the full path
2. Converts selected entries to messages:
   - `message` -> stored `AgentMessage`
   - `compaction` -> complete system checkpoint followed by `compactionSummary`
   - `branch_summary` -> `branchSummary`
   - `custom_message` -> `CustomMessage`
   - `context_edit` -> no context message of its own
   - `usage` and `custom` -> no context message

The compaction summary replaces entries before `firstKeptEntryId`. Pre-compaction system messages are folded into the complete checkpoint rather than replayed from the retained range. Retained non-system entries and all entries after the compaction remain available to the LLM.

## Parsing Example

```typescript
import { readFileSync } from "fs";

const lines = readFileSync("session.jsonl", "utf8").trim().split("\n");

for (const line of lines) {
  const entry = JSON.parse(line);

  switch (entry.type) {
    case "session":
      console.log(`Session v${entry.version ?? 1}: ${entry.id}`);
      break;
    case "message":
      console.log(`[${entry.id}] ${entry.message.role}: ${JSON.stringify(entry.message.content)}`);
      break;
    case "compaction":
      console.log(`[${entry.id}] Compaction: ${entry.tokensBefore} tokens summarized`);
      break;
    case "branch_summary":
      console.log(`[${entry.id}] Branch from ${entry.fromId}`);
      break;
    case "usage":
      console.log(`[${entry.id}] Usage (${entry.kind}): ${entry.usage.totalTokens} tokens`);
      break;
    case "custom":
      console.log(`[${entry.id}] Custom (${entry.customType}): ${JSON.stringify(entry.data)}`);
      break;
    case "custom_message":
      console.log(`[${entry.id}] Extension message (${entry.customType}): ${entry.content}`);
      break;
    case "label":
      console.log(`[${entry.id}] Label "${entry.label}" on ${entry.targetId}`);
      break;
    case "model_change":
      console.log(`[${entry.id}] Model: ${entry.provider}/${entry.modelId}`);
      break;
    case "thinking_level_change":
      console.log(`[${entry.id}] Thinking: ${entry.thinkingLevel}`);
      break;
  }
}
```
