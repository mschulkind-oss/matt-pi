import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { visibleWidth } from "@earendil-works/pi-tui";
import { expect, test } from "vitest";
import { responseMetricsView } from "../src/core/response-metrics.ts";
import { AssistantMessageComponent } from "../src/modes/interactive/components/assistant-message.ts";
import { ResponseWaitingComponent } from "../src/modes/interactive/components/response-waiting.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

initTheme("dark");
const metrics = responseMetricsView({
	version: 1,
	startedAt: 100,
	elapsedMs: 360000,
	outputTokens: 120,
	basis: "sdk-reported",
	phase: "streaming",
});
const create = () => {
	const component = new AssistantMessageComponent();
	component.setActivityStart(100);
	component.setResponseMetricsProvider(() => metrics);
	return component;
};
const text = (component: AssistantMessageComponent, width = 180) =>
	component
		.getTranscriptParts()
		.flatMap((part) => part.render(width))
		.map(stripAnsi)
		.join("\n");
test("actual answer streams once with no parallel metrics/preview; finished request attaches one tiny note", () => {
	const component = create();
	const message = fauxAssistantMessage([{ type: "text", text: "The answer begins" }]);
	component.updateContent(message, true);
	expect(component.getTranscriptParts().some((part) => part instanceof ResponseWaitingComponent)).toBe(false);
	expect(text(component).match(/The answer begins/g)).toHaveLength(1);
	expect(text(component)).not.toContain(metrics.rate);
	message.content = [{ type: "text", text: "The answer begins with more detail" }];
	component.updateContent(message, true);
	expect(text(component).match(/The answer begins with more detail/g)).toHaveLength(1);
	metrics.facts.phase = "finished";
	metrics.facts.endedAt = 360100;
	component.updateContent(message, false);
	expect(text(component).match(/The answer begins with more detail/g)).toHaveLength(1);
	expect(text(component).match(/tok\/s/g)).toHaveLength(1);
	expect(component.getTranscriptParts().some((part) => part instanceof ResponseWaitingComponent)).toBe(false);
	expect(message.content).toEqual([{ type: "text", text: "The answer begins with more detail" }]);
});
test("redacted reasoning and tool arguments never become response previews; missing metrics stay absent", () => {
	const component = create();
	component.updateContent(
		fauxAssistantMessage([
			{ type: "thinking", thinking: "SECRET reasoning", redacted: true },
			{ type: "toolCall", id: "call", name: "write", arguments: { content: "SECRET arguments" } },
		]),
		true,
	);
	expect(text(component)).not.toContain("SECRET");
	expect(component.getTranscriptParts().some((part) => part instanceof ResponseWaitingComponent)).toBe(false);
	component.setResponseMetricsProvider(() => undefined);
	component.updateContent(fauxAssistantMessage("Actual answer"), false);
	expect(text(component)).not.toContain("tok/s");
});
test("actual Unicode answer reflows without duplicate preview across widths", () => {
	const component = create();
	component.updateContent(fauxAssistantMessage("Beginning 漢字 second line"), true);
	for (const width of [1, 24, 40, 48, 80, 120, 180, 300]) {
		const lines = component.getTranscriptParts().flatMap((part) => part.render(width));
		expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
		expect(component.getTranscriptParts().some((part) => part instanceof ResponseWaitingComponent)).toBe(false);
		if (width >= 120)
			expect(
				lines
					.map(stripAnsi)
					.join("\n")
					.match(/Beginning 漢字 second line/g),
			).toHaveLength(1);
	}
});
