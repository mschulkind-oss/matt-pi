import { existsSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, SessionStartEvent } from "@earendil-works/pi-coding-agent";

export const SESSION_LIFECYCLE_ENTRY = "session-lifecycle-v1";
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const DEFAULT_EPHEMERAL_MAX_AGE_MS = 24 * HOUR_MS;
const DEFAULT_SUBAGENT_MAX_AGE_MS = 7 * DAY_MS;
const DEFAULT_LOG_MAX_AGE_MS = 14 * DAY_MS;
const DEFAULT_LOG_MAX_BYTES = 100 * 1024 * 1024;
const ACTIVE_LOG_GRACE_MS = 10 * 60 * 1000;

export interface PruneStorageOptions {
  nowMs?: number;
  ephemeralMaxAgeMs?: number;
  subagentMaxAgeMs?: number;
  logMaxAgeMs?: number;
  logMaxBytes?: number;
  minIntervalMs?: number;
}

export interface PruneStorageResult {
  skipped: boolean;
  ephemeralDirsRemoved: number;
  subagentDirsRemoved: number;
  logFilesRemoved: number;
  logBytesRemoved: number;
}

function isEphemeralSessionDir(name: string): boolean {
  return (
    /(?:^|[-_.])tillr[-_.]items(?:[-_.]|$)/i.test(name) ||
    /(?:^|[-_.])worktrees?(?:[-_.]|$)/i.test(name)
  );
}

function newestMtimeMs(dir: string): number {
  let newest = 0;
  try {
    newest = statSync(dir).mtimeMs;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      try {
        const st = statSync(join(dir, entry.name));
        if (st.mtimeMs > newest) newest = st.mtimeMs;
      } catch {
        // ignore disappearing files
      }
    }
  } catch {
    // ignore inaccessible dirs
  }
  return newest;
}

/**
 * Bound per-jail `.pi/agent/sessions` and `.pi/agent/logs` disk growth (MATT-PI-21):
 * - Removes ephemeral `tillr-items` / `worktree` session dirs older than 24h.
 * - Removes per-session subagent child subdirs & stale `subagent-artifacts` older than 7d
 *   without ever deleting top-level user `*.jsonl` sessions.
 * - Trims `.pi/agent/logs` older than 14d or exceeding 100 MiB (oldest first, sparing active logs).
 */
