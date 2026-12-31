import { DatabaseSync } from "node:sqlite";
import { isAgySessionFile, sessionSourceStat, type SessionAgent } from "./matt-pi/agy-source";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ParsedSession } from "./parser";
import { discoverSessionFiles, parseSession, readSessionId } from "./parser";
import type { SearchResult, ListFilters } from "./session-index";
import type { SyncOptions, SyncResult } from "./index-service";
import { tryAcquireSyncGuard } from "./sync-guard";
import { buildSummary, createYielder, stripHeavyFields } from "./utils";
import { assertFts5Available } from "./fts5-probe";

const BUSY_TIMEOUT_MS = 5000;
/** PRAGMA user_version once load() has removed duplicates older releases left. */
const HEALED_USER_VERSION = 1;
const SESSION_META_VERSION_KEY = "session_meta_version";
const SESSION_META_VERSION = 1;

/**
 * Bump when the index extracts a different set of fields. Re-ingestion is
 * otherwise decided by file size, which a code change does not move, so a
 * version that does not match the stored one re-reads every session once — how
 * sessions indexed before a fix (the whale's `custom` goal state, tool-call
 * arguments) get the new content.
 *
 * 4 splits authored content from lower-weight state/arguments.
 * 3: 2 is already in the deployed index, and rows have since been rewritten
 * without the new fields by the build still running on the host, so a session
 * whose file size happens to match is skipped and would never heal. A version
 * no deployed build has stamped is what re-reads them.
 */
export const LEXICAL_CONTENT_VERSION = 4;
/** Keep added text findable without giving repetitive arguments equal weight. */
export const ADDED_TEXT_WEIGHT = 0.1;
const CONTENT_VERSION_KEY = "content_version";

/**
 * SQLite FTS5-backed session index. API-compatible with SessionIndex.
 * Requires no embedder — uses BM25 keyword search.
 */
export class FtsSessionIndex {
  private db!: DatabaseSync;
  private dbPath: string;
  private indexDir: string;
  private extraSessionDirs: string[];
  private extraArchiveDirs: string[];
  private sessionDir?: string;
  private archiveDir?: string;
  private claudeSessionDir?: string | false;

  constructor(
    indexDir: string,
    extraSessionDirs: string[] = [],
    extraArchiveDirs: string[] = [],
    sessionDir?: string,
    archiveDir?: string,
    claudeSessionDir?: string | false,
    private agySessionDirs: string[] | false = false,
  ) {
    this.indexDir = indexDir;
    this.extraSessionDirs = extraSessionDirs;
    this.extraArchiveDirs = extraArchiveDirs;
    this.sessionDir = sessionDir;
    this.archiveDir = archiveDir;
    this.claudeSessionDir = claudeSessionDir;
    mkdirSync(indexDir, { recursive: true });
    this.dbPath = join(indexDir, "sessions-fts.db");
  }

  async load(): Promise<void> {
    // Fail fast with an actionable message on Node runtimes without FTS5
    // (older Node 22 releases omit it). Without this probe the
    // CREATE VIRTUAL TABLE below leaves the DB file with no tables and
    // later queries surface "no such table: sessions".
    assertFts5Available();

    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);

    // Migrate: add sizeBytes column if missing (FTS5 UNINDEXED columns)
    // FTS5 virtual tables don't support ALTER TABLE ADD COLUMN, so we check
    // if the table has the sizeBytes column by attempting a query.
    let hasSizeBytes = false;
    try {
      this.db.prepare("SELECT sizeBytes FROM sessions LIMIT 0").all();
      hasSizeBytes = true;
    } catch {
      // Column doesn't exist — need to recreate the table
    }
    if (!hasSizeBytes) {
      this.db.exec("DROP TABLE IF EXISTS sessions");
    }

