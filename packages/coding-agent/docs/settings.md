# Settings Reference

This reference lists user-configurable settings, their types, defaults, and purposes. Project settings override agent-directory settings. Resource lists are combined. See [Configuration](configuration.md) for file locations and trust behavior.

Add `"$schema": "https://pi.dev/schemas/settings.schema.json"` to `settings.json` for editor validation and completion.

## Model and thinking

<a id="model-cycling"></a>

| Setting | Type | Default | Description |
|---|---|---|---|
| `defaultProvider` | string | Automatic | Startup AI provider. |
| `defaultModel` | string | Automatic | Startup model ID. |
| `defaultThinkingLevel` | `"off" \| "minimal" \| "low" \| "medium" \| "high" \| "xhigh" \| "max"` | `"medium"` | Startup thinking level. |
| `modelThinkingLevels` | object | None | Per-model startup thinking levels keyed by exact `provider/modelId`. |
| `thinkingBudgets` | object | Built-in budgets | Token budgets for `minimal`, `low`, `medium`, and `high` thinking levels. |
| `enabledModels` | `string[]` | All available models | Model patterns used for startup selection and model cycling. Uses the same format as `--models`. |
| `modelFallbacks` | object | None | Ordered fallback model references keyed by exact `provider/modelId`. On a deterministic provider content-policy refusal (HTTP 451 / `censorship_blocked`), Pi switches the session model to the first available fallback and retries the failed work. |
| `hideThinkingBlock` | boolean | `false` | Thinking is folded into activity rows; when `false`, inspecting activity (list view) opens thinking rows by default. |
| `notices.cacheMisses` | boolean | `false` | Show a notice when a response re-bills a significant part of the prompt cache, such as after a model switch or an idle gap. |
| `notices.cacheWarming` | boolean | `false` | Show the cost of cache warming requests. |
| `notices.compactionCosts` | boolean | `false` | Show the cost of compactions and branch summaries. |
| `notices.reasoningDrops` | boolean | `false` | Show a notice when a provider drops reasoning items from a request, such as OpenAI reasoning items after a prefix mismatch or Anthropic thinking blocks during recovery. |
| `activityView.restingMode` | `"summary" \| "head-tail"` | `"summary"` | Resting view of activity blocks. `summary` shows one count row; `head-tail` shows the first and last rows with an exact omitted count, and clicking the block opens its full list. |
| `activityView.headRows` | integer (1–20) | `2` | Rows shown before the omitted count in the `head-tail` resting view. |
| `activityView.tailRows` | integer (1–20) | `2` | Rows shown after the omitted count in the `head-tail` resting view. |
| `cacheWarming` | `"off" \| "streaming" \| "idle"` | `"idle"` | Keep eligible provider prompt caches warm during active runs and, with `"idle"`, for up to 30 minutes between runs. `"streaming"` warms only during active runs. Global setting only. |

