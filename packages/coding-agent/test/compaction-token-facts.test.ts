import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { expect, test } from "vitest";
import { AgentSession } from "../src/core/agent-session.ts";
import { estimateTokens } from "../src/core/compaction/compaction.ts";
import { convertToLlm } from "../src/core/messages.ts";
import { SessionManager, sessionEntryToContextMessages } from "../src/core/session-manager.ts";
import { CompactionSummaryMessageComponent } from "../src/modes/interactive/components/compaction-summary-message.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { createHarness } from "./suite/harness.ts";

initTheme("dark");
test("real SDK manual compaction publishes facts from its actual new entry even with repeated summary", async () => {
	const notifications: any[] = [];
	const dir = mkdtempSync(join(tmpdir(), "compaction-facts-"));
	const manager = SessionManager.create("/tmp", dir);
	manager.appendMessage(fauxAssistantMessage("seed persistence"));
	let kept = "";
	const harness = await createHarness({
		sessionManager: manager,
		settings: { compaction: { keepRecentTokens: 1 } },
		extensionFactories: [
			(pi) => {
				pi.on("session_before_compact", (event) => ({
					compaction: {
						summary: "SAME SUMMARY",
						firstKeptEntryId: kept,
						tokensBefore: event.preparation.tokensBefore,
					},
				}));
				pi.on("session_compact", (event) => {
					notifications.push(event.compactionEntry);
				});
			},
		],
	});
	try {
		harness.sessionManager.appendMessage({ role: "user", content: `OLD ${"x".repeat(2000)}`, timestamp: 1 });
		kept = harness.sessionManager.appendMessage({
			role: "user",
			content: `RETAINED ${"k".repeat(12000)}`,
			timestamp: 2,
		});
		harness.session.agent.state.messages = harness.sessionManager.buildSessionProjection().messages;
		for (let i = 0; i < 2; i++) {
			await harness.session.compact();
			const actual = harness.sessionManager
				.getBranch()
				.filter((entry) => entry.type === "compaction")
				.at(-1) as any;
			expect(notifications.at(-1).id).toBe(actual.id);
			expect(actual.contextTokenFacts.after.tokens).toBe(
				harness.sessionManager.buildSessionProjection().messages.reduce((n, m) => n + estimateTokens(m), 0),
			);
			expect(actual.contextTokenFacts.after.estimated).toBe(true);
			expect(actual.contextTokenFacts.before.estimated).toBe(true);
			if (i === 0) harness.sessionManager.appendMessage({ role: "user", content: "followup", timestamp: 3 });
		}
		expect(notifications[0].id).not.toBe(notifications[1].id);
		const reopened = SessionManager.open(manager.getSessionFile()!);
		const record = reopened
			.getBranch()
			.filter((entry) => entry.type === "compaction")
			.at(-1)! as any;
		expect(record.contextTokenFacts).toEqual(notifications[1].contextTokenFacts);
		for (const width of [48, 120]) {
			const message = sessionEntryToContextMessages(record)[0] as any;
			const component = new CompactionSummaryMessageComponent(message);
			expect(component.renderActivityRow(width)).toHaveLength(1);
			expect(component.activityRowData().description).toContain("→ ~");
			component.setExpanded(true);
			expect(component.render(120).join("\n")).toContain("whole retained context");
		}
	} finally {
		harness.cleanup();
		rmSync(dir, { recursive: true, force: true });
	}
});
test("actual retained projection includes summary plus kept messages, records estimator facts not stale usage", () => {
	const manager = SessionManager.inMemory("/tmp");
	manager.appendMessage({ role: "user", content: `old prompt${"x".repeat(2000)}`, timestamp: 1 });
	const kept = manager.appendMessage({ role: "user", content: `RETAINED ${"k".repeat(12000)}`, timestamp: 2 });
	const mode = {
		sessionManager: manager,
		_createBoundaryPreviewManager: (drafts: unknown[]) => {
			const preview = SessionManager.inMemory("/tmp", undefined, [manager.getHeader()!, ...manager.getBranch()]);
			preview.appendCompaction((drafts[0] as any).summary, kept, 0);
			return preview;
		},
		_assertCheckpointProjectionFits() {},
	};
	const after = (AgentSession.prototype as any)._assertCompactionFits.call(mode, "NEW SUMMARY", kept, {});
	const expectedManager = mode._createBoundaryPreviewManager([{ summary: "NEW SUMMARY" }]);
	const expected = expectedManager.buildSessionProjection().messages.reduce((n, m) => n + estimateTokens(m), 0);
	expect(after).toBe(expected);
	expect(after).toBeGreaterThan(
		estimateTokens({ role: "compactionSummary", summary: "NEW SUMMARY", tokensBefore: 1, timestamp: 1 }),
	);
	const facts = (AgentSession.prototype as any)._compactionTokenFacts.call(mode, after);
	expect(facts.after).toMatchObject({ tokens: expected, estimated: true, basis: "sdk-message-estimator" });
	expect(facts.before.estimated).toBe(true);
	manager.appendCompaction("NEW SUMMARY", kept, 123456, undefined, false, undefined, facts);
	const record = manager.getBranch().at(-1)!;
	expect((record as any).contextTokenFacts).toEqual(facts);
	const reloaded = SessionManager.inMemory("/tmp", undefined, [
		manager.getHeader()!,
		...JSON.parse(JSON.stringify(manager.getEntries())),
	]);
	const message = sessionEntryToContextMessages(reloaded.getBranch().at(-1)!)[0] as any;
	expect(message.contextTokenFacts).toEqual(facts);
	expect(JSON.stringify(convertToLlm([message]))).not.toContain("contextTokenFacts");
	for (const width of [48, 120]) {
		const component = new CompactionSummaryMessageComponent(message);
		expect(component.activityRowData().description).toContain("→ ~");
		expect(component.renderActivityRow(width)).toHaveLength(1);
		expect(component.activityRowData().startedAt).toBeUndefined();
	}
	const oldMessage = sessionEntryToContextMessages({ ...record, contextTokenFacts: undefined } as never)[0] as any;
	expect(new CompactionSummaryMessageComponent(oldMessage).activityRowData().description).not.toMatch(/→.*0/);
	expect(oldMessage.contextTokenFacts).toBeUndefined();
});
