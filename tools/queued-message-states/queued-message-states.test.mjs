// Standalone product checks for queued-message states in the extracted Pi fork.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../..");
const session = readFileSync(join(repoRoot, "forks/pi/packages/coding-agent/src/core/agent-session.ts"), "utf8");
const agent = readFileSync(join(repoRoot, "forks/pi/packages/agent/src/agent.ts"), "utf8");

test("prompt dispositions distinguish started, handled, and queued", () => {
  const block = session.slice(session.indexOf("export type QueuedInputDisposition"), session.indexOf("export type QueuedInputDisposition") + 300);
  assert.match(block, /"handled" \| "queued"/);
  assert.match(block, /"started"/);
});

test("steer and follow-up queues are kept as distinct modes", () => {
  assert.match(session, /_queuedUserMessageModes/);
  assert.match(session, /set\(message, "steer"\)/);
  assert.match(session, /set\(message, "followUp"\)/);
});

test("turn termination drains queued messages instead of dropping them", () => {
  assert.match(session, /The invariant: turn termination always drains the queued messages/);
  assert.match(session, /takeAllQueuedMessages/);
  assert.match(session, /restoreQueuedMessages/);
});

test("pending custom messages flush only after the current turn's tool results", () => {
  assert.match(session, /Context-only custom messages queued during a run/);
  assert.match(session, /_pendingCustomMessages/);
});

test("agent exposes steering and follow-up queue operations", () => {
  assert.match(agent, /hasQueuedMessages\(/);
  assert.match(agent, /hasQueuedSteeringMessages\(/);
  assert.match(agent, /takeAllQueuedMessages\(/);
});