Cache warming runs only when the model declares a cache lifetime and Pi estimates at least $0.05 in avoided cache-miss cost. Refresh usage counts toward session totals but does not enter model context. `/session` shows the next decision; extensions can override it with `cache_warming_decision`. See [Prompt Cache Lifetimes](models.md#prompt-cache-lifetimes).

`modelFallbacks` is session-scoped control, not a persisted default. When a request or built-in compaction summary receives a content-policy refusal, Pi resolves the current model's ordered list with exact `provider/modelId` references, skips missing, virtual, already-visited, or unauthenticated models, changes the session model for the rest of the session, and retries the failed work. Normal requests and `/compact` use the same route. A fallback model's own `modelFallbacks` entry can define the next step in a chain. Other provider errors keep their normal retry/error behavior.

See [Choose a Model](models.md) for model selection and thinking controls.

## Interaction

| Setting | Type | Default | Description |
|---|---|---|---|
| `steeringMode` | `"all" \| "one-at-a-time"` | `"one-at-a-time"` | How queued steering messages are delivered. |
| `followUpMode` | `"all" \| "one-at-a-time"` | `"one-at-a-time"` | How queued follow-up messages are delivered. |
| `externalEditor` | string | `$VISUAL`, `$EDITOR`, then platform default | Command opened by the external-editor keybinding. |
| `doubleEscapeAction` | `"tree" \| "fork" \| "none"` | `"tree"` | Action for double Escape with an empty editor. |
| `treeFilterMode` | `"default" \| "no-tools" \| "user-only" \| "labeled-only" \| "all"` | `"default"` | Initial filter used by `/tree`. |
| `defaultProjectTrust` | `"ask" \| "always" \| "never"` | `"ask"` | Fallback project-trust behavior. **Can only be set in agent-directory settings.** |

## Tools

| Setting | Type | Default | Description |
|---|---|---|---|
| `defaultTools` | `string[]` | `read`, `bash`, `edit`, `write` | Tools enabled at startup. Plain names replace the defaults; `+name` adds a tool and `-name` removes one. An empty array disables all built-in tools but not extension or SDK tools. |
| `codemode.mode` | `"on"` \| `"only"` | `"on"` | How the `codemode` tool presents tools while it is active. `on`: declared tools get a note on calling them from scripts appended to their description, and the `codemode` prompt section lists only tools that are not declared. `only`: the section also lists the active built-in and extension tools with their declarations, and they are hidden from the model, so it reaches them through `codemode`. |
| `codemode.inlineBudget` | number | `0` | Estimated tokens (characters / 4) the `codemode` prompt section may spend on tool declarations. Tools that do not fit are named, or only their namespace is listed, and scripts look up their APIs with `api()`. |
| `repeatedToolCalls.enabled` | boolean | `true` | Answer, then recover or stop, a model that repeats one tool call, rotates among a small set of calls, or repeats identical tool-less turns. `false` turns all loop detection off. |
| `repeatedToolCalls.action` | `"recover"` \| `"end"` | `"recover"` | What to do when loop detection reaches its end point. `"recover"` backs up before the repeating run, compacts the context, and resumes once per run (a second loop in the same run ends it). `"end"` stops the run immediately. |
| `repeatedToolCalls.noticeAt` | number | `6` | The identical call that is no longer run: the model gets a tool result saying the call was made that many times with an unchanged result and that repeating it adds nothing (for `read`, with the last result's `Use offset=… to continue` hint). Every further identical call gets the same answer. |
| `repeatedToolCalls.endAt` | number | `9` | The identical call that ends the agent run. Raised to `noticeAt + 1` when lower. The run ends normally; `--mode json` emits a `loop_detected` event ([JSON mode](json.md#repeated-tool-calls)), text print mode writes the reason to stderr, and the interactive UI shows it and keeps the session open. |
| `repeatedToolCalls.window` | number \| `false` | `40` | Sliding window size of recent tool calls checked by the rotation rule. When the last `window` calls are drawn from at most `maxDistinct` distinct `(tool, arguments, result)` triples, the next call inside that set is not run and gets a notice instead. `0` or `false` disables the rotation rule. |
| `repeatedToolCalls.maxDistinct` | number \| `false` | `5` | Maximum distinct `(tool, arguments, result)` triples allowed in the rotation window before noticing. `0` or `false` disables the rotation rule. |
| `repeatedToolCalls.rotationEndExtra` | number \| `false` | `12` | Number of further calls inside the rotation set after notice before ending the run. `0` or `false` disables ending on rotation. |
| `repeatedToolCalls.toollessTurns` | number \| `false` | `15` | Consecutive agent turns with no tool call and identical assistant text (compared by hash) before ending the run. `0` or `false` disables. |

The defaults come from a measurement on 2026-11-19 over 1,213 `--mode json` runs and 3,157 session files: outside the two looping runs (613 and 470 identical calls), no run had more than 2 identical calls in a row. Calls a tool makes itself (for example from a `codemode` script) are not counted.

Available built-in tools are `read`, `bash`, `powershell`, `edit`, `write`, `grep`, `find`, and `ls`. `defaultTools` can also name `codemode` and `tool_search`, which built-in extensions register inactive, and other extension tools registered inactive.

A list of only `+name` and `-name` entries changes the inherited selection instead of replacing it. For example, this enables `codemode` next to the default tools:

```json
{
  "defaultTools": ["+codemode"]
}
```

This replaces `bash` with `powershell` and enables `grep`: `["-bash", "+powershell", "+grep"]`. Project settings apply on top of user settings: a project list with only `+name` and `-name` entries changes the user's selection, and a project list with a plain name replaces it. In one list, plain names form the selection, and `+name` and `-name` then apply in order.

`/reload` enables tools newly added to `defaultTools`. It does not disable tools removed from it or re-enable unchanged tools you turned off. `--tools` with plain names, `--no-tools`, and `--no-builtin-tools` override `defaultTools`, also on reload.

CLI tool options override this setting for one invocation. `--tools` with only `+name` and `-name` entries changes the resolved `defaultTools` selection instead, for example `pi --tools +codemode`. On `/reload`, these entries apply to the reloaded setting too, so a tool removed with `-name` stays removed. See [Command Line](cli.md#tools).

## Sessions and context

| Setting | Type | Default | Description |
|---|---|---|---|
| `sessionDir` | string | Agent session directory | Session storage directory. Relative paths resolve from the working directory. `PI_CODING_AGENT_SESSION_DIR` and `--session-dir` override this setting. |
| `sessionShareDestination` | `"auto" \| "gist" \| "radius"` | `"auto"` | Destination used by `/share`. `auto` uses Radius when authenticated and otherwise creates a GitHub gist. `gist` always uses a gist. `radius` requires Radius authentication and never falls back to a gist. |

### Compaction

| Setting | Type | Default | Description |
|---|---|---|---|
| `compaction.enabled` | boolean | `true` | Enable automatic compaction. |
| `compaction.reserveTokens` | number | `16384` | Free context tokens below which automatic compaction starts. |
| `compaction.keepRecentTokens` | number | `20000` | Recent tokens retained without summarization. |
| `compaction.outputCapRecovery` | object | `{"enabled": true, "models": ["deepseek"]}` | Compact and retry when a matching model stops at its output cap. |
| `compaction.modelOverrides` | object | None | Per-model token settings keyed by exact `provider/modelId`. |

<a id="per-model-compaction-overrides"></a>

Compaction token values must be non-negative safe integers. Each value resolves independently from the matching model override, then the ordinary compaction setting, then the built-in default. Project and user objects merge before model lookup.

`compaction.outputCapRecovery.models` is a list of case-insensitive substrings matched against `provider/modelId`. A length stop at the model's own output cap normally means the model spent its allowance on purpose, and compacting cannot help; for a model that loops instead, the whole allowance goes on thinking and nothing usable comes out, and the smaller prompt a compaction leaves behind is what breaks the loop. A matching model therefore compacts and retries once, the same bounded attempt context overflow gets. `enabled: false` turns the route off without emptying the list.

See [Compaction Reference](compaction.md) for trigger, summarization, and validation behavior.

### Branch summaries

| Setting | Type | Default | Description |
|---|---|---|---|
| `branchSummary.reserveTokens` | number | `16384` | Tokens reserved when summarizing branch history. |
| `branchSummary.skipPrompt` | boolean | `false` | Skip the branch-summary prompt and default to no summary. |

## Terminal and display

| Setting | Type | Default | Description |
|---|---|---|---|
| `theme` | string | `"system"` | Built-in or custom theme name. `system` derives colors from the terminal theme. |
| `quietStartup` | boolean \| `"header"` | `false` | `true` hides the startup header and loaded-resource listing. `"header"` keeps the header (version and key hints) but hides the model scope line and loaded-resource listing. |
| `tuiMode` | `"regular" \| "fullscreen"` | `"fullscreen"` | Interactive terminal UI mode. |
| `fullscreenExitOutput` | `"transcript" \| "resume-hint"` | `"transcript"` | Output printed when fullscreen mode exits. |
| `fullscreenScrollbar` | `"auto" \| "always" \| "hidden"` | `"auto"` | Fullscreen transcript scrollbar behavior. |
| `fullscreenCopyOnSelect` | boolean | `true` | Copy selected text automatically in fullscreen mode. |
| `fullscreenWheelScrollLines` | `"auto"` \| number | `"auto"` | Lines per mouse-wheel event in fullscreen mode, from 1 to 100. `"auto"` moves one line per event in local macOS terminals, which already accelerate wheel and trackpad input; elsewhere, and over SSH, it speeds up fast wheel spins to at most 6 lines per event. Alt+wheel moves five times as far. |
| `editorPaddingX` | number | `0` | Horizontal editor padding from 0 to 3 cells. |
| `outputPad` | `0 \| 1` | `1` | Horizontal transcript padding for messages, tool output, `!` command output, and summary blocks. |
| `autocompleteMaxVisible` | number | `5` | Visible autocomplete entries, from 3 to 20. |
| `showHardwareCursor` | boolean | `false` | Use the terminal cursor instead of Pi's drawn cursor. Pi still positions it for input methods. |
| `terminal.showImages` | boolean | `true` | Display inline images when supported. |
| `terminal.imageWidthCells` | number | `60` | Preferred inline image width in terminal cells. |
| `terminal.clearOnShrink` | boolean | `false` | Clear empty rows when rendered content shrinks. When unset, `PI_CLEAR_ON_SHRINK=1` enables it. |
| `terminal.showTerminalProgress` | boolean | `false` | Show OSC 9;4 progress in the terminal tab. |
| `longInputFold` | object | `{ "enabled": true, "maxLines": 20, "maxCodePoints": 2000 }` | Folds long user messages that have no large-paste provenance in the transcript, showing a preview until ctrl+o expands them. These defaults are a conservative choice, not a user-specified threshold. Invalid values fall back to their defaults. |
| `terminal.hyperlinks` | `boolean \| "auto"` | `"auto"` | Override OSC 8 hyperlink detection. |
| `terminal.images` | `"kitty" \| "iterm2" \| "auto" \| false` | `"auto"` | Override inline-image protocol detection. |
| `terminal.trueColor` | `boolean \| "auto"` | `"auto"` | Override true-color detection. |
| `images.autoResize` | boolean | `true` | Resize images to at most 2000 by 2000 pixels before sending them to a model. |
| `images.blockImages` | boolean | `false` | Prevent images from being sent to models. |
| `markdown.codeBlockIndent` | string | `"  "` | Prefix used to indent rendered code blocks. |
| `markdown.mermaid` | `"off" \| "final" \| "streaming"` | `"streaming"` | Mermaid rendering mode. |
| `markdown.showLinkUrls` | boolean | `false` | Print link targets after link text, also when the terminal makes links clickable. |

See [Themes](themes.md) and [Terminal Setup](terminal-setup.md) for format and platform details.

### Transcript presentation

`SettingsManager.getTranscriptPresentation()` normalizes the `transcriptPresentation` group; `setTranscriptPresentation()` preserves supplied values and queues the usual settings write. The interactive transcript consumes this policy for tools, custom messages, displayed entries, extension notices, and user shell rows. `/settings` has one Transcript presentation submenu for mode and maximum lines; existing exact exceptions are retained. Edit exceptions in the settings file. Policy changes refresh existing rows without rebuilding execution state. The normalized defaults are:

```json
{
  "transcriptPresentation": {
    "mode": "compact",
    "maxLines": 2,
    "exceptions": []
  }
}
```

`mode` accepts `compact` or `legacy`; `maxLines` accepts integer 1–4. Each exception has an exact `kind` (`tool`, `message`, `entry`, `notice`, or `shell`) and `name`, with optional `mode` and `maxLines`. First valid duplicate wins; omitted or invalid exception fields inherit the normalized group defaults. Invalid entries are skipped, and invalid global values fall back to compact/two-line defaults with a bounded settings diagnostic.

Trusted project fields merge with user fields; the exceptions array replaces, rather than extends, its inherited array. The setter retains omitted exception fields so they continue inheriting after a later override. Reads return independent copies. Recreating the merged object through an unrelated theme change does not repeat an unchanged diagnostic; an explicit reload revalidates newly loaded configuration. Read diagnostics with `drainErrors()` and await `flush()` for queued writes.

`legacy` restores renderer-owned collapsed layouts and shell framing without compact line bounds. Expansion always retains existing detail, images, and interactive controls. A tool exception uses its registered name; message/entry exceptions use custom type; notices use severity; shell uses `user-shell`. Exceptions are literal exact matches, not patterns.

See the [compact display contract](extensions.md#compact-display-data) for producer disclosure responsibility and redaction-safe fallback. Presentation does not change model context, session data, RPC/print results, thinking visibility, summary generation, or accounting.

## Network and retries

| Setting | Type | Default | Description |
|---|---|---|---|
| `transport` | `"auto" \| "sse" \| "websocket" \| "websocket-cached"` | `"auto"` | Preferred transport for AI providers that support multiple transports. |
| `httpProxy` | string | None | Proxy URL applied as `HTTP_PROXY` and `HTTPS_PROXY` for Pi-managed HTTP clients. **Can only be set in agent-directory settings.** |
| `httpIdleTimeoutMs` | number \| `"disabled"` | `300000` | HTTP header and body idle timeout in milliseconds. Set to `0` or `"disabled"` to disable. The same idle limit applies to Bedrock: a stalled connection is abandoned, but a response that keeps sending bytes can continue. |
| `websocketConnectTimeoutMs` | number \| `"disabled"` | `15000` | WebSocket connection timeout in milliseconds. Set to `0` or `"disabled"` to disable. |
| `streamFirstByteTimeoutMs` | number \| `"disabled"` | `45000` | Longest wait for a model response's first event. A response that exceeds it ends as a retryable `timed out` error, and the session retries it under the `retry` settings. Set to `0` or `"disabled"` to turn it off. Raise it for a local model server that takes longer to read a large prompt. |
| `streamIdleTimeoutMs` | number \| `"disabled"` | `60000` | Longest silence between a model response's events, after the first. A response that exceeds it ends as a retryable `timed out` error. Set to `0` or `"disabled"` to turn it off. |
| `retry.enabled` | boolean | `true` | Enable automatic agent-level retry for transient failures. |
| `retry.maxRetries` | number | `3` | Maximum agent-level retry attempts. |
| `retry.baseDelayMs` | number | `2000` | Initial exponential-backoff delay in milliseconds. |
| `retry.maxAgentDelayMs` | number | `60000` | Maximum agent-level retry delay in milliseconds. |
| `retry.provider.timeoutMs` | number | `httpIdleTimeoutMs` | Provider request timeout in milliseconds. |
| `retry.provider.maxRetries` | number | `0` | Provider-level retry attempts. |
| `retry.provider.maxRetryDelayMs` | number | `60000` | Maximum server-requested delay in milliseconds. Set to `0` to disable the limit. |

Keep `retry.provider.maxRetries` at `0` unless provider-level retries are required. Provider retries can delay Pi from handling quota and usage-limit errors itself.

## Shell

| Setting | Type | Default | Description |
|---|---|---|---|
| `shellPath` | string | Platform default | Custom shell executable path. Supports a leading `~`. |
| `shellCommandPrefix` | string | None | Prefix prepended to every shell command. |
| `npmCommand` | `string[]` | `npm` | Command and arguments used for npm package lookup and installation. |
| `selfUpdateCommand` | `string[]` | None | Command and arguments `pi update` runs to update Pi itself, with `{packageName}`, `{version}`, and `{installSpec}` placeholders. `PI_SELF_UPDATE_COMMAND` takes precedence. **Can only be set in agent-directory settings.** See [Custom update command](cli.md#custom-update-command). |

See [Shell aliases](shell-aliases.md) for shell setup and [Pi Packages](packages.md) for package-manager behavior.

## Resources

Resource paths in user settings resolve from the agent directory. Paths in project settings resolve from the project `.pi` directory. Absolute paths and `~` are supported.

| Setting | Type | Default | Description |
|---|---|---|---|
| `packages` | array | `[]` | npm, git, or local Pi package sources. See [Pi Packages](packages.md). |
| `extensions` | `string[]` | `[]` | Extension files or directories. |
| `skills` | `string[]` | `[]` | Skill files or directories. |
| `prompts` | `string[]` | `[]` | Prompt-template files or directories. |
| `themes` | `string[]` | `[]` | Theme files or directories. |
| `enableSkillCommands` | boolean | `true` | Register skills as `/skill:name` commands. |

Resource arrays support glob exclusions with `!pattern`, exact inclusion with `+path`, and exact exclusion with `-path`. Pi loads resources listed in both user-level and project settings.

The built-in extensions are named `builtin:mcp`, `builtin:llama.cpp`, `builtin:codemode`, and `builtin:tool-search` in `extensions`. They load by default; `-builtin:mcp` disables one. A `+builtin:<name>` or `-builtin:<name>` entry in project settings overrides the user setting. `pi config` lists them under Built-in. `--no-extensions` disables them too, and `-e builtin:<name>` loads one explicitly.

## Updates and warnings

| Setting | Type | Default | Description |
|---|---|---|---|
| `collapseChangelog` | boolean | `false` | Show a condensed changelog after an update. Also condenses extension package changelogs to one line per package. |
| `enableAnalytics` | boolean | `false` | Opt in to analytics data sharing. Currently used only by the experimental first-run setup. |
| `warnings.anthropicExtraUsage` | boolean | `true` | Warn when Anthropic subscription authentication may use paid extra usage. |
