import type { Component, TuiMouseEvent } from "@earendil-works/pi-tui";
import { Spacer, stampRenderRevision } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, test, vi } from "vitest";
import { BUILTIN_SLASH_COMMANDS } from "../src/core/slash-commands.ts";
import {
	DEFAULT_LIVE_TRANSCRIPT_WINDOW,
	RoutineToolTranscriptContainer,
} from "../src/modes/interactive/components/routine-tool-transcript.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

beforeAll(() => initTheme("dark"));

class CountingEntry implements Component {
	renders = 0;
	private revision = stampRenderRevision();
	readonly label: string;

	constructor(label: string) {
		this.label = label;
	}

	render(_width: number): readonly string[] {
		this.renders += 1;
		return [this.label];
	}

	renderVersion(): number {
		return this.revision;
	}

	invalidate(): void {
		this.revision = stampRenderRevision();
	}
}

describe("transcript history window", () => {
	test("renders only the bounded tail window and never renders hidden older entries", () => {
		const container = new RoutineToolTranscriptContainer();
		container.setHistoryWindowLimit(20);
		const entries: CountingEntry[] = [];
		for (let index = 0; index < 200; index++) {
			const entry = new CountingEntry(`entry-${index}`);
			entries.push(entry);
			container.addChild(entry);
			container.addChild(new Spacer(1));
		}

		expect(container.children.length).toBe(400);
		expect(container.getHiddenHistoryCount()).toBe(180);

		const lines = container.render(100).map((line) => stripAnsi(line).trimEnd());
		expect(lines[0]).toContain("180 older entries hidden");
		expect(lines.join("\n")).toContain("entry-199");
		expect(lines.join("\n")).toContain("entry-180");
		expect(lines.join("\n")).not.toContain("entry-179");

		// Older entries outside the visible window must never be rendered.
		expect(entries.slice(0, 180).every((entry) => entry.renders === 0)).toBe(true);
		expect(entries.slice(180).every((entry) => entry.renders === 1)).toBe(true);
	});

	test("appending new tail entries slides the window forward and updates hidden count", () => {
		const container = new RoutineToolTranscriptContainer();
		container.setHistoryWindowLimit(5);
		const entries = Array.from({ length: 10 }, (_, index) => new CountingEntry(`msg-${index}`));
		for (const entry of entries) container.addChild(entry);

		expect(container.getHiddenHistoryCount()).toBe(5);
		let text = container
			.render(80)
			.map((line) => stripAnsi(line))
			.join("\n");
		expect(text).toContain("5 older entries hidden");
		expect(text).toContain("msg-5");
		expect(text).toContain("msg-9");

		const added = new CountingEntry("msg-10");
		container.addChild(added);
		expect(container.getHiddenHistoryCount()).toBe(6);

		text = container
			.render(80)
			.map((line) => stripAnsi(line))
			.join("\n");
		expect(text).toContain("6 older entries hidden");
		expect(text).not.toContain("msg-5");
		expect(text).toContain("msg-6");
		expect(text).toContain("msg-10");
		expect(added.renders).toBe(1);
	});

	test("supports incremental loading, showAllHistory, resetHistoryWindow, and banner clicks", () => {
		const onChanged = vi.fn();
		const container = new RoutineToolTranscriptContainer(onChanged);
		container.setHistoryWindowLimit(10);
		const entries = Array.from({ length: 50 }, (_, index) => new CountingEntry(`turn-${index}`));
		for (const entry of entries) container.addChild(entry);

		expect(container.getHiddenHistoryCount()).toBe(40);
		const initialLines = container.render(100);

		// Clicking the top banner loads a page of older history (or all remaining if fewer than a page).
		container.handleMouse({
			type: "click",
			button: "left",
			x: 2,
			y: 0,
			screenX: 2,
			screenY: 0,
			width: 100,
			height: initialLines.length,
			shift: false,
			alt: false,
			ctrl: false,
		} as TuiMouseEvent);
		expect(container.getHiddenHistoryCount()).toBe(0);
		expect(onChanged).toHaveBeenCalled();

		// Reset returns to the bounded window.
		container.resetHistoryWindow();
		expect(container.getHiddenHistoryCount()).toBe(40);

		// Incremental load reveals exactly the requested count.
		const revealed = container.loadOlderHistory(15);
		expect(revealed).toBe(15);
		expect(container.getHiddenHistoryCount()).toBe(25);
		const partialText = container
			.render(100)
			.map((line) => stripAnsi(line))
			.join("\n");
		expect(partialText).toContain("25 older entries hidden");
		expect(partialText).toContain("turn-25");
		expect(partialText).not.toContain("turn-24");

		// Shift+click on the banner shows full history.
		const partialLines = container.render(100);
		container.handleMouse({
			type: "click",
			button: "left",
			x: 2,
			y: 0,
			screenX: 2,
			screenY: 0,
			width: 100,
			height: partialLines.length,
			shift: true,
			alt: false,
			ctrl: false,
		} as TuiMouseEvent);
		expect(container.getHiddenHistoryCount()).toBe(0);
		const fullText = container
			.render(100)
			.map((line) => stripAnsi(line))
			.join("\n");
		expect(fullText).toContain("turn-0");
		expect(fullText).not.toContain("older entries hidden");
	});

	test("clear resets expansion state while preserving the configured history window limit", () => {
		const container = new RoutineToolTranscriptContainer();
		container.setHistoryWindowLimit(10);
		for (let index = 0; index < 30; index++) container.addChild(new CountingEntry(`old-${index}`));
		container.showAllHistory();
		expect(container.getHiddenHistoryCount()).toBe(0);

		container.clear();
		expect(container.getHistoryWindowLimit()).toBe(10);
		for (let index = 0; index < 30; index++) container.addChild(new CountingEntry(`new-${index}`));
		expect(container.getHiddenHistoryCount()).toBe(20);
	});

	test("registers /history built-in slash command and positive default live window", () => {
		expect(DEFAULT_LIVE_TRANSCRIPT_WINDOW).toBeGreaterThan(0);
		expect(BUILTIN_SLASH_COMMANDS.some((command) => command.name === "history")).toBe(true);
	});
});
