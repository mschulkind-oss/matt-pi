import { expect, test, vi } from "vitest";
import type { AgentSession } from "../src/core/agent-session.ts";
import { FooterDataProvider } from "../src/core/footer-data-provider.ts";
import { FooterComponent } from "../src/modes/interactive/components/footer.ts";
import { RoutineToolTranscriptContainer } from "../src/modes/interactive/components/routine-tool-transcript.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

test.each(["Alt+X", ""])(
	"inspection hint uses resolved binding %j, preserving footer geometry and history",
	(binding) => {
		const group = new RoutineToolTranscriptContainer();
		const setTransientHint = vi.fn();
		const mode = {
			footerDataProvider: { setTransientHint },
			chatContainer: group,
			loadedResourcesContainer: { children: [] },
			pendingMessagesContainer: { children: [] },
			toolOutputExpanded: false,
			ui: { requestRender() {} },
			getAppKeyDisplay: () => binding,
		};
		(
			InteractiveMode.prototype as unknown as {
				setToolsExpanded(this: unknown, expanded: boolean, view: string, force: boolean): void;
			}
		).setToolsExpanded.call(mode, false, "head-tail", true);
		const hint = String(setTransientHint.mock.calls[0][0]);
		expect(hint).not.toMatch(/Ctrl\+I|Alt\+I/);
		if (binding) expect(hint).toContain(binding);
		else expect(hint).not.toContain("inspect");
		expect(group.children).toHaveLength(0);
	},
);

initTheme("dark");
test("repeated mode changes replace transient footer hint without chat boundaries or history", () => {
	vi.useFakeTimers();
	const provider = new FooterDataProvider("/tmp");
	try {
		const session = {
			state: {},
			modelRuntime: {},
			getContextUsage: () => undefined,
			sessionManager: {
				getEntryCount: () => 0,
				getUsageTotals: () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }),
				getLatestCacheHitRate: () => undefined,
				getCompactionCount: () => 0,
				getSessionId: () => "unchanged",
				getLeafId: () => null,
				getEntries: () => [],
				getCwd: () => "/tmp",
				getSessionName: () => undefined,
			},
		} as unknown as AgentSession;
		const footer = new FooterComponent(session, provider);
		const group = new RoutineToolTranscriptContainer();
		const mode = {
			footerDataProvider: provider,
			chatContainer: group,
			loadedResourcesContainer: { children: [] },
			pendingMessagesContainer: { children: [] },
			toolOutputExpanded: false,
			ui: { requestRender: vi.fn() },
			showStatus: vi.fn(),
			getAppKeyDisplay: () => "Ctrl+I",
		};
		const before = footer.render(120).length;
		const children = [...group.children];
		for (const expanded of [true, false, true, false]) {
			(
				InteractiveMode.prototype as unknown as {
					setToolsExpanded(this: unknown, expanded: boolean, view: "head-tail", force: boolean): void;
				}
			).setToolsExpanded.call(mode, expanded, "head-tail", true);
			expect(mode.showStatus).not.toHaveBeenCalled();
			expect(group.children).toEqual(children);
			const rendered = footer.render(120);
			expect(rendered).toHaveLength(before);
			expect(stripAnsi(rendered.join("\n"))).toContain(`plugin details: ${expanded ? "expanded" : "collapsed"}`);
			expect(stripAnsi(rendered.join("\n"))).toContain("Ctrl+I");
		}
		vi.advanceTimersByTime(4001);
		expect(footer.render(120)).toHaveLength(before);
		expect(stripAnsi(footer.render(120).join("\n"))).not.toContain("Activity:");
		expect(provider.getExtensionStatuses().size).toBe(0);
	} finally {
		provider.dispose();
		vi.useRealTimers();
	}
});
