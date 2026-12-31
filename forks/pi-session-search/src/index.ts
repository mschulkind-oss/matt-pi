import { getAgySessionDirs, getPiSessionDir, getPiArchiveDir } from "./matt-pi/agy-source";
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  loadConfig,
  saveConfig,
  getConfigPath,
  getIndexDir,
  DEFAULT_SYNC_INTERVAL_MS,
  DEFAULT_INITIAL_DELAY_MS,
} from "./config";
import type { Config } from "./config";
import { createIndexService, spawnIndexWorker } from "./index-service";
import type { IndexOptions, IndexService, SyncResult } from "./index-service";
import { DEFAULT_SYNC_COOLDOWN_MS } from "./sync-guard";
import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { truncate, pathToSlug, formatRelativeDate, agentLabel } from "./utils";
import { getClaudeSessionDir } from "./matt-pi/session-source";

/**
 * Bundled worker entry. Resolves the same from src/index.ts (pi-total-recall
 * loads the TypeScript source) and dist/index.js, since both sit one level
 * below the package root.
 */
const INDEX_WORKER_FILE = fileURLToPath(new URL("../dist/index-worker.js", import.meta.url));

/**
 * The primer's cached session records, beside the index it was read from.
 *
 * session_start reads this file and nothing else: the index load behind it is
 * never awaited, so a cold or slow index cannot hold the startup path. The
 * load refreshes the cache for the next session.
 */
const PRIMER_CACHE_FILE = "primer.json";

let useIndexWorker = true;
let indexWorkerFile = INDEX_WORKER_FILE;

/** Test-only: run the index in-process, or on another worker script. */
export function _setIndexWorkerEnabled(enabled: boolean, file = INDEX_WORKER_FILE): void {
  useIndexWorker = enabled;
  indexWorkerFile = file;
}

/**
 * Index lifecycle as the tools see it. "warming" means the persisted index is
 * loaded and answering, but the initial sync has not finished yet.
 */
type IndexState = "off" | "loading" | "warming" | "ready" | "failed";

const WARMING_NOTE =
  "Note: session index warming (initial sync still running), so results may be incomplete.";

/** "<cause>. Run /reload to restart indexing." without doubling a trailing period. */
function withReloadHint(cause: string): string {
  return `${cause.replace(/\.$/, "")}. Run /reload to restart indexing.`;
}

/** Build a text tool result; one details type keeps every return path assignable. */
function textResult(text: string, details: Record<string, unknown> = {}) {
  return { content: [{ type: "text" as const, text }], details };
}

/**
 * Resolve the effective sync interval and return the timer action.
 *
 * - `undefined` → silent default (no warning)
 * - `-1` → `{ disabled: true }` (no timer)
 * - `> 0` → `{ disabled: false, intervalMs: <value> }` (timer fires every N ms)
 * - other ≤ 0 → `{ disabled: false, intervalMs: DEFAULT, fallback: true }` (warn + default)
 */
export function resolveSyncAction(rawInterval?: number): {
  disabled: boolean;
  intervalMs?: number;
  fallback?: boolean;
} {
  if (rawInterval === undefined)
    return { disabled: false, intervalMs: DEFAULT_SYNC_INTERVAL_MS };
  if (rawInterval === -1) return { disabled: true };
  if (rawInterval <= 0) {
    return { disabled: false, intervalMs: DEFAULT_SYNC_INTERVAL_MS, fallback: true };
  }
  return { disabled: false, intervalMs: rawInterval };
}

/**
 * Resolve the initial startup sync delay and return the action.
 *
 * - `undefined` → silent default immediate (no warning)
 * - `-1` → `{ skip: true }` (no initial sync)
 * - `>= 0` → `{ skip: false, delayMs: <value> }` (sync after N ms, 0 = immediate)
 * - other < 0 → `{ skip: false, delayMs: DEFAULT, fallback: true }` (warn + default)
 */
export function resolveInitialSyncAction(rawDelay?: number): {
  skip: boolean;
  delayMs?: number;
  fallback?: boolean;
} {
  if (rawDelay === undefined)
    return { skip: false, delayMs: DEFAULT_INITIAL_DELAY_MS };
  if (rawDelay === -1) return { skip: true };
  if (rawDelay < 0) {
    return { skip: false, delayMs: DEFAULT_INITIAL_DELAY_MS, fallback: true };
  }
  return { skip: false, delayMs: rawDelay };
}

const TILLR_WORKER_ENV_RE = /^TILLR_(?:ITEM|LANE|RUN|WORKER|WORKTREE|TASK|JOB)(?:_|$)/i;
const TILLR_ITEMS_PATH_RE = /(?:^|[\\/])[^\\/]*tillr[-_.]items[^\\/]*(?:[\\/]|$)/i;

/**
 * Detect whether this pi process is a child subagent or non-interactive
 * programmatic invocation.
 *
 * Signals checked (any one triggers):
 * - `PI_SUBAGENT_DEPTH > 0` — official pi-subagents child marker
 * - `PI_SUBAGENT_CHILD === "1"` — pi-subagents spawned child marker
 * - `!process.stdin.isTTY` — non-interactive terminal (CI/CD, pipes, SDK embedders)
 */
export function isChildProcess(): boolean {
  const depth = Number(process.env.PI_SUBAGENT_DEPTH);
  if (depth > 0) return true;
  if (process.env.PI_SUBAGENT_CHILD === "1") return true;
  if (!process.stdin.isTTY) return true;
  return false;
}

/**
 * Detect whether this session is an ephemeral, non-interactive, subagent, or
 * `tillr` worker invocation that must NOT burn CPU on automatic background
 * FTS indexing at `session_start` (MATT-PI-23).
 *
 * Interactive stock Pi TUI (`mode === "tui"`, `hasUI: true`) and interactive
 * `pi-native-tui` (`mode === "rpc"` with `PI_NATIVE_TUI_*` env) return `false`.
 * Ephemeral workers still support on-demand `session_search` / `session_list` /
 * `session_read` tool calls via lazy index loading.
 */
