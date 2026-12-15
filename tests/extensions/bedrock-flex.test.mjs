import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const source = join(root, "extensions/bedrock-flex.ts");
const js = stripTypeScriptTypes(readFileSync(source, "utf8"), { mode: "strip" });
const mod = await import(`data:text/javascript;base64,${Buffer.from(js).toString("base64")}`);

const converse = (modelId, extra = {}) => ({ modelId, messages: [{ role: "user", content: [{ text: "hi" }] }], ...extra });

test("every Kimi K3 and K3.1 inference profile is flex-only; other models are not", () => {
  for (const id of [
    "global.moonshotai.kimi-k3",
    "global.moonshotai.kimi-k3.1",
    "us.moonshotai.kimi-k3.1",
    "us.moonshotai.kimi-k3",
    "moonshotai.kimi-k3",
    "arn:aws:bedrock:us-east-1:123:inference-profile/global.moonshotai.kimi-k3",
  ]) assert.equal(mod.isFlexOnly(id), true, id);
  for (const id of [
    "global.openai.gpt-6-luna",
    "global.anthropic.claude-opus-5-5",
    "moonshotai.kimi-k2.5",
    "global.moonshotai.kimi-k3.5",
    "global.moonshotai.kimi-k3.10",
    undefined,
  ]) assert.equal(mod.isFlexOnly(id), false, String(id));
});

test("a Kimi K3 Converse payload gains the flex tier, as a copy", () => {
  const payload = converse("global.moonshotai.kimi-k3", { inferenceConfig: { maxTokens: 64 } });
  const out = mod.withFlexTier(payload);
  assert.deepEqual(out.serviceTier, { type: "flex" });
  assert.deepEqual(out.inferenceConfig, { maxTokens: 64 });
  assert.equal(payload.serviceTier, undefined, "the original payload is not mutated");
});

test("another tier named on a Kimi K3 payload is replaced by flex", () => {
  const out = mod.withFlexTier(converse("us.moonshotai.kimi-k3", { serviceTier: { type: "default" } }));
  assert.deepEqual(out.serviceTier, { type: "flex" });
});

test("everything else is left unchanged (undefined)", () => {
  assert.equal(mod.withFlexTier(converse("global.openai.gpt-6.1-sol")), undefined);
  assert.equal(mod.withFlexTier(converse("global.moonshotai.kimi-k3", { serviceTier: { type: "flex" } })), undefined);
  assert.equal(mod.withFlexTier({ modelId: "global.moonshotai.kimi-k3" }), undefined, "not Converse-shaped");
  assert.equal(mod.withFlexTier({ model: "moonshotai.kimi-k3", messages: [] }), undefined, "another provider's shape");
  assert.equal(mod.withFlexTier(null), undefined);
});

test("the extension hooks before_provider_request and registers itself for child sessions", () => {
  const handlers = new Map();
  const key = Symbol.for("pi.optional-child-extensions.v1");
  const before = globalThis[key];
  delete globalThis[key];
  try {
    mod.default({ on: (name, fn) => handlers.set(name, fn) });
    const handler = handlers.get("before_provider_request");
    assert.ok(handler);
    assert.deepEqual(handler({ type: "before_provider_request", payload: converse("global.moonshotai.kimi-k3") }).serviceTier, { type: "flex" });
    assert.equal(handler({ type: "before_provider_request", payload: converse("global.openai.gpt-6-luna") }), undefined);
    // Loaded from a data: URL here, so there is no file path to register; the registrar is tested directly.
    const target = {};
    mod.registerForChildren("/abs/bedrock-flex.ts", target);
    mod.registerForChildren("/other/path.ts", target);
    assert.deepEqual([...target[key]], [["bedrock-flex", { path: "/abs/bedrock-flex.ts" }]]);
    const shared = new Map([["other", { path: "/x.ts" }]]);
    mod.registerForChildren("/abs/bedrock-flex.ts", { [key]: shared });
    assert.equal(shared.size, 2, "an existing registry is extended, not replaced");
  } finally {
    if (before === undefined) delete globalThis[key]; else globalThis[key] = before;
  }
});
