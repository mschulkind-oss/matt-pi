import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const scratchBase = process.env.YOLO_DURABLE_DIR || tmpdir();
const agentDir = mkdtempSync(join(scratchBase, "status-bar-test-"));
process.env.PI_CODING_AGENT_DIR = agentDir;

await import("../helpers/pi-sdk-resolver.mjs");
const mod = await import("../../extensions/footer.ts");
const { renderSemanticNode } = await import(
  "../../forks/pi/packages/coding-agent/src/modes/interactive/components/semantic-surface.ts"
);
const theme = { fg: (_token, text) => text, bold: (text) => text };

function renderPlan(plan, width) {
  assert.equal(plan.semanticNodes.length, 1);
  return renderSemanticNode(plan.semanticNodes[0], width, theme).lines;
}

after(() => {
  rmSync(agentDir, { recursive: true, force: true });
});

test("planStatusBar adapts 1 row >=140 cols, 2 rows <140 cols, and respects narrowMode", () => {
  const snap = {
    cwd: "/workspace/matt-pi",
    git: { branch: "feat/status-bar", linkedWorktree: true, staged: 2, unstaged: 1, untracked: 3, ahead: 1, behind: 0 },
    model: "claude-opus-4-6",
    thinkingLevel: "high",
    context: { tokens: 144_000, windowSize: 200_000, percent: 72 },
    totals: { input: 54_272, output: 4_096, cost: 0.55, compactions: 2 },
    statuses: [
      { key: "quota", text: "⚠ quota 85%", priority: "alert" },
      { key: "bg", text: "2 tasks", priority: "normal" },
    ],
  };

  const wide = mod.planStatusBar(snap, 160, mod.DEFAULT_STATUS_BAR_CONFIG);
  assert.equal(renderPlan(wide, 160).length, 1);
  assert.equal(wide.semanticNodes.length, 1);
  assert.equal(wide.semanticNodes[0].kind, "metricsBar");
  assert.equal(wide.semanticNodes[0].wideThresholdCols, 140);

  const mid = mod.planStatusBar(snap, 120, mod.DEFAULT_STATUS_BAR_CONFIG);
  assert.equal(renderPlan(mid, 120).length, 2);

  const collapsed = mod.planStatusBar(snap, 48, { ...mod.DEFAULT_STATUS_BAR_CONFIG, narrowMode: "collapse" });
  const collapsedLines = renderPlan(collapsed, 48);
  assert.ok(collapsedLines.length <= 2);
  const collapsedText = collapsedLines.join("\n");
  assert.match(collapsedText, /feat\/status-bar/);
  assert.match(collapsedText, /144k\/200k \(72%\)/);
  assert.match(collapsedText, /⚠ quota 85%/);

  const wrapped = mod.planStatusBar(snap, 48, { ...mod.DEFAULT_STATUS_BAR_CONFIG, narrowMode: "wrap" });
  assert.ok(renderPlan(wrapped, 48).length >= 2);
});

test("planStatusBar handles degenerate inputs cleanly", () => {
  const nonGit = mod.planStatusBar(
    {
      cwd: "/tmp/scratch",
      git: null,
      model: "gpt-5",
      thinkingLevel: "off",
      context: null,
      totals: { input: 0, output: 0, cost: 0, compactions: 0 },
      statuses: [],
    },
    120,
    mod.DEFAULT_STATUS_BAR_CONFIG,
  );
  const rendered = renderPlan(nonGit, 120).join("\n");
  assert.match(rendered, /—%/);
  assert.doesNotMatch(rendered, /NaN|↻0/);

  const detached = mod.planStatusBar(
    {
      cwd: "/workspace/matt-pi",
      git: { branch: null, detachedSha: "abcdef1234", linkedWorktree: false, staged: 0, unstaged: 0, untracked: 0, ahead: 0, behind: 0 },
      model: "gpt-5",
      thinkingLevel: "medium",
      context: { tokens: 184_000, windowSize: 200_000, percent: 92 },
      totals: { input: 1024, output: 512, cost: 0.04, compactions: 0 },
      statuses: [],
    },
    160,
    mod.DEFAULT_STATUS_BAR_CONFIG,
  );
  const detachedText = renderPlan(detached, 160).join("\n");
  assert.match(detachedText, /@abcdef1/);
  assert.doesNotMatch(detachedText, /●0|~0|U0|↑0|↓0/);
});

