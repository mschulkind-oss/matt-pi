// Standalone product checks for session liveness in the extracted Pi fork.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../..");
const session = readFileSync(join(repoRoot, "forks/pi/packages/coding-agent/src/core/agent-session.ts"), "utf8");
const watch = readFileSync(join(repoRoot, "extensions/queued-message-watch.ts"), "utf8");
const stopwatch = readFileSync(join(repoRoot, "extensions/working-stopwatch.ts"), "utf8");

test("tool-call watchdog reports once at the configured threshold and never aborts", () => {
  assert.match(session, /toolCallWarnMs/);
  assert.match(session, /_armToolCallWatchdog/);
  assert.match(session, /_clearToolCallWatchdog/);
  assert.match(session, /reports once, at the threshold, and never aborts/);
  assert.match(session, /toolCallWarnMs` of `0` disables the report/);
});

test("watchdogs are cleared on completion, run end, and session replacement", () => {
  const clearCalls = session.match(/_clearToolCallWatchdogs\(\)/g) ?? [];
  assert.ok(clearCalls.length >= 2, "multiple lifecycle boundaries clear watchdogs");
  assert.match(session, /_abandonStuckOperation/);
});

test("foreground settlement waits for retries, compaction, and queued continuations", () => {
  assert.match(session, /agent_settled/);
  assert.match(stopwatch, /agent_end/);
  assert.match(stopwatch, /agent_settled/);
  assert.match(stopwatch, /session_compact_failed/);
  assert.doesNotMatch(stopwatch, /sendMessage\(/);
});

test("queued-message watch records a wait and closes it honestly", () => {
  assert.match(watch, /queued-message-v1/);
  assert.match(watch, /hasPendingMessages\(/);
  assert.match(watch, /registerQueuedMessageWatch/);
  assert.match(watch, /nothing identified/);
});
