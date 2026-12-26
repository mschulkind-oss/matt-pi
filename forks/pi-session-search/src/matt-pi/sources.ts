import { existsSync, readdirSync, type Dirent } from "node:fs";
import { join } from "node:path";
import { isExcludedSessionDir, isExcludedSessionFile } from "../parser";
import { agySessionId, discoverAgyFiles, isAgySessionFile, readAgyEntries } from "./agy-source";
import { readIndexLines } from "./index-lines";
import { claudeSessionId, getClaudeSessionDir, normalizeSessionEntries } from "./session-source";

export interface DiscoveredSessionFile {
  file: string;
  archived: boolean;
}

export interface ExtraDiscoveryOptions {
  claudeSessionDir?: string | false;
  agySessionDirs?: string[] | false;
  onError?: (msg: string) => void;
}

/**
 * Pluggable adapter contract for non-Pi coding harness session stores
 * (e.g. Claude Code, Antigravity / AGY).
 */
export interface SessionSourceAdapter {
  readonly id: string;
  discover(opts: ExtraDiscoveryOptions): DiscoveredSessionFile[];
  matchesFile(file: string): boolean;
  readSessionId(file: string): string | null;
  readEntries(file: string): Generator<any>;
}

function isAccessError(err: any): boolean {
  return err?.code === "EACCES" || err?.code === "EPERM";
}

function discoverClaudeFiles(
  claudeSessionDir: string | false | undefined,
  onError?: (msg: string) => void,
): DiscoveredSessionFile[] {
  const claudeDir = claudeSessionDir === false ? undefined : claudeSessionDir ?? getClaudeSessionDir();
  if (!claudeDir || !existsSync(claudeDir)) return [];

  let projects: Dirent[] | undefined;
  try {
    projects = readdirSync(claudeDir, { withFileTypes: true });
  } catch (err: any) {
    if (!isAccessError(err)) onError?.(`Skipped Claude projects dir "${claudeDir}": ${err.message}`);
    return [];
  }

  const results: DiscoveredSessionFile[] = [];
  for (const project of projects) {
    if (!project.isDirectory() || isExcludedSessionDir(project.name)) continue;
    const dir = join(claudeDir, project.name);
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (err: any) {
      if (!isAccessError(err)) onError?.(`Skipped Claude project dir "${dir}": ${err.message}`);
      continue;
    }
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith(".jsonl") && !isExcludedSessionFile(entry.name)) {
        results.push({ file: join(dir, entry.name), archived: false });
      }
    }
  }
  return results;
}

export const claudeCodeSource: SessionSourceAdapter = {
  id: "claude",
  discover: (opts) => discoverClaudeFiles(opts.claudeSessionDir, opts.onError),
  matchesFile: (file) => file.endsWith(".jsonl") && !isAgySessionFile(file),
  readSessionId(file: string): string | null {
    for (const line of readIndexLines(file)) {
      try {
        const entry = JSON.parse(line.replace(/^\uFEFF/, "").trim());
        if (entry.type === "session") return typeof entry.id === "string" ? entry.id : null;
        const id = claudeSessionId(entry);
        if (id) return id;
      } catch {
        // skip malformed lines
      }
    }
    return null;
  },
  *readEntries(file: string): Generator<any> {
    function* rawEntries() {
      for (const line of readIndexLines(file)) {
        const cleaned = line.replace(/^\uFEFF/, "").trim();
        if (!cleaned) continue;
        try {
          yield JSON.parse(cleaned);
        } catch {
          // incomplete appends are retried on the next sync
        }
      }
    }
    yield* normalizeSessionEntries(rawEntries());
  },
};

export const agySource: SessionSourceAdapter = {
  id: "agy",
  discover: (opts) => discoverAgyFiles(opts.agySessionDirs ?? false, opts.onError),
  matchesFile: isAgySessionFile,
  readSessionId: agySessionId,
  readEntries: readAgyEntries,
};

/** Registered non-Pi session source adapters, evaluated in order. */
export const EXTRA_SESSION_SOURCES: readonly SessionSourceAdapter[] = [
  agySource,
  claudeCodeSource,
];

export function discoverExtraSourceFiles(opts: ExtraDiscoveryOptions): DiscoveredSessionFile[] {
  const results: DiscoveredSessionFile[] = [];
  for (const source of EXTRA_SESSION_SOURCES) {
    results.push(...source.discover(opts));
  }
  return results;
}

export function readExtraSessionId(file: string): string | null {
  for (const source of EXTRA_SESSION_SOURCES) {
    if (source.matchesFile(file)) {
      const id = source.readSessionId(file);
      if (id) return id;
    }
  }
  return null;
}
