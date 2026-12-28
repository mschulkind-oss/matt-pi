/**
 * The session index behind an async API, so it can live on a worker thread.
 *
 * `createIndexService` runs the index in the calling thread (inside the
 * worker, or explicitly in tests). Production requires the worker bundle.
 * `spawnIndexWorker` returns the same API backed by `dist/index-worker.js`,
 * which keeps discovery, JSONL parsing, JSON index loading and SQLite work off
 * pi's main (UI) thread. See issue #16.
 */
import { Worker } from "node:worker_threads";
import type { SessionAgent } from "./matt-pi/agy-source";
import { createEmbedder } from "./embedder";
import type { EmbedderConfig } from "./embedder";
import { FtsSessionIndex } from "./fts-index";
import type { ParsedSession } from "./parser";
import { readSessionConversation, type ReadOptions } from "./reader";
import { SessionIndex, stripHeavyFields } from "./session-index";
import type { ListFilters, SearchResult } from "./session-index";

/** Structured-clonable index settings (crosses the worker boundary). */
export interface IndexOptions {
  indexDir: string;
  extraSessionDirs: string[];
  extraArchiveDirs: string[];
  sessionDir?: string;
  archiveDir?: string;
  claudeSessionDir?: string | false;
  agySessionDirs?: string[] | false;
  embedder?: EmbedderConfig;
  fusion?: "rrf" | "vector-primary";
}

export interface SyncOptions {
  /** Skip if another process completed a sync within this window (ms). 0 = no cooldown. */
  cooldownMs?: number;
  /** Bypass cross-process lock and cooldown (explicit /session-sync or rebuild). */
  force?: boolean;
  /** Override caller PID for cross-process cooldown tests. */
  processId?: number;
}

export interface SyncResult {
  added: number;
  updated: number;
  removed: number;
  moved: number;
  /** Set when cross-process sync guard skipped a redundant sync. */
  skipped?: "locked" | "cooldown";
}

export interface IndexEntry {
  session: ParsedSession;
  summary: string;
}

export interface SyncCallbacks {
  onProgress?: (msg: string) => void;
  onError?: (msg: string) => void;
}

export interface IndexService {
  /** Open the index and load persisted state. Resolves to the session count. */
  load(): Promise<number>;
  sync(callbacks?: SyncCallbacks, options?: SyncOptions): Promise<SyncResult>;
  rebuild(callbacks?: SyncCallbacks): Promise<void>;
  search(query: string, limit: number, project?: string, agent?: SessionAgent): Promise<SearchResult[]>;
  list(filters?: ListFilters): Promise<ParsedSession[]>;
  get(fileOrId: string): Promise<IndexEntry | undefined>;
  size(): Promise<number>;
  /** Transcript parsing is worker-owned too, not just index maintenance. */
  read(file: string, options?: ReadOptions): Promise<string>;
  close(): Promise<void>;
  /**
   * The error that ended the worker, or null while it can still answer. The
   * service owns the worker, so this is the authority on a dead index: a caller
   * must not infer death from its own lifecycle state, which a callback sets and
   * which is skipped while the worker is being closed.
   */
  dead(): Error | null;
}

type Op = "load" | "sync" | "rebuild" | "search" | "list" | "get" | "size" | "read" | "close";

export interface WorkerRequest {
  id: number;
  op: Op;
  args: unknown[];
}

export type WorkerReply =
  | { id: number; type: "progress"; msg: string }
  | { id: number; type: "notice"; msg: string }
  | { id: number; type: "result"; value: unknown }
  | { id: number; type: "failure"; message: string };

// ─── In-thread service ───────────────────────────────────────────────

export function createIndexService(options: IndexOptions): IndexService {
  let index: SessionIndex | FtsSessionIndex | null = null;
  let inflightSync: Promise<SyncResult> | null = null;
  // Serializes writers: sync and rebuild must not interleave on one index.
  let writerTail: Promise<unknown> = Promise.resolve();

  const open = (): SessionIndex | FtsSessionIndex => {
    if (!index) throw new Error("session index is not loaded");
    return index;
  };
  const exclusive = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = writerTail.then(fn);
    writerTail = run.catch(() => {});
    return run;
  };

  return {
    async load() {
      index ??= options.embedder
        ? new SessionIndex(
            createEmbedder(options.embedder),
            options.indexDir,
            options.extraSessionDirs,
            options.extraArchiveDirs,
            options.sessionDir,
            options.archiveDir,
            options.fusion,
            options.claudeSessionDir,
            options.agySessionDirs,
          )
        : new FtsSessionIndex(
            options.indexDir,
            options.extraSessionDirs,
            options.extraArchiveDirs,
            options.sessionDir,
            options.archiveDir,
            options.claudeSessionDir,
            options.agySessionDirs,
          );
      await index.load();
      return index.size();
    },
    sync(callbacks, syncOptions) {
      if (syncOptions?.force) {
        return exclusive(() => open().sync(callbacks?.onProgress, callbacks?.onError, syncOptions));
      }
      // Concurrent callers (initial sync, periodic timer) share one run.
      inflightSync ??= exclusive(() =>
        open().sync(callbacks?.onProgress, callbacks?.onError, syncOptions),
      ).finally(() => {
        inflightSync = null;
      });
      return inflightSync;
    },
    rebuild(callbacks) {
      return exclusive(() => open().rebuild(callbacks?.onProgress, callbacks?.onError));
    },
    // Results drop the raw message text: the tools never show it, and it is
    // the bulk of what would otherwise be cloned across the thread boundary.
    async search(query, limit, project, agent) {
      const results = await open().search(query, limit, undefined, project, agent);
      return results.map((r) => ({ ...r, session: stripHeavyFields(r.session) }));
    },
    async list(filters) {
      return open().list(filters).map(stripHeavyFields);
    },
    async get(fileOrId) {
      const entry = open().get(fileOrId);
      return entry && { session: stripHeavyFields(entry.session), summary: entry.summary };
    },
    async size() {
      return index?.size() ?? 0;
    },
    async read(file, options) {
      return readSessionConversation(file, options);
    },
    dead: () => null,
    async close() {
      index?.close();
      index = null;
    },
  };
}

