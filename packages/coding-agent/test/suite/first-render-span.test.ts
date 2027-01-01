import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Terminal } from "@earendil-works/pi-tui";
import { afterEach, expect, test, vi } from "vitest";
import { AgentSessionRuntime } from "../../src/core/agent-session-runtime.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { perfInit, perfResetForTests } from "../../src/core/startup-perf.ts";
import { InteractiveMode } from "../../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";
import { createHarness } from "./harness.ts";

vi.mock("../../src/utils/tools-manager.ts", () => ({ ensureTool: async (name: string) => `/tmp/${name}` }));
vi.mock("../../src/utils/syntax-highlight.ts", () => ({ loadAllHighlightLanguages: async () => {} }));

class TestTerminal implements Terminal {
	columns = 80;
	rows = 24;
	kittyProtocolActive = false;
	input: ((data: string) => void) | undefined;
	start(input: (data: string) => void): void {
		this.input = input;
	}
	stop(): void {
		this.input = undefined;
	}
	async drainInput(): Promise<void> {}
	write(): void {}
	moveBy(): void {}
	hideCursor(): void {}
	showCursor(): void {}
	clearLine(): void {}
	clearFromCursor(): void {}
	clearScreen(): void {}
	setTitle(): void {}
	setProgress(): void {}
	setProgramStatus(): void {}
}

afterEach(() => {
	perfResetForTests();
	vi.unstubAllEnvs();
	vi.useRealTimers();
});

// The first transcript paint after session bind is the post-ready freeze in
// the startup perf log. It gets its own duration span so a slow paint is
// attributable instead of hiding in the gap before interactive_ready.
test("init records a first_render span around the initial paint", async () => {
	vi.useFakeTimers();
	initTheme("dark");
	const perfDir = mkdtempSync(join(tmpdir(), "first-render-"));
	vi.stubEnv("PI_PERF_LOG_DIR", perfDir);
	perfInit({ version: "test" });
	const sessionDir = mkdtempSync(join(tmpdir(), "first-render-session-"));
	try {
		const harness = await createHarness({
			sessionManager: SessionManager.create(sessionDir, sessionDir),
			settings: { tuiMode: "regular", terminal: { showTerminalProgress: false }, quietStartup: true },
		});
		try {
			const runtime = new AgentSessionRuntime(
				harness.session,
				{
					cwd: harness.tempDir,
					agentDir: harness.tempDir,
					modelRuntime: harness.session.modelRuntime,
					settingsManager: harness.settingsManager,
					resourceLoader: harness.session.resourceLoader,
					diagnostics: [],
				},
				async () => {
					throw new Error("Unused runtime replacement");
				},
			);
			const mode = new InteractiveMode(runtime, { terminal: new TestTerminal() });
			try {
				const initializing = mode.init();
				await vi.advanceTimersByTimeAsync(5000);
				await initializing;
			} finally {
				mode.stop();
			}
		} finally {
			harness.cleanup();
		}
		const names = readdirSync(perfDir).filter((name) => name.startsWith("perf-") && name.endsWith(".jsonl"));
		expect(names.length).toBe(1);
		const rows = readFileSync(join(perfDir, names[0]), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as Record<string, unknown>);
		const firstRender = rows.find((row) => row.event === "first_render");
		expect(firstRender).toBeDefined();
		expect(typeof firstRender?.durMs).toBe("number");
		expect(typeof firstRender?.entries).toBe("number");
	} finally {
		rmSync(perfDir, { recursive: true, force: true });
		rmSync(sessionDir, { recursive: true, force: true });
	}
}, 120_000);
