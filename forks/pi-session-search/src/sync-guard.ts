import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

/**
 * Default cross-process freshness window: if another pi process completed a
 * sync within this window, background startup/periodic syncs skip redundant
 * directory walks and SQLite scans.
 */
export const DEFAULT_SYNC_COOLDOWN_MS = 30_000;

/** Locks older than this are treated as abandoned (matches SYNC_TIMEOUT_MS). */
export const DEFAULT_STALE_LOCK_MS = 10 * 60 * 1000;

/** Grace window for a lockfile just created via O_CREAT before its payload lands. */
const EMPTY_LOCK_GRACE_MS = 5_000;

export const SYNC_LOCK_FILE = ".sync.lock";
export const SYNC_LAST_FILE = ".sync.last";

export interface SyncGuardOptions {
  /** Skip if another process completed a sync within this window (ms). 0 = no cooldown. */
  cooldownMs?: number;
  /** Override stale-lock age threshold (ms). */
  staleLockMs?: number;
  /** Caller PID for cross-process identity (defaults to process.pid). */
  processId?: number;
  /** Bypass lock and cooldown checks (explicit /session-sync or rebuild). */
  force?: boolean;
  /** Test seam: clock override (defaults to Date.now). */
  now?: () => number;
  /** Test seam: PID liveness probe (defaults to process.kill(pid, 0)). */
  isPidAlive?: (pid: number) => boolean;
}

export type SyncGuardHandle =
  | { acquired: false; reason: "cooldown" | "locked" }
  | { acquired: true; release(completed: boolean): void };

interface LockPayload {
  pid: number;
  startedAt: number;
  token: string;
}

interface LastSyncPayload {
  pid: number;
  completedAt: number;
}

function isPidAliveDefault(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    // EPERM means the PID exists under another user.
    return err?.code === "EPERM";
  }
}

function readJsonFile<T>(path: string): T | null {
  try {
    const raw = readFileSync(path, "utf8");
    if (!raw.trim()) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function writeLastSync(lastPath: string, pid: number, completedAt: number, token: string): void {
  const tmpPath = `${lastPath}.${pid}.${token}.tmp`;
  const payload: LastSyncPayload = { pid, completedAt };
  try {
    writeFileSync(tmpPath, `${JSON.stringify(payload)}\n`, "utf8");
    renameSync(tmpPath, lastPath);
  } catch {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup errors
    }
  }
}

function isLockStale(
  lockPath: string,
  selfPid: number,
  nowMs: number,
  staleLockMs: number,
  isPidAlive: (pid: number) => boolean,
): boolean | "missing" {
  let mtimeMs: number;
  try {
    mtimeMs = statSync(lockPath).mtimeMs;
  } catch (err: any) {
    if (err?.code === "ENOENT") return "missing";
    return false;
  }

  const parsed = readJsonFile<Partial<LockPayload>>(lockPath);
  if (
    parsed &&
    typeof parsed.pid === "number" &&
    typeof parsed.startedAt === "number" &&
    Number.isFinite(parsed.startedAt)
  ) {
    if (parsed.pid !== selfPid && !isPidAlive(parsed.pid)) return true;
    if (nowMs - parsed.startedAt >= staleLockMs) return true;
    return false;
  }

  // Empty or partially written lockfile: allow brief grace period, then treat as stale.
  return nowMs - mtimeMs >= EMPTY_LOCK_GRACE_MS;
}

/**
 * Coordinate FTS sync across concurrent pi processes sharing one `indexDir`.
 *
 * Uses a fast `.sync.last` timestamp check (zero SQLite I/O) plus an atomic
 * `O_CREAT | O_EXCL` `.sync.lock` file with PID liveness and stale-lock
 * recovery so N concurrent pi processes never stampede `sessions-fts.db`.
 */
export function tryAcquireSyncGuard(
  indexDir: string,
  options: SyncGuardOptions = {},
): SyncGuardHandle {
  const nowFn = options.now ?? Date.now;
  const selfPid = options.processId ?? process.pid;
  const cooldownMs = options.cooldownMs ?? 0;
  const staleLockMs = options.staleLockMs ?? DEFAULT_STALE_LOCK_MS;
  const isPidAlive = options.isPidAlive ?? isPidAliveDefault;
  const token = `${selfPid}-${randomBytes(6).toString("hex")}`;

  mkdirSync(indexDir, { recursive: true });
  const lockPath = join(indexDir, SYNC_LOCK_FILE);
  const lastPath = join(indexDir, SYNC_LAST_FILE);

  if (options.force) {
    let released = false;
    return {
      acquired: true,
      release(completed: boolean) {
        if (released) return;
        released = true;
        if (completed) writeLastSync(lastPath, selfPid, nowFn(), token);
      },
    };
  }

  if (cooldownMs > 0) {
    const last = readJsonFile<Partial<LastSyncPayload>>(lastPath);
    const nowMs = nowFn();
    if (
      last &&
      typeof last.pid === "number" &&
      typeof last.completedAt === "number" &&
      Number.isFinite(last.completedAt) &&
      last.pid !== selfPid &&
      nowMs >= last.completedAt - 1000 &&
      nowMs - last.completedAt < cooldownMs
    ) {
      return { acquired: false, reason: "cooldown" };
    }
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    let fd: number | undefined;
    try {
      fd = openSync(lockPath, "wx");
      const payload: LockPayload = { pid: selfPid, startedAt: nowFn(), token };
      writeSync(fd, `${JSON.stringify(payload)}\n`, undefined, "utf8");
      closeSync(fd);
      fd = undefined;

      let released = false;
      return {
        acquired: true,
        release(completed: boolean) {
          if (released) return;
          released = true;
          if (completed) writeLastSync(lastPath, selfPid, nowFn(), token);
          try {
            // Only remove the lockfile if our token still owns it (prevents
            // removing a newer holder's lock after an extreme stall).
            const current = readJsonFile<Partial<LockPayload>>(lockPath);
            if (!current || current.token === token) {
              unlinkSync(lockPath);
            }
          } catch {
            // ignore ENOENT or cleanup errors
          }
        },
      };
    } catch (err: any) {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
        try {
          unlinkSync(lockPath);
        } catch {
          // ignore
        }
      }

      if (err?.code !== "EEXIST") {
        // Unexpected filesystem error (e.g. read-only dir): do not hard-fail sync.
        let released = false;
        return {
          acquired: true,
          release(completed: boolean) {
            if (released) return;
            released = true;
            if (completed) writeLastSync(lastPath, selfPid, nowFn(), token);
          },
        };
      }

      const stale = isLockStale(lockPath, selfPid, nowFn(), staleLockMs, isPidAlive);
      if (stale === "missing") continue;
      if (stale && attempt === 0) {
        try {
          unlinkSync(lockPath);
        } catch {
          // another process beat us to removing it
        }
        continue;
      }
      return { acquired: false, reason: "locked" };
    }
  }

  return { acquired: false, reason: "locked" };
}
