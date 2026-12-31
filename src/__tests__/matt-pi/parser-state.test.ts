import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isInjectedContextCustomEntry, parseSession } from "../../parser";
import { buildContent } from "../../fts-index";

const HEADER = { type: "session", version: 1, id: "state-1", timestamp: "2026-10-12T04:45:20Z", cwd: "/workspace" };

/** Write one JSONL session file and return its path. */
function writeSession(entries: unknown[]): { file: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "session-state-"));
  const file = join(dir, "state.jsonl");
  writeFileSync(file, [HEADER, ...entries].map((e) => JSON.stringify(e)).join("\n"));
  return { file, dir };
}

const GOAL = {
  type: "custom",
  customType: "work-control-goal-v1",
  timestamp: "2026-10-12T05:00:00Z",
  data: {
    version: 1,
    event: { action: "progress", objective: "ship the ruled pile" },
    state: {
      objective: "ship the ruled pile",
      progress: { done: ["earned by an empty diff"], blocked: [], summary: "" },
    },
  },
};

const TELEMETRY = {
  type: "custom",
  customType: "pi.core-stray-output",
  timestamp: "2026-10-12T05:00:01Z",
  data: { dropped: 0, entries: [{ source: "stdout", text: "\u001b]7501;state=working:id=subagents/zzz" }] },
};

const CONTEXT = {
  type: "custom_message",
  customType: "work-control-context-v1",
  timestamp: "2026-10-12T05:00:02Z",
  content: "Objective: ship the ruled pile\nRules:\n- this objective is paused",
};

const PILE_CALL = {
  type: "message",
  timestamp: "2026-10-12T05:00:03Z",
  message: {
    role: "assistant",
    provider: "test",
    model: "test",
    content: [
      {
        type: "toolCall",
        name: "manage_todo_list",
        arguments: {
          operation: "write",
          todoList: [{ id: 1, status: "not-started", title: "R1 rule the schema repair questions", description: "OWNER. whale-hardening.md" }],
        },
      },
    ],
  },
};