// ─── Worker-thread proxy ─────────────────────────────────────────────

/**
 * Run the index on a worker thread. `onCrash` fires once if the worker dies
 * unexpectedly; every pending and later call then rejects with that error.
 */
export function spawnIndexWorker(
  workerFile: string,
  options: IndexOptions,
  onCrash: (err: Error) => void,
): IndexService {
  // stdout/stderr: true keeps worker output (e.g. node:sqlite's
  // ExperimentalWarning on Node 22) from painting over pi's TUI.
  const worker = new Worker(workerFile, { workerData: options, stdout: true, stderr: true });
  // No worker.unref(): reading stdout/stderr and the "message" listener
  // re-reference the worker, so it would do nothing. session_shutdown ends
  // the worker through close().
  worker.stdout.resume();
  let stderrTail = "";
  worker.stderr.on("data", (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString()).slice(-1000);
  });

  let nextId = 1;
  let dead: Error | null = null;
  let closing = false;
  const pending = new Map<
    number,
    { resolve: (v: any) => void; reject: (e: Error) => void; callbacks?: SyncCallbacks }
  >();

  const die = (err: Error) => {
    if (dead) return;
    dead = err;
    for (const p of pending.values()) p.reject(err);
    pending.clear();
    if (!closing) onCrash(err);
  };

  worker.on("message", (reply: WorkerReply) => {
    const p = pending.get(reply.id);
    if (!p) return;
    if (reply.type === "progress") p.callbacks?.onProgress?.(reply.msg);
    else if (reply.type === "notice") p.callbacks?.onError?.(reply.msg);
    else {
      pending.delete(reply.id);
      if (reply.type === "result") p.resolve(reply.value);
      else p.reject(new Error(reply.message));
    }
  });
  worker.on("error", die);
  worker.on("exit", (code) => {
    const detail = stderrTail.trim().split("\n").filter(Boolean).pop();
    die(new Error(`index worker exited with code ${code}${detail ? `: ${detail}` : ""}`));
  });

  const call = <T>(op: Op, args: unknown[] = [], callbacks?: SyncCallbacks): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      if (dead) return reject(dead);
      const id = nextId++;
      pending.set(id, { resolve, reject, callbacks });
      worker.postMessage({ id, op, args } satisfies WorkerRequest);
    });

  return {
    load: () => call("load"),
    sync: (callbacks, syncOptions) => call("sync", syncOptions ? [syncOptions] : [], callbacks),
    rebuild: (callbacks) => call("rebuild", [], callbacks),
    search: (query, limit, project, agent) => call("search", [query, limit, project, agent]),
    list: (filters) => call("list", [filters]),
    get: (fileOrId) => call("get", [fileOrId]),
    size: () => call("size"),
    read: (file, options) => call("read", [file, options]),
    dead: () => dead,
    async close() {
      // No graceful DB close: SQLite rolls back an unfinished chunk on next
      // open, and the JSON index is written with an atomic rename.
      closing = true;
      await worker.terminate();
    },
  };
}

/** Dispatch one worker request against an in-thread service. */
export async function handleWorkerRequest(
  service: IndexService,
  req: WorkerRequest,
  post: (reply: WorkerReply) => void,
): Promise<void> {
  const callbacks: SyncCallbacks = {
    onProgress: (msg) => post({ id: req.id, type: "progress", msg }),
    onError: (msg) => post({ id: req.id, type: "notice", msg }),
  };
  const [a, b, c, d] = req.args as any[];
  try {
    const value = await {
      load: () => service.load(),
      sync: () => service.sync(callbacks, a),
      rebuild: () => service.rebuild(callbacks),
      search: () => service.search(a, b, c, d),
      list: () => service.list(a),
      get: () => service.get(a),
      size: () => service.size(),
      read: () => service.read(a, b),
      close: () => service.close(),
    }[req.op]();
    post({ id: req.id, type: "result", value });
  } catch (err: any) {
    post({ id: req.id, type: "failure", message: err?.message ?? String(err) });
  }
}
