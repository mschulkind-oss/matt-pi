import { beforeAll, describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../src/core/agent-session.ts";
import type { ReadonlyFooterDataProvider } from "../src/core/footer-data-provider.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { FooterComponent } from "../src/modes/interactive/components/footer.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

function createSession(): { session: AgentSession; manager: SessionManager } {
	const manager = SessionManager.inMemory();
	const session = {
		state: {
			model: { id: "test-model", provider: "test", contextWindow: 200_000, reasoning: false },
			thinkingLevel: "off",
		},
		sessionManager: manager,
		getContextUsage: () => undefined,
		routedModel: undefined,
		modelRuntime: { isUsingSubscription: () => false },
	} as unknown as AgentSession;
	return { session, manager };
}

function createFooterData(statuses = new Map<string, string>()): ReadonlyFooterDataProvider {
	return {
		getGitBranch: () => "main",
		getExtensionStatuses: () => statuses,
		getAvailableProviderCount: () => 1,
		onBranchChange: () => () => {},
	} as unknown as ReadonlyFooterDataProvider;
}

function compactionIndicator(footer: FooterComponent): string {
	const line = stripAnsi(footer.render(120)[1] ?? "");
	const marker = line.indexOf("\u21bb");
	return marker < 0 ? "" : line.slice(marker, marker + 2);
}

describe("footer compaction count", () => {
	beforeAll(() => {
		initTheme(undefined, false);
	});

	it("does not walk history on redraws or after an ordinary append", () => {
		const { session, manager } = createSession();
		for (let index = 0; index < 20; index++)
			manager.appendMessage({ role: "user", content: `turn ${index}`, timestamp: Date.now() });
		manager.appendCompaction("summary", null, 10);
		const spies = [
			vi.spyOn(manager, "getBranch"),
			vi.spyOn(manager, "getEntries"),
			vi.spyOn(manager, "buildSessionProjection"),
		];
		const statuses = new Map<string, string>();
		const footer = new FooterComponent(session, createFooterData(statuses));
		expect(compactionIndicator(footer)).toBe("↻1");
		for (let frame = 0; frame < 25; frame++) {
			statuses.set("test", String(frame % 4));
			footer.render(120);
		}
		manager.appendMessage({ role: "user", content: "another turn", timestamp: Date.now() });
		expect(compactionIndicator(footer)).toBe("↻1");
		for (const spy of spies) expect(spy).not.toHaveBeenCalled();
	});

	it("refreshes the count when a compaction entry is appended", () => {
		const { session, manager } = createSession();
		manager.appendMessage({ role: "user", content: "turn", timestamp: Date.now() });
		manager.appendCompaction("first", null, 10);
		const footer = new FooterComponent(session, createFooterData());
		expect(compactionIndicator(footer)).toBe("\u21bb1");

		manager.appendCompaction("second", null, 10);
		expect(compactionIndicator(footer)).toBe("\u21bb2");
	});

	it("refreshes the count when the leaf moves to a branch without the compaction", () => {
		const { session, manager } = createSession();
		const turnId = manager.appendMessage({ role: "user", content: "turn", timestamp: Date.now() });
		manager.appendCompaction("first", null, 10);
		const footer = new FooterComponent(session, createFooterData());
		expect(compactionIndicator(footer)).toBe("\u21bb1");

		manager.branch(turnId);
		expect(compactionIndicator(footer)).toBe("\u21bb0");
	});
});