test("planStatusBar applies context tone bands and compaction visibility", () => {
  const base = {
    cwd: "/workspace/matt-pi",
    git: null,
    model: "claude-sonnet-4-6",
    thinkingLevel: "medium",
    totals: { input: 1000, output: 500, cost: 0.01, compactions: 0 },
    statuses: [],
  };
  const okPlan = mod.planStatusBar({ ...base, context: { tokens: 100_000, windowSize: 200_000, percent: 50 } }, 160, mod.DEFAULT_STATUS_BAR_CONFIG);
  const warnPlan = mod.planStatusBar({ ...base, context: { tokens: 150_000, windowSize: 200_000, percent: 75 } }, 160, mod.DEFAULT_STATUS_BAR_CONFIG);
  const errPlan = mod.planStatusBar({ ...base, context: { tokens: 184_000, windowSize: 200_000, percent: 92 }, totals: { ...base.totals, compactions: 3 } }, 160, mod.DEFAULT_STATUS_BAR_CONFIG);

  assert.deepEqual(
    errPlan.semanticNodes[0].right.map(({ id, priority }) => [id, priority]),
    [["model", 1], ["thinking", 2], ["context", 1], ["tokens", 4], ["cost", 3]],
  );
  for (const item of [...errPlan.semanticNodes[0].items, ...errPlan.semanticNodes[0].right]) {
    assert.ok(item.spans?.length > 0, `${item.id} should carry explicit spans`);
  }

  const okCtx = okPlan.semanticNodes[0].right.find((i) => i.id === "context");
  const warnCtx = warnPlan.semanticNodes[0].right.find((i) => i.id === "context");
  const errCtx = errPlan.semanticNodes[0].right.find((i) => i.id === "context");
  assert.equal(okCtx?.tone, "success");
  assert.equal(warnCtx?.tone, "warning");
  assert.equal(errCtx?.tone, "error");
  assert.doesNotMatch(okCtx?.value ?? "", /↻/);
  assert.match(errCtx?.value ?? "", /↻3/);
});

test("parseStatusBarConfig falls back per field on malformed input and loadStatusBarConfig reads only statusBar", () => {
  const cfg = mod.parseStatusBarConfig({ statusBar: { narrowMode: "bogus", compact: "yes", branchMaxLength: -5 } });
  assert.equal(cfg.narrowMode, "collapse");
  assert.equal(cfg.compact, false);
  assert.equal(cfg.branchMaxLength, 0);

  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({
      footer: { compact: true, branchMaxLength: 10 },
      archimedes: { sessionName: "legacy-ignored" },
      statusBar: { narrowMode: "wrap", compact: true, branchMaxLength: 24 },
    }),
    "utf8",
  );
  const loaded = mod.loadStatusBarConfig();
  assert.equal(loaded.narrowMode, "wrap");
  assert.equal(loaded.compact, true);
  assert.equal(loaded.branchMaxLength, 24);
});

test("STATUS_BAR_STORY_FIXTURES covers all required story states and widths", () => {
  assert.ok(mod.STATUS_BAR_STORY_FIXTURES);
  for (const name of ["idle", "streaming-pills", "context-warning-92", "dirty-worktree"]) {
    const fixture = mod.STATUS_BAR_STORY_FIXTURES[name];
    assert.ok(fixture, `missing story fixture ${name}`);
    for (const width of [48, 80, 120, 160]) {
      const planned = mod.planStatusBar(fixture.snapshot, width, mod.DEFAULT_STATUS_BAR_CONFIG);
      assert.ok(renderPlan(planned, width).length >= 1, `${name} @ ${width} should produce rows`);
      assert.equal(planned.semanticNodes[0]?.kind, "metricsBar");
    }
  }
});

test("registerFooter emits setSemanticSurface whenever the method is available", () => {
  const emitted = [];
  const handlers = new Map();
  const pi = { on: (e, h) => handlers.set(e, h), getThinkingLevel: () => "high" };
  mod.registerFooter(pi);
  const publishedStatuses = [];
  const ctx = {
    cwd: "/workspace/matt-pi",
    hasUI: true,
    model: { provider: "anthropic", id: "claude-opus-4-6", contextWindow: 200_000 },
    sessionManager: { getUsageTotals: () => ({ input: 1024, output: 512, cacheRead: 0, cacheWrite: 0, cost: 0.05 }), getCompactionCount: () => 0, getRevision: () => 1 },
    getContextUsage: () => ({ tokens: 20_000, contextWindow: 200_000, percent: 10 }),
    ui: {
      setStatus: (key, text) => publishedStatuses.push([key, text]),
      setSemanticSurface: (key, slot, node) => emitted.push({ key, slot, node }),
      notify: () => {},
    },
  };
  handlers.get("session_start")?.({}, ctx);
  assert.ok(emitted.some((e) => e.key === "status-bar" && e.slot === "footer" && e.node?.kind === "metricsBar"));
  ctx.ui.setStatus("quota", "⚠ rate-limit 12s");
  const latest = emitted.at(-1)?.node;
  assert.ok(latest.items.some((item) => item.id === "status-quota" && item.value === "⚠ rate-limit 12s"));
  assert.deepEqual(publishedStatuses, [["quota", "⚠ rate-limit 12s"]], "the host status publisher still runs");
  ctx.ui.setStatus("quota", undefined);
  assert.ok(!emitted.at(-1)?.node.items.some((item) => item.id === "status-quota"), "clearing a pill republishes the semantic footer");

  const freshCtx = { ...ctx };
  handlers.get("turn_end")?.({}, freshCtx);
  const afterTurnEnd = emitted.length;
  freshCtx.ui.setStatus("quota", "fresh-context update");
  assert.ok(emitted.length > afterTurnEnd, "a fresh event context still republishes status updates immediately");
  assert.ok(emitted.at(-1)?.node.items.some((item) => item.id === "status-quota" && item.value === "fresh-context update"));
  freshCtx.ui.setStatus("quota", undefined);
  assert.ok(!emitted.at(-1)?.node.items.some((item) => item.id === "status-quota"), "fresh-context status clearing republishes immediately");
  handlers.get("session_shutdown")?.({}, freshCtx);
  assert.equal(emitted.at(-1)?.node, undefined);
});
