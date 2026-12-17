// Verifies that footer.ts never runs synchronous git commands on a cold render:
// 1. A cold render spawns zero synchronous child processes (execSync, execFileSync, spawnSync),
//    renders git status and worktree fields as not yet known, and starts async git refreshes.
// 2. Repeated renders while refreshes are in flight do not spawn duplicate git processes.
// 3. Once the async refreshes finish, the footer requests a redraw and renders the populated
//    worktree icon and git status indicators.
//
// Run: node --test tests/extensions/footer-cold-git-render.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, register, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const require = createRequire(import.meta.url);
const cp = require("node:child_process");
const fs = require("node:fs");

const scratchBase = process.env.YOLO_DURABLE_DIR || tmpdir();
const workDir = mkdtempSync(join(scratchBase, "footer-cold-git-"));
const agentDir = join(workDir, "agent");
const mainRepo = join(workDir, "main-repo");
const linkedWorktree = join(workDir, "linked-worktree");
const origCwd = process.cwd();

process.env.PI_CODING_AGENT_DIR = agentDir;

function git(cwd, args) {
  const res = cp.execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  });
  return res;
}

// Prepare a real git repo and linked worktree with staged, unstaged, and untracked changes
// BEFORE installing the child_process spy and importing footer.ts.
cp.execFileSync("mkdir", ["-p", agentDir, mainRepo]);
git(mainRepo, ["init", "-b", "main"]);
git(mainRepo, ["config", "user.name", "Test User"]);
git(mainRepo, ["config", "user.email", "test@example.com"]);
writeFileSync(join(mainRepo, "tracked.txt"), "initial\n", "utf8");
git(mainRepo, ["add", "tracked.txt"]);
git(mainRepo, ["commit", "-m", "init"]);
git(mainRepo, ["worktree", "add", "-b", "wt-branch", linkedWorktree]);

writeFileSync(join(linkedWorktree, "tracked.txt"), "modified\n", "utf8");
writeFileSync(join(linkedWorktree, "staged.txt"), "staged\n", "utf8");
git(linkedWorktree, ["add", "staged.txt"]);
writeFileSync(join(linkedWorktree, "untracked.txt"), "untracked\n", "utf8");

// Spy on synchronous and asynchronous child_process APIs before importing footer.ts.
const origExecSync = cp.execSync;
const origExecFileSync = cp.execFileSync;
const origSpawnSync = cp.spawnSync;
const origExecFile = cp.execFile;
const origRealpathSync = fs.realpathSync;

const syncCalls = [];
const realpathSyncCalls = [];
const asyncExecFileCalls = [];
const pendingAsyncDone = [];

fs.realpathSync = function spiedRealpathSync(filePath, ...rest) {
  realpathSyncCalls.push(String(filePath));
  return origRealpathSync.call(this, filePath, ...rest);
};

cp.execSync = function spiedExecSync(command, ...rest) {
  syncCalls.push({ fn: "execSync", command: String(command) });
  return origExecSync.call(this, command, ...rest);
};
cp.execFileSync = function spiedExecFileSync(file, args, ...rest) {
  syncCalls.push({ fn: "execFileSync", file: String(file), args });
  return origExecFileSync.call(this, file, args, ...rest);
};
cp.spawnSync = function spiedSpawnSync(command, args, ...rest) {
  syncCalls.push({ fn: "spawnSync", command: String(command), args });
  return origSpawnSync.call(this, command, args, ...rest);
};
cp.execFile = function spiedExecFile(file, args, options, callback) {
  let cb = callback;
  let opts = options;
  if (typeof options === "function") {
    cb = options;
    opts = undefined;
  }
  asyncExecFileCalls.push({ file: String(file), args: Array.isArray(args) ? [...args] : [] });
  let resolveDone;
  pendingAsyncDone.push(new Promise((resolve) => {
    resolveDone = resolve;
  }));
  const wrappedCb = async (...cbArgs) => {
    try {
      return await cb?.(...cbArgs);
    } finally {
      resolveDone();
    }
  };
  return opts === undefined
    ? origExecFile.call(this, file, args, wrappedCb)
    : origExecFile.call(this, file, args, opts, wrappedCb);
};
syncBuiltinESMExports();

await import("../helpers/pi-sdk-resolver.mjs");

const { SessionManager } = await import("@earendil-works/pi-coding-agent");
const {
  footerIcons,
  getGitStatus,
  isInsideLinkedWorktree,
  registerFooter,
  resetModelShareState,
  resetStatsState,
} = await import("../../extensions/footer.ts");

