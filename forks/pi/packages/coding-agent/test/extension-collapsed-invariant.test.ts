import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { Text } from "@earendil-works/pi-tui";
import { CustomEntryComponent } from "../src/modes/interactive/components/custom-entry.ts";
import { clampCollapsedExtensionLines, CustomMessageComponent } from "../src/modes/interactive/components/custom-message.ts";
import { getMarkdownTheme, initTheme } from "../src/modes/interactive/theme/theme.ts";

initTheme("dark", false);

describe("structural collapsed extension output invariants", () => {
	it("defaults unclassified custom messages to foldable activity and clamps collapsed legacy output to 1 line without bg fill", () => {
		const bloatedRenderer = () =>
			new Text("\x1b[48;2;40;40;80mLine 1 summary\x1b[49m\nLine 2 spam\nLine 3 spam\nLine 4 spam", 0, 0);

		const compactMsg = new CustomMessageComponent(
			{
				role: "custom",
				customType: "some-third-party-ext",
				content: "First line summary\nSecond line detail",
				display: true,
				timestamp: Date.now(),
			},
			bloatedRenderer,
			getMarkdownTheme(),
			1,
		);

		// Opt-out folding: automatically foldable activity without registering registerMessageActivity.
		assert.ok(compactMsg.routineActivity(), "unclassified custom message must default to foldable activity");
		assert.equal(compactMsg.render(80).length, 1, "collapsed compact render must be 1 line");

		// Even in legacy presentation mode, non-communication collapsed output is clamped to 1 line with no bg fill.
		const legacyMsg = new CustomMessageComponent(
			{
				role: "custom",
				customType: "some-third-party-ext",
				content: "First line summary",
				display: true,
				timestamp: Date.now(),
			},
			bloatedRenderer,
			getMarkdownTheme(),
			1,
			{
				transcriptPresentation: () => ({ mode: "legacy", maxLines: 2, exceptions: [] }),
			},
		);
		const legacyLines = legacyMsg.render(80);
		assert.equal(legacyLines.length, 1, "collapsed legacy render must be clamped to 1 line");
		assert.ok(!legacyLines[0]!.includes("\x1b[48;"), "collapsed clamp must strip ANSI background fills");

		// Expanding on Ctrl+O restores the full multi-line custom component.
		legacyMsg.setExpanded(true);
		assert.ok(legacyMsg.render(80).length >= 4, "expanded render must show full multi-line component");
	});

	it("preserves explicit communication opt-out (multi-line & non-foldable)", () => {
		const commMsg = new CustomMessageComponent(
			{
				role: "custom",
				customType: "custom-slash-report",
				content: "Heading\nLine 2\nLine 3",
				display: true,
				timestamp: Date.now(),
				details: { transcriptPresentation: "communication" },
			},
			() => new Text("Heading\nLine 2\nLine 3", 0, 0),
			getMarkdownTheme(),
			1,
		);
		assert.equal(commMsg.routineActivity(), undefined, "communication message must not fold into activity");
		assert.ok(commMsg.render(80).length >= 3, "communication message may render multi-line even when collapsed");
	});

	it("defaults unclassified custom entries to foldable activity and clamps collapsed legacy output to 1 line", () => {
		const entry = new CustomEntryComponent(
			{
				type: "custom",
				id: "e1",
				parentId: null,
				timestamp: new Date().toISOString(),
				customType: "some-entry-ext",
				data: { note: "hi" },
			},
			() => new Text("\x1b[48;5;236mEntry line 1\x1b[49m\nEntry line 2\nEntry line 3", 0, 0),
			{ transcriptPresentation: () => ({ mode: "legacy", maxLines: 2, exceptions: [] }) },
		);
		const lines = entry.render(80);
		assert.equal(lines.length, 1);
		assert.ok(!lines[0]!.includes("\x1b[48;"));

		const compactEntry = new CustomEntryComponent(
			{
				type: "custom",
				id: "e2",
				parentId: null,
				timestamp: new Date().toISOString(),
				customType: "some-entry-ext",
				data: { note: "hi" },
			},
			() => new Text("Entry line 1\nEntry line 2", 0, 0),
		);
		assert.ok(compactEntry.routineActivity(), "unclassified custom entry must default to foldable activity");
		assert.equal(compactEntry.render(80).length, 1);
	});

	it("clampCollapsedExtensionLines skips blank lines, strips bg escapes, and truncates to width", () => {
		const result = clampCollapsedExtensionLines(["", "   ", "\x1b[48;2;1;2;3mHello world from extension\x1b[49m", "second"], 12);
		assert.equal(result.length, 1);
		assert.ok(!result[0]!.includes("\x1b[48;"));
		assert.ok(result[0]!.includes("Hello"));
	});
});

describe("sibling-fork communication dispositions (no core allowlist)", () => {
	it("core transcript components contain no sibling-fork heuristics or communication allowlist", () => {
		for (const rel of ["tool-execution.ts", "custom-message.ts"]) {
			const src = readFileSync(new URL(`../src/modes/interactive/components/${rel}`, import.meta.url), "utf8");
			assert.doesNotMatch(
				src,
				/isAsyncAgentLaunch|subagent_supervisor|subagent-slash|subagent-supervisor|subagent_watchdog|manage_todo_list|background-task-watch|background-task-completion|COMMUNICATION_MESSAGE_TYPES/,
				rel,
			);
		}
	});

	it("folds supervisor receipts and keeps producer-declared communication unfolded without a core type allowlist", () => {
		const receipt = new CustomMessageComponent(
			{ role: "custom", customType: "subagent_supervisor_request", content: "ask", display: true, timestamp: 1 },
			() => new Text("ask", 0, 0),
			getMarkdownTheme(),
			1,
			{},
			undefined,
			[],
			undefined,
			undefined,
			() => ({ disposition: "activity", origin: "supervisor", reason: "receipt", label: "ask", status: "info" }),
		);
		assert.equal(receipt.routineActivity(true)?.kind, "receipt");

		const dialogue = new CustomMessageComponent(
			{ role: "custom", customType: "subagent_supervisor_request", content: "Line 1\nLine 2\nLine 3", display: true, timestamp: 2 },
			() => new Text("Line 1\nLine 2\nLine 3", 0, 0),
			getMarkdownTheme(),
			1,
			{},
			undefined,
			[],
			undefined,
			undefined,
			() => ({ disposition: "communication", origin: "supervisor", reason: "dialogue" }),
		);
		assert.equal(dialogue.routineActivity(true), undefined);
		assert.ok(dialogue.render(80).length >= 3);
	});
});
