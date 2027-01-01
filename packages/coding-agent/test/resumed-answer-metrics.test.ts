import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { beforeAll, expect, test } from "vitest";
import { responseMetricsView } from "../src/core/response-metrics.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { AssistantMessageComponent } from "../src/modes/interactive/components/assistant-message.ts";
import { RoutineToolTranscriptContainer } from "../src/modes/interactive/components/routine-tool-transcript.ts";
import { getMarkdownTheme, initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

beforeAll(() => initTheme("dark"));

test("historical session JSONL entries with responseMetrics and thinkingTimings restore metrics line, row tokens, and thinking durations", () => {
	const dir = mkdtempSync(join(tmpdir(), "legacy-metrics-jsonl-"));
	try {
		const sessionFile = join(dir, "legacy.jsonl");
		const header = {
			type: "session",
			version: 3,
			id: "legacy-session-1",
			timestamp: "2026-10-16T10:00:00.000Z",
			cwd: "/tmp",
		};
		const startedAt = Date.UTC(2026, 9, 16, 10, 0, 0);
		const thinkingEndedAt = startedAt + 1500;
		const endedAt = startedAt + 2000;
		const assistantEntry = {
			type: "message",
			id: "msg-1",
			parentId: null,
			timestamp: "2026-10-16T10:00:02.000Z",
			message: fauxAssistantMessage([
				{ type: "thinking", thinking: "Checking persisted clocks." },
				{ type: "text", text: "Visible legacy answer" },
			]),
			responseMetrics: {
				version: 1,
				startedAt,
				endedAt,
				elapsedMs: 2000,
				outputTokens: 120,
				reasoningTokens: 45,
				basis: "sdk-reported",
				phase: "finished",
			},
			thinkingTimings: {
				v: 1,
				parts: [{ index: 0, startedAt, endedAt: thinkingEndedAt }],
			},
		};
		writeFileSync(sessionFile, `${JSON.stringify(header)}\n${JSON.stringify(assistantEntry)}\n`, "utf8");
		const manager = SessionManager.open(sessionFile);
		const branch = manager.getBranch();
		expect(branch).toHaveLength(1);
		const entry = branch[0];
		expect(entry?.type).toBe("message");
		if (entry?.type !== "message") throw new Error("expected message entry");
		expect(entry.responseMetrics?.outputTokens).toBe(120);
		expect(entry.responseMetrics?.reasoningTokens).toBe(45);
		expect(entry.thinkingTimings?.parts).toEqual([{ index: 0, startedAt, endedAt: thinkingEndedAt }]);

		const component = new AssistantMessageComponent(undefined, false, getMarkdownTheme());
		component.applyThinkingTimings(entry.thinkingTimings!);
		const view = responseMetricsView(entry.responseMetrics!);
		component.setResponseMetricsProvider(() => view);
		component.updateContent(entry.message as any, false);

		const transcript = new RoutineToolTranscriptContainer();
		transcript.setActivityPresentation("list");
		transcript.addChild(component);
		const rendered = stripAnsi(transcript.render(120).join("\n"));
		expect(rendered).toContain("1.5s");
		expect(rendered).toContain("✻ 45");
		expect(rendered).toContain("Visible legacy answer");
		expect(rendered).toContain("2.0s ↓ 120 60.0 tok/s");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