after(() => {
  cp.execSync = origExecSync;
  cp.execFileSync = origExecFileSync;
  cp.spawnSync = origSpawnSync;
  cp.execFile = origExecFile;
  fs.realpathSync = origRealpathSync;
  syncBuiltinESMExports();
  process.chdir(origCwd);
  rmSync(workDir, { recursive: true, force: true });
});

test("cold render runs no synchronous git command and fills git fields after async refresh", async () => {
  process.chdir(linkedWorktree);
  resetStatsState();
  resetModelShareState();

  const manager = SessionManager.inMemory(linkedWorktree);
  const ctx = {
    cwd: linkedWorktree,
    mode: "tui",
    hasUI: true,
    model: { provider: "openai-codex", id: "gpt-6.1-sol", contextWindow: 204_800 },
    sessionManager: manager,
    getContextUsage: () => ({ tokens: 0, contextWindow: 204_800, percent: 0 }),
  };

  const handlers = new Map();
  let factory;
  ctx.ui = {
    setFooter(next) {
      factory = next;
    },
    notify() {},
  };
  const pi = {
    on(event, handler) {
      handlers.set(event, handler);
    },
    getThinkingLevel: () => "high",
  };
  registerFooter(pi);
  handlers.get("session_start")?.({}, ctx);
  assert.equal(typeof factory, "function");

  let renderRequests = 0;
  const footerData = {
    onBranchChange: () => () => {},
    getGitBranch: () => "wt-branch",
    getExtensionStatuses: () => new Map(),
  };
  const component = factory(
    {
      rows: 24,
      requestRender() {
        renderRequests++;
      },
    },
    { fg: (_t, s) => s },
    footerData,
  );

  try {
    realpathSyncCalls.length = 0;
    // 1. Cold first render must not run any synchronous child process.
    const coldLines = component.render(200);
    assert.deepEqual(syncCalls, [], "cold render must not invoke synchronous child processes");

    // Git fields are shown as not yet known on the cold render: no status indicators
    // and no linked-worktree icon yet.
    assert.ok(coldLines.length >= 1, "footer rendered at least one row");
    assert.ok(coldLines[0].includes(`${footerIcons.branch} wt-branch`), "cold render shows default branch icon");
    assert.ok(!coldLines[0].includes(footerIcons.worktree), "cold render does not yet show linked worktree icon");
    assert.doesNotMatch(coldLines[0], /●\d+|~\d+|U\d+/, "cold render omits not-yet-known git status counts");

    // Both async refreshes (status + worktree list) were started; status is
    // deferred one turn with setImmediate so the frame pays no spawn latency.
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(asyncExecFileCalls.length, 2, "cold render starts both async git refreshes");
    assert.ok(
      asyncExecFileCalls.some((c) => c.file === "git" && c.args.includes("status")),
      "started async git status",
    );
    assert.ok(
      asyncExecFileCalls.some((c) => c.file === "git" && c.args.includes("worktree")),
      "started async git worktree list",
    );

    // A second render while refreshes are in flight spawns no sync or duplicate async calls.
    component.render(200);
    assert.deepEqual(syncCalls, [], "second render while in flight runs no sync child processes");
    assert.equal(asyncExecFileCalls.length, 2, "second render while in flight does not duplicate async spawns");

    // 2. Wait for both async git commands to complete.
    await Promise.all(pendingAsyncDone);

    assert.ok(renderRequests >= 1, "async git refresh triggers tui.requestRender()");

    // 3. Re-render after async refresh: git fields are now filled in, still with zero sync calls.
    const warmLines = component.render(200);
    assert.deepEqual(syncCalls, [], "warm render invokes no synchronous child processes");
    assert.deepEqual(realpathSyncCalls, [], "async worktree refresh invokes no synchronous realpathSync");
    assert.ok(warmLines[0].includes(`${footerIcons.worktree} wt-branch`), "warm render shows linked worktree icon");
    assert.match(warmLines[0], /●1/, "warm render shows staged count");
    assert.match(warmLines[0], /~1/, "warm render shows unstaged count");
    assert.match(warmLines[0], /U1/, "warm render shows untracked count");

    assert.deepEqual(getGitStatus(), { staged: 1, unstaged: 1, untracked: 1, ahead: 0, behind: 0 });
    assert.equal(isInsideLinkedWorktree(), true);
  } finally {
    component.dispose?.();
    handlers.get("session_shutdown")?.({}, ctx);
  }
});
