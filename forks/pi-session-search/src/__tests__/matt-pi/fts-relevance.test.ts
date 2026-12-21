import { afterEach, beforeEach, it } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  readFileSync,
  statSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FtsSessionIndex, buildContent } from "../../fts-index";
import {
  SessionIndex,
  stripHeavyFields,
  encodeEmbedding,
} from "../../session-index";
import { parseSession } from "../../parser";
import { DatabaseSync } from "node:sqlite";
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "fts-relevance-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
it("authored relevance outranks repetitive arguments without hiding unique goal state", async () => {
  const dir = join(root, "sessions", "--test--");
  mkdirSync(dir, { recursive: true });
  for (let i = 0; i < 13; i++) {
    const id = `s${i}`;
    const entries = [
      { type: "session", id, cwd: "/test", timestamp: "2026-01-01T00:00:00Z" },
      {
        type: "message",
        message: {
          role: "user",
          content: [
            {
              type: "text",
              text:
                i === 0 ? "Investigate cobalt routing" : "unrelated request",
            },
          ],
        },
      },
    ];
    if (i > 0)
      entries.push({
        type: "message",
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              name: "bash",
              arguments: {
                command:
                  "cobalt ".repeat(12) + (i === 2 ? "uniquetoolevidence" : ""),
              },
            },
          ],
        },
      } as any);
    if (i === 1)
      entries.push({
        type: "custom",
        customType: "goal",
        data: { text: "uniquewhalestate" },
      } as any);
    writeFileSync(
      join(dir, `${id}.jsonl`),
      entries.map((e) => JSON.stringify(e)).join("\n"),
    );
  }
  const index = new FtsSessionIndex(
    join(root, "index"),
    [],
    [],
    join(root, "sessions"),
    join(root, "archive"),
    false,
  );
  await index.load();
  await index.sync();
  try {
    assert.equal((await index.search("cobalt", 10))[0].session.id, "s0");
    assert.equal(
      (await index.search("uniquewhalestate", 10))[0].session.id,
      "s1",
    );
    assert.equal(
      (await index.search("uniquetoolevidence", 10))[0].session.id,
      "s2",
    );
  } finally {
    index.close();
  }
});

function seedLegacyHybrid(missing: false | "missing" | "unreadable" = false) {
  const dir = join(root, "sessions", "--test--");
  mkdirSync(dir, { recursive: true });
  const indexDir = join(root, "index");
  mkdirSync(indexDir, { recursive: true });
  const file = join(dir, "s0.jsonl");
  writeFileSync(
    file,
    [
      {
        type: "session",
        id: "s0",
        cwd: "/test",
        timestamp: "2026-01-01T00:00:00Z",
      },
      {
        type: "message",
        message: {
          role: "user",
          content: [
            {
              type: "text",
              text: "start " + "padding ".repeat(100) + "fullsourceword",
            },
          ],
        },
      },
      {
        type: "custom",
        customType: "goal",
        data: { text: "uniquewhalestate" },
      },
    ]
      .map((e) => JSON.stringify(e))
      .join("\n"),
  );
  const session = parseSession(file, false)!;
  const st = statSync(file);
  const json = JSON.stringify({
    version: 3,
    sessions: {
      s0: {
        session: stripHeavyFields(session),
        summary: "saved summary",
        embedding: encodeEmbedding([1, 0]),
        mtimeMs: st.mtimeMs,
        sizeBytes: st.size,
      },
    },
  });
  writeFileSync(join(indexDir, "session-index.json"), json);
  const db = new DatabaseSync(join(indexDir, "hybrid-fts.db"));
  db.exec(
    "CREATE VIRTUAL TABLE s USING fts5(id UNINDEXED,name,content,tokenize='porter unicode61')",
  );
  db.prepare("INSERT INTO s VALUES (?,?,?)").run(
    "s0",
    "",
    buildContent(session),
  );
  db.close();
  if (missing === "missing") rmSync(file);
  if (missing === "unreadable") writeFileSync(file, "not a transcript");
  return { indexDir, file, json };
}
const embedder = {
  embed: async () => [1, 0],
  embedBatch: async () => {
    throw new Error("repair must not re-embed");
  },
} as any;

it("hybrid sidecar repairs full source once, preserving vectors, metadata and RRF", async () => {
  const { indexDir, file, json } = seedLegacyHybrid();
  const index = new SessionIndex(embedder, indexDir);
  await index.load();
  assert.equal(
    readFileSync(join(indexDir, "session-index.json"), "utf8"),
    json,
  );
  const results = await index.search("uniquewhalestate", 10);
  assert.equal(results[0].session.id, "s0");
  assert.equal(results[0].score, 2 / 61);
  index.close();
  const db = new DatabaseSync(join(indexDir, "hybrid-fts.db"));
  assert.equal(
    (
      db
        .prepare("SELECT value FROM lexical_meta WHERE key='content_version'")
        .get() as any
    )?.value,
    "4",
  );
  assert.equal(
    (
      db
        .prepare("SELECT count(*) n FROM s WHERE s MATCH 'fullsourceword'")
        .get() as any
    ).n,
    1,
  );
  db.close();
  // A completed repair must not read source again on a later open.
  writeFileSync(file, "unreadable transcript");
  const reopened = new SessionIndex(embedder, indexDir);
  await reopened.load();
  assert.equal(
    (await reopened.search("uniquewhalestate", 10))[0].score,
    2 / 61,
  );
  reopened.close();
  assert.equal(
    readFileSync(join(indexDir, "session-index.json"), "utf8"),
    json,
  );
});

