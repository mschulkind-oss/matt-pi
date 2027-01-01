import { beforeAll, describe, expect, it } from "vitest";
import { ScrollView, Text } from "@earendil-works/pi-tui";
import { RoutineToolTranscriptContainer } from "../src/modes/interactive/components/routine-tool-transcript.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

describe("RoutineToolTranscript scroll pinning while scrolled up", () => {
	beforeAll(() => initTheme("dark"));
	it("pins the top of the history window while !followEnd even if addChild runs before the first !followEnd renderVirtual", () => {
		const transcript = new RoutineToolTranscriptContainer();
		transcript.setHistoryWindowLimit(5);
		for (let i = 0; i < 10; i++) {
			transcript.addChild(new Text(`message-${i}`, 0, 0));
		}

		// Initial render at bottom (followEnd: true) shows the latest 5 messages (5..9).
		const atBottom = transcript.renderVirtual(80, { scrollTop: 0, viewportHeight: 20, followEnd: true });
		const bottomLines = Array.from({ length: atBottom.length }, (_, i) => atBottom.getLine(i));
		expect(bottomLines.some((l) => l?.includes("message-5") ?? false)).toBe(true);
		expect(bottomLines.some((l) => l?.includes("message-4") ?? false)).toBe(false);

		// Simulate view-only scroll in TuiAltScreen: user scrolls up (!followEnd), then a new
		// message arrives (calling touch() and clearing lastBuiltStructure) BEFORE renderVirtual runs.
		transcript.addChild(new Text("message-10", 0, 0));
		transcript.addChild(new Text("message-11", 0, 0));

		const scrolledAfter = transcript.renderVirtual(80, { scrollTop: 2, viewportHeight: 20, followEnd: false });
		const scrolledLines = Array.from({ length: scrolledAfter.length }, (_, i) => scrolledAfter.getLine(i));
		expect(scrolledLines.some((l) => l?.includes("message-5") ?? false)).toBe(true);
		expect(scrolledAfter.getLine(2)).toBe(atBottom.getLine(2));

		// Once the user returns to the bottom (followEnd: true), normal windowing resumes.
		const backAtBottom = transcript.renderVirtual(80, { scrollTop: 0, viewportHeight: 20, followEnd: true });
		const resumedLines = Array.from({ length: backAtBottom.length }, (_, i) => backAtBottom.getLine(i));
		expect(resumedLines.some((l) => l?.includes("message-11") ?? false)).toBe(true);
		expect(resumedLines.some((l) => l?.includes("message-5") ?? false)).toBe(false);
	});

	it("ScrollView.updateLayout does not re-arm followingEnd when content transiently shrinks", () => {
		const sv = new ScrollView(new Text("placeholder", 0, 0), { follow: "end", primary: true });
		sv.updateLayout(160, 40, () => {});
		expect(sv.isFollowingEnd).toBe(true);

		// User scrolls up 20 lines.
		sv.scrollBy(-20);
		expect(sv.isFollowingEnd).toBe(false);
		expect(sv.scrollTop).toBe(100);

		// Streaming component removed transiently -> content shrinks so maxScrollTop = 80 <= 100.
		sv.updateLayout(120, 40, () => {});
		expect(sv.isFollowingEnd).toBe(false);
		expect(sv.scrollTop).toBe(80);

		// Finalized message added -> content regrows to 150; user must stay scrolled up at 80!
		sv.updateLayout(150, 40, () => {});
		expect(sv.isFollowingEnd).toBe(false);
		expect(sv.scrollTop).toBe(80);
	});
});
