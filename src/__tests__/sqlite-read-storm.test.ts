/**
 * Regression tests for MATT-PI-23 (pi WorkerThread SQLite unixRead/accessPayload
 * read storm across jails):
 *   1. Ephemeral / subagent / non-interactive / tillr startups skip automatic
 *      background FTS indexing (no WorkerThread or SQLite open on session_start),
 *      while explicit tool calls still work via lazy loading.
 *   2. Cross-process lockfile + freshness cooldown prevents concurrent pi
 *      processes from stampeding sessions-fts.db simultaneously.
 *   3. Incremental sync, list(), and get() read lightweight session_meta rows
 *      instead of scanning FTS5 sessions_content and large json/content blobs.
 */
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import extension, { _setIndexWorkerEnabled, isEphemeralWorkerSession } from "../index";
import { FtsSessionIndex } from "../fts-index";
import { SYNC_LAST_FILE, SYNC_LOCK_FILE, tryAcquireSyncGuard } from "../sync-guard";
import { createFakeHost, writeSession } from "./helpers/fake-pi";

const ROOT = mkdtempSync(join(tmpdir(), "pi-session-search-read-storm-"));

describe("MATT-PI-23: ephemeral/subagent/non-interactive startup guard", () => {
  beforeEach(() => rmSync(ROOT, { recursive: true, force: true }));
  afterEach(() => {
    _setIndexWorkerEnabled(false);
    rmSync(ROOT, { recursive: true, force: true });
  });

  it("classifies subagent, tillr lane, and headless modes as ephemeral, while keeping interactive TUI and pi-native-tui active", () => {
    const cleanEnv: NodeJS.ProcessEnv = {};
    const normalArgv = ["node", "pi"];

    // Interactive sessions -> NOT ephemeral
    assert.equal(isEphemeralWorkerSession({ hasUI: true, mode: "tui", cwd: "/workspace" }, cleanEnv, normalArgv), false);
    assert.equal(
      isEphemeralWorkerSession(
        { hasUI: true, mode: "rpc", cwd: "/workspace" },
        { PI_NATIVE_TUI_COMMIT: "abc123" },
        ["node", "pi", "--mode", "rpc"],
      ),
      false,
    );
    // Persistent jail config TILLR_VANTAGE_BASE_URL must NOT suppress interactive indexing
    assert.equal(
      isEphemeralWorkerSession(
        { hasUI: true, mode: "tui", cwd: "/workspace" },
        { TILLR_VANTAGE_BASE_URL: "http://localhost:8001" },
        normalArgv,
      ),
      false,
    );

    // Subagent markers -> ephemeral (even when inheriting PI_NATIVE_TUI_COMMIT from parent)
    assert.equal(
      isEphemeralWorkerSession(
        { hasUI: true, mode: "rpc", cwd: "/workspace" },
        { PI_NATIVE_TUI_COMMIT: "abc123", PI_SUBAGENT_CHILD: "1" },
        normalArgv,
      ),
      true,
    );
    assert.equal(
      isEphemeralWorkerSession({ hasUI: true, mode: "tui" }, { PI_SUBAGENT_DEPTH: "1" }, normalArgv),
      true,
    );
    assert.equal(
      isEphemeralWorkerSession({ hasUI: true, mode: "tui" }, { PI_SUBAGENT_PARENT_SESSION: "parent-id" }, normalArgv),
      true,
    );
    assert.equal(
      isEphemeralWorkerSession({ hasUI: true, mode: "tui" }, { PI_SUBAGENT_RUNNER_PID: "4242" }, normalArgv),
      true,
    );
    assert.equal(
      isEphemeralWorkerSession({ hasUI: true, mode: "tui" }, { PI_ASYNC_NATIVE_RUNNER: "1" }, normalArgv),
      true,
    );

    // tillr ephemeral worker lanes -> ephemeral
    assert.equal(
      isEphemeralWorkerSession({ hasUI: true, mode: "tui", cwd: "/workspace" }, { TILLR_LANE_ID: "lane-7" }, normalArgv),
      true,
    );
    assert.equal(
      isEphemeralWorkerSession({ hasUI: true, mode: "tui", cwd: "/work/tillr-items/item-42/repo" }, cleanEnv, normalArgv),
      true,
    );

    // Non-interactive / headless modes & CLI flags -> ephemeral
    assert.equal(isEphemeralWorkerSession({ hasUI: false, mode: "tui" }, cleanEnv, normalArgv), true);
    assert.equal(isEphemeralWorkerSession({ hasUI: true, mode: "print" }, cleanEnv, normalArgv), true);
    assert.equal(isEphemeralWorkerSession({ hasUI: true, mode: "json" }, cleanEnv, normalArgv), true);
    assert.equal(isEphemeralWorkerSession({ hasUI: true, mode: "rpc" }, cleanEnv, normalArgv), true);
    assert.equal(isEphemeralWorkerSession({ hasUI: true }, cleanEnv, ["node", "pi", "-p", "hi"]), true);
    assert.equal(isEphemeralWorkerSession({ hasUI: true }, cleanEnv, ["node", "pi", "--mode", "json"]), true);
  });

  it("skips WorkerThread spawn and background SQLite sync on session_start in subagent/non-interactive sessions, and lazily serves explicit tool calls", async () => {
    const prevChild = process.env.PI_SUBAGENT_CHILD;
    let workersStarted = 0;
    const onWorker = () => void workersStarted++;
    subscribe("worker_threads", onWorker);
    _setIndexWorkerEnabled(true);

    const host = createFakeHost(join(ROOT, "subagent-host"), extension, { sync: { interval: 50, initialDelay: 0 } });
    try {
      // Seed one session into the DB beforehand, plus one unindexed session on disk
      writeSession(host.sessionsDir, "seeded-1", "persisted quantum routing fix");
      const seed = new FtsSessionIndex(host.indexDir, [], [], join(host.root, "sessions"), join(host.root, "archive"), false);
      await seed.load();
      await seed.sync();
      seed.close();
      writeSession(host.sessionsDir, "unindexed-2", "fresh session not yet indexed");

      process.env.PI_SUBAGENT_CHILD = "1";
      await host.start();
      // Give any scheduled startup timers plenty of turns to fire if they existed
      await new Promise((r) => setTimeout(r, 120));

      assert.equal(workersStarted, 0, "ephemeral subagent must not spawn an index WorkerThread at startup");

      // Explicit session_search lazily opens the saved DB without running background sync
      _setIndexWorkerEnabled(false);
      const found = await host.tool("session_search", { query: "quantum" });
      assert.match(found, /ID: seeded-1/);
      assert.doesNotMatch(found, /index warming/);

      // Background sync did NOT run: unindexed-2 was not needlessly indexed by the subagent
      const listed = await host.tool("session_list", { limit: 10 });
      assert.match(listed, /1 sessions \(1 total indexed\)/);
    } finally {
      unsubscribe("worker_threads", onWorker);
      if (prevChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
      else process.env.PI_SUBAGENT_CHILD = prevChild;
      await host.shutdown();
      host.cleanup();
    }
  });

  it("skips startup WorkerThread and DB creation when ctx.hasUI is false (headless -p / --mode json)", async () => {
    let workersStarted = 0;
    const onWorker = () => void workersStarted++;
    subscribe("worker_threads", onWorker);
    _setIndexWorkerEnabled(true);

    const host = createFakeHost(
      join(ROOT, "headless-host"),
      extension,
      { sync: { interval: 50, initialDelay: 0 } },
      { hasUI: false, mode: "json" },
    );
    try {
      writeSession(host.sessionsDir, "h1", "headless should not index at startup");
      await host.start();
      await new Promise((r) => setTimeout(r, 120));

      assert.equal(workersStarted, 0, "headless session must not spawn a WorkerThread on startup");
      assert.equal(existsSync(join(host.indexDir, "sessions-fts.db")), false, "headless session must not open/create sessions-fts.db on startup");
    } finally {
      unsubscribe("worker_threads", onWorker);
      await host.shutdown();
      host.cleanup();
    }
  });
});

describe("MATT-PI-23: cross-process sync lock and freshness cooldown", () => {
  const sessionsDir = join(ROOT, "sessions", "--tmp-proj--");
  const indexDir = join(ROOT, "index");

  beforeEach(() => rmSync(ROOT, { recursive: true, force: true }));
  afterEach(() => rmSync(ROOT, { recursive: true, force: true }));

  it("skips redundant sync while another live process holds .sync.lock and recovers stale locks from dead PIDs", async () => {
    mkdirSync(indexDir, { recursive: true });
    writeSession(sessionsDir, "lock-1", "alpha lock test");
    const idx = new FtsSessionIndex(indexDir, [], [], join(ROOT, "sessions"), join(ROOT, "archive"), false);
    await idx.load();
    try {
      // Simulate another live process holding .sync.lock
      const holder = tryAcquireSyncGuard(indexDir, { processId: process.ppid || 1 });
      assert.equal(holder.acquired, true);

      const skipped = await idx.sync();
      assert.equal(skipped.skipped, "locked");
      assert.equal(skipped.added, 0);
      assert.equal(idx.size(), 0, "skipped sync must not scan or write to SQLite");

      // Even force: true must respect .sync.lock so concurrent syncs cannot corrupt FTS5 rowids
      const forcedWhileLocked = await idx.sync(undefined, undefined, { force: true });
      assert.equal(forcedWhileLocked.skipped, "locked");
      assert.equal(forcedWhileLocked.added, 0);
      assert.equal(idx.size(), 0, "forced sync while locked must not write to SQLite");

      holder.release(false);

      // Simulate a crashed process leaving a stale .sync.lock behind (dead PID)
      writeFileSync(
        join(indexDir, SYNC_LOCK_FILE),
        JSON.stringify({ pid: 999_999_999, startedAt: Date.now(), token: "dead-token" }),
        "utf8",
      );
      const recovered = await idx.sync();
      assert.equal(recovered.skipped, undefined);
      assert.equal(recovered.added, 1, "stale lock from dead PID must be recovered");
      assert.equal(existsSync(join(indexDir, SYNC_LOCK_FILE)), false, "lockfile cleaned up after sync");
    } finally {
      idx.close();
    }
  });

  it("enforces cross-process freshness cooldown via .sync.last and allows forced sync or post-cooldown sync", async () => {
    writeSession(sessionsDir, "cool-1", "initial session");
    const idx = new FtsSessionIndex(indexDir, [], [], join(ROOT, "sessions"), join(ROOT, "archive"), false);
    await idx.load();
    try {
      // Process A (pid 11111) completes a sync
      const first = await idx.sync(undefined, undefined, { processId: 11111, cooldownMs: 30_000 });
      assert.equal(first.added, 1);
      assert.equal(first.skipped, undefined);
      assert.equal(existsSync(join(indexDir, SYNC_LAST_FILE)), true);

      // New file arrives right after; Process B (pid 22222) starts up within the 30s cooldown
      writeSession(sessionsDir, "cool-2", "second session");
      const second = await idx.sync(undefined, undefined, { processId: 22222, cooldownMs: 30_000 });
      assert.equal(second.skipped, "cooldown", "second pi process within cooldown must skip redundant scan");
      assert.equal(second.added, 0);
      assert.equal(idx.size(), 1);

      // Explicit /session-sync (force: true) bypasses cooldown immediately
      const forced = await idx.sync(undefined, undefined, { processId: 22222, cooldownMs: 30_000, force: true });
      assert.equal(forced.skipped, undefined);
      assert.equal(forced.added, 1);
      assert.equal(idx.size(), 2);

      // After cooldown expires (simulated via stale timestamp in .sync.last), Process C syncs
      writeSession(sessionsDir, "cool-3", "third session");
      writeFileSync(
        join(indexDir, SYNC_LAST_FILE),
        JSON.stringify({ pid: 22222, completedAt: Date.now() - 60_000 }),
        "utf8",
      );
      const afterCooldown = await idx.sync(undefined, undefined, { processId: 33333, cooldownMs: 30_000 });
      assert.equal(afterCooldown.skipped, undefined);
      assert.equal(afterCooldown.added, 1);
      assert.equal(idx.size(), 3);
    } finally {
      idx.close();
    }
  });

  it("releases .sync.lock without stamping .sync.last when a sync throws", async () => {
    for (let i = 0; i < 30; i++) writeSession(sessionsDir, `err-${i}`, `topic ${i}`);
    const idx = new FtsSessionIndex(indexDir, [], [], join(ROOT, "sessions"), join(ROOT, "archive"), false);
    await idx.load();
    try {
      await assert.rejects(
        idx.sync(
          (msg) => {
            if (msg.startsWith("Indexed ")) throw new Error("boom");
          },
          undefined,
          { processId: 44444 },
        ),
        /boom/,
      );
      assert.equal(existsSync(join(indexDir, SYNC_LOCK_FILE)), false, "lock released after failure");
      assert.equal(existsSync(join(indexDir, SYNC_LAST_FILE)), false, "failed sync must not stamp cooldown");

      // Another process can immediately retry without being blocked by cooldown or lock
      const retried = await idx.sync(undefined, undefined, { processId: 55555, cooldownMs: 30_000 });
      assert.equal(retried.skipped, undefined);
      assert.equal(idx.size(), 30);
    } finally {
      idx.close();
    }
  });
});

describe("MATT-PI-23: incremental sync & metadata queries avoid full FTS payload scans", () => {
  const sessionsDir = join(ROOT, "sessions", "--tmp-proj--");
  const indexDir = join(ROOT, "index");

  beforeEach(() => rmSync(ROOT, { recursive: true, force: true }));
  afterEach(() => rmSync(ROOT, { recursive: true, force: true }));

  it("incremental sync reads only session_meta (zero queries on sessions/json/content/addedText) and strips heavy fields in stored json", async () => {
    const bigPayload = "payload-token ".repeat(4000); // ~56 KB per session
    for (let i = 0; i < 5; i++) {
      writeSession(sessionsDir, `heavy-${i}`, `uniqueuserterm${i} ${bigPayload}`, [
        JSON.stringify({
          type: "message",
          id: `a-${i}`,
          parentId: "m1",
          timestamp: "2026-01-15T10:02:00Z",
          message: { role: "assistant", content: [{ type: "text", text: `assistant-blob-${i} ${bigPayload}` }] },
        }),
        JSON.stringify({
          type: "custom",
          customType: "goal",
          data: { text: `uniquecustomstate${i}` },
        }),
      ]);
    }

    const idx = new FtsSessionIndex(indexDir, [], [], join(ROOT, "sessions"), join(ROOT, "archive"), false);
    await idx.load();
    try {
      const initial = await idx.sync();
      assert.equal(initial.added, 5);

      // Spy on DatabaseSync.prototype.prepare during an incremental no-op sync
      const preparedSql: string[] = [];
      const origPrepare = DatabaseSync.prototype.prepare;
      DatabaseSync.prototype.prepare = function (sql: string) {
        preparedSql.push(sql);
        return origPrepare.call(this, sql);
      };
      try {
        const res = await idx.sync();
        assert.deepEqual(res, { added: 0, updated: 0, removed: 0, moved: 0 });
      } finally {
        DatabaseSync.prototype.prepare = origPrepare;
      }

      assert.ok(
        preparedSql.some((s) => /\bFROM\s+session_meta\b/i.test(s)),
        `expected incremental sync to read session_meta, got: ${preparedSql.join(" | ")}`,
      );
      for (const sql of preparedSql) {
        assert.doesNotMatch(
          sql,
          /\bFROM\s+sessions\b/i,
          `incremental sync must not scan FTS5 sessions table: ${sql}`,
        );
        assert.doesNotMatch(
          sql,
          /\b(json|content|addedText|summary)\b/i,
          `incremental sync must not read heavy payload columns: ${sql}`,
        );
      }

      // Stored json in sessions has heavy fields stripped while FTS search still finds all content
      const db = new DatabaseSync(join(indexDir, "sessions-fts.db"));
      try {
        const row = db.prepare("SELECT json FROM sessions WHERE id = 'heavy-0'").get() as any;
        const stored = JSON.parse(String(row.json));
        assert.deepEqual(stored.userMessages, []);
        assert.equal(stored.assistantText, "");
        assert.equal(stored.customText, "");
        assert.equal(stored.toolArgText, "");
      } finally {
        db.close();
      }

      const byUser = await idx.search("uniqueuserterm2", 5);
      assert.equal(byUser[0]?.session.id, "heavy-2");
      const byState = await idx.search("uniquecustomstate4", 5);
      assert.equal(byState[0]?.session.id, "heavy-4");
    } finally {
      idx.close();
    }
  });

  it("list(), get(), updates, and bulk-prune removals use session_meta and direct rowid access instead of full FTS table scans", async () => {
    for (let i = 0; i < 12; i++) {
      writeSession(sessionsDir, `item-${i}`, `topic number ${i}`);
    }
    const idx = new FtsSessionIndex(indexDir, [], [], join(ROOT, "sessions"), join(ROOT, "archive"), false);
    await idx.load();
    try {
      await idx.sync();

      // Spy on list() and get() SQL
      const readSql: string[] = [];
      const origPrepare = DatabaseSync.prototype.prepare;
      DatabaseSync.prototype.prepare = function (sql: string) {
        readSql.push(sql);
        return origPrepare.call(this, sql);
      };
      try {
        const listed = idx.list({ limit: 3 });
        assert.equal(listed.length, 3);
        const got = idx.get("item-5");
        assert.equal(got?.session.id, "item-5");
      } finally {
        DatabaseSync.prototype.prepare = origPrepare;
      }

      assert.ok(readSql.some((s) => /\bFROM\s+session_meta\b.*ORDER BY startedAt DESC LIMIT/i.test(s)));
      for (const sql of readSql) {
        if (/\bFROM\s+sessions\b/i.test(sql)) {
          assert.match(sql, /\bWHERE\s+rowid\s*=\s*\?/i, `sessions read must be by rowid: ${sql}`);
        }
      }

      // Modify 1 session and delete 10 sessions (triggers bulk-prune optimize + VACUUM)
      writeSession(sessionsDir, "item-0", "updated topic number 0 with extra text");
      for (let i = 2; i < 12; i++) {
        rmSync(join(sessionsDir, `item-${i}.jsonl`));
      }

      const writeSql: string[] = [];
      DatabaseSync.prototype.prepare = function (sql: string) {
        writeSql.push(sql);
        return origPrepare.call(this, sql);
      };
      try {
        const res = await idx.sync();
        assert.equal(res.updated, 1);
        assert.equal(res.removed, 10);
      } finally {
        DatabaseSync.prototype.prepare = origPrepare;
      }

      for (const sql of writeSql) {
        if (/DELETE\s+FROM\s+sessions\b/i.test(sql)) {
          assert.match(sql, /\bWHERE\s+rowid\s*=\s*\?/i, `sessions delete must use rowid, not full table scan: ${sql}`);
        }
      }

      // Verify post-VACUUM integrity: session_meta rowids still resolve cleanly
      assert.equal(idx.size(), 2);
      assert.equal(idx.get("item-0")?.session.firstUserMessage, "updated topic number 0 with extra text");
      assert.equal(idx.get("item-1")?.session.id, "item-1");
      assert.equal(idx.get("item-2"), undefined);
    } finally {
      idx.close();
    }
  });
});
