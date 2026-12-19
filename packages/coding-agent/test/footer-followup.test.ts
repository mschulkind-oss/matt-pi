import { expect, test } from "vitest";
import { FooterDataProvider } from "../src/core/footer-data-provider.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { FooterComponent } from "../src/modes/interactive/components/footer.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

initTheme("dark");
test("core footer retains two deliberate lines with status/hint and active-branch compaction count", () => {
	const provider = new FooterDataProvider("/tmp");
	provider.setExtensionStatus("important", "REAL INFRASTRUCTURE STATUS");
	const manager = SessionManager.inMemory("/tmp");
	manager.appendCompaction("first", null, 10);
	manager.branchWithSummary(manager.getLeafId(), "not a compaction");
	manager.appendCompaction("second", null, 10);
	const session = {
		state: {},
		modelRuntime: {},
		getContextUsage: () => undefined,
		sessionManager: manager,
	};
	const footer = new FooterComponent(session as never, provider);
	try {
		for (const width of [40, 70, 100, 120, 240]) {
			const lines = footer.render(width).map(stripAnsi);
			expect(lines).toHaveLength(2);
			expect(lines.join("\n")).toContain("↻2");
			expect(lines.join("\n")).toContain("REAL");
		}
		provider.setTransientHint("CURRENT MODE HINT");
		const lines = footer.render(120).map(stripAnsi);
		expect(lines).toHaveLength(2);
		expect(lines.join("\n")).toContain("CURRENT MODE HINT");
		expect(lines.join("\n")).toContain("REAL");
	} finally {
		provider.dispose();
	}
});
