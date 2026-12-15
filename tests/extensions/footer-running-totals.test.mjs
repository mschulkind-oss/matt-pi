// Verifies footer.ts session accounting across both host generations:
// 1. Running-totals Pi builds (patch/pi 54175817b6+): footer.ts reads cumulative
//    token/cost totals, latest cache-hit rate, compaction count, model token
//    shares, and active-branch context usage from SessionManager / ExtensionContext
//    in O(1), invoking getEntries(), getBranch(), and buildSessionProjection() zero
//    times across cold renders, warm redraws, appends, compactions, and branches.
// 2. Older Pi builds without running totals: footer.ts falls back to the existing
//    getEntries() / getBranch() walk and renders identical frames.
//
// Run: node --test tests/extensions/footer-running-totals.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const scratchBase = process.env.YOLO_DURABLE_DIR || tmpdir();
const agentDir = mkdtempSync(join(scratchBase, "footer-running-totals-"));
process.env.PI_CODING_AGENT_DIR = agentDir;

await import("../helpers/pi-sdk-resolver.mjs");

const { SessionManager } = await import("@earendil-works/pi-coding-agent");
const {
  getContextWindowInfo,
  getTokenUsageStats,
  registerFooter,
  resetModelShareState,
  resetStatsState,
} = await import("../../extensions/footer.ts");

after(() => {
  rmSync(agentDir, { recursive: true, force: true });
});

function fullUsage({ input = 0, output = 0, cacheRead = 0, cacheWrite = 0, cost = 0 }) {
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: input + output + cacheRead + cacheWrite,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
  };
}

function writeFooterMetrics(metrics) {
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({ footer: { metrics } }),
    "utf8",
  );
}

function mountFooter(ctx, statuses = new Map()) {
  resetStatsState();
  resetModelShareState();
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
    getThinkingLevel() {
      return "high";
    },
  };
  registerFooter(pi);
  handlers.get("session_start")?.({}, ctx);
  assert.equal(typeof factory, "function", "registerFooter should install a footer factory");
  const footerData = {
    onBranchChange: () => () => {},
    getGitBranch: () => "main",
    getExtensionStatuses: () => statuses,
  };
  const component = factory({ rows: 24, requestRender() {} }, { fg: (_t, s) => s }, footerData);
  return {
    render(width) {
      const savedNow = Date.now;
      Date.now = () => 1_780_000_000_000;
      try {
        return component.render(width);
      } finally {
        Date.now = savedNow;
      }
    },
    dispose() {
      component.dispose?.();
      handlers.get("session_shutdown")?.({}, ctx);
    },
  };
}

function populateSession(manager) {
  manager.appendSessionInfo("Running Totals Check");
  const rootId = manager.appendMessage({
    role: "user",
    content: "inspect token totals",
    timestamp: 1_780_000_000_000,
  });
  manager.appendMessage({
    role: "assistant",
    api: "openai-responses",
    provider: "openai-codex",
    model: "gpt-6.1-sol",
    content: [{ type: "text", text: "first reply" }],
    usage: fullUsage({ input: 40_960, output: 2_048, cacheRead: 122_880, cacheWrite: 0, cost: 0.42 }),
    stopReason: "stop",
    timestamp: 1_780_000_001_000,
  });
  manager.appendMessage({
    role: "toolResult",
    toolCallId: "call-1",
    toolName: "read",
    content: [{ type: "text", text: "file contents" }],
    isError: false,
    usage: fullUsage({ input: 1_024, output: 512, cacheRead: 0, cacheWrite: 0, cost: 0.03 }),
    timestamp: 1_780_000_002_000,
  });
  manager.appendUsage(
    "auxiliary",
    "openrouter",
    "deepseek/deepseek-r1",
    fullUsage({ input: 10_240, output: 1_024, cacheRead: 30_720, cacheWrite: 1_024, cost: 0.08 }),
    undefined,
    { advanceLeaf: false },
  );
  manager.appendCompaction(
    "compacted earlier turns",
    rootId,
    165_888,
    undefined,
    false,
    fullUsage({ input: 2_048, output: 512, cacheRead: 0, cacheWrite: 0, cost: 0.02 }),
  );
  return { rootId };
}

