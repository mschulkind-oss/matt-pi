// Verifies that footer.ts never runs synchronous git commands on a cold render:
// 1. A cold render spawns zero synchronous child processes (execSync, execFileSync, spawnSync)
//    and zero realpathSync calls, renders fallback branch without worktree/dirty counts, and
//    defers async git polling via setImmediate.
// 2. All git invocations pass --no-optional-locks.
// 3. Repeated renders while refreshes are in flight do not spawn duplicate git processes.
// 4. Once async refreshes finish, the footer requests a redraw and renders the linked-worktree
//    badge and dirty counts; detached HEAD renders @<7-char-sha>.
//
// Run: node --test tests/extensions/footer-cold-git-render.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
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
  return cp.execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  });
}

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
  DEFAULT_STATUS_BAR_CONFIG,
  parseGitPorcelainV2,
  planStatusBar,
  registerFooter,
  renderStatusBarAnsi,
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
    const coldLines = component.render(200);
    assert.deepEqual(syncCalls, [], "cold render must not invoke synchronous child processes");
    assert.equal(coldLines.length, 1, "wide cold render outputs 1 row");
    assert.match(coldLines[0], /⎇ wt-branch/, "cold render shows branch");
    assert.doesNotMatch(coldLines[0], /\[wt\]/, "cold render does not yet show linked worktree badge");
    assert.doesNotMatch(coldLines[0], /●\d+|~\d+|U\d+/, "cold render omits not-yet-known git status counts");

    // First async git status starts after setImmediate
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(asyncExecFileCalls.length, 1, "cold render starts git status first");
    assert.ok(asyncExecFileCalls[0].args.includes("--no-optional-locks"), "git status must pass --no-optional-locks");
    assert.ok(asyncExecFileCalls[0].args.includes("status"));

    // Second render while in flight spawns no sync or duplicate async calls
    component.render(200);
    assert.deepEqual(syncCalls, [], "second render while in flight runs no sync child processes");
    assert.equal(asyncExecFileCalls.length, 1, "second render while in flight does not duplicate async spawns");

    // Wait for status and subsequent rev-parse worktree check
    while (pendingAsyncDone.length > 0) {
      const batch = pendingAsyncDone.splice(0);
      await Promise.all(batch);
    }

    assert.equal(asyncExecFileCalls.length, 2, "rev-parse worktree check follows status");
    assert.ok(asyncExecFileCalls[1].args.includes("--no-optional-locks"), "rev-parse must pass --no-optional-locks");
    assert.ok(renderRequests >= 1, "async git refresh triggers tui.requestRender()");

    const warmLines = component.render(200);
    assert.deepEqual(syncCalls, [], "warm render invokes no synchronous child processes");
    assert.deepEqual(realpathSyncCalls, [], "warm render invokes no synchronous realpathSync");
    assert.match(warmLines[0], /⎇ wt-branch \[wt\]/, "warm render shows linked worktree badge");
    assert.match(warmLines[0], /●1/, "warm render shows staged count");
    assert.match(warmLines[0], /~1/, "warm render shows unstaged count");
    assert.match(warmLines[0], /U1/, "warm render shows untracked count");
  } finally {
    component.dispose?.();
    handlers.get("session_shutdown")?.({}, ctx);
  }
});

test("detached HEAD porcelain v2 parses to @<sha> and renders cleanly", () => {
  const porcelain = [
    "# branch.oid abcdef1234567890abcdef1234567890abcdef12",
    "# branch.head (detached)",
  ].join("\n");
  const gitSnap = parseGitPorcelainV2(porcelain, false);
  assert.equal(gitSnap.branch, null);
  assert.equal(gitSnap.detachedSha, "abcdef1234567890abcdef1234567890abcdef12");

  const plan = planStatusBar(
    {
      cwd: "/workspace/matt-pi",
      git: gitSnap,
      model: "claude-sonnet-4-6",
      thinkingLevel: "medium",
      context: { tokens: 20_000, windowSize: 200_000, percent: 10 },
      totals: { input: 1000, output: 500, cost: 0.01, compactions: 0 },
      statuses: [],
    },
    160,
    DEFAULT_STATUS_BAR_CONFIG,
  );
  const rendered = renderStatusBarAnsi(plan.rows, 160).join("\n");
  assert.match(rendered, /@abcdef1/);
});
