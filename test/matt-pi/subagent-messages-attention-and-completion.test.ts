import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { visibleWidth } from "@earendil-works/pi-tui";
import { initTheme } from "@earendil-works/pi-coding-agent";
import {
	clearOpenToolAttentionForTests,
	handleSubagentControlNotice,
	resolveOpenToolAttention,
	upsertOpenToolAttention,
} from "../../src/extension/control-notices.ts";
import type { ControlEvent, SubagentState } from "../../src/shared/types.ts";
import { renderSubagentMessage } from "../../src/tui/subagent-messages.ts";

initTheme("dark");

const plainTheme = {
	fg: (_token: string, text: string) => text,
	bg: (_token: string, text: string) => text,
	bold: (text: string) => text,
};

const tokenTheme = {
	fg: (token: string, text: string) => `<${token}>${text}</${token}>`,
	bg: (token: string, text: string) => `[${token}]${text.trimEnd()}[/${token}]`,
	bold: (text: string) => `<b>${text}</b>`,
};

function stripAnsi(text: string): string {
	return text.replace(/\x1b\[[0-9;]*m/g, "");
}

function renderMessage(
	customType: string,
	details: unknown,
	options: { content?: string; expanded?: boolean; width?: number; theme?: typeof plainTheme } = {},
): string[] {
	const component = renderSubagentMessage(
		{ customType, content: options.content ?? "", details },
		{ expanded: options.expanded ?? false },
		(options.theme ?? plainTheme) as never,
	);
	assert.ok(component, `no renderer for ${customType}`);
	return component.render(options.width ?? 120).map((line) => line.trimEnd());
}

function visibleLines(lines: readonly string[]): string[] {
	return lines.map((line) => stripAnsi(line).trimEnd()).filter((line) => line.trim().length > 0);
}

async function bindExpandKey(t: TestContext, keys: string): Promise<void> {
	const agentEntry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
	const tui = (await import(
		pathToFileURL(createRequire(agentEntry).resolve("@earendil-works/pi-tui")).href
	)) as typeof import("@earendil-works/pi-tui");
	const previous = tui.getKeybindings();
	tui.setKeybindings(
		new tui.KeybindingsManager({
			...tui.TUI_KEYBINDINGS,
			"app.tools.expand": { defaultKeys: keys, description: "Toggle tool output" },
		}),
	);
	t.after(() => tui.setKeybindings(previous));
}

function makeState(): SubagentState {
	return {
		baseCwd: "/tmp/project",
		currentSessionId: null,
		asyncJobs: new Map(),
		fleetJobs: new Map(),
		foregroundRuns: new Map(),
		foregroundControls: new Map(),
		lastForegroundControlId: null,
		cleanupTimers: new Map(),
		lastUiContext: null,
		poller: null,
		completionSeen: new Map(),
		watcher: null,
		watcherRestartTimer: null,
		resultFileCoalescer: { schedule: () => false, clear: () => {} },
	};
}

describe("R4: live 1-row attention cards and full-text completion expansion", () => {
	const enrichedEvent = {
		type: "needs_attention",
		agent: "worker",
		runId: "run-1",
		index: 0,
		message: "worker has had tool 'bash' open for 252s",
		ts: 1,
		reason: "tool_open_threshold",
		currentTool: "bash",
		toolCallId: "call-1",
		currentToolDurationMs: 252_000,
		laneMode: "review",
		laneKey: "build",
		label: "Build the index",
		toolActionSummary: "running tests/e2e/shard.test.mjs",
		toolCommand: "npm test -- tests/e2e/shard.test.mjs",
		toolOutputTail: ["ok 1 shard passes", "ok 2 still running"],
		toolOutputGrowing: true,
	};

	it("renders a 1-row attention card with plain reason phrasing and progressive width degradation", async (t) => {
		await bindExpandKey(t, "ctrl+o");
		const details = {
			event: {
				type: "needs_attention",
				agent: "delegate",
				runId: "run-1",
				message: "delegate has had tool 'bash' open for 240s",
				ts: 1,
				reason: "tool_open_threshold",
				currentTool: "bash",
				currentToolDurationMs: 240_000,
			},
		};
		assert.deepEqual(visibleLines(renderMessage("subagent_control_notice", details, { width: 200 })), [
			" [subagent] delegate · needs attention: tool 'bash' open 4m · (ctrl+o)",
		]);
		for (const width of [12, 24, 40, 80, 120, 200]) {
			const lines = renderMessage("subagent_control_notice", details, { width });
			assert.equal(lines.length, 1, `expected 1 row at width ${width}`);
			assert.ok(visibleWidth(lines[0]!) <= width, `overflowed width ${width}`);
		}
		assert.deepEqual(visibleLines(renderMessage("subagent_control_notice", details, { width: 44 })), [
			" [subagent] delegate · (ctrl+o)",
		]);
		assert.deepEqual(renderMessage("subagent_control_notice", details, { theme: tokenTheme, width: 400 }), [
			" <customMessageLabel><b>[subagent]</b></customMessageLabel> <muted>delegate</muted> · <warning>needs attention</warning>: <muted>tool 'bash' open 4m</muted> · <dim>(ctrl+o)</dim>",
		]);
	});

	it("maps every control reason enum to plain words and omits clock when absent", async (t) => {
		await bindExpandKey(t, "ctrl+o");
		const rows: Array<[string, Record<string, unknown>, string]> = [
			["tool_open_threshold", { currentTool: "bash", currentToolDurationMs: 240_000 }, "tool 'bash' open 4m"],
			["idle", { elapsedMs: 300_000 }, "no observed activity 5m"],
			["tool_failures", {}, "repeated tool failures"],
			["supervisor_request", {}, "waiting for a reply"],
			["active_long_running", { elapsedMs: 3_660_000 }, "still active 1h1m"],
			["time_threshold", { elapsedMs: 120_000 }, "running long 2m"],
			["turn_threshold", {}, "turn budget reached"],
			["token_threshold", {}, "token budget reached"],
		];
		for (const [reason, extra, phrase] of rows) {
			const details = { event: { type: "needs_attention", agent: "worker", runId: "run-1", message: "needs attention", ts: 1, reason, ...extra } };
			const lines = visibleLines(renderMessage("subagent_control_notice", details, { width: 200 }));
			assert.deepEqual(lines, [` [subagent] worker · needs attention: ${phrase} · (ctrl+o)`], reason);
		}
	});

	it("renders enriched open-tool lane, action, elapsed, growth/stall and omits 'no output for 0s'", async (t) => {
		await bindExpandKey(t, "ctrl+o");
		assert.deepEqual(visibleLines(renderMessage("subagent_control_notice", { event: enrichedEvent }, { width: 300 })), [
			" [subagent] worker · needs attention: review lane · item build · running tests/e2e/shard.test.mjs · tool 'bash' open 4m12s · growing · (ctrl+o)",
		]);

		const stalled = { ...enrichedEvent, toolOutputGrowing: false, toolOutputStallMs: 45_000, toolCallId: "call-stalled" };
		assert.deepEqual(visibleLines(renderMessage("subagent_control_notice", { event: stalled }, { width: 300 })), [
			" [subagent] worker · needs attention: review lane · item build · running tests/e2e/shard.test.mjs · tool 'bash' open 4m12s · no output for 45s · (ctrl+o)",
		]);

		const zeroStall = { ...enrichedEvent, toolOutputGrowing: false, toolOutputStallMs: 0, toolCallId: "call-zero" };
		const zeroLines = renderMessage("subagent_control_notice", { event: zeroStall }, { width: 300, theme: tokenTheme });
		assert.ok(zeroLines.every((line) => !line.includes("[customMessageBg]")));
		assert.ok(zeroLines.every((line) => !line.includes("no output for 0s")));
	});

	it("refreshes a posted open-tool card live on ticks and flips to done on resolution", async (t) => {
		await bindExpandKey(t, "ctrl+o");
		t.after(() => clearOpenToolAttentionForTests());

		const sent: Array<{ message: unknown; options: unknown }> = [];
		const pi = {
			sendMessage(message: unknown, options: unknown) {
				sent.push({ message, options });
			},
		};
		const visible = new Set<string>();
		const baseEvent = {
			...enrichedEvent,
			to: "needs_attention",
		} as unknown as ControlEvent;

		// Initial open-tool notice posts once.
		handleSubagentControlNotice({
			pi,
			state: makeState(),
			visibleControlNotices: visible,
			details: { source: "async", event: baseEvent, noticeText: "Initial command notice" },
		});
		assert.equal(sent.length, 1);

		// A later tick updates the live entry in place without reposting a second transcript row.
		const updatedNotice = [
			"Subagent needs attention: worker",
			"Run: run-1",
			"Command: npm test -- tests/e2e/shard.test.mjs",
			"> ok 1 shard passes",
			"> ok 2 still running",
		].join("\n");
		handleSubagentControlNotice({
			pi,
			state: makeState(),
			visibleControlNotices: visible,
			details: {
				source: "async",
				event: { ...baseEvent, currentToolDurationMs: 300_000 } as ControlEvent,
				noticeText: updatedNotice,
				attentionTick: true,
			},
		});
		assert.equal(sent.length, 1);

		// Rendering the original posted details reflects the refreshed clock and expanded notice text.
		assert.deepEqual(visibleLines(renderMessage("subagent_control_notice", { event: enrichedEvent }, { width: 300 })), [
			" [subagent] worker · needs attention: review lane · item build · running tests/e2e/shard.test.mjs · tool 'bash' open 5m · growing · (ctrl+o)",
		]);
		const expanded = visibleLines(
			renderMessage("subagent_control_notice", { event: enrichedEvent }, { content: "stale snapshot", width: 300, expanded: true }),
		);
		assert.ok(expanded.some((line) => line.includes("npm test -- tests/e2e/shard.test.mjs")));
		assert.ok(expanded.some((line) => line.includes("ok 2 still running")));
		assert.equal(expanded.some((line) => line.includes("stale snapshot")), false);

		// Resolution flips the card to done.
		resolveOpenToolAttention(
			"run-1:0:call-1",
			{ ...enrichedEvent, reason: "tool_open_resolved", currentToolDurationMs: 303_000 },
			"Outcome: tool call ended after 303s.",
		);
		assert.deepEqual(visibleLines(renderMessage("subagent_control_notice", { event: enrichedEvent }, { width: 300 })), [
			" [subagent] worker · done: review lane · item build · running tests/e2e/shard.test.mjs · in 5m3s · (ctrl+o)",
		]);
	});

	it("supports direct upsertOpenToolAttention refresh for expanded open-tool cards", async (t) => {
		await bindExpandKey(t, "ctrl+o");
		t.after(() => clearOpenToolAttentionForTests());
		upsertOpenToolAttention("run-1:0:call-1", enrichedEvent, "Command: cargo test --workspace");
		const expanded = visibleLines(renderMessage("subagent_control_notice", { event: enrichedEvent }, { width: 300, expanded: true }));
		assert.ok(expanded.some((line) => line.includes("cargo test --workspace")));
	});

	it("expands subagent-notify to retained details.parentContext.fullText instead of reduced preview content", () => {
		const reducedPreview = "Background task completed: **scout**\n\nTruncated preview…";
		const fullText = [
			"Background task completed: **scout**",
			"",
			"## Complete Findings",
			"- File A: verified migration safety",
			"- File B: confirmed zero regressions across 42 tests",
		].join("\n");
		const details = {
			runs: [{ agent: "scout", status: "completed" }],
			parentContext: { fullText },
		};

		// Collapsed view still shows the single completion headline row.
		assert.deepEqual(visibleLines(renderMessage("subagent-notify", details, { content: reducedPreview, width: 200 })), [
			" [subagent] scout completed (click to expand)",
		]);

		// Expanded view renders fullText from details.parentContext instead of the truncated preview.
		const expanded = visibleLines(renderMessage("subagent-notify", details, { content: reducedPreview, expanded: true, width: 200 }));
		assert.ok(expanded.some((line) => line.includes("Complete Findings")), JSON.stringify(expanded));
		assert.ok(expanded.some((line) => line.includes("confirmed zero regressions across 42 tests")), JSON.stringify(expanded));
		assert.equal(expanded.some((line) => line.includes("Truncated preview")), false, JSON.stringify(expanded));

		// Without parentContext.fullText, expanded view falls back to message.content.
		const fallbackExpanded = visibleLines(
			renderMessage("subagent-notify", { runs: [{ agent: "scout", status: "completed" }] }, { content: reducedPreview, expanded: true, width: 200 }),
		);
		assert.ok(fallbackExpanded.some((line) => line.includes("Truncated preview")), JSON.stringify(fallbackExpanded));
	});
});