test("reads pi running totals and context usage with zero history walks on render", () => {
  writeFooterMetrics(["input", "output", "cacheRead", "cacheWrite", "cost", "cacheHit"]);
  const manager = SessionManager.inMemory("/workspace/project");
  const { rootId } = populateSession(manager);

  const walkCounts = { getEntries: 0, getBranch: 0, buildSessionProjection: 0 };
  const origGetEntries = manager.getEntries.bind(manager);
  const origGetBranch = manager.getBranch.bind(manager);
  const origProjection = manager.buildSessionProjection.bind(manager);
  manager.getEntries = (...args) => {
    walkCounts.getEntries++;
    return origGetEntries(...args);
  };
  manager.getBranch = (...args) => {
    walkCounts.getBranch++;
    return origGetBranch(...args);
  };
  manager.buildSessionProjection = (...args) => {
    walkCounts.buildSessionProjection++;
    return origProjection(...args);
  };

  const contextWindow = 204_800; // 200k binary (200 * 1024)
  const statuses = new Map([["pi-automode", "AUTO"]]);
  const ctx = {
    cwd: "/workspace/project",
    mode: "tui",
    hasUI: true,
    model: { provider: "openai-codex", id: "gpt-6.1-sol", contextWindow },
    sessionManager: manager,
    getContextUsage() {
      const tokens = manager.getContextTokensForDisplay();
      return {
        tokens,
        contextWindow,
        percent: tokens === null ? null : (tokens / contextWindow) * 100,
      };
    },
  };

  const footer = mountFooter(ctx, statuses);
  try {
    // Immediately after compaction with no post-compaction assistant usage,
    // context tokens are unknown ("?") while cumulative totals and ↻1 are live.
    const postCompactionLines = footer.render(200);
    assert.deepEqual(walkCounts, { getEntries: 0, getBranch: 0, buildSessionProjection: 0 });
    assert.equal(postCompactionLines.length, 5, "2 fixed rows + 2 models + 1 unattributed row");
    assert.match(postCompactionLines[1], /\? ↻1/);
    // input = 40960 + 1024 + 10240 + 2048 = 54272 (53k)
    // output = 2048 + 512 + 1024 + 512 = 4096 (4.0k)
    // cacheRead = 122880 + 30720 = 153600 (150k)
    // cacheWrite = 1024 (1.0k)
    // cost = 0.42 + 0.03 + 0.08 + 0.02 = $0.55
    // latest assistant cacheHit = 122880 / (40960 + 122880 + 0) = 75.0%
    assert.match(postCompactionLines[1], /↑53k/);
    assert.match(postCompactionLines[1], /↓4\.0k/);
    assert.match(postCompactionLines[1], /R150k/);
    assert.match(postCompactionLines[1], /W1\.0k/);
    assert.match(postCompactionLines[1], /\$0\.55/);
    assert.match(postCompactionLines[1], /CH75\.0%/);
    // 162k / 208k = 77.9%, 42k / 208k = 20.2%, 4k / 208k = 1.9%
    assert.match(postCompactionLines[2], /openai-codex\/gpt-6\.1-sol.*77\.9%/);
    assert.match(postCompactionLines[3], /openrouter\/deepseek\/deepseek-r1.*20\.2%/);
    assert.match(postCompactionLines[4], /unattributed.*1\.9%/);

    // Warm redraws across status ticks and widths still never walk history.
    for (let frame = 0; frame < 20; frame++) {
      statuses.set("tick", `t=${frame}`);
      footer.render(frame % 2 === 0 ? 200 : 120);
    }
    assert.deepEqual(walkCounts, { getEntries: 0, getBranch: 0, buildSessionProjection: 0 });

    // Appending a post-compaction assistant turn updates context, totals, cacheHit, and shares in O(1).
    manager.appendMessage({
      role: "assistant",
      api: "openai-responses",
      provider: "openrouter",
      model: "deepseek/deepseek-r1",
      content: [{ type: "text", text: "post-compaction reply" }],
      usage: fullUsage({ input: 20_480, output: 1_024, cacheRead: 20_480, cacheWrite: 0, cost: 0.1 }),
      stopReason: "stop",
      timestamp: 1_780_000_005_000,
    });
    const updatedLines = footer.render(200);
    assert.deepEqual(walkCounts, { getEntries: 0, getBranch: 0, buildSessionProjection: 0 });
    assert.match(updatedLines[1], /41k\/200k ↻1/);
    assert.match(updatedLines[1], /↑73k/);
    assert.match(updatedLines[1], /↓5\.0k/);
    assert.match(updatedLines[1], /R170k/);
    assert.match(updatedLines[1], /\$0\.65/);
    assert.match(updatedLines[1], /CH50\.0%/);

    // Direct exported helpers also use running totals without touching getEntries().
    const directStats = getTokenUsageStats(ctx);
    assert.equal(directStats.totalInput, 74_752);
    assert.equal(directStats.totalOutput, 5_120);
    const directContext = getContextWindowInfo(ctx);
    assert.equal(directContext.tokens, 41_984);
    assert.equal(directContext.windowSize, contextWindow);
    assert.deepEqual(walkCounts, { getEntries: 0, getBranch: 0, buildSessionProjection: 0 });

    // Branching to an ancestor without compaction updates ↻0 without walking history.
    manager.branch(rootId);
    const branchedLines = footer.render(200);
    assert.deepEqual(walkCounts, { getEntries: 0, getBranch: 0, buildSessionProjection: 0 });
    assert.match(branchedLines[1], /↻0/);
  } finally {
    footer.dispose();
  }
});