test("custom and custom_message payloads are indexed as bounded state text", () => {
  const { file, dir } = writeSession([GOAL, CONTEXT, PILE_CALL, { type: "message", timestamp: "2026-10-12T05:00:04Z", message: { role: "user", content: [{ type: "text", text: "go" }] } }]);
  try {
    const s = parseSession(file, false)!;
    assert.ok(s, "session parses");
    assert.match(s.customText, /ship the ruled pile/, "objective");
    assert.match(s.customText, /earned by an empty diff/, "progress line");
    assert.match(s.customText, /this objective is paused/, "custom_message body");
    assert.match(buildContent(s), /earned by an empty diff/, "custom text reaches the FTS content");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pi core telemetry custom entries are not indexed", () => {
  const { file, dir } = writeSession([TELEMETRY, GOAL]);
  try {
    const s = parseSession(file, false)!;
    assert.doesNotMatch(s.customText, /7501/, "stray terminal output is not state");
    assert.doesNotMatch(buildContent(s), /7501/);
    assert.match(s.customText, /ship the ruled pile/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tool-call arguments are indexed, long values dropped whole", () => {
  const body = "BODYMARK" + "x".repeat(4000);
  const { file, dir } = writeSession([
    PILE_CALL,
    {
      type: "message",
      timestamp: "2026-10-12T05:00:05Z",
      message: { role: "assistant", provider: "test", model: "test", content: [{ type: "toolCall", name: "write", arguments: { path: "/tmp/big.ts", content: body } }] },
    },
  ]);
  try {
    const s = parseSession(file, false)!;
    assert.match(s.toolArgText, /R1 rule the schema repair questions/, "pile title");
    assert.match(s.toolArgText, /OWNER\. whale-hardening\.md/, "pile description");
    assert.doesNotMatch(s.toolArgText, /BODYMARK/, "a whole-file argument is dropped, not truncated");
    assert.match(buildContent(s), /R1 rule the schema repair questions/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a pathological single payload is capped", () => {
  const { file, dir } = writeSession([
    { type: "custom", customType: "work-control-goal-v1", timestamp: "2026-10-12T05:00:06Z", data: { note: "N".repeat(20000) } },
  ]);
  try {
    const s = parseSession(file, false)!;
    assert.ok(s.customText.length <= 4000, `capped at 4000, got ${s.customText.length}`);
    assert.ok(s.customText.length > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const MEMORY_CONTEXT = {
  type: "custom_message",
  customType: "memory-context",
  timestamp: "2026-10-12T05:00:07Z",
  content: "<memory>\nThe user's persistent memory.\n- [preference] MEMORYMARK from the memory\n</memory>",
};

const WEB_RESULTS = {
  type: "custom",
  customType: "web-search-results",
  timestamp: "2026-10-12T05:00:08Z",
  data: { type: "search", queries: [{ query: "WEBQUERYMARK", answer: "WEBANSWERMARK fetched from a page" }] },
};

const PRIMER = {
  type: "custom_message",
  customType: "pi-session-search-primer",
  timestamp: "2026-10-12T05:00:09Z",
  content: "## Recent Sessions (this project)\n- **1h ago**: **PRIMERMARK** (2026-10-12) Project: --workspace--\n",
};

test("the injected-context predicate covers all three excluded types", () => {
  for (const entry of [MEMORY_CONTEXT, WEB_RESULTS, PRIMER]) {
    assert.equal(isInjectedContextCustomEntry(entry as any), true, `${entry.customType} is injected context`);
  }
  assert.equal(isInjectedContextCustomEntry(GOAL as any), false, "authored state is not injected context");
  assert.equal(isInjectedContextCustomEntry(TELEMETRY as any), false, "core telemetry is a separate exclusion");
});

test("injected context is not indexed, state beside it still is", () => {
  const { file, dir } = writeSession([MEMORY_CONTEXT, WEB_RESULTS, PRIMER, GOAL]);
  try {
    const s = parseSession(file, false)!;
    assert.doesNotMatch(s.customText, /MEMORYMARK/, "the memory preamble is pi's, not the session's");
    assert.doesNotMatch(s.customText, /WEBQUERYMARK|WEBANSWERMARK/, "fetched page text is tool output");
    assert.doesNotMatch(s.customText, /PRIMERMARK/, "this extension's own startup listing is not state");
    assert.match(s.customText, /ship the ruled pile/, "the goal beside them is still indexed");
    assert.doesNotMatch(buildContent(s), /MEMORYMARK/);
    assert.match(buildContent(s), /ship the ruled pile/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a long session's extracted text is capped in total, a normal one is untouched", () => {
  // The per-session ceiling in src/parser.ts, named here so a change to it has
  // to be a deliberate change to this test.
  const SESSION_TEXT_CAP = 100_000;
  // 200 state entries of 2000 characters each: every one is within the per-entry
  // cap, and together they are 400 KB of state for a single session.
  const state = { type: "custom", customType: "work-control-goal-v1", timestamp: "2026-10-12T05:01:00Z", data: { progress: "S".repeat(2000) } };
  const call = {
    type: "message",
    timestamp: "2026-10-12T05:01:01Z",
    message: { role: "assistant", provider: "test", model: "test", content: [{ type: "toolCall", name: "manage_todo_list", arguments: { note: "A".repeat(2000) } }] },
  };
  const pathological = writeSession([
    ...Array.from({ length: 200 }, () => state),
    ...Array.from({ length: 200 }, () => call),
  ]);
  const normal = writeSession([GOAL, PILE_CALL]);
  try {
    const big = parseSession(pathological.file, false)!;
    assert.ok(big.customText.length <= SESSION_TEXT_CAP, `state bounded, got ${big.customText.length}`);
    assert.ok(big.toolArgText.length <= SESSION_TEXT_CAP, `arguments bounded, got ${big.toolArgText.length}`);
    assert.ok(big.customText.length > 50_000, "the bound trims the pile, it does not empty it");

    const small = parseSession(normal.file, false)!;
    assert.match(small.customText, /earned by an empty diff/, "a normal session keeps all of its state");
    assert.match(small.toolArgText, /R1 rule the schema repair questions/, "and all of its arguments");
  } finally {
    rmSync(pathological.dir, { recursive: true, force: true });
    rmSync(normal.dir, { recursive: true, force: true });
  }
});

/** The half of an emoji a UTF-16 slice leaves behind when it cuts the pair. */
function loneSurrogate(value: string): string | null {
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (ch.length === 1 && code >= 0xd800 && code <= 0xdfff) return ch;
  }
  return null;
}

test("a cap that lands inside an emoji keeps whole code points", () => {
  // Each cut below falls between the two units of "\u{1f600}".
  const overString = "a".repeat(1999) + "\u{1f600}" + "z".repeat(10);
  const firstHalf = "a".repeat(2000);
  const secondHalf = "b".repeat(1998) + "\u{1f600}";

  const { file, dir } = writeSession([
    { type: "custom_message", customType: "work-control-context-v1", timestamp: "2026-10-12T05:02:00Z", content: overString },
    { type: "custom_message", customType: "work-control-context-v1", timestamp: "2026-10-12T05:02:01Z", content: [firstHalf, secondHalf] },
    {
      type: "message",
      timestamp: "2026-10-12T05:02:02Z",
      message: { role: "assistant", provider: "test", model: "test", content: [{ type: "toolCall", name: "manage_todo_list", arguments: { a: firstHalf, b: secondHalf } }] },
    },
  ]);
  try {
    const s = parseSession(file, false)!;
    assert.equal(loneSurrogate(s.customText), null, `state text ends on a whole code point: ${loneSurrogate(s.customText)}`);
    assert.equal(loneSurrogate(s.toolArgText), null, `argument text ends on a whole code point: ${loneSurrogate(s.toolArgText)}`);
    assert.ok(s.customText.startsWith("a".repeat(1999)), "the over-long value keeps its head");
    assert.ok(s.customText.endsWith(firstHalf + "\n" + "b".repeat(1998) + "\n"), "the entry cap backs off the pair");
    assert.equal(s.toolArgText, firstHalf + "\n" + "b".repeat(1998) + "\n", "the call cap backs off the pair");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