for (const failure of ["missing", "unreadable"] as const)
  it(`${failure} hybrid source retains the usable flat sidecar and retries without stamping completion`, async () => {
    const { indexDir, file, json } = seedLegacyHybrid(failure);
    const index = new SessionIndex(embedder, indexDir);
    await index.load();
    assert.equal(
      (await index.search("uniquewhalestate", 10))[0].session.id,
      "s0",
    );
    index.close();
    const db = new DatabaseSync(join(indexDir, "hybrid-fts.db"));
    assert.equal(
      (db.prepare("PRAGMA table_info(s)").all() as any[]).some(
        (c) => c.name === "addedText",
      ),
      false,
    );
    assert.equal(
      db
        .prepare("SELECT value FROM lexical_meta WHERE key='content_version'")
        .get(),
      undefined,
    );
    db.close();
    assert.equal(
      readFileSync(join(indexDir, "session-index.json"), "utf8"),
      json,
    );
    writeFileSync(
      file,
      [
        { type: "session", id: "s0", cwd: "/test" },
        {
          type: "message",
          message: {
            role: "user",
            content: [{ type: "text", text: "recoveredsource" }],
          },
        },
      ]
        .map((e) => JSON.stringify(e))
        .join("\n"),
    );
    const reopened = new SessionIndex(embedder, indexDir);
    await reopened.load();
    reopened.close();
    const repaired = new DatabaseSync(join(indexDir, "hybrid-fts.db"));
    assert.equal(
      (
        repaired
          .prepare("SELECT count(*) n FROM s WHERE s MATCH 'recoveredsource'")
          .get() as any
      ).n,
      1,
    );
    repaired.close();
  });

it("keyword schema migration keeps rows and re-reads version 3 once", async () => {
  const { indexDir, json } = seedLegacyHybrid();
  const entry = JSON.parse(json).sessions.s0;
  const session = parseSession(entry.session.file, false)!;
  const db = new DatabaseSync(join(indexDir, "sessions-fts.db"));
  db.exec(
    "CREATE VIRTUAL TABLE sessions USING fts5(id UNINDEXED,file UNINDEXED,archived UNINDEXED,startedAt UNINDEXED,projectSlug UNINDEXED,cwd UNINDEXED,mtimeMs UNINDEXED,sizeBytes UNINDEXED,json UNINDEXED,summary UNINDEXED,name,content,tokenize='porter unicode61'); CREATE TABLE index_meta(key TEXT PRIMARY KEY,value TEXT); INSERT INTO index_meta VALUES ('content_version','3')",
  );
  db.prepare("INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?,?,?,?)").run(
    session.id,
    session.file,
    0,
    session.startedAt,
    session.projectSlug,
    session.cwd,
    entry.mtimeMs,
    entry.sizeBytes,
    JSON.stringify(session),
    entry.summary,
    "",
    buildContent(session),
  );
  db.close();
  const index = new FtsSessionIndex(
    indexDir,
    [],
    [],
    join(root, "sessions"),
    join(root, "archive"),
    false,
  );
  await index.load();
  assert.equal(index.size(), 1);
  assert.equal((await index.search("uniquewhalestate"))[0].session.id, "s0");
  assert.equal((await index.sync()).updated, 1);
  assert.equal((await index.sync()).updated, 0);
  index.close();
});

for (const failure of ["missing", "unreadable"] as const) {
  for (const empty of [true, false]) {
    it(`hybrid incomplete ${failure} repair freezes ${empty ? "empty" : "old"} lexical state through sync and rebuild`, async () => {
      const { indexDir, file, json } = seedLegacyHybrid();
      const source = readFileSync(file, "utf8");
      const db = new DatabaseSync(join(indexDir, "hybrid-fts.db"));
      if (empty) db.exec("DELETE FROM s");
      db.exec("CREATE TABLE lexical_meta(key TEXT PRIMARY KEY,value TEXT); INSERT INTO lexical_meta VALUES ('content_version','3')");
      const rows = db.prepare("SELECT * FROM s").all();
      if (failure === "missing") rmSync(file);
      else { rmSync(file); mkdirSync(file); } // EISDIR is an actual unreadable source, even as root.
      const index = new SessionIndex(embedder, indexDir, [], [], join(root, "sessions"), join(root, "archive"), "rrf", false);
      await index.load();
      assert.equal((await index.search("uniquewhalestate", 10))[0].session.id, "s0");
      assert.deepEqual(db.prepare("SELECT * FROM s").all(), rows);
      // A new readable source must not partially populate the blocked legacy table.
      writeFileSync(join(root, "sessions", "--test--", "s1.jsonl"), source.replaceAll('"s0"', '"s1"'));
      await index.sync();
      await index.rebuild();
      assert.deepEqual(db.prepare("SELECT * FROM s").all(), rows);
      assert.equal((db.prepare("SELECT value FROM lexical_meta").get() as any).value, "3");
      assert.equal(readFileSync(join(indexDir, "session-index.json"), "utf8"), json);
      assert.equal(index.size(), 1);
      index.close();
      rmSync(file, { recursive: true, force: true });
      writeFileSync(file, source);
      const repaired = new SessionIndex(embedder, indexDir);
      await repaired.load();
      assert.equal((db.prepare("SELECT count(*) n FROM s WHERE s MATCH 'fullsourceword'").get() as any).n, 1);
      assert.equal((db.prepare("SELECT value FROM lexical_meta").get() as any).value, "4");
      repaired.close();
      rmSync(file);
      const reopened = new SessionIndex(embedder, indexDir);
      await reopened.load();
      assert.equal((await reopened.search("fullsourceword", 10))[0].score, 2 / 61);
      reopened.close();
      db.close();
    });
  }
}

