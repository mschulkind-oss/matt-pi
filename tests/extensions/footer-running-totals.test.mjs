// Verifies footer.ts session accounting across both host generations:
// 1. Running-totals Pi builds: footer.ts reads cumulative token/cost totals,
//    compaction count, and active-branch context usage from SessionManager /
//    ExtensionContext in O(1), invoking getEntries(), getBranch(), and
//    buildSessionProjection() zero times across cold renders, warm redraws,
//    appends, compactions, and branches.
// 2. Older Pi builds without running totals: footer.ts falls back to
//    getEntries() / getBranch() and renders identical frames.
//
// Run: node --test tests/extensions/footer-running-totals.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const scratchBase = process.env.YOLO_DURABLE_DIR || tmpdir();
const agentDir = mkdtempSync(join(scratchBase, "footer-running-totals-"));
process.env.PI_CODING_AGENT_DIR = agentDir;

await import("../helpers/pi-sdk-resolver.mjs");

const { SessionManager } = await import("@earendil-works/pi-coding-agent");
const { registerFooter } = await import("../../extensions/footer.ts");
const { renderSemanticNode } = await import(
  "../../forks/pi/packages/coding-agent/src/modes/interactive/components/semantic-surface.ts"
);
const semanticTheme = { fg: (_token, text) => text, bold: (text) => text };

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

function mountFooter(ctx) {
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ statusBar: { narrowMode: "collapse" } }), "utf8");
  const handlers = new Map();
  let currentNode;
  ctx.ui = {
    setSemanticSurface(key, slot, node) {
      if (key === "status-bar" && slot === "footer") currentNode = node;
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
  assert.equal(currentNode?.kind, "metricsBar", "registerFooter should emit a semantic footer");
  return {
    render(width) {
      assert.equal(currentNode?.kind, "metricsBar");
      return renderSemanticNode(currentNode, width, semanticTheme).lines;
    },
    refresh() {
      handlers.get("model_select")?.({}, ctx);
    },
    dispose() {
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

  const contextWindow = 204_800;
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

  const footer = mountFooter(ctx);
  try {
    // Immediately after compaction with no post-compaction assistant usage,
    // context is unknown ("—%") while cumulative totals and ↻1 are live.
    const postCompactionLines = footer.render(200);
    assert.deepEqual(walkCounts, { getEntries: 0, getBranch: 0, buildSessionProjection: 0 });
    assert.equal(postCompactionLines.length, 1, "wide >=140 cols renders 1 row");
    assert.match(postCompactionLines[0], /—% ↻1/);
    assert.match(postCompactionLines[0], /↑54k/);
    assert.match(postCompactionLines[0], /↓4\.1k/);
    assert.match(postCompactionLines[0], /\$0\.55/);

    // Warm redraws across status ticks and widths still never walk history.
    for (let frame = 0; frame < 20; frame++) {
      statuses.set("tick", `t=${frame}`);
      footer.render(frame % 2 === 0 ? 200 : 120);
    }
    assert.deepEqual(walkCounts, { getEntries: 0, getBranch: 0, buildSessionProjection: 0 });

    // Appending a post-compaction assistant turn updates context, totals, and cost in O(1).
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
    footer.refresh();
    const updatedLines = footer.render(200);
    assert.deepEqual(walkCounts, { getEntries: 0, getBranch: 0, buildSessionProjection: 0 });
    assert.match(updatedLines[0], /42k\/205k \(21%\) ↻1/);
    assert.match(updatedLines[0], /↑75k/);
    assert.match(updatedLines[0], /↓5\.1k/);
    assert.match(updatedLines[0], /\$0\.65/);

    // Branching to an ancestor without compaction hides ↻0 without walking history.
    manager.branch(rootId);
    footer.refresh();
    const branchedLines = footer.render(200);
    assert.deepEqual(walkCounts, { getEntries: 0, getBranch: 0, buildSessionProjection: 0 });
    assert.doesNotMatch(branchedLines[0], /↻0/);
  } finally {
    footer.dispose();
  }
});

test("falls back to the history walk on a pi build without running totals", () => {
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

    // Appending a new assistant turn on the legacy walk updates totals.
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
    legacyFooter.refresh();
    const afterAppend = legacyFooter.render(200);
    assert.match(afterAppend[0], /↑85k/);
    assert.match(afterAppend[0], /↓7\.2k/);
    assert.match(afterAppend[0], /\$0\.85/);
  } finally {
    legacyFooter.dispose();
  }
});
