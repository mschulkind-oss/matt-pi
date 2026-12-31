import test from "node:test";
import assert from "node:assert/strict";
import { baseConfig, createFakeCtx as createCtx, setupHookTest } from "./test-helpers.ts";

function createFakeCtx(entries: any[] = [], overrides: Record<string, unknown> = {}) {
  return createCtx(entries, { mode: "rpc", ...overrides });
}

test("OFF denies a call unless explicitly approved once, without classification", async () => {
  const ctx = createFakeCtx();
  let prompts = 0;
  (ctx.ui as any).select = async () => { prompts++; return "Deny"; };
  const h = await setupHookTest({ config: baseConfig({ enabled: false }), ctx });
  const result = await h.emit("tool_call", { toolName: "read", input: { path: "README.md" } }, ctx) as any;
  assert.equal(result?.block, true);
  assert.equal(prompts, 1);
  assert.equal(h.classifierCalls, 0);
});

import { parseToolPattern } from "../extensions/auto-mode.ts";
import { approvalPages, approvalText, APPROVE_ONCE, MANUAL_TIMEOUT_MS, requestManualApproval } from "../extensions/auto-mode/matt-pi/manual.ts";
import { restoreState } from "../extensions/auto-mode/state.ts";
const call = { toolName: "read", input: { path: "README.md" } };
const blocked = (result: any) => assert.equal(result?.block, true);

for (const response of [undefined, "Deny", "Approve", true]) {
  test(`manual rejects nonapproval ${String(response)}`, async () => {
    const ctx = createFakeCtx();
    (ctx.ui as any).select = async () => response;
    const h = await setupHookTest({ config: baseConfig({ enabled: false }), ctx });
    blocked(await h.emit("tool_call", call, ctx));
    assert.equal(h.classifierCalls, 0);
    assert.equal(h.entries.at(-1).data.recentDenials[0].kind, "manual-denied");
  });
}

test("manual approves all tool names once, ignores ask/allow/fast paths, and counts decisions", async () => {
  const ctx = createFakeCtx();
  let prompts = 0;
  ctx.ui.confirm = async () => { throw new Error("unexpected ask"); };
  (ctx.ui as any).select = async (_title: string, choices: string[], opts: any) => {
    if (!choices.includes("Next input page")) prompts++;
    assert.equal(choices[0], "Deny");
    assert.ok(opts.timeout > 0 && opts.timeout <= MANUAL_TIMEOUT_MS);
    assert.equal(opts.signal.aborted, false);
    return choices.includes("Next input page") ? "Next input page" : APPROVE_ONCE;
  };
  const h = await setupHookTest({ config: baseConfig({ enabled: false,
    allowInsideWorkingDirectory: true,
    permissionAllow: [parseToolPattern("read(*)")!],
    permissionAsk: [parseToolPattern("read(*)")!, parseToolPattern("read")!],
  }), ctx });
  const cases = [call, call,
    { toolName: "bash", input: { command: "echo safe" } },
    { toolName: "write", input: { path: "foo", content: "bar" } },
    { toolName: "edit", input: { path: "foo", oldText: "bar", newText: "baz" } },
    ...["mcp", "workflow", "subagent", "unknown"].map(toolName => ({ toolName, input: {} })),
  ];
  for (const c of cases) assert.equal(await h.emit("tool_call", c, ctx), undefined);
  assert.equal(prompts, cases.length);
  assert.equal(h.classifierCalls, 0);
  const state = h.entries.at(-1).data;
  assert.equal(state.checkedActions, cases.length);
  assert.equal(state.classifierAllowed, 0);
  assert.equal(state.classifierDenied, 0);
  assert.equal(state.lastReason, "Approved once by user");
});

for (const [name, config, event] of [
  ["permission", { permissionDeny: [parseToolPattern("read")!] }, call],
  ["hard deny", {}, { toolName: "bash", input: { command: "rm -rf /" } }],
  ["safety controls", {}, { toolName: "write", input: { path: ".pi/automode.local.json", content: "{}" } }],
  ["path", { deniedPaths: ["*/secret*"] }, { toolName: "read", input: { path: "secret.env" } }],
  ["recursive search", { deniedPaths: ["/tmp/project/secret*"] }, { toolName: "grep", input: { path: "/tmp/project", pattern: "x" } }],
] as const) {
  test(`OFF retains ${name} without prompting`, async () => {
    const ctx = createFakeCtx();
    let prompts = 0;
    (ctx.ui as any).select = async () => { prompts++; return APPROVE_ONCE; };
    const h = await setupHookTest({ config: baseConfig({ ...config, enabled: false }), ctx });
    blocked(await h.emit("tool_call", event, ctx));
    assert.equal(prompts, 0);
    assert.equal(h.classifierCalls, 0);
  });
}

