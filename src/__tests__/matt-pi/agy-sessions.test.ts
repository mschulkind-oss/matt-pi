import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverSessionFiles, parseSession, readSessionId } from "../../parser";
import { readSessionConversation } from "../../reader";
import { FtsSessionIndex } from "../../fts-index";
import { SessionIndex } from "../../session-index";
import extension from "../../index";
import { createFakeHost, SYNC_COMPLETE_BUDGET_MS, untilWarm, writeSession } from "../helpers/fake-pi";

let root: string;
let agyRoot: string;
let db: DatabaseSync;
const id = "same-id";
const modified = "2026-12-14 20:00:00.123456789+00:00";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "agy-session-test-"));
  agyRoot = join(root, "gemini", "antigravity-cli");
  mkdirSync(join(agyRoot, "conversations"), { recursive: true });
  db = new DatabaseSync(join(agyRoot, "conversation_summaries.db"));
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, last_modified_time TEXT,
      workspace_uris TEXT, nesting_depth INTEGER DEFAULT 0);
    CREATE TABLE conversations_fts (
      conversation_id TEXT, chunk_index INTEGER, chunk_first_step INTEGER, chunk_last_step INTEGER,
      archived INTEGER DEFAULT 0, user_body TEXT, agent_body TEXT,
      user_step_byte_offsets BLOB, agent_step_byte_offsets BLOB);`);
});
afterEach(() => { db.close(); rmSync(root, { recursive: true, force: true }); });

function addConversation(sessionId = id, title = "Personal laptop enrollment", when = modified) {
  const file = join(agyRoot, "conversations", `${sessionId}.db`);
  writeFileSync(file, "opaque native conversation payload");
  db.prepare("INSERT INTO conversation_summaries VALUES (?,?,?,?,?,0)")
    .run(sessionId, title, "Personal devices, not work devices", when, JSON.stringify(["file:///workspace/headscale"]));
  return file;
}
function addChunk(sessionId = id, chunk = 0) {
  const users = ["Personal laptop 🐧 on gauss", "Then gauss-windows on Windows"];
  const agents = ["Enroll with tag:personal for personal devices and terrapin dev servers, not work devices.", "Keep the work-device boundary."];
  const offsets = (texts: string[], first: number) => Buffer.from(JSON.stringify([[first, 0], [first + 2, Buffer.byteLength(texts[0] + "\n")]]));
  db.prepare("INSERT INTO conversations_fts VALUES (?,?,?,?,?,?,?,?,?)").run(
    sessionId, chunk, 0, 3, 0, users.join("\n"), agents.join("\n"), offsets(users, 0), offsets(agents, 1));
}
function makeIndex(kind: "fts" | "hybrid" = "fts") {
  const args: [string, string[], string[], string, string] = [join(root, "index-" + kind), [], [], join(root, "pi"), join(root, "archive")];
  return kind === "fts"
    ? new FtsSessionIndex(...args, false, [agyRoot])
    : new SessionIndex({ embed: async () => [1, 0], embedBatch: async (texts: string[]) => texts.map(() => [1, 0]) } as any,
        ...args, "rrf", false, [agyRoot]);
}

describe("AGY native session source", () => {
  it("discovers native conversations and can explicitly disable AGY", () => {
    const file = addConversation(); addChunk();
    const discover = (dirs: string[] | false) => discoverSessionFiles([], [], join(root, "pi"), join(root, "archive"), false, undefined, dirs);
    assert.deepEqual(discover([agyRoot]).map(x => x.file), [file]);
    assert.deepEqual(discover(false), []);
    assert.deepEqual(discover([join(root, "missing")]), []);
  });

  it("parses collision-safe metadata and reads indexed prose in Unicode-safe step order", () => {
    const file = addConversation(); addChunk();
    // Metadata-only row must never be replayed as dialogue.
    db.prepare("INSERT INTO conversations_fts VALUES (?, -1, 0, 0, 0, 'not dialogue', '', NULL, NULL)").run(id);
    const parsed = parseSession(file, false)!;
    assert.equal(readSessionId(file), "agy:same-id");
    assert.equal(parsed.agent, "agy");
    assert.equal(parsed.id, "agy:same-id");
    assert.equal(parsed.cwd, "/workspace/headscale");
    assert.equal(parsed.name, "Personal laptop enrollment");
    assert.equal(parsed.endedAt, "2026-12-14T20:00:00.123Z");
    assert.equal(parsed.userMessageCount, 2);
    assert.equal(parsed.assistantMessageCount, 2);
    const read = readSessionConversation(file);
    assert.match(read, /Agent: AGY/);
    assert.match(read, /Updated:/);
    assert.match(read, /indexed.*prose/i);
    assert.ok(read.indexOf("Personal laptop 🐧") < read.indexOf("tag:personal"));
    assert.ok(read.indexOf("tag:personal") < read.indexOf("Then gauss-windows"));
    assert.ok(!read.includes("not dialogue"));
    assert.match(readSessionConversation(file, { limit: 1 }), /offset=1/);
    assert.match(readSessionConversation(file, { offset: 2, limit: 1 }), /gauss-windows/);
  });

  it("keeps metadata-only conversations visible without inventing transcript text", async () => {
    const file = addConversation();
    const index = makeIndex();
    try {
      await index.load(); await index.sync();
      assert.equal(index.list({ agent: "agy" }).length, 1);
      assert.match(readSessionConversation(file), /no indexed.*text|metadata.only/i);
    } finally { index.close(); }
  });

  it("uses all native chunks, honors archive state, and leaves source data unchanged", async () => {
    const file = addConversation(); addChunk();
    db.prepare("INSERT INTO conversations_fts VALUES (?,1,4,5,1,?,?,?,?)").run(id,
      "Later user correction", "Later assistant reply", Buffer.from("[[4,0]]"), Buffer.from("[[5,0]]"));
    const before = db.prepare("SELECT * FROM conversations_fts ORDER BY chunk_index").all();
    const read = readSessionConversation(file, { includeTools: true });
    assert.ok(read.indexOf("Later user correction") > read.indexOf("Keep the work-device boundary"));
    assert.match(read, /raw tool output is unavailable/);
    const index = makeIndex();
    try {
      await index.load(); await index.sync();
      assert.equal(index.list({ agent: "agy", archived: true }).length, 1);
      assert.equal(index.list({ agent: "agy", archived: false }).length, 0);
      assert.deepEqual(db.prepare("SELECT * FROM conversations_fts ORDER BY chunk_index").all(), before);
    } finally { index.close(); }
  });

  it("excludes nested AGY runs from latest-conversation results", async () => {
    addConversation(); addChunk();
    const child = addConversation("child", "Newer internal AGY child", "2026-12-15 10:00:00+00:00");
    db.prepare("UPDATE conversation_summaries SET nesting_depth=1 WHERE conversation_id='child'").run();
    const index = makeIndex();
    try {
      await index.load(); await index.sync();
      assert.equal(index.list({ agent: "agy", limit: 1 })[0].id, "agy:same-id");
      assert.equal(index.size(), 1);
      assert.match(readSessionConversation(child), /not a main conversation/i);
    } finally { index.close(); }
  });

  it("retains archive state for an AGY metadata-only row", async () => {
    addConversation();
    db.prepare("INSERT INTO conversations_fts VALUES (?,-1,0,0,1,'','',NULL,NULL)").run(id);
    const index = makeIndex();
    try {
      await index.load(); await index.sync();
      assert.equal(index.list({ agent: "agy", archived: true }).length, 1);
    } finally { index.close(); }
  });

  it("ignores native nanosecond metadata outside JavaScript's safe integer range", () => {
    const file = addConversation(); addChunk();
    db.exec("ALTER TABLE conversations_fts ADD COLUMN last_modified_time INTEGER; ALTER TABLE conversations_fts ADD COLUMN last_step_created_at INTEGER; ALTER TABLE conversation_summaries ADD COLUMN unused_nanoseconds INTEGER; UPDATE conversation_summaries SET unused_nanoseconds=1797224029611652618;");
    db.prepare("INSERT INTO conversations_fts(conversation_id,chunk_index,last_modified_time,last_step_created_at) VALUES (?,-1,1797224029611652618,1797224029611652618)").run(id);
    const parsed = parseSession(file, false)!;
    assert.equal(parsed.userMessageCount, 2);
    assert.match(readSessionConversation(file), /tag:personal/);
  });

  it("refuses invalid UTF-8 offsets instead of fabricating a conversation", () => {
    const file = addConversation(); addChunk();
    db.prepare("UPDATE conversations_fts SET user_body='🐧', user_step_byte_offsets=?").run(Buffer.from("[[0,1]]"));
    assert.throws(() => readSessionConversation(file), /invalid UTF-8 step offsets/);
  });

  for (const kind of ["fts", "hybrid"] as const) {
    it(`${kind} filters AGY before limits and refreshes same-size native WAL edits`, async () => {
      const file = addConversation(); addChunk();
      writeSession(join(root, "pi"), id, "Personal laptop newer Pi conversation");
      const piFile = join(root, "pi", `${id}.jsonl`);
      writeFileSync(piFile, readFileSync(piFile, "utf8").replaceAll("2026-01-15", "2026-12-15"));
      const index = makeIndex(kind);
      try {
        await index.load(); await index.sync();
        assert.equal(index.size(), 2);
        assert.equal(index.list({ agent: "agy", limit: 1 })[0].id, "agy:same-id");
        const hits = await index.search("laptop", 1, undefined, undefined, "agy");
        assert.equal(hits.length, 1);
        assert.equal(hits[0].session.agent, "agy");
        const size = statSync(file).size;
        db.prepare("UPDATE conversations_fts SET user_body=replace(user_body, 'laptop', 'tablet') WHERE chunk_index=0").run();
        const wal = join(agyRoot, "conversation_summaries.db-wal");
        const future = new Date(Date.now() + 10000);
        utimesSync(wal, future, future);
        await index.sync();
        assert.equal(statSync(file).size, size);
        assert.match(index.get("agy:same-id")!.session.firstUserMessage, /tablet/);
        assert.equal((await index.sync()).updated, 0);
      } finally { index.close(); }
    });
  }

  it("reports an unreadable native schema without deleting the cached AGY conversation", async () => {
    addConversation(); addChunk();
    const index = makeIndex();
    try {
      await index.load(); await index.sync();
      db.exec("ALTER TABLE conversations_fts RENAME TO unsupported_schema");
      await assert.rejects(index.sync(), /conversations_fts|no such table/);
      assert.equal(index.get("agy:same-id")!.session.agent, "agy");
    } finally { index.close(); }
  });

  it("does not re-embed other conversations when the shared AGY database changes", async () => {
    addConversation(); addChunk();
    addConversation("other", "Different AGY conversation"); addChunk("other");
    const batches: number[] = [];
    const index = new SessionIndex({ embed: async () => [1, 0], embedBatch: async (texts: string[]) => {
      batches.push(texts.length); return texts.map(() => [1, 0]);
    } } as any, join(root, "cost-index"), [], [], join(root, "pi"), join(root, "archive"), "rrf", false, [agyRoot]);
    try {
      await index.load(); await index.sync();
      assert.deepEqual(batches, [2]);
      db.prepare("UPDATE conversations_fts SET user_body=replace(user_body,'laptop','tablet') WHERE conversation_id=?").run(id);
      const future = new Date(Date.now() + 10000);
      utimesSync(join(agyRoot, "conversation_summaries.db-wal"), future, future);
      const updated = await index.sync();
      assert.equal(updated.updated, 1);
      assert.deepEqual(batches, [2, 1]);
    } finally { index.close(); }
  });

  it("latest AGY list/search/read through the worker recovers the personal-laptop context", async () => {
    addConversation("older", "Old unrelated AGY", "2026-12-01 10:00:00+00:00");
    addConversation(); addChunk();
    const host = createFakeHost(join(root, "host"), extension, { agySessionDirs: [agyRoot] });
    try {
      writeSession(host.sessionsDir, "latest-pi", "Newer Pi conversation");
      const piFile = join(host.sessionsDir, "latest-pi.jsonl");
      writeFileSync(piFile, readFileSync(piFile, "utf8").replaceAll("2026-01-15", "2026-12-15"));
      await host.start(); await untilWarm(host, SYNC_COMPLETE_BUDGET_MS);
      const latest = await host.tool("session_list", { agent: "agy", limit: 1 });
      assert.match(latest, /Personal laptop enrollment/);
      assert.match(latest, /Agent: AGY/);
      assert.ok(!latest.includes("Old unrelated AGY") && !latest.includes("Agent: Pi"));
      const search = await host.tool("session_search", { query: "personal laptop gauss", agent: "agy", limit: 1 });
      assert.match(search, /ID: agy:same-id/);
      const read = await host.tool("session_read", { session: "agy:same-id" });
      assert.match(read, /tag:personal/);
      assert.match(read, /not work devices/);
      assert.match(read, /gauss-windows/);
      const denied = await host.tool("session_read", { session: join(agyRoot, "credentials.db") });
      assert.match(denied, /Access denied|not a.*conversation/i);
    } finally { await host.shutdown(); host.cleanup(); }
  });
});
