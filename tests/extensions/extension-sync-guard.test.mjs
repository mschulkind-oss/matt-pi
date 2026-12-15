// The extension-surface sync-IO guard: the inventory half of the UI-thread audit.
//
// WHY. The audit found extension handlers doing synchronous filesystem and
// process work on the UI thread (a whole session log re-read per message_end,
// per-turn appendFileSync/mkdirSync, a 5s-timeout git exec at session_start).
// Each fix made its path async; this test keeps the surface that way by
// failing on any synchronous fs/process call in
// extensions/ that is not in the explicit ALLOWLIST
// below. Every entry carries its one-line reason and its bound.
//
// SCOPE. work-control.ts is excluded by ownership: item 207 owns its
// receipts/turn-end chain in a concurrent lane, so this guard pins "no NEW
// sync call sites there" rather than relitigating its chain.
//
// Run: node --test tests/extensions/extension-sync-guard.test.mjs
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const extensionsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "extensions");

/**
 * file -> allowed sync callees (bare names, e.g. "readFileSync") with reason.
 * A "*" value excuses the whole file (ownership elsewhere). An entry whose
 * pattern matches nothing fails: stale excuses rot, so they are removed.
 */
const ALLOWLIST = {
  // Load-time only: the gate test pins that `enabled: false` registers
  // nothing, so the default export must know the setting synchronously at
  // load. One fixed-small file, once per process — never per turn.
  "or-route.ts": { readFileSync: "load-time settings.json read only (gate pins sync load)" },
  // Load-time only: the default export reads the declared models and lists
  // once, before registering anything. Two fixed-small files, once per load.
  "bedrock-context.ts": { readFileSync: "load-time models.json / yolo-model-lists.json reads only" },
  // Load-time only: readCaptureSettings reads one fixed-small settings file;
  // a per-turn call still costs one small-file parse, never a journal scan.
  "usage-capture.ts": { readFileSync: "fixed-small settings.json read only" },
  // Render path, single stat: the default `persisted` check stats one session
  // file; no journal scan, no directory walk.
  "session-lifecycle.ts": { existsSync: "single-file existence check on the render path" },
  // Load-time only: the settle bell's own setting, read once when the extension registers so
  // the coalescing window and the off switch are known before the first settle. One
  // fixed-small file, never on an event path; a per-settle read would be the sync call this
  // guard exists to keep off the UI thread.
  "turn-bell.ts": {
    existsSync: "load-time settings.json existence check, one fixed-small file",
    readFileSync: "load-time settings.json read, one fixed-small file",
  },
  // The status bar. Every one of these is bounded: the settings read is one
  // fixed-small file at load; all git refreshes are async; `realpathSync`
  // canonicalizes the cwd once per async worktree refresh for the worktree
  // comparison; `appendFileSync` is `diag`, which returns immediately unless
  // `PI_ARCHIMEDES_LOG` is set and then writes one line per render FAILURE,
  // never on the happy path.
  "footer.ts": {
    appendFileSync: "diag only, and only when PI_ARCHIMEDES_LOG is set: one line per render failure",
    realpathSync: "cwd canonicalization, once per async worktree refresh, for the worktree comparison",
    existsSync: "load-time settings.json existence check, one fixed-small file",
    readFileSync: "load-time settings.json read, one fixed-small file",
  },
};

