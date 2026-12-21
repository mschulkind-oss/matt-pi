import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverSessionFiles } from "../../parser";
import extension from "../../index";
import { FtsSessionIndex } from "../../fts-index";
import { createFakeHost, SYNC_COMPLETE_BUDGET_MS, untilWarm, writeSession } from "../helpers/fake-pi";

let root: string;
const keys = ["HOME", "PI_CODING_AGENT_DIR", "PI_SESSION_DIR", "PI_SESSION_ARCHIVE_DIR"];
let saved: Record<string, string | undefined>;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "session-runtime-"));
  saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  process.env.HOME = join(root, "home");
  process.env.PI_CODING_AGENT_DIR = join(root, "per-launch", "agent");
  delete process.env.PI_SESSION_DIR;
  delete process.env.PI_SESSION_ARCHIVE_DIR;
});
afterEach(() => {
  for (const key of keys) {
    if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
  }
  rmSync(root, { recursive: true, force: true });
});

describe("YOLO runtime history roots", () => {
  it("discovers Pi's per-launch agent home without a legacy global symlink", () => {
    const agent = process.env.PI_CODING_AGENT_DIR!;
    writeSession(join(agent, "sessions"), "runtime", "per-launch history");
    writeSession(join(agent, "sessions-archive"), "archived", "runtime archive");
    const files = discoverSessionFiles([], [], undefined, undefined, false);
    assert.equal(files.length, 2);
    assert.ok(files.some(file => file.archived));
    assert.ok(files.every(file => file.file.startsWith(agent)));
  });

  it("indexes and authorizes reads from PI_SESSION_DIR, with no config override", async () => {
    const sessions = join(root, "custom-sessions");
    process.env.PI_SESSION_DIR = sessions;
    writeSession(sessions, "runtime-override", "runtime override sentinel");
    const host = createFakeHost(join(root, "host"), extension, { sessionDir: undefined, archiveDir: undefined });
    try {
      await host.start(); await untilWarm(host, SYNC_COMPLETE_BUDGET_MS);
      const read = await host.tool("session_read", { session: "runtime-override" });
      assert.match(read, /runtime override sentinel/);
      assert.ok(!read.includes("Access denied"));
    } finally { await host.shutdown(); host.cleanup(); }
  });

  it("updates cached read paths when YOLO relocates a session without changing its bytes", async () => {
    const oldRoot = join(root, "old-home"), nextRoot = join(root, "new-home");
    const indexDir = join(root, "move-index");
    writeSession(oldRoot, "relocated", "relocation context");
    const first = new FtsSessionIndex(indexDir, [], [], oldRoot, join(root, "archive"), false);
    await first.load(); await first.sync(); first.close();
    mkdirSync(nextRoot, { recursive: true });
    const nextFile = join(nextRoot, "relocated.jsonl");
    renameSync(join(oldRoot, "relocated.jsonl"), nextFile);
    const next = new FtsSessionIndex(indexDir, [], [], nextRoot, join(root, "archive"), false);
    try {
      await next.load();
      assert.equal((await next.sync()).moved, 1);
      assert.equal(next.get("relocated")!.session.file, nextFile);
      assert.equal(next.list()[0].file, nextFile);
    } finally { next.close(); }
  });

  it("does not discover or read a transcript symlink escaping an allowed root", async () => {
    const host = createFakeHost(join(root, "host"), extension);
    const outside = join(root, "outside", "outside.jsonl");
    writeSession(join(root, "outside"), "outside", "outside-only sentinel");
    const escaped = join(host.sessionsDir, "escape.jsonl");
    symlinkSync(outside, escaped);
    try {
      await host.start(); await untilWarm(host, SYNC_COMPLETE_BUDGET_MS);
      assert.ok(!discoverSessionFiles([], [], join(host.root, "sessions"), join(root, "archive"), false).some(entry => entry.file === escaped));
      const read = await host.tool("session_read", { session: escaped });
      assert.match(read, /Access denied/);
      assert.ok(!read.includes("outside-only sentinel"));
    } finally { await host.shutdown(); host.cleanup(); }
  });
});