it("hybrid repair deduplicates legacy rows with canonical source; sync prefers newer duplicate source and upserts uniquely", async () => {
  const { indexDir, file } = seedLegacyHybrid();
  const db = new DatabaseSync(join(indexDir, "hybrid-fts.db"));
  db.prepare("INSERT INTO s VALUES (?,?,?)").run("s0", "", "obsoletewinner");
  const duplicate = join(root, "sessions", "--test--", "duplicate.jsonl");
  writeFileSync(duplicate, readFileSync(file, "utf8").replace("fullsourceword", "newerwinnerword"));
  utimesSync(duplicate, new Date(Date.now() + 5000), new Date(Date.now() + 5000));
  const index = new SessionIndex({ ...embedder, embedBatch: async (texts: string[]) => texts.map(() => [1, 0]) } as any, indexDir, [], [], join(root, "sessions"), join(root, "archive"), "rrf", false);
  await index.load();
  assert.equal((db.prepare("SELECT count(*) n FROM s").get() as any).n, 1);
  assert.equal((db.prepare("SELECT count(*) n FROM s WHERE s MATCH 'fullsourceword'").get() as any).n, 1);
  assert.equal((db.prepare("SELECT count(*) n FROM s WHERE s MATCH 'newerwinnerword'").get() as any).n, 0);
  assert.equal((await index.search("fullsourceword", 10)).length, 1);
  await index.sync();
  assert.equal((db.prepare("SELECT count(*) n FROM s").get() as any).n, 1);
  assert.equal((db.prepare("SELECT count(*) n FROM s WHERE s MATCH 'newerwinnerword'").get() as any).n, 1);
  assert.equal((await index.search("newerwinnerword", 10)).length, 1);
  writeFileSync(duplicate, readFileSync(duplicate, "utf8") + '\n' + JSON.stringify({ type: "custom", customType: "goal", data: { text: "updatedwinner" } }));
  await index.sync();
  assert.equal((db.prepare("SELECT count(*) n FROM s").get() as any).n, 1);
  assert.equal((db.prepare("SELECT count(*) n FROM s WHERE s MATCH 'updatedwinner'").get() as any).n, 1);
  index.close();
  db.close();
});

it("hybrid multi-source repair is atomic when a later source fails, including duplicate legacy rows", async () => {
  const { indexDir, file, json } = seedLegacyHybrid();
  const source = readFileSync(file, "utf8");
  const second = join(root, "sessions", "--test--", "s1.jsonl");
  const data = JSON.parse(json);
  data.sessions.s1 = { ...data.sessions.s0, session: { ...data.sessions.s0.session, id: "s1", file: second } };
  const saved = JSON.stringify(data);
  writeFileSync(join(indexDir, "session-index.json"), saved);
  const db = new DatabaseSync(join(indexDir, "hybrid-fts.db"));
  db.prepare("INSERT INTO s VALUES (?,?,?)").run("s0", "", "obsoletewinner");
  const rows = db.prepare("SELECT * FROM s ORDER BY rowid").all();
  const index = new SessionIndex(embedder, indexDir);
  await index.load();
  assert.deepEqual(db.prepare("SELECT * FROM s ORDER BY rowid").all(), rows);
  assert.equal(db.prepare("SELECT value FROM lexical_meta").get(), undefined);
  assert.equal(readFileSync(join(indexDir, "session-index.json"), "utf8"), saved);
  index.close();
  writeFileSync(second, source.replaceAll('"s0"', '"s1"'));
  const retry = new SessionIndex(embedder, indexDir);
  await retry.load();
  assert.equal((db.prepare("SELECT count(*) n FROM s").get() as any).n, 2);
  assert.equal((db.prepare("SELECT count(DISTINCT id) n FROM s").get() as any).n, 2);
  assert.equal((db.prepare("SELECT count(*) n FROM s WHERE s MATCH 'obsoletewinner'").get() as any).n, 0);
  assert.equal((await retry.search("fullsourceword", 10)).length, 2);
  assert.equal((db.prepare("SELECT value FROM lexical_meta").get() as any).value, "4");
  retry.close();
  db.close();
});
