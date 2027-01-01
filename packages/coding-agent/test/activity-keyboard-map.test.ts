import { beforeAll, expect, test, vi } from "vitest";
import { KEYBINDINGS } from "../src/core/keybindings.ts";
import { AssistantMessageComponent } from "../src/modes/interactive/components/assistant-message.ts";
import { RoutineToolTranscriptContainer } from "../src/modes/interactive/components/routine-tool-transcript.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

beforeAll(() => initTheme("dark"));
const methods = InteractiveMode.prototype as unknown as Record<string, (this: unknown, ...args: unknown[]) => void>;
for (const start of ["summary", "head-tail", "list", "full"] as const) {
	for (const action of ["collapseAllToolOutput", "toggleActivityInspection", "toggleToolOutputExpansion"]) {
		test(`${start} → ${action}: approved mode, closed/open details and no history rows`, () => {
			const chat = new RoutineToolTranscriptContainer();
			const tool = new ToolExecutionComponent(
				"read",
				"real-call",
				{ path: "real.ts" },
				{ showImages: false },
				undefined,
				{ requestRender() {} } as never,
				"/tmp",
			);
			tool.updateResult({ content: [{ type: "text", text: "COMPLETE DETAIL" }], isError: false });
			chat.addChild(tool);
			const source = new AssistantMessageComponent();
			const message = {
				role: "assistant",
				content: [{ type: "text", text: "```js workflow\nconst UNIQUE_SOURCE = 7;\n```" }],
				stopReason: "stop",
				timestamp: 1,
			};
			const canonical = JSON.stringify(message);
			source.updateContent(message as never, false);
			chat.addChild(source);
			chat.setActivityPresentation(start);
			// Mixed local override must not survive an unconditional keyboard action.
			tool.setExpanded(start !== "full");
			source.setExpanded(start !== "full");
			const local = chat as unknown as { opened: Set<unknown> };
			local.opened.add(tool);
			const plugin = { setExpanded: vi.fn() };
			const mode = {
				chatContainer: chat,
				toolOutputExpanded: start === "full",
				customHeader: plugin,
				loadedResourcesContainer: { children: [] },
				pendingMessagesContainer: { children: [] },
				ui: { requestRender() {} },
				footerDataProvider: { setTransientHint: vi.fn() },
				showStatus: vi.fn(),
				setToolsExpanded: methods.setToolsExpanded,
			};
			const children = [...chat.children];
			methods[action].call(mode);
			const expected =
				action === "collapseAllToolOutput"
					? "summary"
					: action === "toggleToolOutputExpansion"
						? "full"
						: start === "head-tail" || start === "full"
							? "list"
							: "head-tail";
			expect(chat.getActivityPresentation()).toBe(expected);
			expect(tool.getExpanded()).toBe(expected === "full");
			expect(plugin.setExpanded).toHaveBeenLastCalledWith(expected === "full");
			expect(chat.children).toEqual(children);
			expect(mode.showStatus).not.toHaveBeenCalled();
			expect(local.opened.size).toBe(0);
			expect(source.render(120).join("\n").includes("UNIQUE_SOURCE")).toBe(expected === "full");
			expect(JSON.stringify(message)).toBe(canonical);
			if (action !== "toggleActivityInspection") {
				methods[action].call(mode);
				expect(chat.getActivityPresentation()).toBe(expected);
				expect(tool.getExpanded()).toBe(expected === "full");
			} else {
				methods[action].call(mode);
				expect(chat.getActivityPresentation()).toBe(expected === "list" ? "head-tail" : "list");
				expect(tool.getExpanded()).toBe(false);
			}
		});
	}
}
test("inspection and collapse fallbacks never bind Tab", () => {
	expect(KEYBINDINGS["app.tools.inspect"].defaultKeys).toEqual(["ctrl+i", "alt+i"]);
	expect(KEYBINDINGS["app.tools.collapseAll"].defaultKeys).toEqual(["ctrl+shift+i", "alt+shift+i"]);
});
