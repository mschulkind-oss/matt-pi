import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import type { Dirent } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverSessionFiles } from "../../parser";

/**
 * Host crash: `session-search: initial sync failed: EACCES: permission
 * denied, scandir '/home/example/.claude/projects/-'`. The "-" slug is Claude
 * Code's encoding of cwd "/" (slashes become dashes), so the directory is a
 * legitimate project — but it was owned by another user and unreadable, and
 * the bare readdirSync in discoverSessionFiles aborted the whole sync.
 *
 * The fix skips unreadable project dirs (EACCES/EPERM) SILENTLY — no onError
 * call, so the worker emits no user-visible `session-search:` notice for dirs
 * the user cannot act on (e.g. the "/" and "/tmp" slugs owned by another
 * uid) — and keeps indexing everything else. A readable "-" dir must still
 * be indexed: the slug itself is valid. Non-access scan errors still warn via
 * onError, preserving the callback contract other callers rely on.
 *
 * Faithful EACCES needs an unprivileged reader: these tests run as root in
 * the jail, and root bypasses permission bits. The end-to-end test below
 * therefore runs discovery + sync in a child process that drops to uid 65534
 * first (skipped when already unprivileged), against a real chmod-000 "-"
 * dir. Before the fix the child reports a skip warning; after, it reports a
 * completed sync with no warnings.
 */

const ts = "2026-10-14T12:00:00Z";

