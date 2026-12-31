import test from "node:test";
import assert from "node:assert/strict";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { promptForClassifierModel } from "../extensions/auto-mode/model-selector.ts";

type Captured = { key: string; node: any; options: any };

function model(provider: string, id: string) {
  return { provider, id } as any;
}

function makeCtx(options: {
  hasUI?: boolean;
  models?: any[];
  dialog?: "absent" | ((key: string, node: any, opts: any) => Promise<unknown>);
  captured?: Captured[];
}): ExtensionContext {
  const ui: Record<string, unknown> = {};
  if (options.dialog && options.dialog !== "absent") {
    const dialog = options.dialog;
    ui.requestSemanticDialog = (key: string, node: any, opts: any) => {
      options.captured?.push({ key, node, options: opts });
      return dialog(key, node, opts);
    };
  }
  return {
    hasUI: options.hasUI ?? true,
    ui,
    modelRegistry: {
      getAvailable: () => options.models ?? [],
    },
  } as unknown as ExtensionContext;
}

test("emits a sorted semantic picker with current-model marker and provider detail", async () => {
  const captured: Captured[] = [];
  const ctx = makeCtx({
    models: [model("openai", "gpt-5"), model("anthropic", "claude-sonnet"), model("google", "gemini-pro")],
    dialog: async () => "anthropic/claude-sonnet",
    captured,
  });

  const result = await promptForClassifierModel(ctx, "anthropic/claude-sonnet");

  assert.equal(result, "anthropic/claude-sonnet");
  assert.equal(captured.length, 1);
  const { node, options } = captured[0];
  assert.equal(node.kind, "picker");
  assert.equal(node.placeholder, "Type to filter models...");
  assert.deepEqual(
    node.items.map((item: any) => item.label),
    ["claude-sonnet", "gemini-pro", "gpt-5"],
  );
  const claude = node.items[0];
  assert.deepEqual(claude, {
    id: "anthropic/claude-sonnet",
    label: "claude-sonnet",
    detail: "[anthropic]",
    checked: true,
    badge: "\u2713",
  });
  const gpt = node.items[2];
  assert.equal(gpt.id, "openai/gpt-5");
  assert.equal(gpt.checked, false);
  assert.equal(gpt.badge, undefined);
  assert.equal(options.title, "Select classifier model");
});

test("cancellation resolves undefined", async () => {
  const ctx = makeCtx({
    models: [model("openai", "gpt-5")],
    dialog: async () => undefined,
  });
  assert.equal(await promptForClassifierModel(ctx), undefined);
});

test("rejects with explicit Error when UI is present but requestSemanticDialog is missing", async () => {
  const ctx = makeCtx({ models: [model("openai", "gpt-5")], dialog: "absent" });
  await assert.rejects(
    promptForClassifierModel(ctx),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /requestSemanticDialog/);
      assert.match(err.message, /\/automode model <provider\/model>/);
      return true;
    },
  );
});

test("no-UI resolves undefined without opening a dialog", async () => {
  const captured: Captured[] = [];
  const ctx = makeCtx({
    hasUI: false,
    models: [model("openai", "gpt-5")],
    dialog: async () => "openai/gpt-5",
    captured,
  });
  assert.equal(await promptForClassifierModel(ctx), undefined);
  assert.equal(captured.length, 0);
});

test("empty model list resolves undefined without opening a dialog", async () => {
  const captured: Captured[] = [];
  const ctx = makeCtx({ models: [], dialog: async () => "x", captured });
  assert.equal(await promptForClassifierModel(ctx), undefined);
  assert.equal(captured.length, 0);
});
