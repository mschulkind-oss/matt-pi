---
name: session-history
description: Search, browse, and read past Pi, Claude Code, and AGY coding sessions. Use when the user asks about previous work, past decisions, what was done before, or wants to find a specific session. Covers both active and archived sessions.
---

# Session History

Search, browse, and read past Pi, Claude Code, and AGY coding sessions, including archived sessions. Results label the originating agent.

## Available Tools

This skill provides three tools:

### session_search
Search indexed history by topic, technology, or intent. Keyword search is the default; semantic embeddings are optional.

```
session_search(query="refactoring the auth module")
session_search(query="Lambda timeout debugging", limit=5)
session_search(query="setting up CI pipeline for myapp")
```

### session_list
Browse sessions with filters. For the latest AGY conversation, use `agent="agy", limit=1`, then read the returned ID. Do not substitute repository documentation for a conversation that has not been retrieved.

```
session_list(project="myapp")                    # Sessions in the myapp project
session_list(after="2026-03-01", limit=10)       # Recent sessions
session_list(archived=true, limit=20)            # Archived sessions only
session_list(project="pi-slack-bot", after="2026-03-10")
```

### session_read
Read the full conversation from a specific session. Use the file path or UUID from search/list results.

```
session_read(session="~/.pi/agent/sessions/--home-user-projects-myapp--/2026-03-10T21-36-44.jsonl")
session_read(session="124c2fe2-820c-4d63-8899-eb8d48007d39")
session_read(session="...", offset=50, limit=50)           # Pagination for long sessions
session_read(session="...", include_tools=true)             # Include tool results and injected context
```

## Workflow

1. **Find sessions**: Use `session_search` for semantic queries or `session_list` for browsing
2. **Read details**: Use `session_read` with the file path from results to see the full conversation
3. **Extract context**: Use information from past sessions to inform current work

## Setup

If not yet configured, run `/session-embeddings-setup` to choose an embedding provider (OpenAI, Bedrock, or Ollama).

To force a full re-index, run `/session-reindex`. An index written by an older
release is re-read in full automatically the first time the current version
syncs it: the index records a content version, and a stored version it does not
recognize re-reads every session once. `/session-reindex` is for forcing a
rebuild outside that. The keyword index migrates saved full session JSON into
weighted lexical columns and re-reads old sessions once. Hybrid search repairs
only its lexical sidecar from full source transcripts, without re-embedding or
changing vectors/metadata. Missing or unreadable source leaves its old searchable
sidecar intact and retries the repair on a later open.

## What Gets Indexed

- AGY conversations from visible `~/.gemini/antigravity-cli` and `~/.gemini/antigravity` roots containing the native summaries database
- AGY reads contain indexed user/assistant prose in step order, not raw tool results; metadata-only records explicitly disclose unavailable text
- AGY dates reflect last modification; `agent="agy"` filters search and list before result limits, with collision-safe `agy:` IDs
- `agySessionDirs` overrides AGY roots or disables discovery with `false`; existing embedding configuration also applies to AGY history
- Pi runtime directories honor `PI_CODING_AGENT_DIR` and explicit session/archive environment overrides; only histories visible inside the current environment are available

- All active sessions from `~/.pi/agent/sessions/`
- All archived sessions from `~/.pi/agent/sessions-archive/`
- Main Claude Code sessions from `~/.claude/projects/<project>/*.jsonl`, or `CLAUDE_CONFIG_DIR/projects/` when set; nested subagent logs are excluded from automatic discovery
- Claude IDs carry a `claude:` prefix; use the returned ID or file path with `session_read`
- `claudeSessionDir` in session-search config can override the Claude projects directory or disable automatic discovery with `false`
- Claude history uses the same keyword/embedding mode as Pi history; a configured embedding provider receives its indexed text too
- User messages, assistant responses, tool usage patterns
- User messages, and the arguments of every tool call (the pile's titles,
  descriptions and criteria travel this way; a single argument string over 2000
  characters is a file body and is dropped whole, not truncated)
- Session state entries — a work-control goal, its progress lines and its
  recorded rulings — from `custom`/`custom_message` entries
- Compaction summaries (condensed session context)
- Files read/modified, models used, project directories

Keyword BM25 keeps user prose, names, summaries and paths at weight 1, with
bounded state/arguments in a separate column at weight 0.1. Unique state and
argument terms still match; repetition there has less influence on ranking.
Hybrid search uses the same lexical weights before its existing rank fusion.

State and argument text is bounded per entry and per session, so no single
session can flood the index; user messages, session names and summaries are
never capped. Assistant responses reach the index only when an embedding
provider is configured: they feed the embedding, not the keyword content, so
with keyword-only search they are not matched, and `session_read` is how you
read them.

Two kinds of entry are left out, neither of them state the session authored.
pi core's own telemetry (`pi.*` — activity facts, render metrics, stray
terminal output) is machine output. Injected context is not the session's
either: the `memory-context` memory preamble, fetched `web-search-results`, and
this extension's own startup listing of recent sessions — indexing those lets a
phrase from the user's memory, or from a fetched page, match most of the
corpus.

`session_read` applies that same exclusion rather than a second rule of its own:
at default verbosity it shows the session-state entries a read is for (a goal,
its progress lines, recorded rulings) and hides the three injected types. An
explicit `include_tools=true` shows them; `pi.*` telemetry stays out either way.

## Tips

- Session search is best for "when did we...", "how did we handle...", "what approach did we use for..." queries
- Session list is best for "show me recent sessions", "what did we work on in project X" queries
- For very long sessions, use `session_read` with pagination (`offset`/`limit`)
- Set `include_tools=true` on `session_read` when you need to see the actual tool outputs, or the context pi injected (memory preamble, fetched search results, this extension's primer) — verbose
