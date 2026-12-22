import test from "node:test";
import assert from "node:assert/strict";
import { ManualApprovalQueue, requestManualApproval } from "../extensions/auto-mode/matt-pi/manual.ts";
import { createFakeCtx } from "./test-helpers.ts";

test("TUI without custom UI denies instead of falling back to clipped selector", async () => {
  const ctx = createFakeCtx(); let calls = 0;
  (ctx.ui as any).select = async () => { calls++; return "Approve once"; };
  assert.equal(await requestManualApproval(ctx as any, "input", new AbortController().signal), false);
  assert.equal(calls, 0);
});
test("cancelled queued dialogs never mount or receive another call's decision", async () => {
  const queue = new ManualApprovalQueue(); let respond!: (v: "once") => void;
  const first = queue.run(new AbortController().signal, () => new Promise(resolve => { respond = resolve; }));
  await new Promise(resolve => setImmediate(resolve));
  const controller = new AbortController(); let mounted = false;
  const second = queue.run(controller.signal, async () => { mounted = true; return "once"; });
  controller.abort(); assert.equal(await second, "deny"); respond("once");
  assert.equal(await first, "once");
  assert.equal(await queue.run(new AbortController().signal, async () => "deny"), "deny");
  assert.equal(mounted, false);
});
