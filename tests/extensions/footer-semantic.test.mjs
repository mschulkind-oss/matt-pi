// Verifies extensions/footer.ts emits a semantic metricsBar surface when
// uiCapabilities.semantic is true and falls back to ANSI lines otherwise.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const scratchBase = process.env.YOLO_DURABLE_DIR || tmpdir();
const agentDir = mkdtempSync(join(scratchBase, "footer-semantic-"));
process.env.PI_CODING_AGENT_DIR = agentDir;

await import("../helpers/pi-sdk-resolver.mjs");
const { SessionManager } = await import("@earendil-works/pi-coding-agent");
const { registerFooter, resetModelShareState, resetStatsState } = await import("../../extensions/footer.ts");

after(() => {
  rmSync(agentDir, { recursive: true, force: true });
});

function setupFooter({ semantic }) {
  resetStatsState();
  resetModelShareState();
  const handlers = new Map();
  const surfaces = new Map();
  let footerFactory;

  const ctx = {
    sessionManager: SessionManager.inMemory(),
    model: { provider: "anthropic", id: "claude-sonnet-4-6", contextWindow: 200_000 },
    getContextUsage: () => ({ tokens: 20_000, contextWindow: 200_000, percent: 10 }),
    hasUI: true,
    ui: {
      ...(semantic ? { uiCapabilities: { components: true, overlays: true, semantic: true } } : {}),
      setFooter(fn) {
        footerFactory = fn;
      },
      setSemanticSurface(key, slot, node) {
        if (node === undefined) surfaces.delete(key);
        else surfaces.set(key, { slot, node });
      },
      notify() {},
    },
  };

  const pi = {
    on(event, handler) {
      handlers.set(event, handler);
    },
    getThinkingLevel: () => "medium",
  };

  registerFooter(pi);
  handlers.get("session_start")?.({}, ctx);
  assert.equal(typeof footerFactory, "function");

  const theme = { fg: (_t, s) => s };
  const footerData = {
    onBranchChange: () => () => {},
    getGitBranch: () => "main",
    getExtensionStatuses: () => new Map([["mcp", "MCP: 2 servers enabled"]]),
  };
  const comp = footerFactory({ requestRender() {} }, theme, footerData);
  return { comp, surfaces };
}

test("footer.ts emits semantic metricsBar when uiCapabilities.semantic is true", () => {
  const { comp, surfaces } = setupFooter({ semantic: true });
  const lines = comp.render(120);
  assert.deepEqual(lines, [], "semantic footer should return empty ANSI lines");
  const surf = surfaces.get("custom-footer");
  assert.ok(surf, "expected custom-footer semantic surface");
  assert.equal(surf.slot, "footer");
  assert.equal(surf.node.kind, "metricsBar");
  assert.ok(surf.node.items.some((m) => m.id === "model" && m.value.includes("claude-sonnet-4-6")));
  assert.ok(surf.node.right.some((m) => m.id === "context" && m.value.includes("20k/195k")));
  comp.dispose();
  assert.equal(surfaces.has("custom-footer"), false, "dispose should clear semantic footer surface");
});

test("footer.ts falls back to ANSI lines when uiCapabilities.semantic is absent", () => {
  const { comp, surfaces } = setupFooter({ semantic: false });
  const lines = comp.render(120);
  assert.ok(lines.length > 0, "ANSI fallback should render non-empty lines");
  assert.equal(surfaces.size, 0, "ANSI fallback should not emit semantic surfaces");
  assert.ok(lines.join("\n").includes("claude-sonnet-4-6"));
  comp.dispose();
});
