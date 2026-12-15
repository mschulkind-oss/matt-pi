import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { expect, test } from "vitest";
import { FooterDataProvider } from "../src/core/footer-data-provider.ts";
import { responseMetricsView, validResponseMetrics } from "../src/core/response-metrics.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { ResponseWaitingComponent } from "../src/modes/interactive/components/response-waiting.ts";
import { RoutineToolTranscriptContainer } from "../src/modes/interactive/components/routine-tool-transcript.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import { createHarness } from "./suite/harness.ts";

initTheme("dark");
test("real mocked SDK request lifecycle persists numeric entry facts and reopens without changing model messages", async () => {
	const dir = mkdtempSync(join(tmpdir(), "response-metrics-"));
	const manager = SessionManager.create("/tmp", dir);
	const h = await createHarness({ sessionManager: manager });
	try {
		const reply = fauxAssistantMessage("private ORIGINAL body");
		reply.usage.output = 120;
		reply.usage.totalTokens = 120;
		h.setResponses([reply]);
		const observed: unknown[] = [];
		h.session.subscribe((e) => {
			if (e.type === "request_start" || e.type === "message_end")
				observed.push(
					h.session.getResponseMetrics(
						e.type === "message_end" && e.message.role === "assistant" ? e.message : undefined,
					),
				);
		});
		await h.session.prompt("fixture prompt");
		const entry = manager.getBranch().findLast((e) => e.type === "message" && e.message.role === "assistant");
		expect(entry?.type).toBe("message");
		if (entry?.type !== "message") throw Error("missing assistant");
		expect(validResponseMetrics(entry.responseMetrics)).toBe(true);
		if (entry.message.role !== "assistant") throw Error("missing assistant role");
		expect(entry.responseMetrics?.outputTokens).toBe(entry.message.usage.output);
		expect(entry.responseMetrics?.outputTokens).toBeGreaterThan(0);
		expect(entry.responseMetrics?.basis).toBe("sdk-reported");
		expect(entry.responseMetrics?.phase).toBe("finished");
		expect(observed.some(Boolean)).toBe(true);
		const reopened = SessionManager.open(manager.getSessionFile()!);
		expect(reopened.getEntry(entry.id)).toEqual(entry);
		expect(JSON.stringify(reopened.buildSessionContext().messages)).not.toContain("responseMetrics");
		expect(JSON.stringify(reopened.buildSessionContext().messages)).not.toContain("sdk-reported");
		expect(JSON.stringify(entry.responseMetrics)).not.toContain("ORIGINAL");
		const footer = new FooterDataProvider("/tmp");
		footer.setResponseMetricsProvider(() => h.session.getResponseMetrics());
		expect(footer.getResponseMetrics()?.facts).toEqual(entry.responseMetrics);
		footer.dispose();
		manager.appendCustomEntry("branch advancement", {});
		expect(h.session.getResponseMetrics()).toBeUndefined();
	} finally {
		h.cleanup();
		rmSync(dir, { recursive: true, force: true });
	}
});
test("shared response mapping is visible in all activity views, narrow frames and frozen snapshots", () => {
	const view = responseMetricsView({
		version: 1,
		startedAt: 100,
		elapsedMs: 2000,
		endedAt: 2100,
		outputTokens: 120,
		basis: "sdk-reported",
		phase: "finished",
	});
	const row = new ResponseWaitingComponent(100, "streaming response", () => view);
	const group = new RoutineToolTranscriptContainer();
	group.addChild(row);
	for (const mode of ["summary", "head-tail", "list", "full"] as const) {
		group.setActivityPresentation(mode);
		for (const width of [24, 40, 48, 80, 120, 300]) {
			const text = stripAnsi(group.render(width).join("\n"));
			if (width >= 40) expect(text).toContain("↓ 120");
			else expect(text).not.toContain("↓");
			if (width >= 80) expect(text).toContain("tok/s");
			expect(text.length).toBeLessThanOrEqual(width);
		}
	}
	expect(stripAnsi(row.render(80).join("\n"))).toContain(view.rate);
});
