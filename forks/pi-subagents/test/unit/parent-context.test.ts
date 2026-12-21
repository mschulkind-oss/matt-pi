import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import type { ParentWake } from "../../src/shared/parent-wake.ts";
import { describe, it } from "node:test";
import { cleanupOldArtifacts } from "../../src/shared/artifacts.ts";
import { convertToLlm, SessionManager } from "@earendil-works/pi-coding-agent";
import { retainParentText, utf8Head } from "../../src/shared/parent-context.ts";
import { finalizeToolResult } from "../../src/extension/tool-result.ts";
import { formatAsyncStartedMessage } from "../../src/runs/background/async-execution.ts";
import registerSubagentNotify, { buildCompletionDetails, createCompletionSendRegistry, formatSingleCompletion } from "../../src/runs/background/notify.ts";

function notifierHarness(batched = false) {
	const messages: any[] = [];
	const timers = new Map<unknown, () => void>();
	const notifier = registerSubagentNotify({
		// SAFETY: the notifier only subscribes/unsubscribes; this inert bus implements those methods.
		events: { on() {}, off() {} } as any,
		sendMessage(message: Parameters<ParentWake["sendMessage"]>[0]) { messages.push(message); return true; },
		// Upstream's held-parent contract: this harness delivers wakes, so no run is held.
		isHeld: () => false,
	}, { currentSessionId: "parent-context", completionOwnerId: "context-owner" }, { batchConfig: { enabled: batched }, sendRegistry: createCompletionSendRegistry(), timers: {
		setTimeout(handler) { const key = {}; timers.set(key, handler); return key; },
		clearTimeout(key) { timers.delete(key); },
	} });
	return { notifier, messages, flush() { [...timers.values()][0]?.(); } };
}

const largeText = "Observed result 😀\n".repeat(3000) + "END OF COMPLETE REPORT";
const baseCompletion = { id: "context-report", sessionId: "parent-context", completionOwnerId: "context-owner", success: true, agent: "worker", summary: largeText };

