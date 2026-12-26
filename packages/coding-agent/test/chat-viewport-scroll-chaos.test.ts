import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	type Component,
	Container,
	Spacer,
	Text,
	TruncatedText,
	TuiAltScreen,
} from "@earendil-works/pi-tui";
import { createChatViewport } from "../src/modes/interactive/chat-viewport.ts";
import { RoutineToolTranscriptContainer } from "../src/modes/interactive/components/routine-tool-transcript.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

initTheme("dark", false);

class FakeTerminal {
	columns = 100;
	rows = 30;
	kittyProtocolActive = false;
	writes: string[] = [];
	start(): void {}
	stop(): void {}
	async drainInput(): Promise<void> {}
	write(data: string): void {
		this.writes.push(data);
	}
	moveBy(): void {}
	hideCursor(): void {}
	showCursor(): void {}
	clearLine(): void {}
	clearFromCursor(): void {}
	clearScreen(): void {}
	setTitle(): void {}
}

class FixedLines implements Component {
	private lines: string[];
	private rev = 0;

	constructor(lines: string[]) {
		this.lines = lines;
	}

	setLines(lines: string[]): void {
		this.lines = lines;
		this.rev++;
	}

	renderVersion(): number {
		return this.rev;
	}

	invalidate(): void {
		this.rev++;
	}

	render(_width: number): string[] {
		return this.lines;
	}
}

function renderAndGetTopScreenLine(tui: TuiAltScreen): string {
	(tui as unknown as { contentChanged: boolean }).contentChanged = true;
	(tui as unknown as { doRender(): void }).doRender();
	const prevLines = (tui as unknown as { previousScreen?: string[] }).previousScreen ?? [];
	// Strip ANSI escape sequences and trailing padding to compare visible text on row 0.
	return (prevLines[0] ?? "").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\x1b\]8;;[^\x07]*\x07/g, "").trimEnd();
}