export function pruneAgentStorage(agentDir: string, opts: PruneStorageOptions = {}): PruneStorageResult {
  const nowMs = opts.nowMs ?? Date.now();
  const ephemeralMaxAgeMs = opts.ephemeralMaxAgeMs ?? DEFAULT_EPHEMERAL_MAX_AGE_MS;
  const subagentMaxAgeMs = opts.subagentMaxAgeMs ?? DEFAULT_SUBAGENT_MAX_AGE_MS;
  const logMaxAgeMs = opts.logMaxAgeMs ?? DEFAULT_LOG_MAX_AGE_MS;
  const logMaxBytes = opts.logMaxBytes ?? DEFAULT_LOG_MAX_BYTES;
  const minIntervalMs = opts.minIntervalMs ?? HOUR_MS;

  const result: PruneStorageResult = {
    skipped: false,
    ephemeralDirsRemoved: 0,
    subagentDirsRemoved: 0,
    logFilesRemoved: 0,
    logBytesRemoved: 0,
  };
  if (!agentDir || !existsSync(agentDir)) return { ...result, skipped: true };

  const stampPath = join(agentDir, ".retention-last-run");
  if (minIntervalMs > 0) {
    try {
      const st = statSync(stampPath);
      if (nowMs - st.mtimeMs < minIntervalMs) return { ...result, skipped: true };
    } catch {
      // stamp absent — proceed
    }
  }

  const sessionsDir = join(agentDir, "sessions");
  if (existsSync(sessionsDir)) {
    try {
      for (const proj of readdirSync(sessionsDir, { withFileTypes: true })) {
        if (!proj.isDirectory()) continue;
        const projPath = join(sessionsDir, proj.name);
        if (isEphemeralSessionDir(proj.name)) {
          if (nowMs - newestMtimeMs(projPath) > ephemeralMaxAgeMs) {
            try {
              rmSync(projPath, { recursive: true, force: true });
              result.ephemeralDirsRemoved++;
            } catch {
              // ignore busy/permission errors
            }
          }
          continue;
        }
        // Inside real project dirs, prune only old child subdirectories (subagent transcripts & artifacts).
        try {
          for (const child of readdirSync(projPath, { withFileTypes: true })) {
            if (!child.isDirectory()) continue;
            const childPath = join(projPath, child.name);
            if (child.name === "subagent-artifacts") {
              try {
                for (const art of readdirSync(childPath, { withFileTypes: true })) {
                  const artPath = join(childPath, art.name);
                  try {
                    if (nowMs - statSync(artPath).mtimeMs > subagentMaxAgeMs) {
                      rmSync(artPath, { recursive: true, force: true });
                      result.subagentDirsRemoved++;
                    }
                  } catch {
                    // ignore
                  }
                }
              } catch {
                // ignore
              }
            } else if (nowMs - newestMtimeMs(childPath) > subagentMaxAgeMs) {
              try {
                rmSync(childPath, { recursive: true, force: true });
                result.subagentDirsRemoved++;
              } catch {
                // ignore
              }
            }
          }
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }

  const logsDir = join(agentDir, "logs");
  if (existsSync(logsDir)) {
    try {
      const files: Array<{ path: string; size: number; mtimeMs: number }> = [];
      for (const entry of readdirSync(logsDir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const full = join(logsDir, entry.name);
        try {
          const st = statSync(full);
          files.push({ path: full, size: st.size, mtimeMs: st.mtimeMs });
        } catch {
          // ignore
        }
      }
      files.sort((a, b) => a.mtimeMs - b.mtimeMs);
      let totalBytes = files.reduce((sum, f) => sum + f.size, 0);
      for (const f of files) {
        if (nowMs - f.mtimeMs < ACTIVE_LOG_GRACE_MS) continue;
        if (nowMs - f.mtimeMs > logMaxAgeMs || totalBytes > logMaxBytes) {
          try {
            rmSync(f.path, { force: true });
            totalBytes -= f.size;
            result.logFilesRemoved++;
            result.logBytesRemoved += f.size;
          } catch {
            // ignore
          }
        }
      }
    } catch {
      // ignore
    }
  }

  try {
    writeFileSync(stampPath, `${new Date(nowMs).toISOString()}\n`);
  } catch {
    // read-only agentDir — ignore
  }
  return result;
}
type Action = "started" | "resumed" | "forked";
type Facts = { version: 1; action: Action; at: number };
type Dependencies = { now: () => number; persisted: (file: string | undefined) => boolean };

function decodeFacts(data: unknown): Facts | undefined {
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  if (!("version" in data) || data.version !== 1 || !("action" in data) ||
      (data.action !== "started" && data.action !== "resumed" && data.action !== "forked") ||
      !("at" in data) || typeof data.at !== "number" || !Number.isSafeInteger(data.at) ||
      data.at < 0 || data.at > 8_640_000_000_000_000) return undefined;
  return { version: 1, action: data.action, at: data.at };
}
function describe(facts: Facts): string {
  const time = new Intl.DateTimeFormat("en-US", {
    year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
    second: "2-digit", timeZoneName: "short",
  }).format(facts.at);
  const label = { started: "Started", resumed: "Resumed", forked: "Forked" }[facts.action];
  return `${label} at ${time}`;
}

/** A visible session boundary, persisted as a raw entry rather than model context. */
export function registerSessionLifecycle(pi: ExtensionAPI, dependencies: Dependencies = {
  now: () => Date.now(), persisted: file => file !== undefined && existsSync(file),
}): void {
  pi.registerEntryRenderer(SESSION_LIFECYCLE_ENTRY, entry => {
    const facts = decodeFacts(entry.data);
    if (!facts) return undefined;
    const text = describe(facts);
    return { render: width => width > 0 ? [text.slice(0, width)] : [], invalidate() {} };
  });
  if (typeof pi.registerEntryHints === "function") {
    pi.registerEntryHints(SESSION_LIFECYCLE_ENTRY, entry => {
      const facts = decodeFacts(entry.data);
      return facts ? { label: describe(facts), status: "info" } : undefined;
    });
  }
  // This infrastructure notice must not disappear into tool counts on supporting SDKs.
  if (typeof pi.registerEntryActivity === "function") {
    pi.registerEntryActivity(SESSION_LIFECYCLE_ENTRY, entry => decodeFacts(entry.data)
      ? { disposition: "communication", origin: "extension", reason: "infrastructure" } : undefined);
  }

  let lastBoundary: string | undefined;
  pi.on("session_start", (event: SessionStartEvent, ctx) => {
    const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
    try {
      pruneAgentStorage(agentDir, { nowMs: dependencies.now() });
    } catch {
      // best-effort retention; never block session_start
    }
    if ((ctx.mode !== "tui" && !ctx.hasUI) || event.reason === "reload") return;
    const boundary = `${event.reason}:${ctx.sessionManager.getSessionId()}`;
    if (boundary === lastBoundary) return;
    let action: Action;
    switch (event.reason) {
      case "startup": action = dependencies.persisted(ctx.sessionManager.getSessionFile()) ? "resumed" : "started"; break;
      case "new": action = "started"; break;
      case "resume": action = "resumed"; break;
      case "fork": action = "forked"; break;
      default: throw new Error("Unsupported session_start reason for the session lifecycle marker.");
    }
    const facts: Facts = { version: 1, action, at: dependencies.now() };
    if (!decodeFacts(facts)) throw new Error("Invalid observed session opening timestamp.");
    pi.appendEntry(SESSION_LIFECYCLE_ENTRY, facts);
    lastBoundary = boundary;
  });
}
export default function sessionLifecycle(pi: ExtensionAPI): void { registerSessionLifecycle(pi); }