describe("parent model-context payloads", () => {
	it("keeps launch reminders under 600 bytes in either runtime", () => {
		for (const interactive of [true, false]) {
			const text = formatAsyncStartedMessage("Async: worker [id]", interactive);
			assert.ok(Buffer.byteLength(text) < 600);
			assert.match(text, /no.*poll|not.*poll/i);
			assert.match(text, /completion wakes|auto-drains|native completion|native notification/i);
		}
	});

	it("bounds only successful public execution text while retaining full UI details and a readable artifact", () => {
		const details = { mode: "single", runId: "real-run", results: [{ exitCode: 0, outputReference: "/saved/report.md", structuredOutput: { complete: largeText } }] };
		const original = { content: [{ type: "text" as const, text: largeText }], details };
		const result = finalizeToolResult(original);
		assert.ok(Buffer.byteLength(result.content[0]!.text!) < 10 * 1024);
		assert.equal(original.content[0]!.text, largeText, "do not mutate original/internal results");
		const saved = result.details.parentContext!;
		assert.equal(fs.readFileSync(saved.fullTextPath, "utf8"), largeText);
		assert.match(result.content[0]!.text!, /Preview only/);
		assert.match(result.content[0]!.text!, /Read with offset\/limit/);
		assert.match(result.content[0]!.text!, /real-run/);
		assert.match(result.content[0]!.text!, /\/saved\/report\.md/);
		assert.equal(result.details.results[0]!.structuredOutput.complete, largeText);
		assert.equal(finalizeToolResult(original, true), original, "explicit artifacts:false keeps full inline text without a new file");
		assert.ok(!result.content[0]!.text!.includes("�"));
		fs.unlinkSync(saved.fullTextPath);
	});

	it("preserves explicit management results and error/attention evidence", () => {
		for (const details of [
			{ mode: "management", results: [] },
			{ mode: "single", results: [{ exitCode: 1 }] },
			{ mode: "workflow", results: [{ exitCode: 0, interrupted: true }] },
		]) {
			const result = { content: [{ type: "text" as const, text: largeText }], details };
			assert.equal(finalizeToolResult(result), result);
		}
		assert.throws(() => finalizeToolResult({ content: [{ type: "text", text: largeText }], details: {}, isError: true }), /END OF COMPLETE REPORT/);
	});

	it("bounds successful native notice previews, saves the full notice and keeps delivery behavior", async () => {
		const { notifier, messages } = notifierHarness();
		try {
			assert.equal(await notifier.deliver(baseCompletion), true);
			const message = messages[0];
			assert.ok(Buffer.byteLength(message.content) < 4096);
			assert.equal(message.display, false);
			assert.equal(message.details.parentContext.fullText, formatSingleCompletion(buildCompletionDetails(baseCompletion)));
			assert.equal(fs.readFileSync(message.details.parentContext.fullTextPath, "utf8"), message.details.parentContext.fullText);
			assert.match(message.content, /Preview only/);
			assert.match(message.content, /Completion run IDs: context-report/);
			const session = SessionManager.inMemory();
			session.appendMessage({ role: "custom", ...message, timestamp: 1 });
			const projected = convertToLlm(session.buildSessionContext().messages);
			assert.ok(JSON.stringify(session.getEntries()).includes("END OF COMPLETE REPORT"), "raw replay retains full text");
			assert.ok(!JSON.stringify(projected).includes("END OF COMPLETE REPORT"), "SDK model projection excludes notice details");
			fs.unlinkSync(message.details.parentContext.fullTextPath);
		} finally { notifier.dispose(); }
	});

	it("retains every workflow child status and reference while bounding preview prose", async () => {
		const { notifier, messages } = notifierHarness();
		const completion = { ...baseCompletion, agent: "workflow", mode: "workflow", results: Array.from({ length: 12 }, (_, i) => ({
			runId: `child-${i}`, workflowKey: `key-${i}`, success: true, output: largeText, outputReference: `/saved/child-${i}.md`,
		})) };
		try {
			assert.equal(await notifier.deliver(completion), true);
			const message = messages[0];
			assert.ok(Buffer.byteLength(message.content) < 12 * 1024, "metadata is retained rather than clipped to a global byte cap");
			for (let i = 0; i < 12; i++) {
				assert.ok(message.content.includes(`key=key-${i} run=child-${i} status=completed`));
				assert.ok(message.content.includes(`/saved/child-${i}.md`));
			}
			assert.equal(message.details.runs.length, 1);
			assert.equal(message.details.runs[0].childOutputs.length, 12);
			fs.unlinkSync(message.details.parentContext.fullTextPath);
		} finally { notifier.dispose(); }
	});

	it("saves owner-only files and falls back when storage is unavailable", () => {
		const dir = mkdtempSync(join(tmpdir(), "parent-context-"));
		try {
			const record = retainParentText(largeText, dir)!;
			assert.equal(fs.readFileSync(record.fullTextPath, "utf8"), largeText);
			if (process.platform !== "win32") assert.equal(fs.statSync(record.fullTextPath).mode & 0o777, 0o600);
			fs.utimesSync(record.fullTextPath, 1, 1);
			cleanupOldArtifacts(dir, 7);
			assert.equal(fs.existsSync(record.fullTextPath), false, "existing retention cleanup owns these files");
			const blocked = join(dir, "not-a-directory");
			fs.writeFileSync(blocked, "blocked");
			assert.equal(retainParentText(largeText, blocked), undefined);
			for (let budget = 1; budget < 25; budget++) {
				const prefix = utf8Head("abc😀é中文xyz", budget);
				assert.ok(Buffer.byteLength(prefix) <= budget);
				assert.ok(!prefix.includes("�"));
			}
		} finally { rmSync(dir, { recursive: true, force: true }); }
	});

	it("preserves full public and notice payloads if the extra artifact cannot be saved", async () => {
		const originalMkdir = fs.mkdirSync;
		const { notifier, messages } = notifierHarness();
		try {
			// SAFETY: fault injection keeps the real method's call signature; this replacement always throws.
			fs.mkdirSync = (() => { throw new Error("storage unavailable"); }) as typeof fs.mkdirSync;
			syncBuiltinESMExports();
			const result = { content: [{ type: "text" as const, text: largeText }], details: { mode: "single", results: [] } };
			assert.equal(finalizeToolResult(result), result);
			assert.equal(await notifier.deliver(baseCompletion), true);
			assert.ok(messages[0].content.startsWith(formatSingleCompletion(buildCompletionDetails(baseCompletion))), "the full notice is not reduced");
			assert.equal(messages[0].details.parentContext, undefined);
		} finally { fs.mkdirSync = originalMkdir; syncBuiltinESMExports(); notifier.dispose(); }
	});

	it("keeps batched notice membership and full grouped text recoverable", async () => {
		const { notifier, messages, flush } = notifierHarness(true);
		try {
			const delivery = Promise.all([notifier.deliver(baseCompletion), notifier.deliver({ ...baseCompletion, id: "other-run", agent: "other-worker" })]);
			flush();
			assert.deepEqual(await delivery, [true, true]);
			assert.equal(messages.length, 1);
			assert.match(messages[0].content, /Background tasks completed \(2\)/);
			assert.match(messages[0].content, /context-report, other-run/);
			assert.ok(Buffer.byteLength(messages[0].content) < 4096);
			assert.equal(messages[0].details.parentContext.fullText.match(/END OF COMPLETE REPORT/g).length, 2);
			fs.unlinkSync(messages[0].details.parentContext.fullTextPath);
		} finally { notifier.dispose(); }
	});

	it("never reduces failed, paused, uncollected or watchdog notice evidence", async () => {
		for (const extra of [
			{ success: false },
			{ parentContextDisabled: true },
			{ source: "foreground" },
			{ results: [{ success: true, output: largeText, outputSaveError: "disk full" }] },
			{ success: false, interrupted: true },
			{ mode: "workflow", agent: "workflow", results: [{ runId: "uncollected", detached: true }] },
			{ watchdog: { warnings: [{ importance: "high", severity: "concern", summary: "Look closer", evidence: "e", recommendedAction: "r" }] } },
		]) {
			const { notifier, messages } = notifierHarness();
			try {
				// SAFETY: each fixture supplies exactly the notification fields needed by its branch.
				const completion = { ...baseCompletion, ...extra } as any;
				assert.equal(await notifier.deliver(completion), true);
				assert.ok(messages[0].content.startsWith(formatSingleCompletion(buildCompletionDetails(completion))), "the full notice is not reduced");
			} finally { notifier.dispose(); }
		}
	});
});
