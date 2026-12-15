---
title: "What Pi's compaction requests cost: 132 compactions, 128 cache misses, $10.09"
date: 2026-10-25
status: in-review
tags: [pi, compaction, cost, prompt-cache, research]
summary: "Pi's compaction builds a standalone summarization request, so it shares no prefix with the live conversation and cannot read its prompt cache. Measured across the workspace's whole session store: 132 compactions, 128 with cacheRead 0, 19.35 M input tokens billed, $10.09. Upstream implemented the cache-reusing design in August, reverted it the next day, and is rebuilding it as the open, unreviewed PR #10577, still absent from the raw main tree fetched on 2026-12-15."
vantage:
  status-chip: true
---

# What Pi's compaction requests cost

**Question.** The owner, 2026-10-25: *"Send out a research party to tell me exactly how compacting works in Pi… what proof do we have… bug reports/issues? other writeups?"* The claim under test was that compaction re-sends the whole conversation at full input price instead of reading the prompt cache it already paid to write.

**Answer, in one paragraph.** The claim holds. Pi's compaction builds a **standalone** summarization request — its own system prompt, its own request options, `cacheRetention: "none"` — so it shares no prefix with the live conversation and has no cache entry to read. Across every compaction this workspace's session store holds, **132 compactions ran, 128 of them with `cacheRead: 0`, billing 19,354,659 input tokens for $10.09**. It is not legacy code: upstream built the cache-reusing design in August 2026, reverted it one day later with *"This needs to be reworked!"*, and is rebuilding it now as the opt-in, cost-gated `compaction.inContext` in an open pull request that has never been reviewed. Two halves of the current behaviour are deliberate — no cache **writes**, and a fresh routing ID — and the half that costs the money, the missing shared prefix, is the half no comment on any of the threads below argues for.

## 1. The measurement

Every `compaction` entry Pi writes carries a `usage` block recording what the summarization call actually billed. The workspace's session store (`~/.pi/agent/sessions`, every session file plus the nested subagent runs) was read on 2026-10-25:

| Measure | Value |
| :--- | ---: |
| Compactions recorded | 132 |
| Date range | 2026-09-23 → 2026-10-25T00:06:03 |
| Input tokens billed | 19,354,659 |
| Cache-read tokens | 268,648, in 4 compactions |
| Cache-write tokens | 0 |
| Recorded cost | $10.09 |
| **Compactions with no cache read** | **128 of 132** |

Three caveats belong with those numbers, because they are what a re-measurement would otherwise disagree about:

- **$10.09 is a floor.** 16 of the 132 entries record `cost: 0`, and a compaction entry names no model, so those rows cannot be priced from this data: their tokens are counted and their dollars are not.
- **`input` is the sum of every summarization call for one checkpoint**, not the size of the context. `SummaryRequestBudget` accumulates across chunks and retries, so the largest entry re-read 903,834 tokens of context as 931,962 billed input tokens, and the costliest single compaction was $2.68 for 258,288 tokens of context.
- **The dollars are small because these sessions ran cheap models.** The charge is linear in context, so the same 258k-token compaction on a $5-per-MTok model bills about $1.29 of input alone — arithmetic, not a measurement.

The most recent compactions are the point of "not legacy": 2026-10-24T04:52 billed 290,269 input tokens at `cacheRead: 0`, and 2026-10-25T00:06 billed 173,136 at `cacheRead: 0`, both hours before the question was asked.

Re-run it rather than trusting the table — the store keeps growing, and this is the whole measurement:

```python
import glob, json
rows = []
for path in glob.glob("**/*.jsonl", recursive=True):          # from ~/.pi/agent/sessions
    for line in open(path, errors="ignore"):
        if '"type":"compaction"' not in line:
            continue
        entry = json.loads(line)
        if entry.get("type") != "compaction":
            continue
        usage, cost = entry.get("usage") or {}, (entry.get("usage") or {}).get("cost") or {}
        rows.append((entry.get("timestamp", "")[:19], usage.get("input", 0),
                     usage.get("cacheRead", 0), usage.get("cacheWrite", 0), cost.get("total", 0)))
print(len(rows), sum(r[1] for r in rows), sum(r[2] for r in rows), sum(r[4] for r in rows))
print("no cache read:", sum(1 for r in rows if r[2] == 0))
```