for (const mode of ["print", "json"]) {
  test(`OFF fails closed in ${mode}`, async () => {
    const ctx = createFakeCtx([], { hasUI: false, mode });
    const h = await setupHookTest({ config: baseConfig({ enabled: false }), ctx });
    blocked(await h.emit("tool_call", call, ctx));
  });
}

test("missing selection UI and throwing selection UI deny", async () => {
  for (const select of [undefined, async () => { throw new Error("UI broken"); }]) {
    const ctx = createFakeCtx();
    (ctx.ui as any).select = select;
    const h = await setupHookTest({ config: baseConfig({ enabled: false }), ctx });
    blocked(await h.emit("tool_call", call, ctx));
  }
});

test("abort closes an unresponsive approval; late approval cannot unlock", async () => {
  const controller = new AbortController();
  const ctx = createFakeCtx([], { signal: controller.signal });
  let respond!: (value: string) => void;
  (ctx.ui as any).select = () => new Promise(resolve => { respond = resolve; });
  const h = await setupHookTest({ config: baseConfig({ enabled: false }), ctx });
  const result = h.emit("tool_call", call, ctx);
  await new Promise(resolve => setImmediate(resolve)); // Wait until the queued dialog mounts.
  controller.abort();
  blocked(await result);
  respond(APPROVE_ONCE);
});

for (const command of ["on", "reload", "reset", "off"]) {
  test(`pending approval is invalidated by ${command}`, async () => {
    const ctx = createFakeCtx();
    let respond!: (value: string) => void;
    (ctx.ui as any).select = () => new Promise(resolve => { respond = resolve; });
    const h = await setupHookTest({ config: baseConfig({ enabled: false }), ctx });
    const pending = h.emit("tool_call", call, ctx);
    await new Promise(resolve => setImmediate(resolve));
    await h.commands.get("automode")!.handler(command, ctx);
    if (command === "on") await h.commands.get("automode")!.handler("off", ctx);
    blocked(await pending);
    respond(APPROVE_ONCE);
  });
}

for (const event of ["session_shutdown", "session_before_tree", "session_before_switch", "session_before_fork", "model_select"]) {
  test(`pending approval is invalidated by ${event}`, async () => {
    const ctx = createFakeCtx();
    (ctx.ui as any).select = () => new Promise(() => {});
    const h = await setupHookTest({ config: baseConfig({ enabled: false }), ctx });
    const pending = h.emit("tool_call", call, ctx);
    await h.emit(event, {}, ctx);
    blocked(await pending);
    if (event === "session_shutdown") assert.equal(h.entries.length, 0, "stale decision must not persist into replaced runtime");
    else assert.equal(h.entries.at(-1).data.blockedActions, 1);
  });
}

test("pending classifier result cannot grant after OFF then ON", async () => {
  let respond!: (result: any) => void;
  const h = await setupHookTest({ classifier: () => new Promise(resolve => { respond = resolve; }) });
  const pending = h.emit("tool_call", { toolName: "unknown", input: {} }, h.ctx);
  await h.commands.get("automode")!.handler("off", h.ctx);
  await h.commands.get("automode")!.handler("on", h.ctx);
  respond({ decision: "allow", tier: "allow", reason: "late allow" });
  blocked(await pending);
  assert.equal(h.entries.at(-1).data.classifierAllowed, 0);
});

test("restoration uses active branch, rejects malformed state, supports old false", () => {
  const entry = (data: any) => ({ type: "custom", customType: "pi-automode-state", data });
  for (const data of [null, false, [], { enabledOverride: "true" }, { enabledOverride: false }]) {
    assert.equal(restoreState(createFakeCtx([entry(data)]) as any).enabledOverride, false);
  }
  const ctx = createFakeCtx([entry({ enabledOverride: true }), entry({ enabledOverride: false })]);
  ctx.sessionManager.getBranch = () => [entry({ enabledOverride: true })];
  assert.equal(restoreState(ctx as any).enabledOverride, true);
  ctx.sessionManager.getBranch = () => [];
  assert.equal(restoreState(ctx as any).enabledOverride, undefined);
});