/** Strip comments and string/template literals so prose never counts as a call. */
function stripNoise(source) {
  return source
    .replace(/`(?:\\.|[^`\\])*`/g, '""')
    .replace(/'(?:\\.|[^'\\\n])*'/g, '""')
    .replace(/"(?:\\.|[^"\\\n])*"/g, '""')
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

/** Every synchronous fs/process callee used outside the allowlist. */
function syncCalls(source) {
  const found = new Set();
  for (const match of stripNoise(source).matchAll(/\b([A-Za-z0-9_]*Sync)\b/g)) {
    if (match[1] !== "Sync") found.add(match[1]);
  }
  if (/\bexecFileSync\b/.test(stripNoise(source))) found.add("execFileSync");
  return [...found].sort();
}

/**
 * How many sync CALL SITES (identifier followed by `(` — imports excluded) each allowlisted
 * callee may have. Presence alone is not enough: a new per-turn sync call in an allowlisted
 * file must trip the guard, so every excuse pins its exact count.
 */
function syncCallCounts(source) {
  const counts = {};
  for (const match of stripNoise(source).matchAll(/\b([A-Za-z0-9_]*Sync|execFileSync)\s*\(/g)) {
    if (match[1] === "Sync") continue;
    counts[match[1]] = (counts[match[1]] ?? 0) + 1;
  }
  return counts;
}
const ALLOWED_COUNTS = {
  "or-route.ts": { readFileSync: 1 },
  "bedrock-context.ts": { readFileSync: 1 },
  "usage-capture.ts": { readFileSync: 1 },
  "session-lifecycle.ts": { existsSync: 1 },
  "turn-bell.ts": { existsSync: 1, readFileSync: 1 },
  "footer.ts": { appendFileSync: 1, realpathSync: 1, existsSync: 1, readFileSync: 1 },
};

test("no extension calls sync fs/process APIs outside the allowlist", () => {
  const files = readdirSync(extensionsDir).filter((name) => name.endsWith(".ts")).sort();
  assert.ok(files.length > 0, "the extension surface exists");
  const problems = [];
  for (const file of files) {
    const source = readFileSync(join(extensionsDir, file), "utf8");
    const calls = syncCalls(source);
    const allowed = ALLOWLIST[file] ?? {};
    for (const call of calls) {
      if (allowed["*"] !== undefined || allowed[call] !== undefined) continue;
      problems.push(`${file}: ${call} is synchronous on the extension surface and not allowlisted`);
    }
    for (const [call, reason] of Object.entries(allowed)) {
      if (call === "*") continue;
      if (!calls.includes(call)) problems.push(`${file}: allowlist entry "${call}" matches nothing — remove it`);
      else if (!reason || reason.trim().length === 0) problems.push(`${file}: allowlist entry "${call}" needs its one-line reason`);
    }
    // The count pin: a second call site for an excused callee is a NEW sync call, not the excuse.
    const pinned = ALLOWED_COUNTS[file] ?? {};
    const counts = syncCallCounts(source);
    for (const [call, expected] of Object.entries(pinned)) {
      const actual = counts[call] ?? 0;
      if (actual !== expected) {
        problems.push(`${file}: ${call} has ${actual} call site(s), pinned at ${expected} — a new sync call needs its own review, not this excuse`);
      }
    }
  }
  // Every excuse must carry its bound: an entry with no count pin would excuse any number of
  // new call sites in that file, which is the hole this guard exists to keep shut.
  for (const [file, calls] of Object.entries(ALLOWLIST)) {
    for (const call of Object.keys(calls)) {
      if (call === "*") continue;
      if (ALLOWED_COUNTS[file]?.[call] === undefined) {
        problems.push(`${file}: allowlist entry "${call}" has no ALLOWED_COUNTS pin — every excuse pins its call-site count`);
      }
    }
  }
  assert.deepEqual(problems, [], "sync surface beyond the allowlist");
});

test("the fixed extensions carry no sync calls at all", () => {
  for (const file of ["or-route.ts", "quota-resume.ts", "codex-cache-lifetime.ts"]) {
    if (file === "or-route.ts") continue; // load-time settings read stays; pinned above.
    const source = readFileSync(join(extensionsDir, file), "utf8");
    assert.deepEqual(syncCalls(source), [], `${file} is fully async`);
  }
  const orRoute = readFileSync(join(extensionsDir, "or-route.ts"), "utf8");
  assert.deepEqual(syncCalls(orRoute), ["readFileSync"], "or-route keeps only its load-time settings read");
});