export function isEphemeralWorkerSession(
  ctx?: { hasUI?: boolean; mode?: string; cwd?: string },
  env: NodeJS.ProcessEnv = process.env,
  argv: string[] = process.argv,
): boolean {
  // 1. Subagent children and async subagent runners
  if (Number(env.PI_SUBAGENT_DEPTH) > 0) return true;
  if (env.PI_SUBAGENT_CHILD === "1") return true;
  if (env.PI_SUBAGENT_PARENT_SESSION) return true;
  if (env.PI_SUBAGENT_RUNNER_PID) return true;
  if (env.PI_ASYNC_NATIVE_RUNNER === "1") return true;

  // 2. Ephemeral tillr worker lanes (excluding persistent jail config like TILLR_VANTAGE_BASE_URL)
  for (const [key, val] of Object.entries(env)) {
    if (val && TILLR_WORKER_ENV_RE.test(key)) return true;
  }
  if (ctx?.cwd && TILLR_ITEMS_PATH_RE.test(ctx.cwd)) return true;

  // 3. Non-interactive Pi modes
  if (ctx?.hasUI === false) return true;
  if (ctx?.mode === "print" || ctx?.mode === "json") return true;

  // 4. Explicit headless CLI flags (-p / --print / --mode json / --mode print)
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-p" || arg === "--print" || arg === "--mode=json" || arg === "--mode=print") {
      return true;
    }
    if (arg === "--mode" && (argv[i + 1] === "json" || argv[i + 1] === "print")) {
      return true;
    }
  }

  // 5. Headless --mode rpc without an interactive UI host (pi-native-tui sets PI_NATIVE_TUI_*)
  if (ctx?.mode === "rpc") {
    const isInteractiveRpcHost = Boolean(
      env.PI_NATIVE_TUI_COMMIT ||
        env.PI_NATIVE_TUI_COMMIT_TIME ||
        env.PI_NATIVE_TUI_DIRTY ||
        env.PI_SUBAGENTS_COMPONENT_UI === "1" ||
        env.PI_SESSION_SEARCH_INTERACTIVE === "1",
    );
    if (!isInteractiveRpcHost) return true;
  }

  return false;
}