## 2. Why the request re-reads the context

Two independent mechanisms, both visible in our fork's `packages/coding-agent/src/core/compaction/compaction.ts` on 2026-10-25:

- **A different first token.** `buildSummarizationContext` builds a fresh context whose system prompt is `SUMMARIZATION_SYSTEM_PROMPT` rather than the conversation's own. A provider's prompt cache keys on an exact prefix, so a different system prompt guarantees a miss no matter how warm the session is.
- **Caching switched off in both directions.** `completeSummarization` sets `cacheRetention: "none"`, commented *"Avoid cache writes for one-off summaries"*, and mints a fresh `sessionId` when the caller has none. On OpenRouter that also drops `x-session-id` (pi#10022), so the request is not even routed to the backend holding the session's cache.

The price of the miss is the prompt-caching multiplier: a cache read is **0.1× base input** (0.05× on Opus 5.5 and Sonnet 5.5), a 5-minute write 1.25×, a 1-hour write 2× — so re-reading a context uncached costs ten times a cache hit, and twenty times a 1-hour write of the same tokens ([Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing#prompt-caching), fetched 2026-10-24).

## 3. Upstream: the issue, the reverted attempt, the fix in flight

| Item | State, checked 2026-10-25 | What it says |
| :--- | :--- | :--- |
| [pi#9773](https://github.com/earendil-works/pi/issues/9773) | **open** (reopened), 11 comments | The measured report: *"`buildSummarizationContext` shares no prefix with the live conversation, so on a server with automatic prefix caching (vLLM) compaction re-prefills the whole window."* Same work, same model: 151,148 prompt tokens, 0 cached, 176.5 s TTFT, versus 202,841 tokens, 99.77% cached, 1.55 s TTFT. Also reports that `before_provider_request` never fires for summarization requests. |
| [pi#8307](https://github.com/earendil-works/pi/pull/8307) | **closed, unmerged** (opened 2026-08-18, closed 2026-08-19) | Member `vegarsti`: *"Currently Pi will only do standalone requests for compaction, which is a lot more expensive than reusing the current session cache (if it is warm)."* Closed with *"This needs to be reworked!"* and *"I reverted the preparatory commits"*. |
| `feat(coding-agent): add cache-friendly compaction primitives` | added 2026-08-18, **reverted 2026-08-19** | The reverted work itself: `CacheFriendlySummaryOptions` with a `sourceContext` documented as *"Exact provider context prefix containing the history to summarize"*, and a `cacheRetention` the caller could set *"so providers can reuse the active prefix"*. Its own note says the primitives were never wired to a caller, so the revert removed unused code, not a broken feature. The reason is in #8307, not the revert message. |
| [pi#10577](https://github.com/earendil-works/pi/pull/10577) | **open**, opened 2026-10-06, +1,517/−23 across 19 files, 0 comments, no check rollup | The maintainer-authored fix: opt-in `compaction.inContext` repeats the request the next turn would send, appends the instructions as a system message plus a user message, and sets `toolChoice none`. Gated on *"a verified model, a warm cache from the same model and thinking level, room in the context window, and a lower estimated cost than the standalone summary"*; failures fall back to the standalone path and are recorded in `details.inContext`. |
| [pi#6618](https://github.com/earendil-works/pi/pull/6618) | **merged** 2026-07-23, shipped in 0.82.0 | Where `cacheRetention: "none"` came from, and the one maintainer rationale on record: summaries are *"unlikely to hit the cache… would require second summary/compaction within the TTL"*. That is a claim about **writes**; it says nothing about the read side this document measures. |
| [pi#10022](https://github.com/earendil-works/pi/issues/10022) | **open** (reopened) | `cacheRetention: "none"` also drops `x-session-id` on OpenRouter, so compaction requests are invisible in that provider's logs and get no sticky routing. |

No changelog entry in any package names `inContext` or in-context compaction (`rg -i 'incontext|in-context compaction'` over the three package changelogs, 2026-10-24), so **the fix is unlanded**: upstream's tree still sends the standalone request today, and so does ours.

## 4. What the other agents do

| Agent | Reuses the conversation prefix? | Evidence |
| :--- | :--- | :--- |
| **Claude Code** | **Yes** | Changelog v2.1.70: *"Improved compaction to preserve images in the summarizer request, allowing prompt cache reuse for faster and cheaper compaction"*; v2.1.257 fixed sessions *"missing the prompt cache on background requests (compaction, `/recap`…) and re-sending the full conversation uncached each time"* — treated as a bug. Anthropic's engineering post: *"we implement this by passing the message history to the model to summarize"*. |
| **Codex CLI** | **Yes** | Clones the live history, appends the summarization prompt as one more user message, re-sends with the session's own base instructions and no separate summarizer system prompt. Comment in the overflow path: *"Trim from the beginning to preserve cache (prefix-based)"*. |
| **opencode** | **Yes**, stated as a design rule | Source comment: *"Keeping the normal request's prefix intact lets the summary reuse its prompt cache"*, with the same `promptCacheKey` as a normal turn. |
| **Gemini CLI** | **No** | Fresh request, different `systemInstruction`, often a different compression model, and two requests per compaction. |
| **Cursor** | Unknown | Publishes nothing; its docs mirror has no match for `summar`/`compact`/`cache`. |
| **Pi** | **No** | [§2](#2-why-the-request-re-reads-the-context) above. Worse than Gemini CLI, which merely forfeits the cache: Pi also disables cache **writes**. |

The comparisons are source reads of each project's public tree on 2026-10-24, except Claude Code, which is closed source and rests on its public changelog plus Anthropic's own description.

## 5. Where this leaves us

Our fork (read 2026-10-25) carries the standalone path and `cacheRetention: "none"`, and no patch in the fork patch series mentions `inContext`, so every host pays this price today. The measurement itself needs no repeating; the forward choice does:

- 💬 **OQ-CE1: Do we carry the in-context compaction fix in our own series?**

  Pi re-reads the whole context on every compaction, and upstream's fix,
  [pi#10577](https://github.com/earendil-works/pi/pull/10577), has been open since 2026-10-06,
  unreviewed. Until it lands, every host pays full price. Do we carry the fix ourselves now?

  - **A — Cherry-pick #10577 into the fork patch series.** Live in days; we then own a 1,517-line patch upstream is still designing.
  - **B (this doc's leaning) — Wait, and publish our number on #9773.** A local experiment, no patch; the hosted-dollar figure is ours alone.
  - **C — Nothing until a host's bill makes it worth revisiting.**

  _Stakes:_ A buys cheaper compactions now and adds series weight; B spends effort where only we can, but leaves the cost in place.

  <!-- vantage: question id=OQ-CE1 leaning="Wait for upstream, and publish our hosted-dollar measurement on #9773 — the series is trying to shed weight, and a 19-file patch of an unlanded design is the wrong thing to own." -->

  _Leaning:_ Wait for upstream, and publish our hosted-dollar measurement on #9773 — the series is trying to shed weight, and a 19-file patch of an unlanded design is the wrong thing to own.

  **Answer:**
  > _(empty — fill in when decided)_

## 6. 2026-12-15 recheck: cache packages, retention, and upstream status

**Checked:** 2026-12-15 by read-only primary-source inspection. The October measurement was not re-run, and no extension was installed or exercised. The raw upstream `main` tree fetched that day still lacked `compaction.inContext`; the GitHub API merge state was not confirmed, so the unmerged state is scoped to the fetched tree and the earlier API observation.

Cache-reusing packages work only when they preserve the exact request prefix, including tools and the payload identity. A changed tool definition, system prompt, or payload invalidates reuse; a cache entry also expires, and writing a longer-lived one changes cost:

- **pi-cached-compaction 0.2.0** checks a rebuilt byte-prefix and keeps full tool output, but defaults to `cacheRetention: "long"` (1-hour writes at 2x on Anthropic/Kimi; GPT 12-hour shared prefix) and `compactBeforeExpiry: true` at a 140k idle threshold. That can compact before Pi's natural trigger, uses a reserve-derived cap and session thinking, and logs up to 200 characters around a prefix mismatch.
- **pi-prefix-cache-compaction 0.6.1** captures the live request and checks prefix preservation, but does not implement `openai-responses`, excludes hosted Anthropic by default, and can persist the last captured request to disk (`persist: true`). Warm-up adds calls, and background mode adds a second request path.
- **@nothumanwork/pi-background-compaction 0.1.1** validates branch and staleness, but its default 5-minute timeout with two retries would abort a 15-minute attempt. Deferring a summary can let context pass the threshold and overflow, and summaries that are never swapped still cost tokens. It also changes compaction ownership.
- **pi-hot-idle-compaction 0.1.1** is enabled by default, requires Pi >=1.4, and compacts both at a threshold and while idle; it also stubs older tool results and can send capped keepalive requests. It changes triggers, stored content, and cache writes, with no measured incident latency fix.
- **pi-compaction-cache 0.1.1** is limited to models whose input and cache-read prices are both zero unless a matcher is set, and depends on load order and `onPayload`.
- **pi-lossless 0.1.3** stores all messages verbatim, secrets included, in a SQLite/FTS5 store. Retrieval is lossless; the summary is still a lossy representation, and semantic fidelity is not guaranteed.
- **billion-context-pi** is a Pi in-process extension distinct from the generic `billion-context` proxy and takes over Pi's context management. Its cumulative-token claim is not physical context capacity.

None of these packages is verified to shorten the reported 15-minute compaction; their benchmarks are author-run on different models and sessions. The passive alternative needs no package: the fork's default-on summary marks and API attempt records can describe the next natural threshold compaction, within the limits of the performance-feedback research notes.

## Fast-moving — verify before building

- **Upstream states** above are a 2026-10-25 snapshot, rechecked in the raw tree on 2026-12-15 where #10577 was still absent. Re-read the five links before acting; #10577 could merge any day, and a merged fix changes the local patch decision entirely.
- **Multipliers and per-model rates** are Anthropic's published table, fetched 2026-10-24. Prices move; re-check the price page before quoting a number into anything durable.
- **Our fork's code** was read 2026-10-25. Any upstream refresh can change both `buildSummarizationContext` and `cacheRetention: "none"`, so re-read the file rather than this summary.
- **The measurement is a floor and it grows.** Re-run [§1](#1-the-measurement)'s script for a current total; the 132-entry table is a record of what had accumulated by 2026-10-25, not a fixed quantity.

## Sources

- [pi#9773](https://github.com/earendil-works/pi/issues/9773) — the measured public report of the same defect, and the reason a reader does not have to take our numbers on faith.
- [pi#10577](https://github.com/earendil-works/pi/pull/10577) — the fix in flight; its gating conditions are the honest statement of the trade-off.
- [pi#8307](https://github.com/earendil-works/pi/pull/8307) — the reverted first attempt and its reason, which the revert commit itself does not state.
- [pi#6618](https://github.com/earendil-works/pi/pull/6618) — where `cacheRetention: "none"` came from, with the maintainer's write-side rationale.
- [pi#10022](https://github.com/earendil-works/pi/issues/10022) — the OpenRouter routing loss that rides on the same setting.
- [Pi's compaction reference](https://pi.dev/docs/latest/compaction) — the shipped statement that summarization requests disable prompt-cache writes.
- [Anthropic prompt caching](https://platform.claude.com/docs/en/about-claude/pricing#prompt-caching) — the multipliers and per-model rates used above.
- [Anthropic, effective context engineering](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents) — Claude Code's own description of summarizing the message history in place.
- [Claude Code changelog](https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md) — two entries that treat a compaction cache miss as a bug worth fixing.
- [langchain-ai/deepagents#5319](https://github.com/langchain-ai/deepagents/issues/5319) and [hermes-agent#29847](https://github.com/NousResearch/hermes-agent/issues/29847) — the same ask in two other projects, both open.

The mechanism on the other side of this question — what a compaction may and may not drop from the history — is [pi-compaction.md](pi-compaction.md).
