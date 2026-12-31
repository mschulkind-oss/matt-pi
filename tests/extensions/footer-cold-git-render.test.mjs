// Verifies footer.ts never runs synchronous git commands on a cold semantic render
// and refreshes the semantic surface with linked-worktree/dirty data asynchronously.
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
  return cp.execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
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
  syncCalls.push({ fn: "spawnSync", command, args });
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
  pendingAsyncDone.push(new Promise((resolve) => { resolveDone = resolve; }));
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
const { DEFAULT_STATUS_BAR_CONFIG, parseGitPorcelainV2, planStatusBar, registerFooter } = await import("../../extensions/footer.ts");
const { renderSemanticNode } = await import(
  "../../forks/pi/packages/coding-agent/src/modes/interactive/components/semantic-surface.ts"
);
const theme = { fg: (_token, text) => text, bold: (text) => text };

function render(node, width = 200) {
  return renderSemanticNode(node, width, theme).lines;
}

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

test("cold semantic render runs no synchronous git command and updates after async refresh", async () => {
  process.chdir(linkedWorktree);
  const manager = SessionManager.inMemory(linkedWorktree);
  const handlers = new Map();
  const emissions = [];
  const ctx = {
    cwd: linkedWorktree,
    hasUI: true,
    model: { provider: "openai-codex", id: "gpt-6.1-sol", contextWindow: 204_800 },
    sessionManager: manager,
    getContextUsage: () => ({ tokens: 0, contextWindow: 204_800, percent: 0 }),
    ui: {
      setSemanticSurface(key, slot, node) {
        if (node) emissions.push({ key, slot, node });
      },
    },
  };
  registerFooter({ on: (event, handler) => handlers.set(event, handler), getThinkingLevel: () => "high" });
  handlers.get("session_start")?.({}, ctx);

  try {
    realpathSyncCalls.length = 0;
    assert.ok(emissions[0], "session_start emits before the cold git poll completes");
    const coldLines = render(emissions[0].node);
    assert.deepEqual(syncCalls, [], "cold render must not invoke synchronous child processes");
    assert.equal(coldLines.length, 1, "wide cold render outputs 1 row");
    assert.doesNotMatch(coldLines[0], /\[wt\]|●\d+|~\d+|U\d+/, "cold render omits unknown git status");

    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(asyncExecFileCalls.length, 1, "cold render starts git status first");
    assert.ok(asyncExecFileCalls[0].args.includes("--no-optional-locks"));
    assert.ok(asyncExecFileCalls[0].args.includes("status"));

    render(emissions[0].node);
    render(emissions[0].node);
    assert.deepEqual(syncCalls, []);
    assert.equal(asyncExecFileCalls.length, 1, "re-rendering while in flight does not duplicate git");

    while (pendingAsyncDone.length > 0) await Promise.all(pendingAsyncDone.splice(0));
    assert.equal(asyncExecFileCalls.length, 2, "rev-parse worktree check follows status");
    assert.ok(asyncExecFileCalls[1].args.includes("--no-optional-locks"));
    assert.deepEqual(realpathSyncCalls, []);
    const warmLines = render(emissions.at(-1).node);
    assert.deepEqual(syncCalls, [], "warm semantic render must not invoke synchronous child processes");
    assert.match(warmLines[0], /⎇ wt-branch \[wt\]/);
    assert.match(warmLines[0], /●1/);
    assert.match(warmLines[0], /~1/);
    assert.match(warmLines[0], /U1/);
  } finally {
    handlers.get("session_shutdown")?.({}, ctx);
  }
});

test("detached HEAD porcelain v2 parses to @<sha> and renders cleanly", () => {
  const gitSnap = parseGitPorcelainV2([
    "# branch.oid abcdef1234567890abcdef1234567890abcdef12",
    "# branch.head (detached)",
  ].join("\n"), false);
  assert.equal(gitSnap.branch, null);
  assert.equal(gitSnap.detachedSha, "abcdef1234567890abcdef1234567890abcdef12");
  const plan = planStatusBar({
    cwd: "/workspace/matt-pi",
    git: gitSnap,
    model: "claude-sonnet-4-6",
    thinkingLevel: "medium",
    context: { tokens: 20_000, windowSize: 200_000, percent: 10 },
    totals: { input: 1000, output: 500, cost: 0.01, compactions: 0 },
    statuses: [],
  }, 160, DEFAULT_STATUS_BAR_CONFIG);
  assert.match(render(plan.semanticNodes[0], 160).join("\n"), /@abcdef1/);
});

test("parseGitPorcelainV2 counts unmerged conflicts (u <XY>) and unstaged typechanges (T)", () => {
  const gitSnap = parseGitPorcelainV2([
    "# branch.head main",
    "u UU N... 100644 100644 100644 100644 111111 222222 333333 conflict.txt",
    "1 .T N... 100644 120000 120000 444444 555555 symlink-typechange",
  ].join("\n"), false);
  assert.equal(gitSnap.staged, 1);
  assert.equal(gitSnap.unstaged, 2);
});
