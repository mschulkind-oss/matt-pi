/**
 * A change to what the index extracts must reach sessions already indexed:
 * re-ingestion is decided by file size, which a code change does not alter, so
 * the index carries a content version and re-reads every session once when it
 * moves. This pins both directions.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FtsSessionIndex } from "../../fts-index";

/**
 * This process's own tree, under the OS temp dir: a fixed path inside the
 * checkout lets two runs at once delete each other's index under it, and an
 * interrupted run leaves the checkout dirty, which `bin/pi-forks export`
 * refuses.
 */
const ROOT = mkdtempSync(join(tmpdir(), "pi-session-search-content-version-"));
const SESSIONS_DIR = join(ROOT, "sessions", "--tmp-proj--");
const INDEX_DIR = join(ROOT, "index");

function writeSession(id: string, text: string): void {
  mkdirSync(SESSIONS_DIR, { recursive: true });
  const lines = [
    JSON.stringify({ type: "session", version: 1, id, timestamp: "2026-01-15T10:00:00Z", cwd: "/tmp/proj" }),
    JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: "2026-01-15T10:00:01Z", message: { role: "user", content: [{ type: "text", text }] } }),
  ];
  writeFileSync(join(SESSIONS_DIR, `${id}.jsonl`), lines.join("\n"));
}

function openIndex(): FtsSessionIndex {
  return new FtsSessionIndex(INDEX_DIR, [], [], join(ROOT, "sessions"), join(ROOT, "archive"), false);
}

/** Read or overwrite the stored content version straight from the DB file. */
function contentVersion(value?: number): number {
  const db = new DatabaseSync(join(INDEX_DIR, "sessions-fts.db"));
  try {
    if (value !== undefined) {
      db.prepare("INSERT INTO index_meta (key, value) VALUES ('content_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(value));
    }
    const row = db.prepare("SELECT value FROM index_meta WHERE key = 'content_version'").get() as any;
    return Number(row?.value ?? -1);
  } finally {
    db.close();
  }
}

describe("FtsSessionIndex content version", () => {
  beforeEach(() => rmSync(ROOT, { recursive: true, force: true }));
  afterEach(() => rmSync(ROOT, { recursive: true, force: true }));

  it("re-ingests every session once when the stored content version is older", async () => {
    writeSession("a", "alpha");
    writeSession("b", "beta");
    const first = openIndex();
    await first.load();
    const initial = await first.sync();
    first.close();
    assert.equal(initial.added, 2);
    assert.ok(contentVersion() >= 1, "a sync records the version it wrote");

    // Stand in for an index written by a release that extracted less.
    contentVersion(0);

    const second = openIndex();
    await second.load();
    try {
      const res = await second.sync();
      assert.equal(res.updated, 2, "both already-indexed sessions are re-read");
      assert.ok(contentVersion() >= 1, "the version is restored after the rebuild");
      const again = await second.sync();
      assert.equal(again.updated, 0, "a second sync is incremental again");
    } finally {
      second.close();
    }
  });

  it("does not re-ingest when the version already matches", async () => {
    writeSession("a", "alpha");
    const first = openIndex();
    await first.load();
    await first.sync();
    first.close();

    const second = openIndex();
    await second.load();
    try {
      const res = await second.sync();
      assert.equal(res.updated, 0);
      assert.equal(res.added, 0);
    } finally {
      second.close();
    }
  });

  it("re-reads sessions stamped with the version an earlier release wrote", async () => {
    writeSession("a", "alpha");
    const first = openIndex();
    await first.load();
    await first.sync();
    first.close();

    // The deployed build stamped 2 and has since rewritten rows without the
    // new fields. A bump that did not move past a version already in the DB
    // would leave those rows matching on file size and never re-read.
    contentVersion(2);

    const second = openIndex();
    await second.load();
    try {
      const res = await second.sync();
      assert.equal(res.updated, 1, "a row written under the old stamp is re-read");
      assert.notEqual(contentVersion(), 2, "and the current version replaces it");
    } finally {
      second.close();
    }
  });
});
