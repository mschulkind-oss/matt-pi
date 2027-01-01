import { type Component, Container } from "@earendil-works/pi-tui";
import { describe, expect, test } from "vitest";
import { renderLayoutFrame } from "../../tui/src/layout.ts";
import { createChatViewport } from "../src/modes/interactive/chat-viewport.ts";

describe("chat viewport", () => {
	test("below-editor roster shrink releases only its allocation and keeps footer adjacent", () => {
		let roster = ["main", "worker running", "lane running", "navigation"];
		const rows = (lines: string[]): Component => ({ render: () => lines, invalidate() {} });
		const widgetsBelow: Component = { render: () => roster, invalidate() {} };
		const viewport = createChatViewport({
			document: rows(["transcript"]),
			pendingMessages: rows([]),
			status: rows([]),
			editor: rows(["editor top", "draft", "editor bottom"]),
			widgetsBelow,
			footer: rows(["footer"]),
			scrollbar: "hidden",
		});
		for (const height of [12, 40]) {
			roster = ["main", "worker running", "lane running", "navigation"];
			const active = renderLayoutFrame(viewport.root, 80, height, () => {}).lines;
			expect(active.indexOf("footer")).toBe(active.indexOf("navigation") + 1);
			roster = ["main", "worker complete", "navigation"];
			const settled = renderLayoutFrame(viewport.root, 80, height, () => {}).lines;
			expect(settled.indexOf("footer")).toBe(settled.indexOf("navigation") + 1);
			expect(settled.indexOf("footer")).toBe(active.indexOf("footer"));
			expect(settled.indexOf("editor top")).toBe(active.indexOf("editor top") + 1);
			expect(settled.indexOf("main")).toBe(settled.indexOf("editor bottom") + 1);
		}
	});
	test("defaults the transcript scrollbar to auto and accepts overrides", () => {
		const automatic = createChatViewport({
			document: new Container(),
			pendingMessages: new Container(),
			status: new Container(),
			editor: new Container(),
			footer: new Container(),
		});
		const hidden = createChatViewport({
			document: new Container(),
			pendingMessages: new Container(),
			status: new Container(),
			editor: new Container(),
			footer: new Container(),
			scrollbar: "hidden",
		});

		expect(automatic.transcript.scrollbar).toBe("auto");
		expect(hidden.transcript.scrollbar).toBe("hidden");
	});
});