describe("createChatViewport + RoutineToolTranscriptContainer chaos scroll stability", () => {
	it("preserves exact top screen line across warnings, queued Ctrl+Enter prompts, working status, expanding widgets/editor/footer, and activity folding", () => {
		const term = new FakeTerminal();
		const tui = new TuiAltScreen(term as never, false);
		const header = new Container();
		const headerBlock = new FixedLines(["header-0", "header-1", "header-2", "header-3"]);
		header.addChild(headerBlock);

		const loadedResources = new Container();
		const loadedBlock = new FixedLines(["loaded-0", "loaded-1"]);
		loadedResources.addChild(loadedBlock);

		const chat = new RoutineToolTranscriptContainer();
		for (let i = 0; i < 45; i++) {
			chat.addChild(new FixedLines([`msg-${i}:0`, `msg-${i}:1`, `msg-${i}:2`]));
		}

		const documentContainer = new Container();
		documentContainer.addChild(header);
		documentContainer.addChild(loadedResources);
		documentContainer.addChild(chat);

		const pendingMessages = new Container();
		const status = new Container();
		const widgetsAbove = new Container();
		const editor = new Container();
		const editorBlock = new FixedLines(["editor-border-top", "> ", "editor-border-bottom"]);
		editor.addChild(editorBlock);
		const widgetsBelow = new Container();
		const footer = new Container();
		const footerBlock = new FixedLines(["~/workspace (main) · 12k/1M"]);
		footer.addChild(footerBlock);

		const viewport = createChatViewport({
			document: documentContainer,
			pendingMessages,
			status,
			widgetsAbove,
			editor,
			widgetsBelow,
			footer,
		});
		tui.setLayoutRoot(viewport.root);
		tui.start();

		// Paint at bottom first, then scroll up into the middle of chat.
		renderAndGetTopScreenLine(tui);
		viewport.transcript.scrollBy(-60);
		const expectedTopLine = renderAndGetTopScreenLine(tui);
		assert.equal(viewport.transcript.isFollowingEnd, false);
		assert.ok(expectedTopLine.startsWith("msg-"), `expected chat message top line, got "${expectedTopLine}"`);

		const assertPinned = (label: string): void => {
			const actual = renderAndGetTopScreenLine(tui);
			assert.equal(viewport.transcript.isFollowingEnd, false, `[${label}] snapped back to followEnd!`);
			assert.equal(
				actual,
				expectedTopLine,
				`[${label}] SCROLL JUMP! expected "${expectedTopLine}", got "${actual}" (scrollTop=${viewport.transcript.scrollTop}, vh=${viewport.transcript.viewportHeight})`,
			);
		};

		// 1. User shoves in a prompt while agent is running -> pendingMessages pops up with "Ctrl+Enter to send all 2 queued now".
		pendingMessages.addChild(new Spacer(1));
		pendingMessages.addChild(new TruncatedText("Steering: check the scroll bug too", 1, 0));
		pendingMessages.addChild(new TruncatedText("Follow-up: also run tests", 1, 0));
		pendingMessages.addChild(
			new TruncatedText("↳ Ctrl+Enter to send all 2 queued now · Alt+Up to edit all queued messages", 1, 0),
		);
		assertPinned("pendingMessages Ctrl+Enter popup appears");

		// 2. Working spinner pops up in statusContainer.
		status.addChild(new Text("⠋ Working... (12s · esc to interrupt)", 1, 0));
		assertPinned("statusContainer working spinner appears");

		// 3. Extension widgets above & below editor expand (subagent tracker + background tasks).
		widgetsAbove.addChild(new FixedLines(["subagent-1 running", "subagent-2 running", "subagent-3 running"]));
		widgetsBelow.addChild(new FixedLines(["watchers: ● flapboard-matt-pi  ● tillr-watch-alerts"]));
		assertPinned("widgetsAbove + widgetsBelow expand");

		// 4. Footer expands from 1 line to 4 lines (wrapped stats / warnings).
		footerBlock.setLines([
			"~/workspace (main) · 12k/1M",
			"tokens: 45k in / 8k out · $0.14",
			"branch: main · 2 background watchers",
			"context: 18% used",
		]);
		footer.invalidate();
		assertPinned("footer expands 1 -> 4 lines");

		// 5. Multiline editor expands with autocomplete dropdown (3 -> 10 lines).
		editorBlock.setLines([
			"editor-border-top",
			"> /model",
			"  claude-sonnet-4-6",
			"  claude-opus-4-6",
			"  gemini-4-neon",
			"  gpt-5.4",
			"  o4-mini",
			"  deepseek-r1",
			"  qwen-3",
			"editor-border-bottom",
		]);
		editor.invalidate();
		assertPinned("editor + autocomplete expands 3 -> 10 lines");

		// 6. Warning & Error pop up at bottom of chatContainer while scrolled up.
		chat.addChild(new Spacer(1));
		chat.addChild(new Text("Warning: Rate limit approaching, retrying in 2s", 1, 0));
		chat.addChild(new Spacer(1));
		chat.addChild(new Text("Error: Tool bash timed out after 30s", 1, 0));
		assertPinned("warning + error appended to chatContainer");

		// 7. Queued prompt drains: pendingMessages clears, user message + streaming assistant message append.
		pendingMessages.clear();
		chat.addChild(new FixedLines(["user-queued: check the scroll bug too"]));
		const streaming = new FixedLines(["assistant-stream:0", "assistant-stream:1"]);
		chat.addChild(streaming);
		assertPinned("pendingMessages clears + streaming starts");

		// 8. Streaming grows + idle ticks + header banner pops up above chatContainer.
		streaming.setLines(["assistant-stream:0", "assistant-stream:1", "assistant-stream:2", "assistant-stream:3", "assistant-stream:4"]);
		chat.invalidate();
		assertPinned("streaming grows at bottom");

		headerBlock.setLines(["header-0", "header-1", "header-2", "header-3", "header-notice-1", "header-notice-2"]);
		header.invalidate();
		assertPinned("header banner pops up above chatContainer");

		// 9. Everything in dock collapses back to minimal height simultaneously.
		status.clear();
		widgetsAbove.clear();
		widgetsBelow.clear();
		editorBlock.setLines(["editor-border-top", "> ", "editor-border-bottom"]);
		editor.invalidate();
		footerBlock.setLines(["~/workspace (main) · 18k/1M"]);
		footer.invalidate();
		assertPinned("all dock popups collapse back to minimal height");

		// 10. Streaming component transiently removed before finalized message inserted.
		chat.removeChild(streaming);
		assertPinned("streaming transiently removed");
		chat.addChild(new FixedLines(["assistant-final:0", "assistant-final:1", "assistant-final:2"]));
		assertPinned("finalized message inserted");

		// 11. Idle frames after all mutations (spinner ticks).
		for (let i = 0; i < 5; i++) {
			assertPinned(`idle frame ${i}`);
		}
		tui.stop();
	});

	it("preserves exact top line across TuiAltScreen overlay open/close (e.g. /model picker) while scrolled up", () => {
		const term = new FakeTerminal();
		const tui = new TuiAltScreen(term as never, false);
		const chat = new RoutineToolTranscriptContainer();
		for (let i = 0; i < 40; i++) {
			chat.addChild(new FixedLines([`row-${i}:0`, `row-${i}:1`, `row-${i}:2`]));
		}
		const doc = new Container();
		doc.addChild(new FixedLines(["hdr:0", "hdr:1"]));
		doc.addChild(chat);
		const viewport = createChatViewport({
			document: doc,
			pendingMessages: new Container(),
			status: new Container(),
			editor: new FixedLines(["top", "> ", "bot"]),
			footer: new FixedLines(["footer"]),
		});
		tui.setLayoutRoot(viewport.root);
		tui.start();
		(tui as unknown as { contentChanged: boolean }).contentChanged = true;
		(tui as unknown as { doRender(): void }).doRender();

		viewport.transcript.scrollBy(-50);
		(tui as unknown as { doRender(): void }).doRender();
		const beforeTop = viewport.transcript.scrollTop;
		assert.equal(viewport.transcript.isFollowingEnd, false);

		// Open overlay (/model picker) and render while scrolled up.
		const handle = tui.showOverlay(new FixedLines(["Select model", "> gemini-4-neon", "  claude-opus-4-6"]), {
			width: 40,
			maxHeight: 10,
		});
		(tui as unknown as { doRender(): void }).doRender();
		assert.equal(viewport.transcript.scrollTop, beforeTop, "opening overlay jumped scrollTop");
		assert.equal(viewport.transcript.isFollowingEnd, false);

		// Append messages while overlay is open, then close overlay.
		chat.addChild(new FixedLines(["bg-msg:0", "bg-msg:1"]));
		(tui as unknown as { doRender(): void }).doRender();
		handle.hide();
		(tui as unknown as { doRender(): void }).doRender();
		assert.equal(viewport.transcript.scrollTop, beforeTop, "closing overlay jumped scrollTop");
		assert.equal(viewport.transcript.isFollowingEnd, false);
		tui.stop();
	});
});
