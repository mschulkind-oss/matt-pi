import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSessionConversation } from "../../reader";

const HEADER = { type: "session", version: 1, id: "read-state-1", timestamp: "2026-10-12T04:45:20Z", cwd: "/workspace" };

/** The three types the index excludes as pi-injected context. */
const MEMORY_CONTEXT = {
  type: "custom_message",
  customType: "memory-context",
  timestamp: "2026-10-12T05:00:03Z",
  content: "<memory>\n- [preference] MEMORYMARK from the user's persistent memory\n</memory>",
};
const WEB_RESULTS = {
  type: "custom",
  customType: "web-search-results",
  timestamp: "2026-10-12T05:00:04Z",
  data: { queries: [{ query: "WEBQUERYMARK", answer: "WEBANSWERMARK fetched from a page" }] },
};
const PRIMER = {
  type: "custom_message",
  customType: "pi-session-search-primer",
  timestamp: "2026-10-12T05:00:05Z",
  content: "## Recent Sessions\n- **PRIMERMARK**\n",
};

/** Authored state, which the reader must keep showing at every verbosity. */
const GOAL = {
  type: "custom",
  customType: "work-control-goal-v1",
  timestamp: "2026-10-12T05:00:00Z",
  data: { version: 1, state: { objective: "ship the ruled pile", progress: { done: ["earned by an empty diff"], blocked: [] } } },
};
const QUESTION = {
  type: "custom",
  customType: "work-control-question-v1",
  timestamp: "2026-10-12T05:00:01Z",
  data: { version: 1, question: { id: "q1", text: "QUESTIONMARK should the reader hide injected context?" } },
};
const ITEM = {
  type: "custom",
  customType: "work-control-item-v1",
  timestamp: "2026-10-12T05:00:02Z",
  data: { version: 1, item: { id: "R1", title: "ITEMMARK gate the reader by the index's rule" } },
};

test("session_read surfaces custom state entries and hides core telemetry", () => {
  const dir = mkdtempSync(join(tmpdir(), "session-read-state-"));
  const file = join(dir, "s.jsonl");
  const entries = [
    { type: "message", timestamp: "2026-10-12T04:45:21Z", message: { role: "user", content: [{ type: "text", text: "start" }] } },
    {
      type: "custom",
      customType: "work-control-goal-v1",
      timestamp: "2026-10-12T05:00:00Z",
      data: { version: 1, state: { objective: "ship the ruled pile", progress: { done: ["earned by an empty diff"], blocked: [] } } },
    },
    {
      type: "custom",
      customType: "pi.core-stray-output",
      timestamp: "2026-10-12T05:00:01Z",
      data: { entries: [{ source: "stdout", text: "\u001b]7501;state=working" }] },
    },
    {
      type: "custom_message",
      customType: "work-control-context-v1",
      timestamp: "2026-10-12T05:00:02Z",
      content: "Objective: ship the ruled pile",
    },
  ];
  writeFileSync(file, [HEADER, ...entries].map((e) => JSON.stringify(e)).join("\n"));
  try {
    const out = readSessionConversation(file, { offset: 0, limit: 50 });
    assert.match(out, /work-control-goal-v1/, "state entry is shown, with its kind");
    assert.match(out, /earned by an empty diff/, "goal state text is readable");
    assert.match(out, /work-control-context-v1/);
    assert.doesNotMatch(out, /pi\.core-stray-output/, "core telemetry stays out of a read");
    assert.doesNotMatch(out, /7501/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("session_read hides injected context by default and shows it on an explicit verbose read", () => {
  const dir = mkdtempSync(join(tmpdir(), "session-read-injected-"));
  const file = join(dir, "s.jsonl");
  const entries = [
    { type: "message", timestamp: "2026-10-12T04:45:21Z", message: { role: "user", content: [{ type: "text", text: "start" }] } },
    GOAL,
    QUESTION,
    ITEM,
    MEMORY_CONTEXT,
    WEB_RESULTS,
    PRIMER,
  ];
  writeFileSync(file, [HEADER, ...entries].map((e) => JSON.stringify(e)).join("\n"));
  try {
    const plain = readSessionConversation(file, { offset: 0, limit: 50 });
    assert.match(plain, /work-control-goal-v1/, "authored state is readable at default verbosity -- that is the point");
    assert.match(plain, /earned by an empty diff/);
    assert.match(plain, /QUESTIONMARK/, "a whale question is authored state, not injected context");
    assert.match(plain, /ITEMMARK/, "a pile item is authored state");
    assert.match(plain, /Total entries: 4/, "the user message, the goal, the question and the item are readable");
    assert.doesNotMatch(plain, /MEMORYMARK/, "the memory preamble is pi-injected, not session state");
    assert.doesNotMatch(plain, /WEBANSWERMARK/, "fetched page text is injected context");
    assert.doesNotMatch(plain, /PRIMERMARK/, "the extension's own startup listing is injected context");

    const verbose = readSessionConversation(file, { offset: 0, limit: 50, includeTools: true });
    assert.match(verbose, /Total entries: 7/, "an explicit verbose read asks for everything");
    assert.match(verbose, /MEMORYMARK/, "the explicit request still shows what the default hides");
    assert.match(verbose, /WEBANSWERMARK/);
    assert.match(verbose, /PRIMERMARK/);
    assert.match(verbose, /work-control-goal-v1/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
