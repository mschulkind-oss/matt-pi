import { strayOutputCapture } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, expect, test } from "vitest";
import {
	formatStrayOutputNotice,
	StrayOutputNoticeComponent,
} from "../src/modes/interactive/components/stray-output-notice.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

beforeAll(() => initTheme("dark"));

// The real stream stand-in: capture installs its originals over this recorder.
const forwarded: string[] = [];
const realStdoutWrite = process.stdout.write;
const realStderrWrite = process.stderr.write;

function installRecorder(): void {
	forwarded.length = 0;
	process.stdout.write = ((chunk: unknown) => {
		forwarded.push(String(chunk));
		return true;
	}) as typeof process.stdout.write;
	process.stderr.write = ((chunk: unknown) => {
		forwarded.push(String(chunk));
		return true;
	}) as typeof process.stderr.write;
}

afterEach(() => {
	strayOutputCapture.deactivate();
	strayOutputCapture.setListener(undefined);
	strayOutputCapture.clear();
	process.stdout.write = realStdoutWrite;
	process.stderr.write = realStderrWrite;
});

test("a stray write during rendering becomes one bounded notice and never raw output", () => {
	installRecorder();
	strayOutputCapture.activate();
	process.stdout.write("BOOM raw stack frame\n");
	console.error("BOOM console.error stack");
	// The TUI's own frames bypass capture and keep reaching the real stream.
	strayOutputCapture.writeOwn("rendered frame");

	const { entries, dropped } = strayOutputCapture.drain();
	// Release the terminal before asserting, so the test runner's own output prints.
	strayOutputCapture.deactivate();

	expect(forwarded).toEqual(["rendered frame"]);
	expect(entries.map((entry) => entry.text)).toContain("BOOM raw stack frame\n");
	expect(entries.map((entry) => entry.text).join("\n")).toContain("BOOM console.error stack");

	const notice = new StrayOutputNoticeComponent(() => {});
	notice.setKey("ctrl+o");
	notice.record(entries.length, dropped, entries.map((entry) => `[${entry.source}] ${entry.text}`).join(""));
	const collapsed = stripAnsi(notice.render(120).join("\n"));
	expect(collapsed).toContain("2 messages written while rendering");
	expect(collapsed).toContain("ctrl+o");
	expect(collapsed).not.toContain("BOOM");

	// The next press reveals the captured text; after that the notice is dismissible.
	notice.toggle();
	const expanded = stripAnsi(notice.render(120).join("\n"));
	expect(expanded).toContain("BOOM raw stack frame");
	let dismissed = false;
	notice.setDismissHandler(() => {
		dismissed = true;
	});
	notice.toggle();
	expect(dismissed).toBe(true);
});

test("the bounded notice text never carries the raw output", () => {
	expect(formatStrayOutputNotice(2, 0, "ctrl+o")).toBe("2 messages written while rendering · ctrl+o to inspect");
	expect(formatStrayOutputNotice(1, 0, "Ctrl+O")).toContain("1 message written");
	expect(formatStrayOutputNotice(3, 2, "Ctrl+O")).toContain("(+2 dropped)");
});

test("renderVersion returns a number and advances on state changes and invalidate", () => {
	const notice = new StrayOutputNoticeComponent(() => {});
	const v0 = notice.renderVersion();
	expect(typeof v0).toBe("number");

	notice.setKey("ctrl+p");
	const v1 = notice.renderVersion();
	expect(v1).toBeGreaterThan(v0);

	notice.record(1, 0, "line");
	const v2 = notice.renderVersion();
	expect(v2).toBeGreaterThan(v1);

	notice.toggle();
	const v3 = notice.renderVersion();
	expect(v3).toBeGreaterThan(v2);

	notice.invalidate();
	const v4 = notice.renderVersion();
	expect(v4).toBeGreaterThan(v3);
});