test("tree and session replacement restore branch posture, reset/reload preserve overrides", async () => {
  const h = await setupHookTest();
  await h.commands.get("automode")!.handler("off", h.ctx);
  for (const command of ["reset", "reload"]) {
    await h.commands.get("automode")!.handler(command, h.ctx);
    assert.equal(h.entries.at(-1).data.enabledOverride, false);
  }
  const branch = createFakeCtx([{ type: "custom", customType: "pi-automode-state", data: { enabledOverride: false } }], { hasUI: false });
  for (const event of ["session_tree", "session_start"]) {
    await h.emit(event, {}, branch);
    blocked(await h.emit("tool_call", call, branch));
  }
  await h.emit("session_start", { reason: "new" }, createFakeCtx());
  assert.equal(await h.emit("tool_call", call, h.ctx), undefined);
});

test("owned inspection is exempt but same-name impostor is gated", async () => {
  const h = await setupHookTest({ config: baseConfig({ enabled: false }) });
  const event = { toolName: "automode_inspect", input: { action: "status" } };
  assert.equal(await h.emit("tool_call", event, h.ctx), undefined);
  h.tools.get("automode_inspect")!.sourceInfo.path = "/other/extension.ts";
  blocked(await h.emit("tool_call", event, h.ctx));
});

test("large/control input is losslessly viewable in paginated RPC selectors", async () => {
  const input = { content: "x".repeat(8000) + "\x1b[31m\u202eEND", edits: [{ newText: "full edit" }] };
  const text = approvalText("write", "/tmp/project", input);
  assert.ok(!text.includes("\x1b"));
  assert.ok(!text.includes("\u202e"));
  assert.match(text, /\\u001b/);
  assert.match(text, /\\u202e/);
  const pages = approvalPages(text);
  assert.ok(pages.length > 1);
  assert.equal(pages.join("").replaceAll("\n", ""), text.replaceAll("\n", ""));
  for (const mode of ["rpc"]) {
    const ctx = createFakeCtx([], { mode });
    let viewed = 0;
    (ctx.ui as any).select = async (title: string, choices: string[]) => {
      assert.ok(title.includes(pages[viewed++]));
      return choices.includes("Next input page") ? "Next input page" : APPROVE_ONCE;
    };
    assert.equal(await requestManualApproval(ctx as any, text, new AbortController().signal), true);
    assert.equal(viewed, pages.length);
  }
});

test("disconnected UI times out even when it ignores options", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const ctx = createFakeCtx([], { mode: "rpc" });
  (ctx.ui as any).select = () => new Promise(() => {});
  const pending = requestManualApproval(ctx as any, "input", new AbortController().signal);
  t.mock.timers.tick(MANUAL_TIMEOUT_MS);
  assert.equal(await pending, false);
});

test("sequential sibling preflights need independent grants; denial has no preapproval effect", async () => {
  const ctx = createFakeCtx();
  const responses = [APPROVE_ONCE, "Deny"];
  let prompts = 0, effects = 0;
  (ctx.ui as any).select = async () => responses[prompts++];
  const h = await setupHookTest({ config: baseConfig({ enabled: false }), ctx });
  // Pi documents sequential preflight before parallel execution. Model that
  // boundary explicitly: no synthetic tool effects until every hook has returned.
  const results = [];
  for (const event of [call, call]) {
    results.push(await h.emit("tool_call", event, ctx));
    assert.equal(effects, 0);
  }
  for (const result of results) if (!(result as any)?.block) effects++;
  assert.equal(prompts, 2);
  assert.equal(effects, 1);
});

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
test("manual outcomes log explicit kinds without classifier usage", async () => {
  const dir = mkdtempSync(join(tmpdir(), "automode-manual-log-"));
  try {
    const ctx = createFakeCtx([], { sessionFile: join(dir, "session.jsonl") });
    const responses = [APPROVE_ONCE, "Deny"];
    (ctx.ui as any).select = async () => responses.shift();
    const h = await setupHookTest({ config: baseConfig({ enabled: false, log: { enabled: true, classifierIo: false } }), ctx });
    await h.emit("tool_call", call, ctx);
    blocked(await h.emit("tool_call", call, ctx));
    const logs = readFileSync(join(dir, "session-pi-automode.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(logs.map(e => [e.type, e.kind, e.outcome]), [
      ["decision", "manual-approved", "allow"], ["decision", "manual-denied", "block"],
    ]);
    assert.equal(h.classifierCalls, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("approval before the final input page is rejected without retry", async () => {
  const ctx = createFakeCtx();
  let prompts = 0;
  (ctx.ui as any).select = async () => { prompts++; return APPROVE_ONCE; };
  assert.equal(await requestManualApproval(ctx as any, "x".repeat(2000), new AbortController().signal), false);
  assert.equal(prompts, 1);
});
