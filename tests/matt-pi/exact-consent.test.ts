import test from "node:test";
import assert from "node:assert/strict";
import { ExactSessionConsent, actionIdentity, registryIdentity } from "../../extensions/auto-mode/matt-pi/exact-consent.ts";
const tools = [{ name: "bash", description: "shell", parameters: { type: "object" },
  sourceInfo: { source: "builtin", path: "builtin:bash", scope: "temporary", origin: "top-level" } }];
const call = { toolName: "bash", input: { command: "echo a", timeout: 1 } };
test("lossless exact grants, delimiters do not collide and ambiguous registry refuses reuse", () => {
  const grants = new ExactSessionConsent();
  const id = actionIdentity(call, "/root", {}, tools)!;
  assert.ok(id); grants.add(id); assert.equal(grants.has(id), true);
  for (const [event, cwd, policy, registry] of [
    [{ ...call, input: { command: "echo a", timeout: 2 } }, "/root", {}, tools],
    [call, "/else", {}, tools], [call, "/root", { denied: true }, tools],
    [call, "/root", {}, [{ ...tools[0], annotations: { destructiveHint: true } }]],
  ] as const) assert.equal(grants.has(actionIdentity(event, cwd, policy, registry)!), false);
  assert.notEqual(actionIdentity({ toolName: "bash", input: { command: "a|b" } }, "c", {}, tools),
    actionIdentity({ toolName: "bash", input: { command: "a" } }, "b|c", {}, tools));
  assert.equal(actionIdentity(call, "/root", {}, [...tools, ...tools]), undefined);
  assert.equal(actionIdentity(call, "/root", {}, [{ ...tools[0], sourceInfo: { source: "sdk" } }]), undefined);
  assert.equal(actionIdentity(call, "/root", {}, []), undefined);
  const before = registryIdentity(tools); tools[0].description += " changed";
  assert.notEqual(registryIdentity(tools), before);
  grants.clear(); assert.equal(grants.has(id), false);
});
test("definition metadata cannot collide through hidden schema fields or undefined omission", () => {
  const first = { ...tools[0], parameters: Object.defineProperty({ type: "object" }, "~kind", { value: "Object" }) };
  const second = { ...tools[0], parameters: Object.defineProperty({ type: "object" }, "~kind", { value: "Other" }) };
  assert.notEqual(registryIdentity([first]), registryIdentity([second]));
  assert.notEqual(registryIdentity([{ ...tools[0], exposure: undefined }]), registryIdentity(tools));
  assert.throws(() => registryIdentity([{ ...tools[0], parameters: { validate() {} } }]));
});
import { exactJson } from "../../extensions/auto-mode/matt-pi/donor-ui.ts";
test("sparse arrays with extra properties and inherited toJSON cannot omit input", () => {
  const extended: any[] = new Array(1); (extended as any).foo = "omitted";
  assert.throws(() => exactJson(extended));
  class OmittingArray extends Array { toJSON() { return []; } }
  assert.throws(() => exactJson(new OmittingArray("omitted")));
  assert.equal(exactJson(["complete", null]), '["complete",null]');
});
