import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { expect, test } from "vitest";
import { type ResponseMetrics, responseMetricsView } from "../src/core/response-metrics.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { AssistantMessageComponent } from "../src/modes/interactive/components/assistant-message.ts";
import { RoutineToolTranscriptContainer } from "../src/modes/interactive/components/routine-tool-transcript.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

initTheme("dark");
const facts: ResponseMetrics = {
	version: 1,
	startedAt: 1000,
	endedAt: 3000,
	elapsedMs: 2000,
	outputTokens: 120,
	basis: "sdk-reported",
	phase: "finished",
};

test("reopened and rebuilt tool-only history keeps metrics on the exact visible answer", () => {
	const dir = mkdtempSync(join(tmpdir(), "resumed-answer-metrics-"));
	try {
		const writer = SessionManager.create("/tmp", dir);
		for (const content of [
			[{ type: "toolCall" as const, id: "one", name: "read", arguments: { path: "file" } }],
			[{ type: "thinking" as const, thinking: "inspect first" }],
			[
				{ type: "thinking" as const, thinking: "inspect second" },
				{ type: "toolCall" as const, id: "two", name: "delegate", arguments: {} },
			],
			[{ type: "text" as const, text: "   " }],
			[{ type: "text" as const, text: "Visible final answer" }],
		]) {
			const message = fauxAssistantMessage("");
			message.content = content;
			message.stopReason = content.some((part) => part.type === "toolCall") ? "toolUse" : "stop";
			writer.appendMessage(message, facts);
		}
		const manager = SessionManager.open(writer.getSessionFile()!);
		const original = JSON.stringify(manager.getBranch());
		const context = JSON.stringify(manager.buildSessionContext().messages);
		for (let rebuild = 0; rebuild < 2; rebuild++) {
			const transcript = new RoutineToolTranscriptContainer();
			for (const entry of manager.getBranch()) {
				if (entry.type !== "message" || entry.message.role !== "assistant") continue;
				const component = new AssistantMessageComponent();
				component.setResponseMetricsProvider(() =>
					entry.responseMetrics ? responseMetricsView(entry.responseMetrics) : undefined,
				);
				component.updateContent(entry.message, false);
				const rendered = stripAnsi(
					component
						.getTranscriptParts()
						.flatMap((part) => part.render(200))
						.join("\n"),
				);
				// A visible answer earns the readable metrics line; a thinking row carries the
				// count of the response that emitted it. Tool calls render as sibling rows.
				expect(rendered.includes("↓ 120")).toBe(
					entry.message.content.some((part) => part.type === "text" && !!part.text.trim()) ||
						entry.message.content.some(
							(part) => part.type === "thinking" && !part.redacted && !!part.thinking.trim(),
						),
				);
				transcript.addChild(component);
			}
			const rendered = stripAnsi(transcript.render(200).join("\n"));
			expect(rendered.match(/↓ 120/g)).toHaveLength(1);
			expect(rendered).toContain("Visible final answer");
		}
		expect(JSON.stringify(manager.getBranch())).toBe(original);
		expect(JSON.stringify(manager.buildSessionContext().messages)).toBe(context);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