    const columns = this.db.prepare("PRAGMA table_info(sessions)").all() as any[];
    const migrateColumns = hasSizeBytes && !columns.some(c => c.name === "addedText");
    if (migrateColumns) {
      this.db.exec("BEGIN IMMEDIATE; ALTER TABLE sessions RENAME TO sessions_old");
    }
    this.db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS sessions USING fts5(
        id UNINDEXED,
        file UNINDEXED,
        archived UNINDEXED,
        startedAt UNINDEXED,
        projectSlug UNINDEXED,
        cwd UNINDEXED,
        mtimeMs UNINDEXED,
        sizeBytes UNINDEXED,
        json UNINDEXED,
        summary UNINDEXED,
        name,
        content,
        addedText,
        tokenize='porter unicode61'
      );
    `);

    if (migrateColumns) {
      try {
        const rows = this.db.prepare("SELECT rowid, * FROM sessions_old").iterate();
        const insert = this.db.prepare(`
          INSERT INTO sessions (rowid,id,file,archived,startedAt,projectSlug,cwd,
            mtimeMs,sizeBytes,json,summary,name,content,addedText)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        `);
        for (const raw of rows) {
          const row = raw as any;
          const content = buildLexicalContent(JSON.parse(String(row.json)));
          insert.run(
            row.rowid, row.id, row.file, row.archived, row.startedAt, row.projectSlug,
            row.cwd, row.mtimeMs, row.sizeBytes, row.json, row.summary, row.name,
            content.authoredText, content.addedText,
          );
        }
        this.db.exec("DROP TABLE sessions_old; COMMIT");
      } catch (err) {
        this.db.exec("ROLLBACK");
        throw err;
      }
    }

    // Plain side table for index metadata; FTS5 tables have nowhere scalar.
    this.db.exec("CREATE TABLE IF NOT EXISTS index_meta (key TEXT PRIMARY KEY, value TEXT)");

    // Lightweight relational metadata mirror for O(1)/indexed sync diffs, list(),
    // and get() without scanning FTS5 sessions_content overflow pages (MATT-PI-23).
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS session_meta (
        id TEXT PRIMARY KEY,
        ftsRowid INTEGER NOT NULL,
        file TEXT NOT NULL,
        archived INTEGER NOT NULL,
        startedAt TEXT NOT NULL,
        projectSlug TEXT NOT NULL,
        cwd TEXT NOT NULL,
        mtimeMs REAL NOT NULL,
        sizeBytes INTEGER NOT NULL,
        agent TEXT NOT NULL DEFAULT 'pi',
        revision TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_session_meta_startedAt ON session_meta(startedAt DESC);
      CREATE INDEX IF NOT EXISTS idx_session_meta_file ON session_meta(file);
    `);

    this.dropOldDuplicatesOnce();
    this.ensureSessionMetaOnce();
  }

  /** Whether the stored content version predates the current extraction. */
  private contentVersionOutdated(): boolean {
    const row = this.db
      .prepare("SELECT value FROM index_meta WHERE key = ?")
      .get(CONTENT_VERSION_KEY) as any;
    return Number(row?.value ?? 0) !== LEXICAL_CONTENT_VERSION;
  }

  private markContentVersion(): void {
    this.db
      .prepare(
        "INSERT INTO index_meta (key, value) VALUES (?, ?) " +
          "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(CONTENT_VERSION_KEY, String(LEXICAL_CONTENT_VERSION));
  }

  private markSessionMetaVersion(): void {
    this.db
      .prepare(
        "INSERT INTO index_meta (key, value) VALUES (?, ?) " +
          "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(SESSION_META_VERSION_KEY, String(SESSION_META_VERSION));
  }

  /**
   * Row count from FTS5's tiny docsize shadow table (~15 bytes/row, zero
   * content/json payload reads), falling back to COUNT(*) on sessions.
   */
  private ftsRowCount(): number {
    try {
      const row = this.db.prepare("SELECT COUNT(*) AS n FROM sessions_docsize").get() as any;
      return Number(row?.n ?? 0);
    } catch {
      const row = this.db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as any;
      return Number(row?.n ?? 0);
    }
  }

  /** True when session_meta is stamped and matches the FTS5 row count 1:1. */
  private isSessionMetaSynced(): boolean {
    try {
      const ver = this.db
        .prepare("SELECT value FROM index_meta WHERE key = ?")
        .get(SESSION_META_VERSION_KEY) as any;
      if (Number(ver?.value ?? 0) !== SESSION_META_VERSION) return false;
      const metaCount = Number(
        (this.db.prepare("SELECT COUNT(*) AS n FROM session_meta").get() as any)?.n ?? 0,
      );
      return metaCount === this.ftsRowCount();
    } catch {
      return false;
    }
  }

  /** Rebuild session_meta from sessions inside an active transaction. */
  private rebuildSessionMeta(): void {
    this.db.exec("DELETE FROM session_meta");
    this.db.exec(`
      INSERT OR REPLACE INTO session_meta
        (id, ftsRowid, file, archived, startedAt, projectSlug, cwd, mtimeMs, sizeBytes, agent, revision)
      SELECT
        id,
        rowid,
        file,
        CAST(archived AS INTEGER),
        startedAt,
        projectSlug,
        cwd,
        CAST(mtimeMs AS REAL),
        CAST(COALESCE(sizeBytes, 0) AS INTEGER),
        COALESCE(json_extract(json, '$.agent'), 'pi'),
        CASE WHEN id LIKE 'agy:%' THEN json_extract(json, '$.sourceRevision') END
      FROM sessions
      ORDER BY CAST(mtimeMs AS REAL) ASC, rowid ASC
    `);
    this.markSessionMetaVersion();
  }

  /**
   * One-time best-effort backfill of session_meta for databases created before
   * MATT-PI-23. Skips if another connection holds the write lock; sync() will
   * backfill before reading.
   */
  private ensureSessionMetaOnce(): void {
    const ver = this.db
      .prepare("SELECT value FROM index_meta WHERE key = ?")
      .get(SESSION_META_VERSION_KEY) as any;
    if (Number(ver?.value ?? 0) === SESSION_META_VERSION) return;
    try {
      this.db.exec("PRAGMA busy_timeout = 0");
      try {
        this.db.exec("BEGIN IMMEDIATE");
      } finally {
        this.db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
      }
      this.rebuildSessionMeta();
      this.db.exec("COMMIT");
    } catch {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
    }
  }

  /**
   * FTS5 has no unique constraint, and releases before 1.6.0 could index one
   * id twice when two pi processes synced at once. Scan for that once per DB;
   * sync() handles later races. Best-effort: while another connection holds
   * the write lock it is skipped, and the next open or adding sync heals.
   */
  private dropOldDuplicatesOnce(): void {
    const { user_version } = this.db.prepare("PRAGMA user_version").get() as { user_version: number };
    if (user_version >= HEALED_USER_VERSION) return;
    try {
      this.db.exec("PRAGMA busy_timeout = 0");
      try {
        this.db.exec("BEGIN IMMEDIATE");
      } finally {
        this.db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
      }
      dropDuplicateRows(this.db);
      this.rebuildSessionMeta();
      this.db.exec(`PRAGMA user_version = ${HEALED_USER_VERSION}`);
      this.db.exec("COMMIT");
    } catch {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
    }
  }

  save(): void { /* auto-persisted */ }

  size(): number {
    return this.ftsRowCount();
  }

  async sync(
    onProgress?: (msg: string) => void,
    onError?: (msg: string) => void,
    options?: SyncOptions,
  ): Promise<SyncResult> {
    const guard = tryAcquireSyncGuard(this.indexDir, options);
    if (!guard.acquired) {
      return { added: 0, updated: 0, removed: 0, moved: 0, skipped: guard.reason };
    }
    let completed = false;
    try {
      const result = await this.applyChanges(onProgress, onError);
      completed = true;
      return result;
    } catch (err) {
      // Roll back the failed chunk: left open, it would make every later
      // sync's BEGIN fail. Chunks committed before it stay indexed.
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw err;
    } finally {
      guard.release(completed);
    }
  }

  private async applyChanges(
    onProgress?: (msg: string) => void,
    onError?: (msg: string) => void,
  ): Promise<{ added: number; updated: number; removed: number; moved: number }> {
    const discovered = discoverSessionFiles(this.extraSessionDirs, this.extraArchiveDirs, this.sessionDir, this.archiveDir, this.claudeSessionDir, onError, this.agySessionDirs);

    let added = 0, updated = 0, removed = 0, moved = 0;
    const pause = createYielder();

    // Build idToFile map from disk (preferring newer mtime on dupes)
    const idToFile = new Map<string, { file: string; archived: boolean; mtimeMs: number; sizeBytes: number; revision?: string }>();
    for (const { file, archived } of discovered) {
      if (pause.due()) await pause.yield();
      let mtimeMs: number;
      let sizeBytes: number;
      let revision: string | undefined;
      try {
        const st = sessionSourceStat(file);
        mtimeMs = st.mtimeMs;
        sizeBytes = st.size;
        revision = st.revision;
      } catch { continue; }
      const id = readSessionId(file);
      if (!id) continue;
      const existing = idToFile.get(id);
      if (!existing || mtimeMs > existing.mtimeMs) {
        idToFile.set(id, { file, archived, mtimeMs, sizeBytes, revision });
      }
    }

    // Ensure session_meta is synchronized once (legacy DBs or external writes).
    if (!this.isSessionMetaSynced()) {
      this.db.exec("BEGIN IMMEDIATE");
      dropDuplicateRows(this.db);
      this.rebuildSessionMeta();
      this.db.exec("COMMIT");
    }

    // Current index state: read ONLY lightweight metadata from session_meta
    // (never scans FTS5 sessions_content or reads json/content/addedText blobs).
    const currentRows = this.db
      .prepare("SELECT id, ftsRowid, file, mtimeMs, sizeBytes, archived, revision FROM session_meta")
      .all() as any[];
    const currentIds = new Set(currentRows.map((r) => String(r.id)));
    const currentById = new Map<string, { ftsRowid: number; file: string; mtimeMs: number; sizeBytes: number; archived: boolean; revision?: string }>();
    for (const r of currentRows) {
      currentById.set(String(r.id), {
        ftsRowid: Number(r.ftsRowid),
        file: String(r.file),
        mtimeMs: Number(r.mtimeMs),
        sizeBytes: Number(r.sizeBytes ?? 0),
        revision: typeof r.revision === "string" ? r.revision : undefined,
        archived: !!r.archived,
      });
    }

    // Remove sessions no longer present (O(log N) by FTS rowid, not full table scan)
    let delFtsStmt: ReturnType<DatabaseSync["prepare"]> | null = null;
    let delMetaStmt: ReturnType<DatabaseSync["prepare"]> | null = null;
    let hasRemovals = false;
    for (const id of currentIds) {
      if (!idToFile.has(id)) {
        if (!hasRemovals) {
          delFtsStmt = this.db.prepare("DELETE FROM sessions WHERE rowid = ?");
          delMetaStmt = this.db.prepare("DELETE FROM session_meta WHERE id = ?");
          this.db.exec("BEGIN");
          hasRemovals = true;
        }
        const cur = currentById.get(id)!;
        delFtsStmt!.run(cur.ftsRowid);
        delMetaStmt!.run(id);
        removed++;
      }
    }
    if (hasRemovals) this.db.exec("COMMIT");

    // Reclaim disk space after bulk pruning (e.g. when ephemeral tillr/subagent
    // sessions are excluded from an existing multi-GB index, MATT-PI-21).
    if (removed > 0 && (removed >= 10 || removed >= currentIds.size / 4)) {
      try {
        this.db.exec("INSERT INTO sessions(sessions) VALUES('optimize')");
        this.db.exec("VACUUM");
      } catch {
        // Best-effort compaction; skip if another reader holds a lock.
      }
    }

    // Figure out what needs (re-)ingestion
    const contentOutdated = this.contentVersionOutdated();
    const toIngest: { id: string; file: string; archived: boolean; mtimeMs: number; sizeBytes: number }[] = [];
    const movedUpdates: { id: string; file: string; archived: boolean; mtimeMs: number; sizeBytes: number }[] = [];
    for (const [id, disc] of idToFile.entries()) {
      const cur = currentById.get(id);
      if (!cur) {
        toIngest.push({ id, ...disc });
      } else if (contentOutdated || (isAgySessionFile(disc.file) ? cur.revision !== disc.revision : cur.sizeBytes !== disc.sizeBytes)) {
        // A changed extraction, or a file size that changed — content moved
        toIngest.push({ id, ...disc });
      } else if (cur.file !== disc.file) {
        movedUpdates.push({ id, ...disc, archived: isAgySessionFile(disc.file) ? cur.archived : disc.archived });
      }
      // else: same size (and same file) — skip even if mtime differs
    }

    // Apply moves (metadata-only) by rowid without reparse or full-table scans
    if (movedUpdates.length > 0) {
      const getJsonStmt = this.db.prepare("SELECT json FROM sessions WHERE rowid = ?");
      const moveFtsStmt = this.db.prepare(
        "UPDATE sessions SET file = ?, archived = ?, mtimeMs = ?, sizeBytes = ?, json = ?, summary = ? WHERE rowid = ?",
      );
      const moveMetaStmt = this.db.prepare(
        "UPDATE session_meta SET file = ?, archived = ?, mtimeMs = ?, sizeBytes = ? WHERE id = ?",
      );
      this.db.exec("BEGIN");
      for (const m of movedUpdates) {
        const cur = currentById.get(m.id);
        if (!cur) continue;
        const row = getJsonStmt.get(cur.ftsRowid) as any;
        if (!row) continue;
        const session = { ...JSON.parse(String(row.json)), file: m.file, archived: m.archived } as ParsedSession;
        moveFtsStmt.run(
          m.file,
          m.archived ? 1 : 0,
          m.mtimeMs,
          m.sizeBytes,
          JSON.stringify(stripHeavyFields(session)),
          buildSummary(session),
          cur.ftsRowid,
        );
        moveMetaStmt.run(m.file, m.archived ? 1 : 0, m.mtimeMs, m.sizeBytes, m.id);
        moved++;
      }
      this.db.exec("COMMIT");
    }

    if (toIngest.length > 0) {
      onProgress?.(`Indexing ${toIngest.length} sessions...`);

      const insertStmt = this.db.prepare(`
        INSERT INTO sessions (id, file, archived, startedAt, projectSlug, cwd, mtimeMs, sizeBytes, json, summary, name, content, addedText)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const replaceDelFts = this.db.prepare("DELETE FROM sessions WHERE rowid = ?");
      const upsertMeta = this.db.prepare(`
        INSERT INTO session_meta (id, ftsRowid, file, archived, startedAt, projectSlug, cwd, mtimeMs, sizeBytes, agent, revision)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          ftsRowid = excluded.ftsRowid,
          file = excluded.file,
          archived = excluded.archived,
          startedAt = excluded.startedAt,
          projectSlug = excluded.projectSlug,
          cwd = excluded.cwd,
          mtimeMs = excluded.mtimeMs,
          sizeBytes = excluded.sizeBytes,
          agent = excluded.agent,
          revision = excluded.revision
      `);

      // Commit before each yield so no transaction spans an await: requests
      // served between chunks never meet an open transaction, and other pi
      // processes sharing this DB only wait for one chunk's write lock.
      this.db.exec("BEGIN");
      let done = 0;
      for (const item of toIngest) {
        if (pause.due()) {
          this.db.exec("COMMIT");
          await pause.yield();
          this.db.exec("BEGIN");
        }
        const session = parseSession(item.file, item.archived);
        if (!session || (session.userMessageCount === 0 && session.agent !== "agy")) { done++; continue; }
        const content = buildLexicalContent(session);
        const summary = buildSummary(session);
        const cur = currentById.get(item.id);
        const isUpdate = !!cur;
        // Direct O(log N) delete by rowid instead of scanning the FTS5 table.
        if (isUpdate) replaceDelFts.run(cur.ftsRowid);
        const info = insertStmt.run(
          session.id,
          session.file,
          session.archived ? 1 : 0,
          session.startedAt,
          session.projectSlug,
          session.cwd,
          item.mtimeMs,
          item.sizeBytes,
          JSON.stringify(stripHeavyFields(session)),
          summary,
          session.name ?? "",
          content.authoredText,
          content.addedText,
        );
        upsertMeta.run(
          session.id,
          Number(info.lastInsertRowid),
          session.file,
          session.archived ? 1 : 0,
          session.startedAt,
          session.projectSlug,
          session.cwd,
          item.mtimeMs,
          item.sizeBytes,
          session.agent ?? "pi",
          session.sourceRevision ?? null,
        );
        if (isUpdate) updated++; else added++;
        done++;
        if (done % 25 === 0) onProgress?.(`Indexed ${done}/${toIngest.length}...`);
      }
      // Only pay the duplicate-scan if an unlocked/legacy writer raced us
      // (detected in O(1) via session_meta vs sessions_docsize counts).
      if (added > 0 && !this.isSessionMetaSynced()) {
        dropDuplicateRows(this.db);
        this.rebuildSessionMeta();
      }
      this.db.exec("COMMIT");
    }

    // Only after a whole pass succeeded: a rolled-back sync re-runs the rebuild.
    if (contentOutdated) this.markContentVersion();

    return { added, updated, removed, moved };
  }

  async rebuild(onProgress?: (msg: string) => void, onError?: (msg: string) => void): Promise<void> {
    const guard = tryAcquireSyncGuard(this.indexDir, { force: true });
    if (!guard.acquired) {
      throw new Error(`Cannot rebuild index while another sync is in progress (${guard.reason})`);
    }
    let completed = false;
    try {
      this.db.exec("BEGIN");
      this.db.exec("DELETE FROM sessions");
      this.db.exec("DELETE FROM session_meta");
      this.markSessionMetaVersion();
      this.db.exec("COMMIT");
      await this.applyChanges(onProgress, onError);
      completed = true;
    } catch (err) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw err;
    } finally {
      guard.release(completed);
    }
  }

  async search(query: string, limit = 10, _signal?: AbortSignal, project?: string, agent?: SessionAgent): Promise<SearchResult[]> {
    const fts = toFtsQuery(query);
    if (!fts) return [];
    const clauses: string[] = ["sessions MATCH ?"];
    const args: any[] = [fts];
    if (project) {
      clauses.push("(lower(projectSlug) LIKE ? OR lower(cwd) LIKE ?)");
      const p = `%${project.toLowerCase()}%`;
      args.push(p, p);
    }
    if (agent) { clauses.push("coalesce(json_extract(json, '$.agent'), 'pi') = ?"); args.push(agent); }
    const sql = `SELECT json, summary, bm25(sessions, 0,0,0,0,0,0,0,0,0,0,1,1,${ADDED_TEXT_WEIGHT}) AS score FROM sessions WHERE ${clauses.join(" AND ")} ORDER BY score LIMIT ?`;
    const rows = this.db.prepare(sql).all(...args, limit) as any[];
    return rows.map((r) => {
      const session = JSON.parse(String(r.json)) as ParsedSession;
      // Normalize BM25 (lower is better) into a 0..1-ish relevance score for display
      const raw = Number(r.score);
      const score = 1 / (1 + Math.abs(raw));
      return { session, summary: String(r.summary ?? ""), score };
    });
  }

  list(filters?: ListFilters): ParsedSession[] {
    if (this.isSessionMetaSynced()) {
      const clauses: string[] = [];
      const args: any[] = [];
      if (filters?.project) {
        clauses.push("(lower(projectSlug) LIKE ? OR lower(cwd) LIKE ?)");
        const p = `%${filters.project.toLowerCase()}%`;
        args.push(p, p);
      }
      if (filters?.agent) {
        clauses.push("agent = ?");
        args.push(filters.agent);
      }
      if (filters?.after) {
        clauses.push("startedAt >= ?");
        args.push(filters.after);
      }
      if (filters?.before) {
        clauses.push("startedAt <= ?");
        args.push(filters.before);
      }
      if (filters?.archived !== undefined) {
        clauses.push("archived = ?");
        args.push(filters.archived ? 1 : 0);
      }
      const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
      const limit = filters?.limit ?? 1000;
      const metaRows = this.db
        .prepare(`SELECT ftsRowid FROM session_meta ${where} ORDER BY startedAt DESC LIMIT ?`)
        .all(...args, limit) as { ftsRowid: number }[];
      if (metaRows.length === 0) return [];
      const getJson = this.db.prepare("SELECT json FROM sessions WHERE rowid = ?");
      const out: ParsedSession[] = [];
      for (const m of metaRows) {
        const r = getJson.get(m.ftsRowid) as any;
        if (r) out.push(JSON.parse(String(r.json)) as ParsedSession);
      }
      return out;
    }

    const clauses: string[] = [];
    const args: any[] = [];
    if (filters?.project) {
      clauses.push("(lower(projectSlug) LIKE ? OR lower(cwd) LIKE ?)");
      const p = `%${filters.project.toLowerCase()}%`;
      args.push(p, p);
    }
    if (filters?.agent) { clauses.push("coalesce(json_extract(json, '$.agent'), 'pi') = ?"); args.push(filters.agent); }
    if (filters?.after) { clauses.push("startedAt >= ?"); args.push(filters.after); }
    if (filters?.before) { clauses.push("startedAt <= ?"); args.push(filters.before); }
    if (filters?.archived !== undefined) {
      clauses.push("archived = ?");
      args.push(filters.archived ? 1 : 0);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = filters?.limit ?? 1000;
    const sql = `SELECT json FROM sessions ${where} ORDER BY startedAt DESC LIMIT ?`;
    const rows = this.db.prepare(sql).all(...args, limit) as any[];
    return rows.map((r) => JSON.parse(String(r.json)) as ParsedSession);
  }

  get(fileOrId: string): { session: ParsedSession; summary: string } | undefined {
    if (this.isSessionMetaSynced()) {
      const meta = this.db
        .prepare("SELECT ftsRowid FROM session_meta WHERE id = ? OR file = ? LIMIT 1")
        .get(fileOrId, fileOrId) as { ftsRowid: number } | undefined;
      if (!meta) return undefined;
      const row = this.db
        .prepare("SELECT json, summary FROM sessions WHERE rowid = ?")
        .get(meta.ftsRowid) as any;
      if (!row) return undefined;
      return {
        session: JSON.parse(String(row.json)) as ParsedSession,
        summary: String(row.summary ?? ""),
      };
    }

    const row = this.db
      .prepare("SELECT json, summary FROM sessions WHERE id = ? OR file = ? LIMIT 1")
      .get(fileOrId, fileOrId) as any;
    if (!row) return undefined;
    return {
      session: JSON.parse(String(row.json)) as ParsedSession,
      summary: String(row.summary ?? ""),
    };
  }

  getAll(): { session: ParsedSession; summary: string }[] {
    const rows = this.db.prepare("SELECT json, summary FROM sessions").all() as any[];
    return rows.map((r) => ({
      session: JSON.parse(String(r.json)) as ParsedSession,
      summary: String(r.summary ?? ""),
    }));
  }

  close(): void {
    this.db.close();
  }
}

// ─── Helpers ─────────────────────────────────────────────────────────

/** Delete all but each id's newest row (by mtime, then rowid). One table scan. */
function dropDuplicateRows(db: DatabaseSync): void {
  db.exec(`
    DELETE FROM sessions WHERE rowid IN (
      SELECT rowid FROM (
        SELECT rowid, row_number() OVER (
          PARTITION BY id ORDER BY CAST(mtimeMs AS REAL) DESC, rowid DESC
        ) AS rank FROM sessions
      ) WHERE rank > 1
    )
  `);
}

/** Keep the original lexical fields strong; bounded state/arguments remain searchable.
 * A frozen 591-session sweep chose 10:1 (16/736 -> 3/736 page-one losses).
 */
export function buildLexicalContent(s: ParsedSession): { authoredText: string; addedText: string } {
  return {
    authoredText: buildContent({ ...s, customText: "", toolArgText: "" }),
    addedText: [s.customText, s.toolArgText].filter(Boolean).join("\n\n"),
  };
}

export function buildContent(s: ParsedSession): string {
  const parts: string[] = [];
  if (s.name) parts.push(s.name);
  parts.push(s.userMessages.join("\n"));
  if (s.customText) parts.push(s.customText);
  if (s.toolArgText) parts.push(s.toolArgText);
  if (s.compactionSummaries?.length) parts.push(s.compactionSummaries.join("\n"));
  if (s.branchSummaries?.length) parts.push(s.branchSummaries.join("\n"));
  if (s.filesModified?.length) parts.push(s.filesModified.join(" "));
  return parts.join("\n\n");
}

/**
 * Turn a user query into a safe FTS5 MATCH expression.
 * Strips FTS syntax characters, quotes each term, and joins with OR.
 *
 * OR rather than AND: BM25 already ranks docs matching more terms higher, so
 * OR preserves recall (partial matches stay in the result set) without
 * sacrificing relevance. In hybrid mode FTS is fused with vector search via
 * RRF — we want FTS to surface candidates, not hard-exclude them.
 */
export function toFtsQuery(q: string): string {
  const terms = q
    .replace(/[\"^*():{}\[\]]/g, " ")
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0)
    .map((t) => `"${t}"`);
  return terms.join(" OR ");
}
