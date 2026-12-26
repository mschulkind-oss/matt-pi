import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverSessionFiles, parseSession, readSessionId } from "../../parser";
import { readSessionConversation } from "../../reader";
import { FtsSessionIndex } from "../../fts-index";
import { SessionIndex } from "../../session-index";
import { buildSummary } from "../../utils";
import extension from "../../index";
import { createFakeHost, SYNC_COMPLETE_BUDGET_MS, untilWarm, writeSession } from "../helpers/fake-pi";

let root: string;
let claudeRoot: string;
let claudeFile: string;
const id = "same-id";
const ts = "2026-10-13T12:00:00Z";

function transcript() {
  return [
    { type: "mode", sessionId: id, mode: "default" },
    { type: "file-history-snapshot", snapshot: { ignored: true } },
    { type: "ai-title", sessionId: id, aiTitle: "Claude authentication repair" },
    { type: "user", sessionId: id, uuid: "u1", cwd: "/workspace/my-project", timestamp: ts,
      message: { role: "user", content: "Repair the authentication zebra endpoint" } },
    { type: "assistant", sessionId: id, uuid: "a1", timestamp: ts,
      message: { id: "response1", role: "assistant", model: "claude-sonnet-4-6", usage: { input_tokens: 10, output_tokens: 1 },
        content: [{ type: "text", text: "The endpoint needs a new token check." }] } },
    { type: "assistant", sessionId: id, uuid: "a2", timestamp: ts,
      message: { id: "response1", role: "assistant", model: "claude-sonnet-4-6", usage: { input_tokens: 10, output_tokens: 5 },
        content: [{ type: "tool_use", id: "read1", name: "Read", input: { file_path: "/workspace/auth.ts" } }] } },
    { type: "user", sessionId: id, uuid: "u2", timestamp: ts,
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "read1", content: "Authentication file contents" }] } },
    { type: "assistant", sessionId: id, uuid: "a3", timestamp: ts,
      message: { id: "response2", role: "assistant", model: "claude-sonnet-4-6",
        content: [{ type: "tool_use", id: "edit1", name: "Edit", input: { file_path: "/workspace/auth.ts", old_string: "old", new_string: "new" } }] } },
    { type: "user", sessionId: id, uuid: "u-edit", timestamp: ts,
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "edit1", content: "Edited auth.ts" }] } },
    { type: "user", sessionId: id, uuid: "u3", timestamp: ts, isCompactSummary: true,
      message: { role: "user", content: "Previously repaired the authentication check." } },
    { type: "user", sessionId: id, uuid: "u4", timestamp: ts,
      message: { role: "user", content: [{ type: "text", text: "Verify it" }, { type: "image", source: { type: "base64", data: "x".repeat(100000) } }] } },
  ];
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "claude-session-test-"));
  claudeRoot = join(root, "claude", "projects");
  const dir = join(claudeRoot, "-workspace-my-project");
  mkdirSync(dir, { recursive: true });
  claudeFile = join(dir, `${id}.jsonl`);
  writeFileSync(claudeFile, transcript().map(x => JSON.stringify(x)).join("\n") + "\n{partial");
  mkdirSync(join(root, "pi", "--workspace-my-project--"), { recursive: true });
  writeFileSync(join(root, "pi", "--workspace-my-project--", "pi.jsonl"), [
    { type: "session", id, timestamp: ts, cwd: "/workspace/my-project", version: 1 },
    { type: "message", id: "p1", timestamp: ts, message: { role: "user", content: "A Pi zebrapi conversation" } },
  ].map(x => JSON.stringify(x)).join("\n"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("Claude session source", () => {
  it("discovers main Claude sessions automatically and excludes subagent logs", () => {
    const saved = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
    const subdir = join(claudeRoot, "-workspace-my-project", id, "subagents");
    mkdirSync(subdir, { recursive: true });
    writeFileSync(join(subdir, "agent-child.jsonl"), JSON.stringify(transcript()[3]));
    try {
      const files = discoverSessionFiles([], [], join(root, "pi"), join(root, "archive"));
      assert.equal(files.length, 2);
      assert.ok(files.some(x => x.file === claudeFile && !x.archived));
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = saved;
    }
  });

  it("parses metadata, tools and compaction without treating tool results as prompts", () => {
    const session = parseSession(claudeFile, false)!;
    assert.ok(session);
    assert.equal(readSessionId(claudeFile), "claude:same-id");
    assert.equal(session.id, "claude:same-id");
    assert.equal(session.agent, "claude");
    assert.equal(session.cwd, "/workspace/my-project");
    assert.equal(session.name, "Claude authentication repair");
    assert.equal(session.startedAt, ts);
    assert.equal(session.userMessageCount, 2);
    assert.equal(session.assistantMessageCount, 2);
    assert.deepEqual(session.models, ["claude-sonnet-4-6"]);
    assert.equal(session.totalTokens, 15);
    assert.deepEqual(session.filesRead, ["/workspace/auth.ts"]);
    assert.deepEqual(session.filesModified, ["/workspace/auth.ts"]);
    assert.ok(session.compactionSummaries[0].includes("Previously repaired"));
    assert.ok(buildSummary(session).includes("Agent: Claude Code"));
    assert.ok(!JSON.stringify(session).includes("x".repeat(100)));
  });

  it("reads Claude conversations with normal pagination and optional tool results", () => {
    const text = readSessionConversation(claudeFile);
    assert.ok(text.includes("Agent: Claude Code"));
    assert.ok(text.includes("[claude-sonnet-4-6]"));
    assert.ok(!text.includes("undefined/"));
    assert.ok(text.includes("Repair the authentication zebra endpoint"));
    assert.ok(text.includes("Read("));
    assert.ok(text.includes("Compaction"));
    assert.ok(!text.includes("Authentication file contents"));
    const tools = readSessionConversation(claudeFile, { includeTools: true });
    assert.ok(tools.includes("Authentication file contents"));
    assert.ok(readSessionConversation(claudeFile, { limit: 1 }).includes("Use offset=1"));
    assert.ok(!readSessionConversation(claudeFile, { offset: 2, limit: 1 }).includes("Repair the authentication zebra endpoint"));
  });

  it("supports disabling Claude discovery and skips absent Claude roots", () => {
    assert.equal(discoverSessionFiles([], [], join(root, "pi"), join(root, "archive"), false).length, 1);
    assert.equal(discoverSessionFiles([], [], join(root, "pi"), join(root, "archive"), join(root, "missing")).length, 1);
  });

  it("finds the identity after leading malformed or large snapshot records", () => {
    const original = transcript().map(x => JSON.stringify(x)).join("\n");
    writeFileSync(claudeFile, "{broken\n" + JSON.stringify({ type: "file-history-snapshot", data: "y".repeat(100000) }) + "\n" + original);
    assert.equal(readSessionId(claudeFile), "claude:same-id");
    assert.equal(parseSession(claudeFile, false)!.firstUserMessage, "Repair the authentication zebra endpoint");
  });

  it("search/list/read and the recent-session primer include Claude through the real worker", async () => {
    const host = createFakeHost(join(root, "host"), extension, { claudeSessionDir: claudeRoot });
    try {
      writeSession(host.sessionsDir, id, "A Pi conversation");
      // The startup primer reads the saved index before the initial sync.
      const seed = new FtsSessionIndex(host.indexDir, [], [], join(host.root, "sessions"), join(host.root, "archive"), claudeRoot);
      await seed.load();
      await seed.sync();
      seed.close();
      await host.start();
      const list = await untilWarm(host, SYNC_COMPLETE_BUDGET_MS);
      assert.match(list, /2 total indexed/);
      assert.match(list, /Agent: Claude Code/);
      assert.match(list, /Agent: Pi/);
      const search = await host.tool("session_search", { query: "authentication zebra", project: "my-project" });
      assert.match(search, /ID: claude:same-id/);
      assert.match(search, /Agent: Claude Code/);
      const read = await host.tool("session_read", { session: "claude:same-id", include_tools: true });
      assert.match(read, /Authentication file contents/);
      assert.match(read, /Agent: Claude Code/);
      const denied = await host.tool("session_read", { session: join(root, "claude", "settings.json") });
      assert.match(denied, /Access denied/);
      // The load cached this project's primer; the next session start shows it.
      await host.start();
      const primer = host.sent.find(s => s.message.customType === "pi-session-search-primer");
      assert.ok(primer?.message.content.includes("Agent: Claude Code"));
    } finally {
      await host.shutdown();
      host.cleanup();
    }
  });

  for (const kind of ["fts", "hybrid"] as const) {
    it(`${kind} indexes Pi and Claude together with collision-safe IDs and project filtering`, async () => {
      const index = kind === "fts"
        ? new FtsSessionIndex(join(root, "index"), [], [], join(root, "pi"), join(root, "archive"), claudeRoot)
        : new SessionIndex({ embed: async () => [1, 0], embedBatch: async (texts: string[]) => texts.map(() => [1, 0]) } as any,
            join(root, "index"), [], [], join(root, "pi"), join(root, "archive"), "rrf", claudeRoot);
      try {
        await index.load();
        await index.sync();
        assert.equal(index.size(), 2);
        const list = index.list({ project: "my-project" });
        assert.deepEqual(new Set(list.map(s => s.agent)), new Set(["pi", "claude"]));
        assert.ok(index.get("claude:same-id"));
        assert.ok(index.get("same-id"));
        const hits = await index.search("authentication zebra", 10, "my-project");
        assert.ok(hits.some(h => h.session.agent === "claude"));
        const unchanged = await index.sync();
        assert.equal(unchanged.added, 0);
        writeFileSync(claudeFile, transcript().map(x => JSON.stringify(x)).join("\n") + "\n" + JSON.stringify({
          type: "user", sessionId: id, uuid: "u5", timestamp: ts,
          message: { role: "user", content: "One more follow-up" },
        }));
        const updated = await index.sync();
        assert.equal(updated.updated, 1);
        assert.equal(index.get("claude:same-id")!.session.userMessageCount, 3);
      } finally { index.close(); }
    });
  }
});
