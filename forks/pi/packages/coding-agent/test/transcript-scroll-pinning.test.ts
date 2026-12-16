import { describe, expect, it } from "vitest";
import { Text } from "@earendil-works/pi-tui";
import { RoutineToolTranscript } from "../src/modes/interactive/components/routine-tool-transcript.ts";

describe("RoutineToolTranscript scroll pinning while scrolled up", () => {
	it("pins the top of the history window while !followEnd so appending new messages does not shift scrollTop", () => {
		const transcript = new RoutineToolTranscript();
		transcript.setHistoryWindowLimit(5);
		for (let i = 0; i < 10; i++) {
			transcript.addChild(new Text(`message-${i}`, 0, 0));
		}

		// Initial render at bottom (followEnd: true) shows the latest 5 messages (5..9).
		const atBottom = transcript.renderVirtual(80, { scrollTop: 0, viewportHeight: 20, followEnd: true });
		const bottomLines = Array.from({ length: atBottom.length }, (_, i) => atBottom.getLine(i));
		expect(bottomLines.some((l) => l.includes("message-5"))).toBe(true);
		expect(bottomLines.some((l) => l.includes("message-4"))).toBe(false);

		// User scrolls up (!followEnd): top edge is pinned at message-5.
		const scrolledBefore = transcript.renderVirtual(80, { scrollTop: 2, viewportHeight: 20, followEnd: false });
		const line2Before = scrolledBefore.getLine(2);

		// New messages arrive at the bottom while scrolled up.
		transcript.addChild(new Text("message-10", 0, 0));
		transcript.addChild(new Text("message-11", 0, 0));

		const scrolledAfter = transcript.renderVirtual(80, { scrollTop: 2, viewportHeight: 20, followEnd: false });
		expect(scrolledAfter.getLine(2)).toBe(line2Before);

		// Once the user returns to the bottom (followEnd: true), normal windowing resumes.
		const backAtBottom = transcript.renderVirtual(80, { scrollTop: 0, viewportHeight: 20, followEnd: true });
		const resumedLines = Array.from({ length: backAtBottom.length }, (_, i) => backAtBottom.getLine(i));
		expect(resumedLines.some((l) => l.includes("message-11"))).toBe(true);
		expect(resumedLines.some((l) => l.includes("message-5"))).toBe(false);
	});
});
