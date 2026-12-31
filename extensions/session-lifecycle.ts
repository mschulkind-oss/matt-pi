import { existsSync } from "node:fs";
import { readdir, rm, stat, writeFile } from "node:fs/promises";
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

async function newestMtimeMs(dir: string): Promise<number | undefined> {
  let newest: number;
  try {
    newest = (await stat(dir)).mtimeMs;
  } catch {
    return undefined;
  }
  try {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const entryPath = join(dir, entry.name);
      try {
        const st = await stat(entryPath);
        if (st.mtimeMs > newest) newest = st.mtimeMs;
        if (entry.isDirectory()) {
          const sub = await newestMtimeMs(entryPath);
          if (sub !== undefined && sub > newest) newest = sub;
        }
      } catch {
        // ignore disappearing files
      }
    }
  } catch {
    // ignore unreadable dirs
  }
  return newest;
}

export function resolveAgentDir(): string {
  const raw = process.env.PI_CODING_AGENT_DIR;
  if (!raw) return join(homedir(), ".pi", "agent");
  if (raw === "~") return homedir();
  if (raw.startsWith("~/") || raw.startsWith("~\\")) return join(homedir(), raw.slice(2));
  return raw;
}

/**
 * Bound per-jail `.pi/agent/sessions` and `.pi/agent/logs` disk growth (MATT-PI-21):
 * - Removes ephemeral `tillr-items` / `worktree` session dirs older than 24h.
 * - Removes per-session subagent child subdirs & stale `subagent-artifacts` older than 7d
 *   without ever deleting top-level user `*.jsonl` sessions.
 * - Trims `.pi/agent/logs` older than 14d or exceeding 100 MiB (oldest first, sparing active logs).
 */
export async function pruneAgentStorage(agentDir: string, opts: PruneStorageOptions = {}): Promise<PruneStorageResult> {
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
  if (!agentDir) return { ...result, skipped: true };
  try {
    await stat(agentDir);
  } catch {
    return { ...result, skipped: true };
  }

  const stampPath = join(agentDir, ".retention-last-run");
  if (minIntervalMs > 0) {
    try {
      const st = await stat(stampPath);
      if (nowMs - st.mtimeMs < minIntervalMs) return { ...result, skipped: true };
    } catch {
      // stamp absent — proceed
    }
  }
  try {
    await writeFile(stampPath, `${new Date(nowMs).toISOString()}\n`);
  } catch {
    // read-only agentDir — ignore
  }

  const sessionsDir = join(agentDir, "sessions");
  try {
    for (const proj of await readdir(sessionsDir, { withFileTypes: true })) {
      if (!proj.isDirectory()) continue;
      const projPath = join(sessionsDir, proj.name);
      if (isEphemeralSessionDir(proj.name)) {
        const newest = await newestMtimeMs(projPath);
        if (newest !== undefined && nowMs - newest > ephemeralMaxAgeMs) {
          try {
            await rm(projPath, { recursive: true, force: true });
            result.ephemeralDirsRemoved++;
          } catch {
            // ignore busy/permission errors
          }
        }
        continue;
      }
      // Inside real project dirs, prune only old child subdirectories (subagent transcripts & artifacts).
      try {
        for (const child of await readdir(projPath, { withFileTypes: true })) {
          if (!child.isDirectory()) continue;
          const childPath = join(projPath, child.name);
          if (child.name === "subagent-artifacts") {
            try {
              for (const art of await readdir(childPath, { withFileTypes: true })) {
                const artPath = join(childPath, art.name);
                try {
                  const mtime = art.isDirectory()
                    ? await newestMtimeMs(artPath)
                    : (await stat(artPath)).mtimeMs;
                  if (mtime !== undefined && nowMs - mtime > subagentMaxAgeMs) {
                    await rm(artPath, { recursive: true, force: true });
                    result.subagentDirsRemoved++;
                  }
                } catch {
                  // ignore
                }
              }
            } catch {
              // ignore
            }
          } else {
            const newest = await newestMtimeMs(childPath);
            if (newest !== undefined && nowMs - newest > subagentMaxAgeMs) {
              try {
                await rm(childPath, { recursive: true, force: true });
                result.subagentDirsRemoved++;
              } catch {
                // ignore
              }
            }
          }
        }
      } catch {
        // ignore
      }
    }
  } catch {
    // sessionsDir absent or unreadable — ignore
  }

  const logsDir = join(agentDir, "logs");
  try {
    const files: Array<{ path: string; size: number; mtimeMs: number }> = [];
    for (const entry of await readdir(logsDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const full = join(logsDir, entry.name);
      try {
        const st = await stat(full);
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
          await rm(f.path, { force: true });
          totalBytes -= f.size;
          result.logFilesRemoved++;
          result.logBytesRemoved += f.size;
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // logsDir absent or unreadable — ignore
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
  pi.registerEntryRenderer(SESSION_LIFECYCLE_ENTRY, (entry, _options, theme) => {
    const facts = decodeFacts(entry.data);
    if (!facts) return undefined;
    const line = `─── ${describe(facts)} ───`;
    return {
      render: width => {
        if (width <= 0) return [];
        const clamped = Array.from(line).slice(0, width).join("");
        const styled = typeof theme?.fg === "function"
          ? theme.fg("dim", clamped)
          : `\x1b[2m${clamped}\x1b[22m`;
        return [styled];
      },
      invalidate() {},
    };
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
    const agentDir = resolveAgentDir();
    void pruneAgentStorage(agentDir, { nowMs: dependencies.now() }).catch(() => {
      // best-effort retention; never block session_start
    });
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