export default function (pi: ExtensionAPI) {
  let sessionIndex: IndexService | null = null;
  let indexState: IndexState = "off";
  let indexError = "";
  let currentConfig: Config | null = null;
  let syncTimer: ReturnType<typeof setInterval> | null = null;
  let sessionCwd: string | undefined;
  let deferredStartup = false;
  let deferredCtx: any = null;
  let lazyLoadPromise: Promise<void> | null = null;

  // Track one-shot timers so session_shutdown can clear them. Without this,
  // deferred callbacks fire after teardown, touch ctx.ui, and hit
  // assertActive() — crashing `pi -p --no-session` on exit. (issue #8)
  const pendingTimers = new Set<ReturnType<typeof setTimeout>>();
  let shuttingDown = false;
  let sessionGeneration = 0;

  function clearTimers(): void {
    if (syncTimer) {
      clearInterval(syncTimer);
      syncTimer = null;
    }
    for (const handle of pendingTimers) {
      clearTimeout(handle);
    }
    pendingTimers.clear();
  }

  /**
   * setTimeout wrapper that registers the handle for shutdown cancellation
   * and guards the callback against a stale ctx.
   */
  function scheduleTimer(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
    const handle = setTimeout(() => {
      pendingTimers.delete(handle);
      if (shuttingDown) return;
      try {
        fn();
      } catch {
        // ctx may have gone stale between the shuttingDown check and fn() —
        // swallow so we don't crash the process on exit.
      }
    }, ms);
    pendingTimers.add(handle);
    return handle;
  }

  // Resolved from config at session_start; -1 means auto-sync disabled.
  let effectiveSyncIntervalMs = DEFAULT_SYNC_INTERVAL_MS;

  /** The unavailable text for an index that cannot answer — the one spelling. */
  function unavailableText(reason: string): string {
    return `Session index unavailable: ${reason}`;
  }

  /**
   * The text a tool returns when the index cannot answer at all, or null while
   * it can (which includes still loading).
   *
   * A dead worker is the index service's fact, not this extension's: the service
   * records the error in die() and skips its crash callback while it is closing
   * the worker, so asking the service answers "unavailable" even when the
   * indexState mirror never reached "failed" — and it answers for a call the
   * worker died under, which the pre-flight check cannot see. An init failure
   * (FTS5 missing) leaves no dead worker behind and keeps its own message, so
   * the state is still consulted for that case.
   */
  function failureText(): string | null {
    const dead = sessionIndex?.dead();
    if (dead) return unavailableText(withReloadHint(dead.message));
    if (indexState === "failed") return unavailableText(indexError);
    return null;
  }

  /**
   * The index when it can answer (possibly while warming), or the text a tool
   * should return instead.
   */
  function usableIndex(): IndexService | string {
    const unavailable = failureText();
    if (unavailable) return unavailable;
    if (!sessionIndex || indexState === "off" || indexState === "loading") {
      return "Session index warming (loading the saved index). Try again in a moment.";
    }
    return sessionIndex;
  }

  /**
   * Like `usableIndex()`, but lazily opens and loads the persisted index when
   * startup indexing was skipped for an ephemeral/subagent/non-interactive
   * session and a tool or command explicitly invokes session search.
   */
  async function ensureUsableIndex(): Promise<IndexService | string> {
    if (deferredStartup && !sessionIndex && indexState === "off" && !shuttingDown) {
      lazyLoadPromise ??= startIndex(
        currentConfig,
        deferredCtx ?? { ui: { notify: () => {}, setStatus: () => {} } },
        { disabled: true },
        { skip: true },
        { skipPrimerRefresh: true, quiet: true },
      ).finally(() => {
        lazyLoadPromise = null;
      });
      await lazyLoadPromise;
    }
    return usableIndex();
  }

  // ------------------------------------------------------------------
  // Lifecycle
  // ------------------------------------------------------------------

  // ------------------------------------------------------------------
  // Session primer — inject recent session context ONCE at session_start.
  //
  // Historical note: earlier versions injected this on every before_agent_start
  // hook. That was buggy in two ways:
  //   (1) The custom message landed AFTER the user's message in history, so the
  //       model responded to the primer instead of the user's actual question.
  //   (2) The relative dates ("8m ago") drifted turn-to-turn, breaking provider
  //       prefix caches.
  // Matching pi-knowledge-search's pattern, we now inject once at session_start
  // via pi.sendMessage, before any user message. Dedup via session history so
  // /resume and re-opens don't double-inject.
  // ------------------------------------------------------------------

  /** The fields the primer shows; formatting happens when it is read, not when cached. */
  interface PrimerRecord {
    startedAt: string;
    name?: string;
    firstUserMessage: string;
    cwd: string;
    userMessageCount: number;
    assistantMessageCount: number;
    models: string[];
    agent?: "pi" | "claude" | "agy";
    projectSlug: string;
  }

  interface PrimerCache {
    /** The project these records were listed for; a mismatch is a different project. */
    projectSlug: string;
    sessions: PrimerRecord[];
  }

  /** One primer line per session, with the relative date resolved now. */
  function buildPrimerText(sessions: PrimerRecord[]): string {
    const lines = sessions.map((s) => {
      const name = s.name || truncate(s.firstUserMessage, 80);
      const date = s.startedAt.split("T")[0];
      const rel = formatRelativeDate(s.startedAt);
      const displayCwd = s.cwd.replace(process.env.HOME || "", "~").slice(0, 60);
      const msgs = `${s.userMessageCount} user, ${s.assistantMessageCount} assistant`;
      const mode = s.models[0] ? ` Mode: ${s.models[0].split("/").pop()}` : "";
      return `- **${rel}**: **${name}** (${date}) Agent: ${agentLabel(s.agent)} | Project: ${s.projectSlug} | CWD: ${displayCwd} Messages: ${msgs}${mode}`;
    });
    const primer = `## Recent Sessions (this project)\n${lines.join("\n")}\n`;
    return primer.length > 1500 ? primer.slice(0, 1500) + "\n" : primer;
  }

  function primerAlreadyInjected(ctx: {
    sessionManager: { getEntries: () => SessionEntry[] };
  }): boolean {
    return ctx.sessionManager
      .getEntries()
      .some(
        (e: SessionEntry) =>
          e.type === "custom_message" &&
          e.customType === "pi-session-search-primer",
      );
  }

  function sendPrimer(sessions: PrimerRecord[]): void {
    // triggerTurn: false — if the primer is late and a turn is already
    // streaming, pi appends it after that turn instead of steering it.
    pi.sendMessage(
      {
        customType: "pi-session-search-primer",
        content: buildPrimerText(sessions),
        display: false,
        details: { sessionCount: sessions.length },
      },
      { triggerTurn: false },
    );
  }

  /**
   * Inject the cached primer. One small file read, no index: the index is still
   * loading at this point, and session_start must not wait for it.
   *
   * A missing cache means this project has not finished one session since the
   * cache was introduced; the load below writes it, so the next session gets a
   * primer. Nothing is invented from a half-loaded index here.
   */
  async function injectCachedPrimer(ctx: {
    sessionManager: { getEntries: () => SessionEntry[] };
  }): Promise<void> {
    if (currentConfig?.primer?.enabled === false) return;
    try {
      if (primerAlreadyInjected(ctx)) return;
      const cwd = sessionCwd || "";
      const projectSlug = cwd ? pathToSlug(cwd) : "";
      const cache = await readPrimerCache(getIndexDir(sessionCwd), projectSlug);
      if (!cache || shuttingDown) return;
      sendPrimer(cache.sessions);
    } catch {
      // Primer is nice-to-have; never break startup over it.
    }
  }

  async function readPrimerCache(
    indexDir: string,
    projectSlug: string,
  ): Promise<PrimerCache | null> {
    const raw = await readFile(join(indexDir, PRIMER_CACHE_FILE), "utf8");
    const parsed = JSON.parse(raw) as PrimerCache;
    if (!parsed || !Array.isArray(parsed.sessions) || parsed.sessions.length === 0) {
      return null;
    }
    if (parsed.projectSlug !== projectSlug) return null;
    return parsed;
  }

  /** Write the records the next session's primer shows; the index owns the directory. */
  async function writePrimerCache(
    indexDir: string,
    projectSlug: string,
    sessions: PrimerRecord[],
  ): Promise<void> {
    const cache: PrimerCache = { projectSlug, sessions };
    const target = join(indexDir, PRIMER_CACHE_FILE);
    const scratch = `${target}.${process.pid}.tmp`;
    await mkdir(indexDir, { recursive: true });
    await writeFile(scratch, `${JSON.stringify(cache)}\n`, "utf8");
    await rename(scratch, target);
  }

  /**
   * Refresh the primer cache from the loaded index. Runs after the load, never
   * on the startup path: the primer a session shows is the one the previous
   * session cached.
   */
  async function refreshPrimerCache(index: IndexService): Promise<void> {
    try {
      const cwd = sessionCwd || "";
      const projectSlug = cwd ? pathToSlug(cwd) : "";
      if (!projectSlug) return;
      // A project with nothing indexed yet shows the most recent sessions
      // anywhere, which is what this primer did before it was cached.
      let sessions = await index.list({ project: projectSlug, limit: 5 });
      if (sessions.length === 0) sessions = await index.list({ limit: 5 });
      if (sessions.length === 0 || shuttingDown) return;
      await writePrimerCache(
        getIndexDir(sessionCwd),
        projectSlug,
        sessions.map((s) => ({
          startedAt: s.startedAt,
          name: s.name,
          firstUserMessage: s.firstUserMessage,
          cwd: s.cwd,
          userMessageCount: s.userMessageCount,
          assistantMessageCount: s.assistantMessageCount,
          models: s.models,
          agent: s.agent,
          projectSlug: s.projectSlug,
        })),
      );
    } catch {
      // A stale cache is a cosmetic loss; the next load tries again.
    }
  }

  pi.on("session_start", async (_event, ctx) => {
    shuttingDown = false;
    sessionGeneration++;
    clearTimers();
    sessionCwd = ctx.cwd;
    deferredStartup = false;
    deferredCtx = null;
    lazyLoadPromise = null;
    try {
      currentConfig = loadConfig(sessionCwd);
    } catch (err: any) {
      ctx.ui.notify(`session-search: ${err.message}`, "warning");
    }

    // Apply configurable sync interval (from nested sync.interval)
    let syncAction = resolveSyncAction(currentConfig?.sync?.interval);
    effectiveSyncIntervalMs = syncAction.intervalMs ?? DEFAULT_SYNC_INTERVAL_MS;

    // Apply configurable initial sync delay (from nested sync.initialDelay)
    let initialAction = resolveInitialSyncAction(currentConfig?.sync?.initialDelay);

    // The primer comes from its cache, so it still precedes the first prompt
    // while the index is loading behind it. Both are off the startup path: the
    // load is started, never awaited, and the tools answer "warming" until it
    // lands (issue #16).
    await injectCachedPrimer(ctx);

    // Ephemeral / non-interactive / subagent / tillr workers must not spawn a
    // WorkerThread or run background SQLite scans at startup (MATT-PI-23).
    // Tools still lazily open the saved index on demand if explicitly invoked.
    if (isEphemeralWorkerSession(ctx as any)) {
      deferredStartup = true;
      deferredCtx = ctx;
      return;
    }

    // Legacy explicit opt-in for child processes (e.g. piped stdin with UI)
    if (currentConfig?.sync?.disableForChild && isChildProcess()) {
      syncAction = { disabled: true };
      initialAction = { skip: true };
      ctx.ui.notify("session-search: sync auto-disabled (child process detected)", "info");
    }

    const gen = sessionGeneration;
    // The load starts on the next turn, not in this handler's own: opening the index
    // spawns the worker synchronously, and that spawn was the rest of this handler's
    // cost. The primer above is already sent, so nothing downstream waits for it.
    scheduleTimer(() => void startIndex(currentConfig, ctx, syncAction, initialAction, { generation: gen }), 0);
  });

  function notifySyncError(ctx: any): (msg: string) => void {
    return (msg: string) => ctx.ui.notify(`session-search: ${msg}`, "warning");
  }

  function formatChanges(r: SyncResult, movedLabel = " moved"): string {
    const parts: string[] = [];
    if (r.added) parts.push(`+${r.added}`);
    if (r.updated) parts.push(`~${r.updated}`);
    if (r.removed) parts.push(`-${r.removed}`);
    if (r.moved) parts.push(`↗${r.moved}${movedLabel}`);
    return parts.join(" ");
  }

  function openIndex(options: IndexOptions, ctx: any): IndexService {
    if (!useIndexWorker) return createIndexService(options); // test-only
    if (!existsSync(indexWorkerFile)) {
      throw new Error(`Session index worker bundle is missing: ${indexWorkerFile}. Reinstall or rebuild pi-session-search; indexing will not run on the UI thread.`);
    }
    return spawnIndexWorker(indexWorkerFile, options, (err) => {
      indexState = "failed";
      // A new worker can recover from a crash; init failures keep their own advice.
      indexError = withReloadHint(err.message);
      if (syncTimer) clearInterval(syncTimer);
      syncTimer = null;
      if (!shuttingDown) ctx.ui.notify(`session-search: ${indexError}`, "error");
    });
  }

  /**
   * Drop the running index service, if any. A second session_start in one
   * process (session switch, /reload) would otherwise leave the previous
   * worker alive: its service is replaced below, and only shutdown closed it.
   */
  async function closeIndex(): Promise<void> {
    const previous = sessionIndex;
    sessionIndex = null;
    await previous?.close().catch(() => {});
  }

  /**
   * Open and load the index, cache the primer, then schedule syncs.
   * Resolves once the primer cache is written; syncs continue in the background.
   */
  async function startIndex(
    config: Config | null,
    ctx: any,
    syncAction?: ReturnType<typeof resolveSyncAction>,
    initialAction?: ReturnType<typeof resolveInitialSyncAction>,
    opts?: { skipPrimerRefresh?: boolean; quiet?: boolean; generation?: number },
  ): Promise<void> {
    const gen = opts?.generation ?? sessionGeneration;
    const isStale = () => shuttingDown || gen !== sessionGeneration;
    try {
      await closeIndex();
      if (isStale()) return;
      indexState = "loading";
      const index = openIndex(
        {
          indexDir: getIndexDir(sessionCwd),
          extraSessionDirs: config?.extraSessionDirs ?? [],
          extraArchiveDirs: config?.extraArchiveDirs ?? [],
          sessionDir: config?.sessionDir,
          archiveDir: config?.archiveDir,
          claudeSessionDir: config?.claudeSessionDir,
          agySessionDirs: config?.agySessionDirs ?? getAgySessionDirs(),
          embedder: config?.embedder,
          fusion: config?.fusion,
        },
        ctx,
      );
      sessionIndex = index;

      // In-process fallback: yield first so the synchronous load runs after
      // session_start's own turn rather than inside it.
      await new Promise<void>((r) => setImmediate(r));
      if (isStale()) return;

      // Load persisted index (searches work immediately; runs v2→v3 migration)
      await index.load();
      if (isStale()) return;
      indexState = "warming";

      // Cache the primer the NEXT session shows. The current session already
      // read its primer from the cache before this load started; waiting for
      // the index here was the session_start cost this replaces.
      // Skip when explicitly disabled via config (`primer.enabled = false`) or
      // when lazily opening for an on-demand tool call in an ephemeral worker.
      if (!opts?.skipPrimerRefresh) {
        if (config?.primer?.enabled === false) {
          ctx.ui.notify("session-search: primer disabled via config", "info");
        } else {
          await refreshPrimerCache(index);
        }
      }
      if (isStale()) return;

      scheduleSyncs(index, ctx, syncAction, initialAction, opts?.quiet, gen);
    } catch (err: any) {
      // Failed init (e.g. FTS5 unavailable on an old Node 22) — drop the broken
      // handle so tool calls report the cause instead of a half-initialized
      // index ("no such table: sessions" or similar).
      if (indexState !== "failed") {
        indexState = "failed";
        indexError = err.message;
        if (!shuttingDown) ctx.ui.notify(`session-search init failed: ${err.message}`, "error");
      }
      void sessionIndex?.close().catch(() => {});
      sessionIndex = null;
    }
  }

  function scheduleSyncs(
    index: IndexService,
    ctx: any,
    syncAction?: ReturnType<typeof resolveSyncAction>,
    initialAction?: ReturnType<typeof resolveInitialSyncAction>,
    quiet = false,
    gen = sessionGeneration,
  ): void {
    const isStale = () => shuttingDown || gen !== sessionGeneration;
    // Resolve initial sync action (skip/delay/immediate)
    const initAction = initialAction ?? resolveInitialSyncAction(DEFAULT_INITIAL_DELAY_MS);
    if (initAction.skip) {
      indexState = "ready";
      if (!quiet) {
        ctx.ui.notify(
          "session-search: initial sync skipped (set sync.initialDelay >= 0 to enable)",
          "info",
        );
      }
    } else if (initAction.fallback) {
      ctx.ui.notify(
        "session-search: invalid sync.initialDelay, falling back to immediate",
        "warning",
      );
    }

    // The initial sync runs on the index worker; the tools answer from the
    // saved index (with a warming note) until it finishes.
    if (!initAction.skip) {
      const SYNC_TIMEOUT_MS = 600_000;
      const delayMs = initAction.delayMs ?? DEFAULT_INITIAL_DELAY_MS;
      const runSync = () =>
        Promise.race([
          index.sync(
            {
              onProgress: (msg) => ctx.ui.setStatus("session-search", msg),
              onError: notifySyncError(ctx),
            },
            { cooldownMs: DEFAULT_SYNC_COOLDOWN_MS },
          ),
          new Promise<null>((resolve) =>
            scheduleTimer(() => resolve(null), SYNC_TIMEOUT_MS),
          ),
        ]);

      const initialSync = async () => {
        if (isStale()) return;
        try {
          const syncResult = await runSync();
          if (isStale()) return;
          if (syncResult === null) {
            ctx.ui.notify("session-search: sync timed out (index may be stale)", "warning");
            ctx.ui.setStatus("session-search", "");
          } else if (!syncResult.skipped) {
            // A first run has nothing to list until the sync lands; the primer
            // it caches is the one the next session shows.
            await refreshPrimerCache(index);
            if (isStale()) return;
            const changes = formatChanges(syncResult);
            if (changes) {
              ctx.ui.setStatus(
                "session-search",
                `Sessions: ${changes} (${await index.size()} total)`,
              );
              scheduleTimer(() => ctx.ui.setStatus("session-search", ""), 5000);
            }
          }
        } catch (err: any) {
          if (shuttingDown) return;
          // A worker crash was already reported by openIndex's onCrash.
          if (indexState !== "failed") {
            ctx.ui.notify(`session-search: initial sync failed: ${err.message}`, "warning");
          }
          ctx.ui.setStatus("session-search", "");
        } finally {
          if (indexState === "warming") indexState = "ready";
        }
      };

      // Defer maintenance until after session_start; the worker owns all
      // production indexing. The shutdown guard also covers this immediate.
      if (delayMs > 0) scheduleTimer(() => void initialSync(), delayMs);
      else setImmediate(() => void initialSync());
    }

    // Periodic background sync to pick up new/changed sessions
    const action = syncAction ?? resolveSyncAction(effectiveSyncIntervalMs);
    if (action.disabled) {
      if (!quiet) {
        ctx.ui.notify("session-search: auto-sync disabled (set sync.interval > 0 to re-enable)", "info");
      }
    } else if (action.fallback) {
      ctx.ui.notify(
        `session-search: invalid sync.interval, falling back to ${DEFAULT_SYNC_INTERVAL_MS / 1000}s`,
        "warning",
      );
      effectiveSyncIntervalMs = DEFAULT_SYNC_INTERVAL_MS;
    }

    if (!action.disabled && effectiveSyncIntervalMs > 0) {
      if (syncTimer) {
        clearInterval(syncTimer);
        syncTimer = null;
      }
      syncTimer = setInterval(async () => {
        if (isStale() || indexState === "failed") return;
        try {
          const result = await index.sync(undefined, { cooldownMs: DEFAULT_SYNC_COOLDOWN_MS });
          if (isStale() || result.skipped) return;
          await refreshPrimerCache(index);
          if (isStale()) return;
          const changes = formatChanges(result);
          if (changes) {
            ctx.ui.setStatus(
              "session-search",
              `Sessions synced: ${changes} (${await index.size()} total)`,
            );
            scheduleTimer(() => ctx.ui.setStatus("session-search", ""), 5000);
          }
        } catch {
          // Silent — don't spam on background sync failures
        }
      }, effectiveSyncIntervalMs);
      syncTimer.unref?.();
    }
  }

  pi.on("session_shutdown", async () => {
    shuttingDown = true;
    sessionGeneration++;
    deferredStartup = false;
    deferredCtx = null;
    lazyLoadPromise = null;
    clearTimers();
    await closeIndex();
  });

  // ------------------------------------------------------------------
  // Setup command
  // ------------------------------------------------------------------

  pi.registerCommand("session-embeddings-setup", {
    description:
      "Enable semantic embeddings for hybrid search (FTS5 is always on)",
    handler: async (_args, ctx) => {
      const providerChoice = await ctx.ui.select("Embedding provider:", [
        "openai — OpenAI API (text-embedding-3-small)",
        "mistral — Mistral API (mistral-embed)",
        "bedrock — AWS Bedrock (Titan Embeddings v2)",
        "ollama — Local Ollama (nomic-embed-text)",
        "openai-compatible — Any OpenAI-compatible API",
      ]);

      if (!providerChoice) {
        ctx.ui.notify("Setup cancelled.", "info");
        return;
      }

      const providerType = providerChoice.split(" ")[0] as
        | "openai"
        | "mistral"
        | "bedrock"
        | "ollama"
        | "openai-compatible";

      let embedder: any;

      switch (providerType) {
        case "openai": {
          const apiKey = await ctx.ui.input(
            "OpenAI API key (or env var name):",
            process.env.OPENAI_API_KEY ? "(using OPENAI_API_KEY from env)" : ""
          );
          const model = await ctx.ui.input(
            "Model:",
            "text-embedding-3-small"
          );
          embedder = {
            type: "openai" as const,
            apiKey: apiKey?.startsWith("(") ? undefined : apiKey || undefined,
            model: model || "text-embedding-3-small",
            dimensions: 512,
          };
          break;
        }
        case "mistral": {
          const apiKey = await ctx.ui.input(
            "Mistral API key:",
            process.env.MISTRAL_API_KEY ? "(using MISTRAL_API_KEY from env)" : ""
          );
          const model = await ctx.ui.input(
            "Model:",
            "mistral-embed"
          );
          embedder = {
            type: "mistral" as const,
            apiKey: apiKey?.startsWith("(") ? undefined : apiKey || undefined,
            model: model || "mistral-embed",
            dimensions: 1024,
          };
          break;
        }
        case "bedrock": {
          const profile = await ctx.ui.input("AWS profile:", "default");
          const region = await ctx.ui.input("AWS region:", "us-east-1");
          const model = await ctx.ui.input(
            "Model:",
            "amazon.titan-embed-text-v2:0"
          );
          embedder = {
            type: "bedrock" as const,
            profile: profile || "default",
            region: region || "us-east-1",
            model: model || "amazon.titan-embed-text-v2:0",
            dimensions: 512,
          };
          break;
        }
        case "ollama": {
          const url = await ctx.ui.input(
            "Ollama URL:",
            "http://localhost:11434"
          );
          const model = await ctx.ui.input("Model:", "nomic-embed-text");
          embedder = {
            type: "ollama" as const,
            url: url || "http://localhost:11434",
            model: model || "nomic-embed-text",
          };
          break;
        }
        case "openai-compatible": {
          const baseUrl = await ctx.ui.input(
            "Base URL (e.g. https://api.together.xyz):",
            ""
          );
          if (!baseUrl) {
            ctx.ui.notify("Base URL is required for openai-compatible.", "warning");
            return;
          }
          const apiKey = await ctx.ui.input("API key:", "");
          const model = await ctx.ui.input("Model:", "");
          const dims = await ctx.ui.input("Dimensions (e.g. 512, 1024):", "512");
          const sendDims = await ctx.ui.input(
            "Send dimensions parameter? (true only for models that support it):",
            "false"
          );
          embedder = {
            type: "openai-compatible" as const,
            baseUrl: baseUrl.replace(/\/$/, ""),
            apiKey: apiKey || undefined,
            model: model || undefined,
            dimensions: parseInt(dims || "512", 10),
            sendDimensions: sendDims?.toLowerCase() === "true",
          };
          break;
        }
      }

      const extraDirs = await ctx.ui.input(
        "Extra session directories (comma-separated, optional):",
        ""
      );
      const extraArchive = await ctx.ui.input(
        "Extra archive directories (comma-separated, optional):",
        ""
      );

      saveConfig({
        embedder,
        claudeSessionDir: currentConfig?.claudeSessionDir,
        agySessionDirs: currentConfig?.agySessionDirs,
        extraSessionDirs: extraDirs
          ? extraDirs.split(",").map((d: string) => d.trim()).filter(Boolean)
          : undefined,
        extraArchiveDirs: extraArchive
          ? extraArchive.split(",").map((d: string) => d.trim()).filter(Boolean)
          : undefined,
      }, sessionCwd);

      ctx.ui.notify(
        `Config saved to ${getConfigPath(sessionCwd)}. Run /reload to activate.`,
        "info"
      );
    },
  });

  // ------------------------------------------------------------------
  // Sync command
  // ------------------------------------------------------------------

  pi.registerCommand("session-sync", {
    description: "Force an immediate incremental re-sync of session index",
    handler: async (_args, ctx) => {
      const index = await ensureUsableIndex();
      if (typeof index === "string") {
        ctx.ui.notify(index, "warning");
        return;
      }
      try {
        const r = await index.sync(
          {
            onProgress: (msg) => ctx.ui.setStatus("session-search", msg),
            onError: notifySyncError(ctx),
          },
          { force: true },
        );
        ctx.ui.notify(
          `Synced: ${formatChanges(r, "") || "no changes"} (${await index.size()} total)`,
          "info",
        );
        ctx.ui.setStatus("session-search", "");
      } catch (err: any) {
        ctx.ui.notify(`Sync failed: ${err.message}`, "error");
      }
    },
  });

  // ------------------------------------------------------------------
  // Reindex command
  // ------------------------------------------------------------------

  pi.registerCommand("session-reindex", {
    description: "Force full re-index of all session files",
    handler: async (_args, ctx) => {
      const index = await ensureUsableIndex();
      if (typeof index === "string") {
        ctx.ui.notify(index, "warning");
        return;
      }
      ctx.ui.notify("Re-indexing sessions...", "info");
      try {
        await index.rebuild({
          onProgress: (msg) => ctx.ui.setStatus("session-search", msg),
          onError: notifySyncError(ctx),
        });
        ctx.ui.notify(
          `Re-indexed: ${await index.size()} sessions`,
          "info"
        );
        ctx.ui.setStatus("session-search", "");
      } catch (err: any) {
        ctx.ui.notify(`Re-index failed: ${err.message}`, "error");
      }
    },
  });

  // ------------------------------------------------------------------
  // Tool: session_search
  // ------------------------------------------------------------------

  pi.registerTool({
    name: "session_search",
    label: "Session Search",
    description:
      "Search past Pi, Claude Code, and AGY sessions. Local keyword search works by default; semantic embeddings are optional. Returns relevant session summaries for finding previous work, decisions, debugging sessions, or code changes.",
    promptSnippet:
      "Search past Pi, Claude Code, and AGY sessions by topic with optional source and project filters.",
    promptGuidelines: [
      "Use session_search to find past coding sessions relevant to the current task (e.g. 'when did we refactor the auth module', 'previous work on Lambda timeouts').",
      "Pass the optional `project` parameter to limit search to a single project — use a substring of the project path or slug (e.g. 'pi-session-search').",
      "Use session_list for browsing by date/project. Use session_read to dive into a specific session.",
      "For the latest AGY conversation, call session_list with agent=agy and limit=1, then session_read on its returned ID; do not substitute repository docs for unseen history.",
    ],
    parameters: Type.Object({
      query: Type.String({ description: "Natural language search query" }),
      agent: Type.Optional(Type.Union([Type.Literal("pi"), Type.Literal("claude"), Type.Literal("agy")], { description: "Filter by originating harness." })),
      project: Type.Optional(
        Type.String({
          description:
            "Filter by project name or path substring (matches projectSlug or cwd, same semantics as session_list)",
        })
      ),
      limit: Type.Optional(
        Type.Number({
          description: "Max results to return (default 10, max 25)",
        })
      ),
    }),
    async execute(_toolCallId, params) {
      const index = await ensureUsableIndex();
      if (typeof index === "string") return textResult(index);
      const warming = indexState === "warming";
      const note = warming ? `${WARMING_NOTE}\n\n` : "";

      const limit = Math.min(params.limit ?? 10, 25);

      try {
        let indexSize = await index.size();
        if (indexSize === 0 && deferredStartup) {
          await index.sync(undefined, { cooldownMs: DEFAULT_SYNC_COOLDOWN_MS });
          indexSize = await index.size();
        }
        if (indexSize === 0) {
          return textResult(
            warming
              ? "Session index warming: no sessions indexed yet. Try again in a moment."
              : "Session index is empty.",
          );
        }

        const results = await index.search(params.query, limit, params.project, params.agent);

        if (results.length === 0) {
          const scope = params.project ? ` in project "${params.project}"` : "";
          return textResult(`${note}No relevant sessions found for: "${params.query}"${scope}`);
        }

        const home = process.env.HOME || "";
        const output = results
          .map((r, i) => {
            const score = (r.score * 100).toFixed(1);
            const displayFile = r.session.file.replace(home, "~");
            return [
              `### ${i + 1}. ${r.session.name || truncate(r.session.firstUserMessage, 80)} (${score}% match)`,
              `File: ${displayFile}`,
              `ID: ${r.session.id}`,
              `Date: ${r.session.startedAt.split("T")[0]} | Agent: ${agentLabel(r.session.agent)} | CWD: ${r.session.cwd}`,
              r.summary,
            ].join("\n");
          })
          .join("\n\n---\n\n");

        const scopeNote = params.project ? ` scoped to "${params.project}"` : "";
        const header = `${note}Found ${results.length} sessions for "${params.query}"${scopeNote} (${indexSize} sessions indexed):\n\n`;

        return textResult(header + output, {
          resultCount: results.length,
          indexSize,
          project: params.project,
          warming,
        });
      } catch (err: any) {
        const unavailable = failureText();
        if (unavailable) return textResult(unavailable);
        throw new Error(`session-search failed: ${err.message}`);
      }
    },
  });

  // ------------------------------------------------------------------
  // Tool: session_list
  // ------------------------------------------------------------------

  pi.registerTool({
    name: "session_list",
    label: "Session List",
    description:
      "List past Pi, Claude Code, and AGY sessions by agent, project, date range, or archive status. For the latest AGY conversation use agent=agy and limit=1. AGY dates are last-modified times.",
    promptSnippet:
      "List/filter past Pi, Claude Code, and AGY sessions by agent, project, date, or archive status.",
    parameters: Type.Object({
      project: Type.Optional(
        Type.String({ description: "Filter by project name or path substring" })
      ),
      agent: Type.Optional(Type.Union([Type.Literal("pi"), Type.Literal("claude"), Type.Literal("agy")], { description: "Filter by harness; use agy with limit=1 for the latest AGY conversation." })),
      after: Type.Optional(
        Type.String({
          description: "Only sessions after this date (ISO format, e.g. 2026-03-01)",
        })
      ),
      before: Type.Optional(
        Type.String({
          description: "Only sessions before this date (ISO format)",
        })
      ),
      archived: Type.Optional(
        Type.Boolean({ description: "Filter by archived status" })
      ),
      limit: Type.Optional(
        Type.Number({ description: "Max results (default 20, max 50)" })
      ),
    }),
    async execute(_toolCallId, params) {
      const index = await ensureUsableIndex();
      if (typeof index === "string") return textResult(index);
      const warming = indexState === "warming";
      const note = warming ? `${WARMING_NOTE}\n\n` : "";

      try {
        let indexSize = await index.size();
        if (indexSize === 0 && deferredStartup) {
          await index.sync(undefined, { cooldownMs: DEFAULT_SYNC_COOLDOWN_MS });
          indexSize = await index.size();
        }
        if (indexSize === 0) {
          return textResult(
            warming
              ? "Session index warming: no sessions indexed yet. Try again in a moment."
              : "Session index is empty.",
          );
        }

        const limit = Math.min(params.limit ?? 20, 50);
        const sessions = await index.list({
          project: params.project,
          agent: params.agent,
          after: params.after,
          before: params.before,
          archived: params.archived,
          limit,
        });

        if (sessions.length === 0) {
          return textResult(`${note}No sessions match the filters.`);
        }

        const home = process.env.HOME || "";
        const output = sessions
          .map((s, i) => {
            const name = s.name || truncate(s.firstUserMessage, 60);
            const date = s.startedAt.split("T")[0];
            const tools = s.toolCalls
              .slice(0, 3)
              .map((t) => t.name)
              .join(", ");
            const arch = s.archived ? " (archived)" : "";
            const displayFile = s.file.replace(home, "~");
            return `${i + 1}. **${name}** — ${date}${arch}\n   Agent: ${agentLabel(s.agent)} | CWD: ${s.cwd} | ${s.userMessageCount} msgs | Tools: ${tools}\n   File: ${displayFile}`;
          })
          .join("\n\n");

        const header = `${note}${sessions.length} sessions (${indexSize} total indexed):\n\n`;

        return textResult(header + output, { resultCount: sessions.length, warming });
      } catch (err: any) {
        const unavailable = failureText();
        if (unavailable) return textResult(unavailable);
        throw err;
      }
    },
  });

  // ------------------------------------------------------------------
  // Tool: session_read
  // ------------------------------------------------------------------

  pi.registerTool({
    name: "session_read",
    label: "Session Read",
    description:
      "Read Pi/Claude conversation history or AGY indexed user/assistant prose. Provide the returned session ID or file path. Supports pagination; AGY tool-output and missing-text limitations are explicit.",
    promptSnippet:
      "Read past conversation context by file path or ID, including AGY indexed prose with explicit coverage limits.",
    parameters: Type.Object({
      session: Type.String({
        description: "Session file path (from session_search/session_list results) or session ID",
      }),
      offset: Type.Optional(
        Type.Number({
          description: "Start from this entry index (for pagination, default 0)",
        })
      ),
      limit: Type.Optional(
        Type.Number({
          description: "Max entries to return (default 50, max 100)",
        })
      ),
      include_tools: Type.Optional(
        Type.Boolean({
          description: "Include tool results and pi-injected context (memory preamble, fetched search results, this extension's primer) in output (default false, verbose)",
        })
      ),
    }),
    async execute(_toolCallId, params) {
      try {
        // Resolve file path
        let filePath = params.session;

        // If it looks like a UUID, try to find it in the index
        if (!filePath.endsWith(".jsonl") && !filePath.includes("/")) {
          const index = await ensureUsableIndex();
          if (typeof index === "string") return textResult(index);
          const entry = await index.get(filePath);
          if (entry) {
            filePath = entry.session.file;
          } else {
            const note = indexState === "warming" ? `\n\n${WARMING_NOTE}` : "";
            return textResult(
              `Session not found: "${params.session}". Use session_search or session_list to find the session file path.${note}`,
            );
          }
        }

        // Expand ~
        if (filePath.startsWith("~")) {
          filePath = filePath.replace("~", process.env.HOME || "");
        }

        // Path traversal guard: ensure the resolved path is within known session directories
        const home = process.env.HOME || "";
        const allowedRoots = [
          resolve(home, ".pi", "agent", "sessions"),
          resolve(getPiSessionDir()),
          resolve(getPiArchiveDir()),
          ...((currentConfig?.agySessionDirs ?? getAgySessionDirs()) || []).map(dir => resolve(dir, "conversations")),
          resolve(home, ".pi", "agent", "sessions-archive"),
          ...(currentConfig?.sessionDir ? [resolve(currentConfig.sessionDir)] : []),
          ...(currentConfig?.archiveDir ? [resolve(currentConfig.archiveDir)] : []),
          ...(currentConfig?.claudeSessionDir === false ? [] : [resolve(currentConfig?.claudeSessionDir ?? getClaudeSessionDir())]),
          ...(currentConfig?.extraSessionDirs ?? []).map((d) => resolve(d)),
          ...(currentConfig?.extraArchiveDirs ?? []).map((d) => resolve(d)),
        ];
        const resolvedPath = await realpath(resolve(filePath)).catch(() => resolve(filePath));
        const canonicalRoots = await Promise.all(allowedRoots.map(root => realpath(root).catch(() => root)));
        if (!canonicalRoots.some((root) => resolvedPath.startsWith(root + "/") || resolvedPath === root)) {
          return textResult(
            `Access denied: path "${filePath}" is outside the allowed session directories.`,
          );
        }

        const index = await ensureUsableIndex();
        if (typeof index === "string") return textResult(index);
        const limit = Math.min(params.limit ?? 50, 100);
        const output = await index.read(filePath, {
          offset: params.offset ?? 0,
          limit,
          includeTools: params.include_tools ?? false,
        });

        return textResult(output, { file: filePath });
      } catch (err: any) {
        const unavailable = failureText();
        if (unavailable) return textResult(unavailable);
        throw err;
      }
    },
  });
}

export { truncate, pathToSlug, formatRelativeDate } from "./utils";
export { slugToProject, buildSummary } from "./utils";
export { toFtsQuery, buildContent } from "./fts-index";
export { parseSession } from "./parser";
export { loadConfig } from "./config";
