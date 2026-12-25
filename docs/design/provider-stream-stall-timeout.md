---
title: "A silent provider stream should fail and retry within a minute"
status: accepted
stage: DECIDED
date: 2026-12-25
next: "Build the stall guard in forks/pi with its regression tests"
---

# A silent provider stream should fail and retry within a minute

**Status:** 2026-12-25. Nothing here is built.

> **In short.** Pi gets two new limits on model responses: 45 seconds for the first byte and 60 seconds between bytes. They sit beside `httpIdleTimeoutMs`, which keeps its meaning and its 300-second default. A response that breaks either limit ends as a retryable error, not as a user abort.

**Why it matters.** When a provider connection goes silent, for example on the request sent right after `Ctrl+Enter` interrupts a response, the session sits in `Working`. The existing idle limit allows five minutes of silence, and each retry can wait that long again.

**Needs your ruling:** None. The two default values and the retryable error come from the work item's acceptance criteria. Everything else here is a designer decision, and the owner may overturn any of it.

**Start at** [the settings](#the-settings), then [what ends a stalled stream](#what-ends-a-stalled-stream).

---

## Terms

- **Stall guard** (coined here): the code that times one provider response and ends it when a limit passes.
- **First byte:** the arrival of the HTTP response headers. On a WebSocket it is the first message after the request is sent.
- **Activity:** any bytes from the provider after that, including keepalives that carry no model output.
- **Adapter:** the module under [`packages/ai/src/api/`](../../forks/pi/packages/ai/src/api) that speaks one provider's protocol.

## What exists today

| Limit | Default | What it covers |
| :--- | :--- | :--- |
| `httpIdleTimeoutMs` | 300,000 ms | Silence before headers and between body chunks, for all of Pi's HTTP traffic and for Bedrock |
| `retry.provider.timeoutMs` | `httpIdleTimeoutMs` | The `timeoutMs` passed to an adapter, which each adapter applies differently |
| `websocketConnectTimeoutMs` | 15,000 ms | The WebSocket handshake only |

Sources: [`http-dispatcher.ts`](../../forks/pi/packages/coding-agent/src/core/http-dispatcher.ts), [`bedrock-converse-stream.ts`](../../forks/pi/packages/ai/src/api/bedrock-converse-stream.ts) and the [settings reference](../../forks/pi/packages/coding-agent/docs/settings.md).

Two facts shape the design:

- **Normalized events (the adapter's parsed output) cannot show that a provider is alive.** The [Anthropic adapter](../../forks/pi/packages/ai/src/api/anthropic-messages.ts) drops `ping` before any event or hook sees it. A model that thinks quietly for 60 seconds looks the same as a dead connection.
- **An abort is never retried.** The adapters read for this design report `aborted` whenever the signal they were given is aborted, and Pi retries only `error` ([`retry.ts`](../../forks/pi/packages/ai/src/utils/retry.ts)). A guard that just aborts the request would stop the turn instead of retrying it.

## The settings

Both are new top-level settings, next to `httpIdleTimeoutMs`:

| Setting | Type | Default | Meaning |
| :--- | :--- | :--- | :--- |
| `streamFirstByteTimeoutMs` | number \| `"disabled"` | `45000` | Longest wait from sending a model request to its first byte |
| `streamIdleTimeoutMs` | number \| `"disabled"` | `60000` | Longest silence after the first byte |

- **Values:** parse them as `httpIdleTimeoutMs` is parsed. `0` and `"disabled"` turn a limit off, and an invalid value is an error that names the setting. Clamp to `MAX_HTTP_IDLE_TIMEOUT_MS`, because a larger Node timer fires at once.
- **Existing settings do not change.** `httpIdleTimeoutMs`, `retry.provider.timeoutMs`, `--http-idle-timeout` and `PI_HTTP_IDLE_TIMEOUT_MS` keep their defaults and meaning.
- **All limits apply independently, and the shortest one wins.** Raising or disabling `httpIdleTimeoutMs` does not change the new limits.
- **When read:** at the start of each request, so a changed setting applies to the next one.
- **No new flag, environment variable or `/settings` row.** The work item asks for configurable limits, and `settings.json` provides that.

**Rejected: lowering `httpIdleTimeoutMs` to 60 seconds.** It covers all HTTP traffic, not only model responses, and one number cannot hold two defaults.

> [!WARNING]
> A local model server can take longer than 45 seconds to read a large prompt before it sends anything. Those users must raise or disable the new limits. The settings reference and the changelog must say so, and the error names the setting to change.

## Which requests are covered

Every chat response started through `ModelRuntime.stream` or `ModelRuntime.streamSimple` in [`model-runtime.ts`](../../forks/pi/packages/coding-agent/src/core/model-runtime.ts). That includes agent turns, compaction and branch summaries, on every adapter and on providers added by extensions.

The guard belongs there, around the call to the provider and after credentials are resolved. The agent loop does not change. A virtual model is guarded once, on the model it routes to.

Not covered: deferred responses, which wait by design; sign-in and token refresh; model catalog downloads; and code that passes its own stream function to `Agent`.

## How time is counted

| State | Enters when | Clock |
| :--- | :--- | :--- |
| Preparing | The request is being built, or an adapter is waiting before its own retry | None |
| Waiting | An HTTP request starts, or a WebSocket request is sent | First byte |
| Receiving | The first byte arrives | Idle, restarted by all activity |
| Finished | The response completes, fails or is aborted | None; all timers cleared |

- **Each attempt gets a fresh clock.** An adapter that retries inside one request goes back to Preparing and then Waiting. Its backoff is never counted as silence.
- **Only time spent waiting on the provider counts.** The idle clock runs while a read is outstanding. If an extension hook holds up the adapter, the clock is paused.
- **Late timers get a second look.** When a timer fires, let pending I/O run once and check for activity before ending the stream. Otherwise a frozen event loop could kill a healthy response.

### Where activity comes from

Adapters report first byte and activity through one internal callback on the request options.

| Transport | First byte | Activity |
| :--- | :--- | :--- |
| Fetch-based adapters | Response headers | Each body chunk, before parsing |
| Codex WebSocket | First message after the send | Each message |
| Bedrock | Response headers | Each item in the response stream |
| Extension providers that do not report | First normalized event | Each normalized event |

- **Prefer one shared fetch wrapper** for the fetch-based adapters. Each of them reads `options.fetch` today: Anthropic, OpenAI completions, OpenAI and Azure responses, Codex over HTTP, the three Google adapters, Mistral and `pi-messages`.
- **Do not break Anthropic's sign-in cache.** With workload identity federation (signing in with a short-lived identity token instead of an API key), the Anthropic adapter keeps one client, and its access token, for as long as `options.fetch` is the same function. A new wrapper for each request would sign in again every time. That path must keep a stable `fetch` and report activity another way, and its token exchange must not start a clock.
- **Never pass that wrapper to Bedrock.** Its adapter throws when `options.fetch` is anything but the global fetch.
- **Codex keeps its own progress check.** It ignores keepalives and still uses `timeoutMs`. The guard catches dead connections sooner; the progress check still catches a live connection that makes no progress.

## What ends a stalled stream

When a limit passes, the guard does two things in this order:

1. It ends the response the caller sees with an `error` event whose `stopReason` is `error`. It does not wait for the adapter, which might ignore an abort.
2. It aborts the provider request through a signal of its own, so the connection closes. Whatever the adapter reports afterward is discarded.

The error text is one of these, with the configured value:

- `Provider stream timed out: no response after 45000ms (streamFirstByteTimeoutMs)`
- `Provider stream timed out: no data for 60000ms (streamIdleTimeoutMs)`

`timed out` already matches the retryable patterns in [`retry.ts`](../../forks/pi/packages/ai/src/utils/retry.ts), so no new pattern is needed.

- **Partial output:** the error message keeps the text, thinking and usage received so far. Pi's retry already keeps the failed attempt in history and leaves it out of the next request. Tool calls in a failed message do not run.
- **Retries:** the existing `retry` settings decide the count and delay. When they run out, an extension that handles `model_error` can switch models, as today; otherwise the error is final. The guard adds no retry of its own.
- **User abort:** if the caller's signal is aborted first, the result is `aborted` and nothing is retried. Once a response has ended, a later abort or timer has no effect on it.
- **Cost:** the provider may bill a stalled attempt as well as its retry.

With default settings, a provider that never answers uses four attempts of 45 seconds plus the retry delays. The session shows a retry countdown between attempts.

## After `Ctrl+Enter`

`Ctrl+Enter` aborts the current response and sends a new prompt. The abort stays an abort. The new prompt is a new request with its own clocks, so if its connection is silent, it times out and retries like any other request. The prompt is recorded once, not once per attempt.

Before sending, Pi waits for the interrupted run to stop, for at most `retry.maxAgentDelayMs` (60 seconds by default). That wait does not change, and it is not part of the new request's clock.

## What done looks like

Regression tests in `forks/pi/packages/coding-agent/test/` show that:

1. A server that accepts a request and never answers produces the first-byte error, then a retry that succeeds.
2. A server that sends some text and goes silent produces the idle error, then a retry that succeeds. The partial text is not in the retried request.
3. A server that sends only keepalives for longer than the idle limit, then finishes, is not interrupted.
4. A provider that ignores its abort signal still ends on time.
5. After `Ctrl+Enter` interrupts a response, a silent first attempt at the new prompt times out, retries and completes. The prompt appears once and the session becomes idle. This test belongs in `agent-session-immediate-prompt.test.ts`.
6. A user abort before the limit gives `aborted` with no retry.
7. The defaults are 45,000 and 60,000. `0` and `"disabled"` turn each limit off, and an invalid value is refused.
8. An adapter's own retry backoff longer than a limit does not trigger it.
9. Two Anthropic requests under workload identity federation share one token exchange, as today.

The Codex WebSocket and Bedrock paths each need a test that a silent connection ends with the right error. Those can sit beside the existing transport tests in `forks/pi/packages/ai/test/`.

> [!WARNING]
> The existing fixture in `agent-session-immediate-prompt.test.ts` gives `Agent` its own stream function, which skips `ModelRuntime` and so skips the guard. Test 5 must send its requests through `ModelRuntime`.

Use short configured limits or fake timers, never real 45-second waits. "Vitest passes" means the new and changed test files plus the existing retry, stream-option and settings tests, run by name. The fork's [`AGENTS.md`](../../forks/pi/AGENTS.md) forbids running its full Vitest suite directly. `npm run build` in `forks/pi/packages/coding-agent` must also pass.

The same change updates the network table in the [settings reference](../../forks/pi/packages/coding-agent/docs/settings.md), the settings schema, and the comment in [`http-idle-timeout.ts`](../../forks/pi/packages/ai/src/utils/http-idle-timeout.ts) that says one number covers every transport.

## Decision ledger

| ID | Decision | Source |
| :--- | :--- | :--- |
| D1 | Defaults are 45,000 ms for the first byte and 60,000 ms for idle, and a stall is retryable | Work item's acceptance criteria |
| D2 | Two new settings sit beside `httpIdleTimeoutMs` and `retry.provider.timeoutMs`, which do not change | Designer |
| D3 | The first-byte limit is separate from the idle limit, and both cover every chat transport | Designer |
| D4 | Any provider bytes count as activity, including keepalives | Designer |
| D5 | The guard ends the stream with its own `error`, because an adapter would report `aborted` | Designer |
| D6 | The guard lives in `ModelRuntime`, not in the agent loop | Designer |

The owner may overturn any row.
