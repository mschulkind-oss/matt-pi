import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { expect, test, vi } from "vitest";
import { type ResponseMetrics, responseMetricsView } from "../src/core/response-metrics.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { RoutineToolTranscriptContainer } from "../src/modes/interactive/components/routine-tool-transcript.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

initTheme("dark");
const facts: ResponseMetrics = {
	version: 1,
	startedAt: 1000,
	elapsedMs: 2000,
	endedAt: 3000,
	outputTokens: 120,
	basis: "sdk-reported",
	phase: "finished",
};

for (const kind of ["text", "thinking", "read", "codemode", "old"] as const) {
	for (const path of ["initial", "rebuild", "compaction"] as const) {
		test(`actual ${path} history renderer hydrates ${kind} without changing canonical context`, async () => {
			const dir = mkdtempSync(join(tmpdir(), "metrics-history-"));
			try {
				const writer = SessionManager.create("/tmp", dir);
				const userId = writer.appendMessage({ role: "user", content: "request", timestamp: 1 });
				const reply = fauxAssistantMessage("ORIGINAL answer");
				reply.timestamp = 3000;
				if (kind === "thinking") reply.content = [{ type: "thinking", thinking: "ORIGINAL thinking" }];
				if (kind === "read" || kind === "codemode") {
					reply.content = [
						{
							type: "toolCall",
							id: "call",
							name: kind,
							arguments: kind === "read" ? { path: "fixture" } : { code: "ORIGINAL code" },
						},
					];
					reply.stopReason = "toolUse";
				}
				const assistantId = writer.appendMessage(reply, kind === "old" ? undefined : facts);
				if (kind === "read" || kind === "codemode")
					writer.appendMessage({
						role: "toolResult",
						toolName: kind,
						toolCallId: "call",
						content: [{ type: "text", text: "ORIGINAL result" }],
						isError: false,
						timestamp: 3001,
					});
				const compactionId = writer.appendCompaction("summary", userId, 200);
				const manager = SessionManager.open(writer.getSessionFile()!);
				const raw = JSON.stringify(manager.getBranch());
				const context = JSON.stringify(manager.buildSessionContext().messages);
				const group = new RoutineToolTranscriptContainer();
				group.setActivityPresentation("list");
				const fake = {
					sessionManager: manager,
					chatContainer: group,
					pendingTools: new Map(),
					session: { extensionRunner: { getToolActivity: () => undefined }, modelRuntime: {} },
					settingsManager: {
						getShowCacheMissNotices: () => false,
						getShowImages: () => false,
						getImageWidthCells: () => 60,
					},
					getRegisteredToolDefinition: () => undefined,
					getMarkdownThemeWithSettings: () => undefined,
					getMarkdownTransformers: () => [],
					getUserMessageText: () => "",
					toolOutputExpanded: false,
					hideThinkingBlock: false,
					outputPad: 0,
					ui: { requestRender: vi.fn() },
					footer: { invalidate: vi.fn() },
					updateEditorBorderColor: vi.fn(),
					renderProjectTrustWarningIfNeeded: vi.fn(),
					programStatus: { handleEvent: vi.fn() },
					isInitialized: true,
					entriesRenderedByBoundaryCompaction: new Set<string>(),
					addCompactionCostNotice: vi.fn(),
					addCacheWarmingUsage: vi.fn(),
					addCustomEntryToChat: vi.fn(),
				};
				const mode = fake as typeof fake & Record<string, (...args: any[]) => any>;
				for (const method of [
					"renderSessionEntries",
					"renderSessionItems",
					"addMessageToChat",
					"renderInitialMessages",
					"rebuildChatFromMessages",
					"handleEvent",
				])
					mode[method] = Reflect.get(InteractiveMode.prototype, method);
				if (path === "initial") mode.renderInitialMessages();
				if (path === "rebuild") {
					mode.renderInitialMessages();
					mode.rebuildChatFromMessages();
				}
				if (path === "compaction") {
					mode.renderInitialMessages();
					await mode.handleEvent({ type: "entry_appended", entry: manager.getEntry(compactionId) });
				}
				const rendered = stripAnsi(group.render(300).join("\n"));
				if (kind === "old") {
					expect(rendered).not.toContain("out 120");
					expect(rendered).not.toContain("avg(req)");
					expect(manager.getEntry(assistantId)).not.toHaveProperty("responseMetrics");
				} else if (kind !== "text") {
					// The row the request emitted carries its output count; no separate label line
					// (and therefore no rate) is added without visible answer text.
					expect(rendered).not.toContain(responseMetricsView(facts).label);
					expect(rendered).toContain("↓ 120");
					expect(rendered.match(/↓ 120/g)).toHaveLength(1);
					const savedEntry = manager.getEntry(assistantId);
					expect(savedEntry?.type === "message" ? savedEntry.responseMetrics : undefined).toEqual(facts);
				} else {
					const view = responseMetricsView(facts);
					expect(rendered).toContain(view.clock);
					expect(rendered).toContain(view.rate);
					expect(rendered.match(/↓ 120/g)).toHaveLength(1);
				}
				expect(JSON.stringify(manager.getBranch())).toBe(raw);
				expect(JSON.stringify(manager.buildSessionContext().messages)).toBe(context);
				expect(context).not.toContain("responseMetrics");
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});
	}
}
