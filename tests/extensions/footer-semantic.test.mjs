// Verifies footer.ts emits and clears a semantic metricsBar unconditionally when
// setSemanticSurface is available, without depending on the legacy footer API.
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
const { renderSemanticNode } = await import(
  "../../forks/pi/packages/coding-agent/src/modes/interactive/components/semantic-surface.ts"
);
const theme = { fg: (_token, text) => text, bold: (text) => text };

after(() => rmSync(agentDir, { recursive: true, force: true }));

test("footer.ts emits semantic metricsBar without a semantic capability flag", () => {
  const handlers = new Map();
  const surfaces = new Map();
  const ctx = {
    cwd: "/workspace/matt-pi",
    sessionManager: SessionManager.inMemory(),
    model: { provider: "anthropic", id: "claude-sonnet-4-6", contextWindow: 200_000 },
    getContextUsage: () => ({ tokens: 20_000, contextWindow: 200_000, percent: 10 }),
    hasUI: true,
    ui: {
      setSemanticSurface(key, slot, node) {
        if (node === undefined) surfaces.delete(key);
        else surfaces.set(key, { slot, node });
      },
    },
  };
  registerFooter({ on: (event, handler) => handlers.set(event, handler), getThinkingLevel: () => "medium" });
  handlers.get("session_start")?.({}, ctx);

  const surf = surfaces.get("status-bar");
  assert.ok(surf);
  assert.equal(surf.slot, "footer");
  assert.equal(surf.node.kind, "metricsBar");
  assert.equal(surf.node.wideThresholdCols, 140);
  assert.equal(surf.node.narrowMode, "collapse");
  assert.ok(surf.node.right.some((m) => m.id === "model" && m.value.includes("claude-sonnet-4-6")));
  assert.ok(surf.node.right.some((m) => m.id === "context" && m.value.includes("20k/200k (10%)")));
  assert.ok(surf.node.right.some((m) => m.id === "tokens"));
  assert.ok(surf.node.right.some((m) => m.id === "cost"));
  assert.ok(surf.node.right.every((m) => Array.isArray(m.spans) && m.spans.length > 0));
  assert.match(renderSemanticNode(surf.node, 120, theme).lines.join("\n"), /claude-sonnet-4-6/);

  handlers.get("session_shutdown")?.({}, ctx);
  assert.equal(surfaces.has("status-bar"), false);
});
