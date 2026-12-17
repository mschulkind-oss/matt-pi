// Verifies extensions/footer.ts emits a semantic metricsBar surface under key
// "status-bar" when uiCapabilities.semantic is true (without calling setFooter)
// and falls back to calm 24-bit ANSI lines via setFooter otherwise.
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
const { registerFooter } = await import("../../extensions/footer.ts");

after(() => {
  rmSync(agentDir, { recursive: true, force: true });
});

function setupFooter({ semantic }) {
  const handlers = new Map();
  const surfaces = new Map();
  let footerFactory;
  let setFooterCalls = 0;

  const ctx = {
    cwd: "/workspace/matt-pi",
    sessionManager: SessionManager.inMemory(),
    model: { provider: "anthropic", id: "claude-sonnet-4-6", contextWindow: 200_000 },
    getContextUsage: () => ({ tokens: 20_000, contextWindow: 200_000, percent: 10 }),
    hasUI: true,
    ui: {
      ...(semantic ? { uiCapabilities: { components: true, overlays: true, semantic: true } } : {}),
      setFooter(fn) {
        setFooterCalls++;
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

  let comp;
  if (!semantic) {
    assert.equal(typeof footerFactory, "function");
    const theme = { fg: (_t, s) => s };
    const footerData = {
      onBranchChange: () => () => {},
      getGitBranch: () => "main",
      getExtensionStatuses: () => new Map([["mcp", "MCP: 2 servers enabled"]]),
    };
    comp = footerFactory({ requestRender() {} }, theme, footerData);
  }

  return {
    comp,
    surfaces,
    getSetFooterCalls: () => setFooterCalls,
    shutdown: () => handlers.get("session_shutdown")?.({}, ctx),
  };
}

test("footer.ts emits semantic metricsBar when uiCapabilities.semantic is true", () => {
  const { surfaces, getSetFooterCalls, shutdown } = setupFooter({ semantic: true });
  assert.equal(getSetFooterCalls(), 0, "semantic mode must not call setFooter");
  const surf = surfaces.get("status-bar");
  assert.ok(surf, "expected status-bar semantic surface");
  assert.equal(surf.slot, "footer");
  assert.equal(surf.node.kind, "metricsBar");
  assert.ok(surf.node.items.some((m) => m.id === "model" && m.value.includes("claude-sonnet-4-6")));
  assert.ok(surf.node.right.some((m) => m.id === "context" && m.value.includes("20k/200k (10%)")));
  shutdown();
  assert.equal(surfaces.has("status-bar"), false, "session_shutdown should clear semantic footer surface");
});

test("footer.ts falls back to ANSI lines when uiCapabilities.semantic is absent", () => {
  const { comp, surfaces, getSetFooterCalls, shutdown } = setupFooter({ semantic: false });
  assert.equal(getSetFooterCalls(), 1);
  const lines = comp.render(120);
  assert.ok(lines.length > 0, "ANSI fallback should render non-empty lines");
  assert.equal(surfaces.size, 0, "ANSI fallback should not emit semantic surfaces");
  assert.ok(lines.join("\n").includes("claude-sonnet-4-6"));
  comp.dispose();
  shutdown();
});