function writeClaudeSession(dir: string, id: string, userMsg: string): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${id}.jsonl`);
  writeFileSync(
    file,
    [
      { type: "user", sessionId: id, uuid: "u1", cwd: "/", timestamp: ts, message: { role: "user", content: userMsg } },
      {
        type: "assistant", sessionId: id, uuid: "a1", timestamp: ts,
        message: { id: "r1", role: "assistant", model: "claude-sonnet-4-6", content: [{ type: "text", text: "reply" }] },
      },
    ].map((x) => JSON.stringify(x)).join("\n") + "\n",
    "utf8",
  );
  return file;
}

/** World-traversable fixture tree; only badDir stays permission-locked. */
function makeFixture() {
  const root = mkdtempSync(join(tmpdir(), "claude-unreadable-test-"));
  const claudeDir = join(root, "claude-projects");
  const goodDir = join(claudeDir, "-workspace-good");
  const badDir = join(claudeDir, "-");
  const sessionDir = join(root, "pi");
  const archiveDir = join(root, "archive");
  const indexDir = join(root, "index");
  const goodFile = writeClaudeSession(goodDir, "good-id", "A readable zebra session");
  mkdirSync(badDir, { recursive: true }); // exists but unreadable: the reported "-" case
  mkdirSync(sessionDir, { recursive: true });
  mkdirSync(archiveDir, { recursive: true });
  mkdirSync(indexDir, { recursive: true });
  for (const d of [root, claudeDir, goodDir, sessionDir, archiveDir]) chmodSync(d, 0o755);
  chmodSync(indexDir, 0o777); // the unprivileged child must create the sqlite db here
  chmodSync(goodFile, 0o644);
  chmodSync(badDir, 0o000);
  return { root, claudeDir, goodDir, badDir, goodFile, sessionDir, archiveDir, indexDir };
}

/**
 * Remove a fixture tree whose permissions were deliberately locked. `rmSync`
 * lists a directory before unlinking what is inside it, so a 000-mode dir
 * fails with EACCES for a normal user (`force` only swallows ENOENT); root is
 * the only caller for which the lock is invisible. Restoring the mode on the
 * way down keeps the cleanup independent of who runs the suite.
 */
function removeFixture(root: string): void {
  const unlock = (dir: string): void => {
    let entries: Dirent[];
    try {
      chmodSync(dir, 0o700);
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // already gone, or unreadable for a reason a chmod cannot fix
    }
    for (const entry of entries) if (entry.isDirectory()) unlock(join(dir, entry.name));
  };
  unlock(root);
  rmSync(root, { recursive: true, force: true });
}

const CHILD_SCRIPT = String.raw`
import { discoverSessionFiles } from "__PARSER__";
import { FtsSessionIndex } from "__FTS__";
const [claudeDir, sessionDir, archiveDir, indexDir] = process.argv.slice(2);
if (typeof process.getuid === "function" && process.getuid() === 0) {
  process.setgid(65534);
  process.setuid(65534);
}
const warnings = [];
let discoverThrew = null;
let files = [];
try {
  files = discoverSessionFiles([], [], sessionDir, archiveDir, claudeDir, (m) => warnings.push(m)).map((r) => r.file);
} catch (e) {
  discoverThrew = (e.code ? e.code + ": " : "") + e.message;
}
let loadThrew = null;
let syncThrew = null;
let syncResult = null;
let size = -1;
if (!discoverThrew) {
  const index = new FtsSessionIndex(indexDir, [], [], sessionDir, archiveDir, claudeDir);
  try {
    await index.load();
  } catch (e) {
    loadThrew = (e.code ? e.code + ": " : "") + e.message;
  }
  if (!loadThrew) {
    try {
      syncResult = await index.sync(undefined, (m) => warnings.push(m));
      size = index.size();
    } catch (e) {
      syncThrew = (e.code ? e.code + ": " : "") + e.message;
    }
  }
  try { index.close(); } catch {}
}
process.stdout.write(JSON.stringify({
  uid: typeof process.getuid === "function" ? process.getuid() : -1,
  discoverThrew, files, warnings, loadThrew, syncThrew, syncResult, size,
}));
`;

describe("unreadable Claude project dir", () => {
  let fixture: ReturnType<typeof makeFixture> | undefined;

  afterEach(() => {
    if (fixture) {
      removeFixture(fixture.root);
      fixture = undefined;
    }
  });

  it("a readable '-' project dir (cwd '/') is still indexed", () => {
    fixture = makeFixture();
    // Unlock the "-" dir: this is the valid-slug half of the question.
    chmodSync(fixture.badDir, 0o755);
    const rootFile = writeClaudeSession(fixture.badDir, "root-id", "A root cwd zebra session");
    const warnings: string[] = [];
    const files = discoverSessionFiles([], [], fixture.sessionDir, fixture.archiveDir, fixture.claudeDir, (m) => warnings.push(m)).map((r) => r.file);
    assert.ok(files.includes(rootFile), "session in '-' dir should be discovered");
    assert.ok(files.includes(fixture.goodFile), "session in good dir should be discovered");
    assert.deepEqual(warnings, [], "no skip warning for readable dirs");
  });

  it("sync skips an unreadable '-' dir silently and still indexes the rest", () => {
    fixture = makeFixture();
    const childFile = join(fixture.root, "probe.mts");
    writeFileSync(
      childFile,
      CHILD_SCRIPT.replace("__PARSER__", new URL("../../parser.ts", import.meta.url).pathname)
        .replace("__FTS__", new URL("../../fts-index.ts", import.meta.url).pathname),
      "utf8",
    );
    const importArgs: string[] = [];
    for (let i = 0; i < process.execArgv.length; i++) {
      if (process.execArgv[i] === "--import" && process.execArgv[i + 1]) {
        importArgs.push("--import", process.execArgv[i + 1]);
        i++;
      }
    }
    const out = execFileSync(
      process.execPath,
      [...importArgs, childFile, fixture.claudeDir, fixture.sessionDir, fixture.archiveDir, fixture.indexDir],
      { encoding: "utf8", timeout: 120_000 },
    );
    const result = JSON.parse(out) as {
      uid: number; discoverThrew: string | null; files: string[]; warnings: string[];
      loadThrew: string | null; syncThrew: string | null; syncResult: { added: number } | null; size: number;
    };
    assert.notEqual(result.uid, 0, "child must run unprivileged so EACCES actually fires");
    assert.equal(result.discoverThrew, null, `discovery must not throw, got: ${result.discoverThrew}`);
    assert.ok(result.files.includes(fixture.goodFile), "readable session must still be discovered");
    assert.ok(!result.files.some((f) => f.startsWith(fixture!.badDir + "/")), "nothing under the unreadable dir can be listed");
    assert.deepEqual(result.warnings, [], `unreadable dirs must skip silently, got: ${JSON.stringify(result.warnings)}`);
    assert.equal(result.loadThrew, null, `load must not throw, got: ${result.loadThrew}`);
    assert.equal(result.syncThrew, null, `sync must not throw, got: ${result.syncThrew}`);
    assert.ok((result.syncResult?.added ?? 0) >= 1, "sync must index the readable session");
    assert.ok(result.size >= 1, "index must be non-empty after sync");
  });

  it("a non-access scan error still warns via onError (invariant)", () => {
    // A claude dir that is a regular file fails readdir with ENOTDIR — not
    // an access error — so discovery must warn (not skip silently) while
    // still indexing everything else and never throwing.
    fixture = makeFixture();
    const notADir = join(fixture.root, "not-a-dir");
    writeFileSync(notADir, "I am not a directory\n", "utf8");
    const piFile = join(fixture.sessionDir, "pi-session.jsonl");
    writeFileSync(piFile, '{"type":"session","id":"pi-1"}\n', "utf8");
    const warnings: string[] = [];
    const files = discoverSessionFiles([], [], fixture.sessionDir, fixture.archiveDir, notADir, (m) => warnings.push(m)).map((r) => r.file);
    assert.ok(files.includes(piFile), "Pi sessions must still be discovered");
    assert.ok(files.includes(fixture.goodFile) === false, "the bogus claude dir contributes nothing");
    assert.equal(warnings.length, 1, `expected exactly one warning, got: ${JSON.stringify(warnings)}`);
    assert.ok(warnings[0].includes(notADir), `warning must name the bad dir, got: ${JSON.stringify(warnings)}`);
  });
});