test("falls back to the existing history walk on a pi build without running totals", () => {
  writeFooterMetrics(["input", "output", "cacheRead", "cacheWrite", "cost", "cacheHit"]);
  const referenceManager = SessionManager.inMemory("/workspace/project");
  populateSession(referenceManager);
  referenceManager.appendMessage({
    role: "assistant",
    api: "openai-responses",
    provider: "openrouter",
    model: "deepseek/deepseek-r1",
    content: [{ type: "text", text: "post-compaction reply" }],
    usage: fullUsage({ input: 20_480, output: 1_024, cacheRead: 20_480, cacheWrite: 0, cost: 0.1 }),
    stopReason: "stop",
    timestamp: 1_780_000_005_000,
  });

  const snapshotEntries = [...referenceManager.getEntries()];
  const snapshotBranch = [...referenceManager.getBranch()];
  const contextWindow = 204_800;
  const referenceTokens = referenceManager.getContextTokensForDisplay();

  let legacyGetEntriesCalls = 0;
  let legacyGetBranchCalls = 0;
  const legacyEntries = [...snapshotEntries];
  const legacySessionManager = {
    getSessionId: () => referenceManager.getSessionId(),
    getLeafId: () => legacyEntries.at(-1)?.id ?? null,
    getSessionName: () => referenceManager.getSessionName(),
    getEntries: () => {
      legacyGetEntriesCalls++;
      return legacyEntries;
    },
    getBranch: () => {
      legacyGetBranchCalls++;
      return snapshotBranch;
    },
  };

  const runningCtx = {
    cwd: "/workspace/project",
    mode: "tui",
    hasUI: true,
    model: { provider: "openai-codex", id: "gpt-6.1-sol", contextWindow },
    sessionManager: referenceManager,
    getContextUsage: () => ({
      tokens: referenceTokens,
      contextWindow,
      percent: (referenceTokens / contextWindow) * 100,
    }),
  };
  let legacyGetContextUsageCalls = 0;
  const legacyCtx = {
    cwd: "/workspace/project",
    mode: "tui",
    hasUI: true,
    model: { provider: "openai-codex", id: "gpt-6.1-sol", contextWindow },
    sessionManager: legacySessionManager,
    getContextUsage: () => {
      legacyGetContextUsageCalls++;
      return {
        tokens: referenceTokens,
        contextWindow,
        percent: (referenceTokens / contextWindow) * 100,
      };
    },
  };

  const runningFooter = mountFooter(runningCtx);
  const runningFrames = new Map();
  try {
    for (const width of [80, 120, 160, 200]) {
      runningFrames.set(width, runningFooter.render(width));
    }
  } finally {
    runningFooter.dispose();
  }

  const legacyFooter = mountFooter(legacyCtx);
  try {
    for (const width of [80, 120, 160, 200]) {
      assert.deepEqual(
        legacyFooter.render(width),
        runningFrames.get(width),
        `fallback walk at width ${width} should match running-totals render`,
      );
    }
    assert.ok(legacyGetEntriesCalls > 0, "legacy sessionManager must walk getEntries()");
    assert.ok(legacyGetBranchCalls > 0, "legacy sessionManager must walk getBranch()");
    assert.equal(legacyGetContextUsageCalls, 1, "legacy getContextUsage() remains cached across warm frames");

    // Appending a new assistant turn on the legacy walk updates totals and cacheHit.
    legacyEntries.push({
      id: "legacy-next",
      type: "message",
      message: {
        role: "assistant",
        provider: "openai-codex",
        model: "gpt-6.1-sol",
        usage: {
          input: 10_240,
          output: 2_048,
          cacheRead: 30_720,
          cacheWrite: 0,
          cost: { total: 0.2 },
        },
      },
    });
    const afterAppend = legacyFooter.render(200);
    assert.match(afterAppend[1], /↑83k/);
    assert.match(afterAppend[1], /↓7\.0k/);
    assert.match(afterAppend[1], /R200k/);
    assert.match(afterAppend[1], /\$0\.85/);
    assert.match(afterAppend[1], /CH75\.0%/);
  } finally {
    legacyFooter.dispose();
  }
});
