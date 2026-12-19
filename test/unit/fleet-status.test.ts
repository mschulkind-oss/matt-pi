import assert from "node:assert/strict";
import * as path from "node:path";
import { describe, it } from "node:test";
import { Editor, type EditorComponent, visibleWidth } from "@earendil-works/pi-tui";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SubagentState } from "../../src/shared/types.ts";
import { EXTERNAL_RUN_REGISTRY_KEY, EXTERNAL_RUN_REGISTRY_VERSION, registerExternalRun } from "../../src/api/external-runs.ts";
import { collectFleetSnapshot } from "../../src/tui/fleet.ts";
import {
	FLEET_FALLBACK_WIDGET_KEY,
	FLEET_STATUS_WIDGET_KEY,
	SubagentFleetStatus,
	collectFleetStatusEntries,
	fleetAgentIdentityColor,
	formatFleetAge,
	formatFleetElapsed,
	formatFleetTokens,
	resolveFleetViewPlacement,
} from "../../src/tui/fleet-status.ts";
import { setMainThinkingLevelSource } from "../../src/tui/running-tone.ts";
import { withAgentModelFiles, withAgentModelsJson } from "../support/helpers.ts";

/**
 * The `openrouter` rows this machine's `yolo-model-lists.json` renders for the owner's route
 * (read 2026-10-16): the provider pi ships gets no `models.json` row, so this is where these
 * names live. The 200k twin is a second provider, and names the same wire ids at its own window.
 */
const OPENROUTER_MODEL_LISTS = {
	providers: { openrouter: { enforce: false, models: [
		{ id: "deepseek/deepseek-v4.1-flash:floor", name: "DeepSeek Floor" },
		{ id: "deepseek/deepseek-v4.1-flash:nitro", name: "DeepSeek Nitro" },
	] } },
};
const OPENROUTER_ROUTE_MODEL_LISTS = {
	providers: { openrouter: { enforce: false, models: [
		{ id: "deepseek/deepseek-v4.1-flash:floor", name: "DeepSeek Floor" },
		{ id: "deepseek/deepseek-v4.1-flash:particle", name: "DeepSeek via Particle AI" },
	] } },
};
const OPENROUTER_200K_MODELS_JSON = {
	providers: { "openrouter-200k": { models: [
		{ id: "deepseek/deepseek-v4.1-flash:floor", name: "DeepSeek Floor (200k)" },
		{ id: "deepseek/deepseek-v4.1-flash:nitro", name: "DeepSeek Nitro (200k)" },
	] } },
};

function clearExternalRuns(): void {
	delete (globalThis as Record<PropertyKey, unknown>)[Symbol.for(EXTERNAL_RUN_REGISTRY_KEY)];
}

function stateForTest(): SubagentState {
	return {
		baseCwd: process.cwd(),
		currentSessionId: "session-current",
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

const theme = {
	fg: (_name: string, text: string) => text,
	bg: (_name: string, text: string) => text,
	bold: (text: string) => text,
	getThinkingBorderColor: (_level: string) => (text: string) => text,
};

const toneTheme = {
	fg: (name: string, text: string) => `⟦${name}⟧${text}⟦/⟧`,
	bg: (_name: string, text: string) => text,
	bold: (text: string) => text,
	getThinkingBorderColor: (level: string) => (text: string) => `⟦thinking:${level}⟧${text}⟦/⟧`,
};

function renderFallbackLines(state: SubagentState, width = 100): string[] {
	let mounted: { render(width: number): string[] } | undefined;
	const tui = { terminal: { rows: 80 }, requestRender() {} };
	const ctx = {
		hasUI: true,
		ui: {
			theme,
			getToolsExpanded: () => false,
			getEditorText: () => "",
			onTerminalInput() { return () => {}; },
			notify() {},
			requestRender() {},
			setWidget(key: string, factory: ((t: typeof tui, th: typeof theme) => { render(width: number): string[] }) | undefined) {
				if (key === FLEET_FALLBACK_WIDGET_KEY) mounted = factory ? factory(tui, theme) : undefined;
			},
		},
	} as unknown as ExtensionContext;
	const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000, widgetEnabled: false });
	try {
		fleet.setContext(ctx);
		return mounted?.render(width) ?? [];
	} finally { fleet.dispose(); }
}

describe("below-editor subagent FleetView", () => {
	it("renders fallback rows through the production renderer with attention", () => {
		const state = stateForTest();
		state.asyncJobs.set("board-run", {
			asyncId: "board-run", asyncDir: "/tmp/board-run", mode: "single", status: "running",
			startedAt: 1000, agents: ["worker"], item: ["2", "3"], activityState: "needs_attention",
		});
		const lines = renderFallbackLines(state);
		assert.equal(lines.length, 1);
		assert.match(lines[0] ?? "", /worker/);
		assert.match(lines[0] ?? "", /⚠/);
	});

	it("shows the chosen model alias beside the role on fallback rows", () => {
		const state = stateForTest();
		state.asyncJobs.set("board-model", {
			asyncId: "board-model", asyncDir: "/tmp/board-model", mode: "single", status: "running",
			startedAt: 1000, agents: ["worker"], item: ["2"],
			steps: [{ agent: "worker", status: "running", model: "meta/muse-wonder-1.0-contributor" }],
		});
		const lines = renderFallbackLines(state);
		assert.equal(lines.length, 1);
		assert.match(lines[0] ?? "", /worker · Muse Wonder 1\.0 · running/);
	});

	it("shows the chosen model alias on nested fallback rows", () => {
		const state = stateForTest();
		state.asyncJobs.set("nested-model", {
			asyncId: "nested-model", asyncDir: "/tmp/nested-model", mode: "single",
			status: "running", startedAt: 11, updatedAt: 20, item: ["7"],
			steps: [{ agent: "worker", status: "running" }],
			nestedChildren: [{
				id: "nested-model-leaf", parentRunId: "nested-model", parentStepIndex: 0, depth: 1, path: [{ runId: "nested-model", stepIndex: 0 }],
				state: "running", agent: "nested-worker", model: "meta/muse-spark-1.3-contributor",
			}],
		});
		const lines = renderFallbackLines(state);
		const leaf = lines.find((line) => line.includes("nested-worker"));
		assert.match(leaf ?? "", /nested-worker · Muse Spark 1\.3 · running/);
	});

	it("names the registry's display name beside the role when the registry names the model", () => {
		withAgentModelsJson({ providers: { meta: { models: [{ id: "muse-wonder-1.0-contributor", name: "Wonder 1.0" }] } } }, () => {
			const state = stateForTest();
			state.asyncJobs.set("board-display-name", {
				asyncId: "board-display-name", asyncDir: "/tmp/board-display-name", mode: "single", status: "running",
				startedAt: 1000, agents: ["worker"], item: ["2"],
				steps: [{ agent: "worker", status: "running", model: "meta/muse-wonder-1.0-contributor" }],
			});
			const lines = renderFallbackLines(state);
			assert.equal(lines.length, 1);
			assert.match(lines[0] ?? "", /worker · Wonder 1\.0 · running/);
		});
	});

	it("shows the owner's own route name, never the id or the other window's name", () => {
		// The recorded row, verbatim from this machine's async status for the owner's lane.
		withAgentModelFiles({ models: OPENROUTER_200K_MODELS_JSON, lists: OPENROUTER_MODEL_LISTS }, () => {
			const state = stateForTest();
			state.asyncJobs.set("board-or-floor", {
				asyncId: "board-or-floor", asyncDir: "/tmp/board-or-floor", mode: "single", status: "running",
				startedAt: 1000, agents: ["worker"], item: ["100"],
				steps: [{ agent: "worker", status: "running", model: "openrouter/deepseek/deepseek-v4.1-flash:floor", thinking: "medium" }],
			});
			const line = (renderFallbackLines(state)[0] ?? "").replace(/\x1b\[[0-9;]*m/g, "");
			assert.match(line, /worker · DeepSeek Floor · running/);
			assert.doesNotMatch(line, /openrouter|deepseek-v4\.1-flash|200k/);
		});
	});

	it("names the requested route, not the wire id the gateway resolved to", () => {
		// Measured 2026-11-12: a step launched on ...:particle records
		// model = "openrouter/deepseek/deepseek-v4.1-flash-1017:floor" (the wire id the
		// gateway resolved) alongside requestedModel = "...:particle". Rendering the
		// resolved id told the owner every route ran the floor row.
		withAgentModelFiles({ models: {}, lists: OPENROUTER_ROUTE_MODEL_LISTS }, () => {
			const state = stateForTest();
			state.asyncJobs.set("route-row", {
				asyncId: "route-row", asyncDir: "/tmp/route-row", mode: "single", status: "running",
				startedAt: 1000, agents: ["worker"], item: ["101"],
				steps: [{
					agent: "worker", status: "running",
					model: "openrouter/deepseek/deepseek-v4.1-flash:floor",
					requestedModel: "openrouter/deepseek/deepseek-v4.1-flash:particle",
					thinking: "medium",
				}],
			});
			const line = (renderFallbackLines(state, 101)[0] ?? "").replace(/\x1b\[[0-9;]*m/g, "");
			assert.match(line, /DeepSeek via Particle AI/);
			assert.doesNotMatch(line, /DeepSeek Floor/);
		});
	});

	it("falls back to the model's own words, with no provider, when nothing names the row", () => {
		// No agent home at all: the cell still shows a name rather than the id it recorded.
		const state = stateForTest();
		state.asyncJobs.set("board-unnamed", {
			asyncId: "board-unnamed", asyncDir: "/tmp/board-unnamed", mode: "single", status: "running",
			startedAt: 1000, agents: ["worker"], item: ["2"],
			steps: [{ agent: "worker", status: "running", model: "openrouter/deepseek/deepseek-v4.1-flash:floor" }],
		});
		const line = (renderFallbackLines(state)[0] ?? "").replace(/\x1b\[[0-9;]*m/g, "");
		assert.match(line, /worker · Deepseek V4\.1 Flash · running/);
		assert.doesNotMatch(line, /openrouter\/|:floor/);
	});

	it("shows the chosen model alias on workflow fallback rows", () => {
		const state = stateForTest();
		state.asyncJobs.set("workflow-model", {
			asyncId: "workflow-model", asyncDir: "/tmp/workflow-model", mode: "workflow", status: "running", startedAt: 10, updatedAt: 20, item: ["9"],
			steps: [{ agent: "worker", workflowKey: "w", label: "Do things", status: "running", model: "deepseek/deepseek-v4.1-flash:floor" }],
		});
		const lines = renderFallbackLines(state);
		assert.equal(lines.length, 1);
		assert.match(lines[0] ?? "", /Do things \(worker\) · Deepseek V4\.1 Flash · running/);
	});

	it("gives the fallback panel one content-only line per run and drops the workflow wrapper", () => {
		const state = stateForTest();
		state.asyncJobs.set("workflow-1", {
			asyncId: "workflow-1", asyncDir: "/tmp/workflow-1", mode: "workflow", status: "running", startedAt: 10, updatedAt: 20, item: ["4"],
			steps: [
				{ agent: "reviewer", workflowKey: "review", runId: "child-review", label: "Inspect review queue", status: "running" },
				{ agent: "worker", workflowKey: "worker", runId: "child-worker", label: "Verify launch provenance", status: "running" },
			],
		});
		state.asyncJobs.set("child-review", {
			asyncId: "child-review", asyncDir: "/tmp/child-review", mode: "single", parentWorkflowRunId: "workflow-1", workflowKey: "review",
			status: "running", startedAt: 11, updatedAt: 20, steps: [{ agent: "reviewer", status: "running" }],
		});
		state.asyncJobs.set("child-worker", {
			asyncId: "child-worker", asyncDir: "/tmp/child-worker", mode: "single", parentWorkflowRunId: "workflow-1", workflowKey: "worker",
			status: "running", startedAt: 12, updatedAt: 20, steps: [{ agent: "worker", status: "running" }],
		});
		const lines = renderFallbackLines(state);
		// The wrapper is not a run: its children take its place as peers, one line each.
		assert.equal(lines.length, 2);
		for (const line of lines) {
			assert.equal(line, line.trimStart(), `no leading indent: ${JSON.stringify(line)}`);
			assert.doesNotMatch(line, /[├└│─]/, `no tree marker or inner branch: ${JSON.stringify(line)}`);
			assert.doesNotMatch(line, /^[⚠>]/, `no severity slot or selection bullet: ${JSON.stringify(line)}`);
		}
		assert.match(lines[0]!, /^Verify launch provenance · worker · running/);
		assert.match(lines[1]!, /^Inspect review queue · reviewer · running/);
	});

	it("gives a nested run the same content-only line as a top-level one on the fallback panel", () => {
		const state = stateForTest();
		state.asyncJobs.set("workflow-1", {
			asyncId: "workflow-1", asyncDir: "/tmp/workflow-1", mode: "workflow", status: "running", startedAt: 10, updatedAt: 20, item: ["4"],
			steps: [{ agent: "reviewer", workflowKey: "review", runId: "child-review", label: "Inspect review queue", status: "running" }],
			nestedChildren: [{ id: "nested-owner", parentRunId: "workflow-1", depth: 1, path: [{ runId: "workflow-1" }], state: "running", agent: "owner-nested" }],
		});
		state.asyncJobs.set("child-review", {
			asyncId: "child-review", asyncDir: "/tmp/child-review", mode: "single", parentWorkflowRunId: "workflow-1", workflowKey: "review",
			status: "running", startedAt: 11, updatedAt: 20, item: ["7"], steps: [{ agent: "reviewer", status: "running" }],
			nestedChildren: [{
				id: "nested-review", parentRunId: "child-review", parentStepIndex: 0, depth: 1, path: [{ runId: "child-review", stepIndex: 0 }],
				state: "running", agent: "nested-reviewer",
			}],
		});
		const lines = renderFallbackLines(state);
		assert.equal(lines.length, 3);
		for (const line of lines) {
			assert.equal(line, line.trimStart(), `no leading indent: ${JSON.stringify(line)}`);
			assert.doesNotMatch(line, /[├└│─]/, `no tree marker or indent: ${JSON.stringify(line)}`);
		}
		assert.match(lines[1]!, /nested-reviewer · running/);
		assert.match(lines[2]!, /owner-nested · running/);
	});

	it("keeps logical request and specific progress clocks on their reporting worker", () => {
		const state = stateForTest();
		const originalNow = Date.now;
		try {
			Date.now = () => 11_000;
			state.asyncJobs.set("requests", { asyncId: "requests", asyncDir: "/tmp/requests", mode: "parallel", status: "running", startedAt: 0,
				nativeProgress: { lastRequestAt: 10_000, currentRequestAt: 10_000, phase: "waiting", lastProgressAt: 10_000 },
				steps: [{ agent: "native", index: 0, status: "running", lastActivityAt: 10_999,
					nativeProgress: { lastRequestAt: 1000, currentRequestAt: 1000, phase: "streaming", lastProgressAt: 9000 } },
					{ agent: "historical", index: 1, status: "running", lastActivityAt: 3000 }] });
			const entries = collectFleetStatusEntries(state);
			assert.equal(entries.find((entry) => entry.key === "async:requests:0")?.activity, "model streaming 00:10 · request 10s ago · progress  2s ago");
			assert.equal(entries.find((entry) => entry.key === "async:requests:1")?.activity, "observed  8s ago");
		} finally { Date.now = originalNow; }
	});
	it("advances canonical per-worker clocks without copying controller or heartbeat activity", () => {
		const state = stateForTest();
		const originalNow = Date.now;
		try {
			Date.now = () => 11_000;
			state.asyncJobs.set("clocks", { asyncId: "clocks", asyncDir: "/tmp/clocks", mode: "parallel", status: "running", startedAt: 1000,
				lastActivityAt: 10_000, currentTool: "controller", currentToolStartedAt: 10_000,
				steps: [{ agent: "command", index: 0, status: "running", currentTool: "bash", currentToolStartedAt: 1000, lastActivityAt: 9000 },
					{ agent: "silent", index: 1, status: "running" }] });
			const activity = () => collectFleetStatusEntries(state, true).find((entry) => entry.key === "async:clocks:0")?.activity;
			assert.equal(activity(), "tool bash waiting 00:10 · observed  2s ago");
			assert.equal(collectFleetStatusEntries(state).find((entry) => entry.key === "async:clocks:1")?.activity, undefined);
			const step = state.asyncJobs.get("clocks")!.steps![0]!;
			step.lastActivityAt = 11_000; // native output advances activity, never tool start
			Date.now = () => 12_000;
			assert.equal(activity(), "tool bash waiting 00:11 · observed  1s ago");
			step.status = "failed";
			step.endedAt = 12_000;
			assert.equal(activity(), "tool bash · observed  1s left");
			Date.now = () => 99_000;
			assert.equal(activity(), "tool bash · observed  1s left");
		} finally { Date.now = originalNow; }
	});
	for (const source of ["workflow", "nested-run", "nested-step"] as const) {
		it(`advances only running ${source} detail elapsed and freezes terminal evidence`, () => {
			const cases = [
				{ status: "running", startedAt: 1_000, durationMs: 0, expected: ["00:09", "00:19"] },
				{ status: "complete", startedAt: 1_000, endedAt: 4_000, expected: ["00:03", "00:03"] },
				{ status: "failed", startedAt: 1_000, endedAt: 4_000, expected: ["00:03", "00:03"] },
				{ status: "stopped", startedAt: 1_000, endedAt: 4_000, expected: ["00:03", "00:03"] },
				{ status: "paused", startedAt: 1_000, expected: [undefined, undefined] },
				{ status: "complete", startedAt: 1_000, expected: [undefined, undefined] },
				{ status: "pending", startedAt: 1_000, expected: [undefined, undefined] },
				{ status: "running", expected: [undefined, undefined] },
				...(source === "workflow" ? [
					{ status: "complete", durationMs: 2_000, startedAt: 1_000, endedAt: 4_000, expected: ["00:02", "00:02"] },
					{ status: "complete", durationMs: 0, expected: ["00:00", "00:00"] },
				] as const : []),
			] as const;
			const originalNow = Date.now;
			try {
				for (const { expected, ...facts } of cases) {
					Date.now = () => 10_000;
					const state = stateForTest();
					const step = { index: 0, agent: "timed-leaf", ...facts };
					state.asyncJobs.set("owner", {
						asyncId: "owner", asyncDir: "/tmp/owner", status: "running", startedAt: 1_000,
						mode: source === "workflow" ? "workflow" : "single",
						steps: source === "workflow" ? [step] : [{ index: 0, agent: "owner", status: "running" }],
						...(source !== "workflow" ? { nestedChildren: [{
							id: "nested", parentRunId: "owner", parentStepIndex: 0, depth: 1, path: [{ runId: "owner", stepIndex: 0 }],
							...(source === "nested-step" ? { state: "running" as const, mode: "parallel" as const, steps: [step] }
								: { ...facts, state: facts.status === "pending" ? "queued" as const : facts.status, agent: "timed-leaf" }),
						}] } : {}),
					});
					let widgetFactory: ((tui: unknown, theme: typeof theme) => { render(width: number): string[] }) | undefined;
					const ctx = { hasUI: true, ui: {
						setWidget(_key: string, content: typeof widgetFactory) { if (content) widgetFactory = content; },
						onTerminalInput() { return () => {}; }, getEditorText() { return ""; }, getToolsExpanded() { return true; },
						requestRender() {}, notify() {}, theme,
					} } as unknown as ExtensionContext;
					const fleet = new SubagentFleetStatus(state, () => {}, { detailMode: "compact", refreshMs: 60_000 });
					try {
						fleet.setContext(ctx);
						const component = widgetFactory!({ requestRender() {}, focusedComponent: Object.create(Editor.prototype) as Editor }, theme);
						fleet.handleKey("\x1b[B");
						for (const [index, now] of [10_000, 20_000].entries()) {
							Date.now = () => now;
							const line = component.render(240).find((line) => line.includes("timed-leaf") && /[├└]─/.test(line));
							assert.ok(line, `${source} ${facts.status} must remain visible`);
							assert.equal(line.match(/ · (\d\d:\d\d)(?: ·|$)/)?.[1], expected[index], `${source} ${facts.status} at ${now}`);
						}
					} finally { fleet.dispose(); }
				}
			} finally { Date.now = originalNow; }
		});
	}
	it("keeps workflow accounting on child rows without zero or overlapping wrapper totals", () => {
		const state = stateForTest();
		const usage = { input: 119_000, output: 200, total: 119_200, window: 118_900 };
		const workflow = {
			asyncId: "accounting", asyncDir: "/tmp/accounting", mode: "workflow" as const,
			status: "running" as const, startedAt: Date.now(),
			steps: [{ agent: "reviewer", workflowKey: "review", status: "running" as const, tokens: usage }],
		};
		state.asyncJobs.set(workflow.asyncId, workflow);
		let widgetFactory: ((tui: unknown, theme: typeof theme) => { render(width: number): string[] }) | undefined;
		let fullDetails = false;
		const ctx = { hasUI: true, ui: {
			setWidget(_key: string, content: typeof widgetFactory | undefined) { if (content) widgetFactory = content; },
			onTerminalInput() { return () => {}; }, getEditorText() { return ""; }, getToolsExpanded() { return fullDetails; }, theme,
		} } as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { detailMode: "compact", refreshMs: 60_000 });
		try {
			fleet.setContext(ctx);
			const component = widgetFactory!({ requestRender() {}, focusedComponent: Object.create(Editor.prototype) }, theme);
			for (const materialized of [false, true]) {
				if (materialized) state.asyncJobs.set("child", {
					asyncId: "child", asyncDir: "/tmp/child", mode: "single", status: "running",
					parentWorkflowRunId: workflow.asyncId, workflowKey: "review",
					steps: [{ agent: "reviewer", status: "running", tokens: usage }],
				});
				for (const totalTokens of [undefined, usage]) {
					state.asyncJobs.set(workflow.asyncId, { ...workflow, totalTokens });
					fleet.refresh();
					const compact = component.render(240).join("\n");
					assert.doesNotMatch(compact, /usage on child rows|0 tokens|238\.4k|window|spent/);
					fleet.handleKey("\x1b[B");
					fullDetails = true;
					const expanded = component.render(400).join("\n");
					const wrapper = expanded.split("\n").find((line) => line.includes("workflow · running"))!;
					assert.match(wrapper, /usage on child rows/);
					assert.doesNotMatch(wrapper, /tokens|window|spent/);
					assert.equal(expanded.match(/118\.9k window · 119\.2k spent/g)?.length, 1);
					fleet.handleKey("\x1b");
					fullDetails = false;
				}
			}
		} finally { fleet.dispose(); }
	});

	it("keeps workflow child usage out of the compact roster", () => {
		const state = stateForTest();
		const childUsage = { input: 119_000, output: 200, total: 119_200, window: 118_900 };
		state.asyncJobs.set("workflow", {
			asyncId: "workflow", asyncDir: "/tmp/workflow", mode: "workflow", status: "running",
			totalTokens: childUsage,
			steps: [{ agent: "reviewer", workflowKey: "review", status: "running", tokens: childUsage }],
		});
		state.asyncJobs.set("child", {
			asyncId: "child", asyncDir: "/tmp/child", mode: "single", status: "running",
			parentWorkflowRunId: "workflow", workflowKey: "review", totalTokens: childUsage,
		});
		state.foregroundControls.set("standalone", {
			runId: "standalone", mode: "single", currentAgent: "worker", startedAt: Date.now(), updatedAt: Date.now(),
			tokens: 42_000, window: 30_000,
		});
		const fleet = new SubagentFleetStatus(state, () => {}, { detailMode: "compact", refreshMs: 60_000 });
		try {
			fleet.setContext({ hasUI: true, ui: { setWidget() {}, theme } } as unknown as ExtensionContext);
			const compact = fleet.render(240, theme as unknown as ExtensionContext["ui"]["theme"]).join("\n");
			assert.equal(compact, "  2 active agents");
			assert.doesNotMatch(compact, /119\.2k|161\.2k|280\.4k|window|spent|tokens|usage/);
		} finally { fleet.dispose(); }
	});

	it("keeps token/window totals out of the compact status summary", () => {
		const state = stateForTest();
		for (const id of ["one", "two"]) state.foregroundControls.set(id, {
			runId: id, mode: "single", currentAgent: "worker", startedAt: Date.now(), updatedAt: Date.now(),
			tokens: 120_000, window: 90_000,
		});
		const fleet = new SubagentFleetStatus(state, () => {}, { detailMode: "compact", refreshMs: 60_000 });
		try {
			fleet.setContext({ hasUI: true, ui: { setWidget() {}, theme } } as unknown as ExtensionContext);
			assert.match(fleet.render(240, theme as unknown as ExtensionContext["ui"]["theme"]).join("\n"), /2 active agents/);
			assert.doesNotMatch(fleet.render(240, theme as unknown as ExtensionContext["ui"]["theme"]).join("\n"), /window|spent|tokens/);
		} finally { fleet.dispose(); }
	});

	it("advances quiet workflow bottlenecks while terminal durations stay frozen", () => {
		const state = stateForTest();
		state.asyncJobs.set("quiet", {
			asyncId: "quiet", asyncDir: "/tmp/quiet", mode: "workflow", status: "running", startedAt: 1_000, updatedAt: 1_083,
			steps: [
				{ index: 0, workflowKey: "live", agent: "worker", status: "running", startedAt: 2_000, durationMs: 0 },
				{ index: 1, workflowKey: "done", agent: "worker", status: "complete", startedAt: 1_000, durationMs: 2_000 },
				{ index: 2, workflowKey: "queued", agent: "worker", status: "pending", startedAt: 1_000 },
				{ index: 3, workflowKey: "unknown", agent: "worker", status: "running" },
			],
		});
		const originalNow = Date.now;
		try {
			for (const now of [415_000, 425_000]) {
				Date.now = () => now;
				const entry = collectFleetStatusEntries(state)[0]!;
				const items = entry.workflowChecklist!.phases.flatMap((phase) => phase.items);
				assert.equal(items.find((item) => item.key === "live")?.durationMs, now - 2_000);
				assert.equal(items.find((item) => item.key === "done")?.durationMs, 2_000);
				assert.equal(items.find((item) => item.key === "queued")?.durationMs, undefined);
				assert.equal(items.find((item) => item.key === "unknown")?.durationMs, undefined);
			}
		} finally { Date.now = originalNow; }
	});
	it("formats relative ages as readable words, not clocks", () => {
		assert.equal(formatFleetAge(400), "now");
		assert.equal(formatFleetAge(12_000), "12s");
		assert.equal(formatFleetAge(380_000), " 6m");
		assert.equal(formatFleetAge(2 * 3_600_000 + 59 * 60_000), " 2h");
		assert.equal(formatFleetAge(3 * 86_400_000 + 5_000), " 3d");
		assert.equal(formatFleetAge(Number.NaN), "  ?");
	});

	it("says how long ago a project pane refreshed in readable words", () => {
		const state = stateForTest();
		const projectRoot = path.join("fixtures", "peer-project");
		state.herdrProjectPanes = new Map([[projectRoot, {
			projectRoot, bindingPath: path.join(projectRoot, ".pi/subagents/project-panes/herdr.json"), paneId: "w1:p50", openedAt: "2026-01-01T00:00:00.000Z",
			state: "open", agentStatus: "running", ownership: "verified", safeToClose: false, refreshedAt: Date.now() - 380_000, summary: "pane summary",
		}]]);
		let widgetFactory: ((tui: unknown, theme: typeof theme) => { render(width: number): string[] }) | undefined;
		const ctx = { hasUI: true, ui: { setWidget(_key: string, content: typeof widgetFactory | undefined) { if (content) widgetFactory = content; }, onTerminalInput() { return () => {}; }, getEditorText() { return ""; }, getToolsExpanded() { return true; }, requestRender() {}, notify() {}, theme } } as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { detailMode: "detailed", refreshMs: 60_000 });
		try {
			fleet.setContext(ctx);
			const component = widgetFactory!({ requestRender() {}, focusedComponent: Object.create(Editor.prototype) as Editor }, theme);
			fleet.handleKey("\x1b[B");
			const text = component.render(140).join("\n");
			assert.match(text, /pane summary ·  6m ago/);
			assert.doesNotMatch(text, /\d\d:\d\d ago/);
		} finally {
			fleet.dispose();
		}
	});

	it("formats elapsed time and token counts like the Claude Code fleet", () => {
		assert.equal(formatFleetElapsed(10_600), "00:11");
		assert.equal(formatFleetTokens(999), "↓ 999 tokens");
		assert.equal(formatFleetTokens(13_100), "↓ 13.1k tokens");
		assert.equal(formatFleetTokens(1_250_000), "↓ 1.3M tokens");
		assert.equal(formatFleetTokens(484_000, 129_000), "↓ 129.0k window · 484.0k spent");
	});

	it("renders cached external jobs with an external marker and elapsed time", () => {
		clearExternalRuns();
		// The Fleet display clock is snapped to the whole second; pin wall time to one.
		const originalNow = Date.now;
		const pinnedNow = Math.floor(originalNow() / 1000) * 1000;
		Date.now = () => pinnedNow;
		registerExternalRun({
			id: "external-review",
			sessionId: "session-current",
			source: "interactive-shell",
			label: "Dependency review",
			state: "running",
			startedAt: Date.now() - 11_000,
			currentAction: "Inspecting package metadata",
		});
		const state = stateForTest();
		state.activeAsyncCapacity = { used: 0, limit: 0, queued: 0 };
		assert.deepEqual(collectFleetStatusEntries(state).map((entry) => ({ key: entry.key, agent: entry.agent, description: entry.description })), [{
			key: "external:external-review",
			agent: "external · Dependency review",
			description: "Inspecting package metadata",
		}]);
		let widgetFactory: ((tui: unknown, theme: typeof theme) => { render(width: number): string[] }) | undefined;
		const ctx = {
			hasUI: true,
			ui: {
				setWidget(_key: string, content: typeof widgetFactory | undefined) { if (content) widgetFactory = content; },
				onTerminalInput() { return () => {}; },
				getEditorText() { return ""; },
				requestRender() {},
				notify() {},
				theme,
			},
		} as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { detailMode: "compact", refreshMs: 60_000 });
		try {
			fleet.setContext(ctx);
			const tui = { requestRender() {}, focusedComponent: Object.create(Editor.prototype) as Editor };
			const component = widgetFactory!(tui, theme);
			const compact = component.render(80)[0]!;
			assert.match(compact, /1 active job/);
			assert.doesNotMatch(compact, /Async runs|tokens/);
			fleet.handleKey("\x1b[B");
			const expanded = component.render(80).join("\n");
			assert.match(expanded, /external · Dependency review · running/);
			assert.match(expanded, /00:11/);
			assert.doesNotMatch(expanded.split("\n").find((line) => line.includes("Dependency review"))!, /tokens/);
		} finally {
			Date.now = originalNow;
			fleet.dispose();
			clearExternalRuns();
		}
	});

	it("warns when compact FleetView cannot inspect external jobs", () => {
		clearExternalRuns();
		const warnings: string[] = [];
		const originalWarn = console.warn;
		console.warn = (message?: unknown) => warnings.push(String(message));
		(globalThis as Record<PropertyKey, unknown>)[Symbol.for(EXTERNAL_RUN_REGISTRY_KEY)] = {
			version: EXTERNAL_RUN_REGISTRY_VERSION + 1,
			runs: new Map(),
		};
		try {
			assert.deepEqual(collectFleetStatusEntries(stateForTest()), []);
			assert.match(warnings[0]!, /Failed to inspect external jobs/);
		} finally {
			console.warn = originalWarn;
			clearExternalRuns();
		}
	});

	it("shows external-job problems once as TUI warnings instead of printing them over an interactive session", () => {
		clearExternalRuns();
		const notices: Array<[string, string]> = [];
		const warnings: string[] = [];
		const originalWarn = console.warn;
		console.warn = (message?: unknown) => warnings.push(String(message));
		const state = stateForTest();
		state.lastUiContext = { hasUI: true, ui: { notify: (message: string, level: string) => notices.push([message, level]) } } as never;
		try {
			(globalThis as Record<PropertyKey, unknown>)[Symbol.for(EXTERNAL_RUN_REGISTRY_KEY)] = {
				version: EXTERNAL_RUN_REGISTRY_VERSION,
				runs: new Map<string, unknown>([["session-current\0bad", { id: "bad", sessionId: "session-current", source: "tool", label: "Bad", state: "running", startedAt: Number.NaN }]]),
			};
			collectFleetStatusEntries(state);
			(globalThis as Record<PropertyKey, unknown>)[Symbol.for(EXTERNAL_RUN_REGISTRY_KEY)] = "not a registry";
			collectFleetStatusEntries(state);
			collectFleetStatusEntries(state);
			assert.deepEqual(warnings, []);
			assert.deepEqual(notices.map(([, level]) => level), ["warning", "warning"]);
			assert.match(notices[0]![0], /^\[pi-subagents\] Removed Malformed cached external run 'bad': /);
			assert.match(notices[1]![0], /^\[pi-subagents\] Failed to inspect external jobs: Malformed external-run registry/);
			assert.ok(!notices.some(([message]) => message.includes("\0")));
		} finally {
			console.warn = originalWarn;
			clearExternalRuns();
		}
	});

	it("resolves configured FleetView placement with a below-editor fallback", () => {
		assert.equal(resolveFleetViewPlacement(undefined), "belowEditor");
		assert.equal(resolveFleetViewPlacement("belowEditor"), "belowEditor");
		assert.equal(resolveFleetViewPlacement("aboveEditor"), "aboveEditor");
		assert.equal(resolveFleetViewPlacement("side"), "belowEditor");
	});

	it("renders main plus active children below the editor and bounds every line", () => {
		const state = stateForTest();
		state.activeAsyncCapacity = { used: 2, limit: 4, queued: 0 };
		// The Fleet display clock is snapped to the whole second; pin wall time to one.
		const originalNow = Date.now;
		const now = Math.floor(originalNow() / 1000) * 1000;
		Date.now = () => now;
		for (let index = 0; index < 7; index++) {
			state.foregroundControls.set(`run-${index}`, {
				runId: `run-${index}`,
				mode: "single",
				startedAt: now - 11_000 + index,
				updatedAt: now,
				currentAgent: `worker-${index}`,
				description: index === 0 ? "Inspect\nmodule 0" : `Inspect module ${index}`,
				...(index === 0 ? { model: "anthropic/fable-5", thinking: "low" } : {}),
				tokens: index === 0 ? 13_100 : 100,
			});
		}

		let widgetFactory: ((tui: unknown, theme: typeof theme) => { render(width: number): string[] }) | undefined;
		let toolsExpanded = false;
		const ctx = {
			hasUI: true,
			ui: {
				setWidget(key: string, content: typeof widgetFactory | undefined, options?: { placement?: string }) {
					assert.equal(key, FLEET_STATUS_WIDGET_KEY);
					if (content) {
						assert.equal(options?.placement, "belowEditor");
						widgetFactory = content;
					}
				},
				onTerminalInput() { return () => {}; },
				getEditorText() { return ""; },
				getToolsExpanded() { return toolsExpanded; },
				requestRender() {},
				notify() {},
				theme,
			},
		} as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { detailMode: "compact", refreshMs: 60_000 });
		try {
			fleet.setContext(ctx);
			assert.ok(widgetFactory);
			const tui = {
				requestRender() {},
				focusedComponent: Object.create(Editor.prototype) as Editor,
			};
			const component = widgetFactory!(tui, theme);
			const compactLines = component.render(80);
			assert.equal(compactLines.length, 1);
			assert.ok(compactLines[0]!.includes("7 active agents · Async runs 2/4"));
			assert.doesNotMatch(compactLines[0]!, /tokens|window|spent/);
			assert.ok(!compactLines[0]!.includes("↓/← to inspect"));
			assert.ok(visibleWidth(compactLines[0]!) <= 80);
			toolsExpanded = true;
			assert.match(component.render(120).join("\n"), /worker-0.*fable-5/);
			assert.equal(fleet.handleKey("\x1b"), undefined, "global details do not activate Fleet input capture");
			toolsExpanded = false;
			assert.equal(component.render(80).length, 1);

			state.activeAsyncCapacity = { used: 0, limit: 0, queued: 0 };
			const unlimitedIdleSummary = component.render(80)[0]!;
			assert.match(unlimitedIdleSummary, /7 active agents/);
			assert.doesNotMatch(unlimitedIdleSummary, /Async runs 0\/∞/);
			state.activeAsyncCapacity = { used: 2, limit: 0, queued: 0 };
			assert.match(component.render(80)[0]!, /Async runs 2\/∞/);
			state.activeAsyncCapacity = { used: 0, limit: 4, queued: 0 };
			assert.match(component.render(80)[0]!, /Async runs 0\/4/);
			state.activeAsyncCapacity = { used: 2, limit: 4, queued: 0 };

			assert.deepEqual(fleet.handleKey("\x1b[B"), { consume: true });
			const expandedLines = component.render(80);
			assert.ok(expandedLines.some((line) => line.includes("> Background work")));
			assert.ok(expandedLines.some((line) => line.includes("worker-0")), "unselected agents stay visible without selection markers");
			assert.ok(expandedLines.every((line) => !/[⏺◯]/u.test(line)), "selection avoids terminal-ambiguous circle glyphs");
			assert.ok(expandedLines.some((line) => line.includes("worker-0")), "selection shows compact identity");
			assert.ok(expandedLines.some((line) => /worker-0 · Fable 5 · running/.test(line)), "selection shows the compact identity with the model alias beside the role");
			assert.ok(expandedLines.every((line) => !line.includes("anthropic/fable-5")), "the full model id stays hidden until full expansion");
			toolsExpanded = true;
			const fullLines = component.render(80);
			assert.ok(fullLines.some((line) => line.includes("worker-0 (anthropic/fable-5 · thinking low)")));
			assert.ok(fullLines.some((line) => line.includes("00:11 · ↓ 13.1k tokens")));
			assert.ok(fullLines.every((line) => !line.includes(" more")), "default20 fits all seven workers");
			for (const line of expandedLines) assert.ok(visibleWidth(line) <= 80, `line exceeded width: ${line}`);

			toolsExpanded = false;
			assert.deepEqual(fleet.handleKey("\x1b"), { consume: true });
			assert.equal(component.render(80).length, 1);
			assert.deepEqual(fleet.handleKey("\x1b[D"), { consume: true });
			assert.ok(component.render(80).length > 1, "Left should also expand the roster");
		} finally {
			Date.now = originalNow;
			fleet.dispose();
		}
	});

	it("renders one compact active row per workflow task and suppresses completed history", () => {
		const state = stateForTest();
		state.asyncJobs.set("workflow-status-123456", {
			asyncId: "workflow-status-123456",
			asyncDir: "/tmp/workflow-status",
			mode: "workflow",
			status: "running",
			description: "Audit the active roster",
			startedAt: 1_000,
			steps: [
				{ index: 0, workflowKey: "done", agent: "scout", label: "Inspect old runs", status: "complete", startedAt: 1_100, model: "private/provider", tokens: { input: 100, output: 20, total: 120 } },
				{ index: 1, workflowKey: "live", agent: "worker", label: "Fix active status", description: "Use one concise row", status: "running", startedAt: 2_000, model: "private/provider", tokens: { input: 500, output: 40, total: 540 }, currentTool: "read", currentPath: "/private/path" },
				{ index: 2, workflowKey: "queued", agent: "reviewer", label: "Review active status", status: "pending" },
			],
		});
		let widgetFactory: ((tui: unknown, theme: typeof theme) => { render(width: number): string[] }) | undefined;
		const ctx = { hasUI: true, ui: {
			setWidget(_key: string, content: typeof widgetFactory | undefined) { if (content) widgetFactory = content; },
			onTerminalInput() { return () => {}; }, getEditorText() { return ""; },
			getToolsExpanded() { return false; }, requestRender() {}, notify() {}, theme,
		} } as unknown as ExtensionContext;
		const originalNow = Date.now;
		Date.now = () => 11_000;
		const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000, detailMode: "detailed" });
		try {
			fleet.setContext(ctx);
			const component = widgetFactory!({ requestRender() {} }, theme);
			const lines = component.render(120);
			const text = lines.join("\n");
			const narrowLines = component.render(60);
			assert.match(text, /workflow · running/);
			assert.match(text, /Audit the active roster/);
			assert.match(text, /Fix active status/);
			assert.match(text, /tool read/);
			assert.match(text, /running.*00:09|00:09.*running/);
			assert.match(text, /Review active status.*queued|queued.*Review active status/);
			assert.doesNotMatch(text, /Inspect old runs|private\/provider|540 tokens|private\/path|workflow-status-123456/);
			assert.equal(text.match(/Fix active status/g)?.length, 1);
			assert.ok(lines.every((line) => visibleWidth(line) <= 120));
			assert.ok(narrowLines.every((line) => visibleWidth(line) <= 60));
			state.asyncJobs.set("workflow-status-123456", {
				...state.asyncJobs.get("workflow-status-123456")!,
				steps: state.asyncJobs.get("workflow-status-123456")!.steps!.map((step) => step.workflowKey === "live" ? { ...step, status: "paused" as const } : step),
			});
			fleet.refresh();
			assert.match(component.render(120).join("\n"), /paused/);
			ctx.ui.getToolsExpanded = () => true;
			const expanded = component.render(240).join("\n");
			assert.match(expanded, /private\/provider|540 tokens/);
		} finally { Date.now = originalNow; fleet.dispose(); }
	});

	it("shows compact nested queued and attention work without terminal descendants", () => {
		const state = stateForTest();
		state.asyncJobs.set("nested-parent", {
			asyncId: "nested-parent", asyncDir: "/tmp/nested-parent", mode: "single", status: "running", startedAt: 1_000,
			steps: [{ agent: "parent-worker", status: "running", startedAt: 1_000, model: "private/provider", children: [
				{ id: "waiting", parentRunId: "nested-parent", parentStepIndex: 0, depth: 1, path: [], state: "queued", agent: "waiting" },
				{ id: "question", parentRunId: "nested-parent", parentStepIndex: 0, depth: 1, path: [], state: "running", activityState: "needs_attention", agent: "question", sessionName: "Clarify deployment task", currentTool: "read", startedAt: 2_000, model: "private/model" },
				{ id: "finished", parentRunId: "nested-parent", parentStepIndex: 0, depth: 1, path: [], state: "complete", agent: "finished" },
			]}],
		});
		let widgetFactory: ((tui: unknown, theme: typeof theme) => { render(width: number): string[] }) | undefined;
		const ctx = { hasUI: true, ui: {
			setWidget(_key: string, content: typeof widgetFactory | undefined) { if (content) widgetFactory = content; },
			onTerminalInput() { return () => {}; }, getEditorText() { return ""; }, getToolsExpanded() { return false; }, theme,
		} } as unknown as ExtensionContext;
		const originalNow = Date.now;
		Date.now = () => 11_000;
		const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000, maxRows: 10, detailMode: "detailed" });
		try {
			fleet.setContext(ctx);
			const text = widgetFactory!({ requestRender() {} }, theme).render(120).join("\n");
			assert.match(text, /parent-worker/);
			assert.match(text, /waiting.*queued/);
			assert.match(text, /Clarify deployment task.*question|question.*Clarify deployment task/);
			assert.match(text, /tool read/);
			assert.match(text, /review.*00:09|00:09.*review/);
			assert.doesNotMatch(text, /finished|private\/provider|private\/model/, "terminal history and full model ids stay out of the compact rows");
			assert.match(text, /parent-worker · Provider · running/, "the owner row names its model alias beside the role");
			assert.match(text, /question · Model · running/, "the nested row names its model alias beside the role");
		} finally { Date.now = originalNow; fleet.dispose(); }
	});

	it("keeps common FleetView agent identities on distinct theme colors", () => {
		for (const [left, right] of [["scout", "worker"], ["tester", "explorer"], ["debug", "videoReview"]] as const) {
			assert.notEqual(fleetAgentIdentityColor(left), fleetAgentIdentityColor(right));
		}
	});

	it("keeps nested attention visible in compact and expanded rows with or without tool activity", () => {
		const state = stateForTest();
		state.asyncJobs.set("nested-parent", {
			asyncId: "nested-parent", asyncDir: "/tmp/nested-parent", mode: "single", status: "running", startedAt: 1_000,
			steps: [{ agent: "parent-worker", status: "running", children: [
				{ id: "with-tool", parentRunId: "nested-parent", parentStepIndex: 0, depth: 1, path: [], state: "running", activityState: "needs_attention", agent: "with-tool", currentTool: "read" },
				{ id: "without-tool", parentRunId: "nested-parent", parentStepIndex: 0, depth: 1, path: [], state: "running", activityState: "needs_attention", agent: "without-tool" },
			]}],
		});
		let widgetFactory: ((tui: unknown, theme: typeof theme) => { render(width: number): string[] }) | undefined;
		let toolsExpanded = false;
		const ctx = { hasUI: true, ui: {
			setWidget(_key: string, content: typeof widgetFactory | undefined) { if (content) widgetFactory = content; },
			onTerminalInput() { return () => {}; }, getEditorText() { return ""; }, getToolsExpanded() { return toolsExpanded; }, theme,
		} } as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000, maxRows: 10, detailMode: "detailed" });
		try {
			fleet.setContext(ctx);
			const component = widgetFactory!({ requestRender() {} }, theme);
			const compact = component.render(160).join("\n");
			assert.match(compact, /with-tool.*⚠ review.*tool read/);
			assert.match(compact, /without-tool.*⚠ review/);
			toolsExpanded = true;
			const expandedRows = component.render(160).filter((line) => /with-tool|without-tool/.test(line));
			assert.equal(expandedRows.length, 2);
			assert.ok(expandedRows.every((line) => line.includes("⚠ needs review")), expandedRows.join("\n"));
			assert.match(expandedRows.find((line) => line.includes("with-tool"))!, /tool read/);
		} finally { fleet.dispose(); }
	});

	it("keeps aggregate activity on its owning parallel run instead of projecting it onto child steps", () => {
		const state = stateForTest();
		state.asyncJobs.set("parallel-job", {
			asyncId: "parallel-job", asyncDir: "/tmp/parallel-job", mode: "parallel", status: "running", startedAt: 1_000,
			currentTool: "write",
			steps: [
				{ index: 0, agent: "step-owner", status: "running", currentTool: "read" },
				{ index: 1, agent: "step-sibling", status: "running" },
				{ index: 2, agent: "pending-step", status: "pending" },
			],
		});
		state.foregroundControls.set("foreground-parallel", {
			runId: "foreground-parallel", mode: "parallel", startedAt: 1_000, updatedAt: 1_001, currentTool: "write",
			activeChildren: new Map([
				[0, { index: 0, agent: "foreground-owner", startedAt: 1_000, updatedAt: 1_001, currentTool: "read" }],
				[1, { index: 1, agent: "foreground-sibling", startedAt: 1_000, updatedAt: 1_001 }],
			]),
		});
		const entries = collectFleetStatusEntries(state);
		assert.equal(entries.find((entry) => entry.key === "async:parallel-job:0")?.activity, "tool read waiting --:--");
		for (const key of ["async:parallel-job:1", "async:parallel-job:2"]) {
			assert.equal(entries.find((entry) => entry.key === key)?.activity, undefined, `${key} must not inherit aggregate job activity`);
		}
		assert.equal(entries.find((entry) => entry.key === "foreground-active:foreground-parallel:0")?.activity, "tool read waiting --:--");
		assert.equal(entries.find((entry) => entry.key === "foreground-active:foreground-parallel:1")?.activity, undefined, "foreground sibling must not inherit aggregate control activity");
	});

	it("preserves materialized foreground control and linked workflow-step attention without sibling bleed", () => {
		const state = stateForTest();
		state.asyncJobs.set("attention-workflow", {
			asyncId: "attention-workflow", asyncDir: "/tmp/attention-workflow", mode: "workflow", status: "running", startedAt: 1_000,
			steps: [
				{ index: 0, workflowKey: "control-attention", agent: "worker", status: "running" },
				{ index: 1, workflowKey: "linked-attention", agent: "reviewer", status: "running", activityState: "needs_attention" },
				{ index: 2, workflowKey: "normal-sibling", agent: "tester", status: "running" },
			],
		});
		for (const [workflowKey, currentActivityState] of [
			["control-attention", "needs_attention"],
			["linked-attention", undefined],
			["normal-sibling", undefined],
		] as const) {
			const runId = `control-${workflowKey}`;
			state.foregroundControls.set(runId, {
				runId, mode: "delegate", startedAt: 1_000, updatedAt: 1_001, parentWorkflowRunId: "attention-workflow", workflowKey,
				currentAgent: workflowKey,
				...(currentActivityState ? { currentActivityState } : {}),
			});
		}
		state.foregroundControls.set("foreground-child-attention", {
			runId: "foreground-child-attention", mode: "parallel", startedAt: 1_000, updatedAt: 1_001,
			activeChildren: new Map([
				[0, { index: 0, agent: "child-attention", startedAt: 1_000, updatedAt: 1_001, currentActivityState: "needs_attention" }],
				[1, { index: 1, agent: "child-sibling", startedAt: 1_000, updatedAt: 1_001 }],
			]),
		});
		const entries = collectFleetStatusEntries(state);
		assert.equal(entries.find((entry) => entry.key === "foreground-active:foreground-child-attention:0")?.attention, true, "child-owned attention remains on its materialized row");
		assert.equal(entries.find((entry) => entry.key === "foreground-active:foreground-child-attention:1")?.attention, undefined, "child-owned attention must not bleed to its active sibling");
		assert.equal(entries.find((entry) => entry.key === "foreground-active:control-control-attention:0")?.attention, true, "control attention remains on its materialized row");
		assert.equal(entries.find((entry) => entry.key === "foreground-active:control-linked-attention:0")?.attention, true, "linked workflow-step attention transfers to its materialized row");
		assert.equal(entries.find((entry) => entry.key === "foreground-active:control-normal-sibling:0")?.attention, undefined, "sibling workflow row must remain unattended");
	});

	it("names the recorded foreground attention cause and falls back to needs review only without one", () => {
		const state = stateForTest();
		state.asyncJobs.set("cause-workflow", {
			asyncId: "cause-workflow", asyncDir: "/tmp/cause-workflow", mode: "workflow", status: "running", startedAt: 1_000,
			steps: [{ index: 0, workflowKey: "linked-cause", agent: "reviewer", status: "running", activityState: "needs_attention", attentionCause: "steer_failed" }],
		});
		state.foregroundControls.set("fg-single", { runId: "fg-single", mode: "single", startedAt: 1_000, updatedAt: 1_001, currentAgent: "worker", currentActivityState: "needs_attention", attentionCause: "no_progress" });
		state.foregroundControls.set("fg-unknown", { runId: "fg-unknown", mode: "single", startedAt: 1_000, updatedAt: 1_001, currentAgent: "worker", currentActivityState: "needs_attention" });
		state.foregroundControls.set("fg-linked", { runId: "fg-linked", mode: "delegate", startedAt: 1_000, updatedAt: 1_001, parentWorkflowRunId: "cause-workflow", workflowKey: "linked-cause", currentAgent: "reviewer" });
		state.foregroundControls.set("fg-parallel", {
			runId: "fg-parallel", mode: "parallel", startedAt: 1_000, updatedAt: 1_001,
			activeChildren: new Map([
				[0, { index: 0, agent: "a", startedAt: 1_000, updatedAt: 1_001, currentActivityState: "needs_attention", attentionCause: "tool_failures" }],
				[1, { index: 1, agent: "b", startedAt: 1_000, updatedAt: 1_001, currentActivityState: "needs_attention", attentionCause: "tool_open" }],
			]),
		});
		const entries = collectFleetStatusEntries(state);
		const cause = (key: string) => entries.find((entry) => entry.key === key)?.attentionCause;
		assert.equal(cause("foreground-active:fg-single:0"), "no_progress");
		assert.equal(cause("foreground-active:fg-unknown:0"), undefined);
		assert.equal(cause("foreground-active:fg-linked:0"), "steer_failed");
		assert.equal(cause("foreground-active:fg-parallel:0"), "tool_failures");
		assert.equal(cause("foreground-active:fg-parallel:1"), "tool_open");
	});

	it("keeps async owner, nested, and workflow tool activity sanitized at render time", () => {
		const state = stateForTest();
		const untrustedTool = "read\n\u0007\u001b[31mANSI\u001b[0m";
		const owner = {
			asyncId: "owner", asyncDir: "/tmp/owner", mode: "single" as const, status: "running" as const, startedAt: 1_000,
			description: "owner-agent", currentTool: untrustedTool,
			nestedChildren: [{ id: "nested", parentRunId: "owner", depth: 1, path: [], state: "running" as const, agent: "nested-agent", currentTool: untrustedTool }],
		};
		const workflow = {
			asyncId: "workflow", asyncDir: "/tmp/workflow", mode: "workflow" as const, status: "running" as const, startedAt: 1_000,
			currentTool: untrustedTool,
			steps: [{ index: 0, workflowKey: "task", agent: "worker", label: "workflow task", status: "running" as const, currentTool: untrustedTool }],
		};
		state.asyncJobs.set(owner.asyncId, owner);
		state.asyncJobs.set(workflow.asyncId, workflow);
		let widgetFactory: ((tui: unknown, theme: typeof theme) => { render(width: number): string[] }) | undefined;
		let toolsExpanded = false;
		const ctx = { hasUI: true, ui: {
			setWidget(_key: string, content: typeof widgetFactory | undefined) { if (content) widgetFactory = content; },
			onTerminalInput() { return () => {}; }, getEditorText() { return ""; }, getToolsExpanded() { return toolsExpanded; }, theme,
		} } as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000, maxRows: 10, detailMode: "detailed" });
		try {
			fleet.setContext(ctx);
			const component = widgetFactory!({ requestRender() {} }, theme);
			const compactLines = component.render(200);
			const compact = compactLines.join("\n");
			assert.ok(compactLines.every((line) => visibleWidth(line) <= 200));
			for (const identity of ["owner-agent", "nested-agent", "workflow task"]) {
				const line = compact.split("\n").find((candidate) => candidate.includes(identity));
				assert.ok(line?.includes("tool read ANSI"), `${identity}: ${line}`);
			}
			toolsExpanded = true;
			const expandedLines = component.render(200);
			const expanded = expandedLines.join("\n");
			assert.ok(expandedLines.every((line) => visibleWidth(line) <= 200));
			assert.match(expanded, /nested-agent.*tool read ANSI/);
			assert.match(expanded, /workflow task.*tool read ANSI/);
			assert.doesNotMatch(`${compact}\n${expanded}`, /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]|\u001b/);
			assert.equal(owner.currentTool, untrustedTool);
			assert.equal(owner.nestedChildren[0]!.currentTool, untrustedTool);
			assert.equal(workflow.currentTool, untrustedTool);
			assert.equal(workflow.steps[0]!.currentTool, untrustedTool);
		} finally { fleet.dispose(); }
	});

	it("fits assignment before factual activity across compact widths without losing safety state", () => {
		const state = stateForTest();
		const assignment = `Audit 🚀界 ${"workflow consistency ".repeat(5)}\u001b[31mprivate\u001b[0m\nnotes`;
		state.asyncJobs.set("responsive", {
			asyncId: "responsive", asyncDir: "/tmp/responsive", mode: "single", status: "running", startedAt: 1_000,
			steps: [{ agent: "worker", status: "running", label: assignment, activityState: "needs_attention", currentTool: "read", startedAt: 2_000 }],
		});
		let widgetFactory: ((tui: unknown, theme: typeof theme) => { render(width: number): string[] }) | undefined;
		const ctx = { hasUI: true, ui: {
			setWidget(_key: string, content: typeof widgetFactory | undefined) { if (content) widgetFactory = content; },
			onTerminalInput() { return () => {}; }, getEditorText() { return ""; }, getToolsExpanded() { return false; }, theme,
		} } as unknown as ExtensionContext;
		const originalNow = Date.now;
		Date.now = () => 11_000;
		const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000, detailMode: "detailed" });
		try {
			fleet.setContext(ctx);
			const component = widgetFactory!({ requestRender() {} }, theme);
			const assignmentWidths: number[] = [];
			for (const width of [40, 60, 80, 120, 240]) {
				const row = component.render(width).find((line) => line.includes("worker"));
				assert.ok(row);
				assert.ok(visibleWidth(row!) <= width, `${width}: ${row}`);
				assert.match(row!, /running 00:09 ⚠ review/);
				if (width === 40) assert.match(row!, /\.{2,}|…/);
				if (width < 240) assert.doesNotMatch(row!, /private|notes/);
				const roleIndex = row!.indexOf(" · worker");
				assignmentWidths.push(visibleWidth(row!.slice(0, roleIndex)));
			}
			assert.ok(assignmentWidths[1]! > assignmentWidths[0]!);
			assert.ok(assignmentWidths[2]! > assignmentWidths[1]!);
			assert.ok(assignmentWidths[3]! > assignmentWidths[2]!);
			const wide = component.render(240).find((line) => line.includes("worker"))!;
			assert.match(wide, /Audit 🚀界/);
			assert.match(wide, /private.*notes/);
			assert.equal(wide.includes("\u001b[31m"), false);
			assert.match(wide, /tool read/);
			assert.doesNotMatch(wide, /…/);
		} finally { Date.now = originalNow; fleet.dispose(); }
	});

	it("keeps agent color stable when async display labels differ", () => {
		const state = stateForTest();
		state.asyncJobs.set("labeled-agents", {
			asyncId: "labeled-agents",
			asyncDir: "/tmp/labeled-agents",
			status: "running",
			mode: "parallel",
			startedAt: Date.now() - 1_000,
			updatedAt: Date.now(),
			steps: [
				{ agent: "scout", label: "Find seams", status: "running", index: 0 },
				{ agent: "scout", label: "Audit API", status: "running", index: 1 },
			],
		});
		const colorTheme = {
			fg: (name: string, text: string) => `⟦${name}⟧${text}⟦/⟧`,
			bg: (_name: string, text: string) => text,
			bold: (text: string) => text,
		};
		let widgetFactory: ((tui: unknown, theme: typeof colorTheme) => { render(width: number): string[] }) | undefined;
		const ctx = {
			hasUI: true,
			ui: {
				setWidget(_key: string, content: typeof widgetFactory | undefined) { if (content) widgetFactory = content; },
				onTerminalInput() { return () => {}; },
				getEditorText() { return ""; },
				requestRender() {},
				notify() {},
				theme: colorTheme,
			},
		} as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { detailMode: "compact", refreshMs: 60_000 });
		try {
			fleet.setContext(ctx);
			const component = widgetFactory!({ requestRender() {}, focusedComponent: Object.create(Editor.prototype) as Editor }, colorTheme);
			assert.deepEqual(fleet.handleKey("\x1b[B"), { consume: true });
			const lines = component.render(160);
			const colorFor = (label: string) => lines.find((line) => line.includes(label))?.match(/⟦(\w+)⟧scout/)?.[1];
			assert.equal(colorFor("Find seams"), colorFor("Audit API"));
			assert.equal(colorFor("Find seams"), fleetAgentIdentityColor("scout"));
		} finally {
			fleet.dispose();
		}
	});

	it("keeps occupied capacity visible without active child rows", () => {
		const state = stateForTest();
		state.activeAsyncCapacity = { used: 1, limit: 2, queued: 0 };
		let widgetFactory: ((tui: unknown, theme: typeof theme) => { render(width: number): string[] }) | undefined;
		const ctx = {
			hasUI: true,
			ui: {
				setWidget(_key: string, content: typeof widgetFactory | undefined) { if (content) widgetFactory = content; },
				onTerminalInput() { return () => {}; },
				getEditorText() { return ""; },
				requestRender() {},
				notify() {},
				theme,
			},
		} as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { detailMode: "compact", refreshMs: 60_000 });
		try {
			fleet.setContext(ctx);
			assert.ok(widgetFactory);
			assert.deepEqual(widgetFactory!({ requestRender() {} }, theme).render(80), ["  Async runs 1/2"]);
		} finally {
			fleet.dispose();
		}
	});

	it("reports queue depth beside used capacity in both summary forms", () => {
		const state = stateForTest();
		state.asyncJobs.set("run-live", { asyncId: "run-live", asyncDir: "/tmp/run-live", mode: "single", status: "running", startedAt: Date.now(), agents: ["worker"] });
		state.activeAsyncCapacity = { used: 2, limit: 2, queued: 3 };
		let widgetFactory: ((tui: unknown, theme: typeof theme) => { render(width: number): string[] }) | undefined;
		const ctx = {
			hasUI: true,
			ui: {
				setWidget(_key: string, content: typeof widgetFactory | undefined) { if (content) widgetFactory = content; },
				onTerminalInput() { return () => {}; },
				getEditorText() { return ""; },
				requestRender() {},
				notify() {},
				theme,
			},
		} as unknown as ExtensionContext;
		const mount = (detailMode: "roster" | "compact"): { fleet: SubagentFleetStatus; render: () => string[] } => {
			const fleet = new SubagentFleetStatus(state, () => {}, { detailMode, refreshMs: 60_000 });
			fleet.setContext(ctx);
			const component = widgetFactory!({ requestRender() {}, focusedComponent: Object.create(Editor.prototype) as Editor }, theme);
			return { fleet, render: () => component.render(80) };
		};
		const roster = mount("roster");
		const compact = mount("compact");
		try {
			const header = roster.render().find((line) => line.includes("Background work"));
			assert.ok(header, "the collapsed roster header is rendered");
			assert.match(header, /Background work · Async runs 2\/2 · 3 queued/, "the collapsed header reports depth beside used capacity");
			assert.match(compact.render()[0]!, /Async runs 2\/2 · 3 queued/, "the compact summary reports the same depth");
			state.activeAsyncCapacity = { used: 2, limit: 2, queued: 0 };
			assert.doesNotMatch(compact.render()[0]!, /queued/, "a zero depth is not rendered");
			assert.doesNotMatch(roster.render().find((line) => line.includes("Background work")) ?? "", /queued/);
		} finally {
			roster.fleet.dispose();
			compact.fleet.dispose();
		}
	});

	it("keeps one queued agent visible in the compact summary", () => {
		const state = stateForTest();
		state.asyncJobs.set("run-worker", {
			asyncId: "run-worker",
			asyncDir: "/tmp/run-worker",
			status: "queued",
			mode: "single",
			startedAt: 10,
			updatedAt: 20,
			totalTokens: { input: 40, output: 2, total: 42, window: 30, windowPeak: 35 },
		});
		let widgetFactory: ((tui: unknown, theme: typeof theme) => { render(width: number): string[] }) | undefined;
		const ctx = {
			hasUI: true,
			ui: {
				setWidget(_key: string, content: typeof widgetFactory | undefined) { if (content) widgetFactory = content; },
				onTerminalInput() { return () => {}; },
				getEditorText() { return ""; },
				requestRender() {},
				notify() {},
				theme,
			},
		} as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { detailMode: "compact", refreshMs: 60_000 });
		try {
			fleet.setContext(ctx);
			const component = widgetFactory!({ requestRender() {} }, theme);
			const lines = component.render(50);
			assert.equal(lines.length, 1);
			assert.ok(lines[0]!.includes("1 active agent"));
			assert.match(lines[0]!, /1 queued.*1 active agent/, "waiting signal precedes routine usage at narrow width");
			assert.doesNotMatch(component.render(100)[0]!, /window|spent|tokens/, "roomy summary stays free of usage detail");
			assert.ok(visibleWidth(lines[0]!) <= 50);
		} finally {
			fleet.dispose();
		}
	});

	it("repaints unchanged running entries but keeps queued-only ticks quiet", () => {
		const refreshCount = (status: "running" | "queued"): number => {
			const state = stateForTest();
			state.asyncJobs.set(`run-${status}`, {
				asyncId: `run-${status}`,
				asyncDir: `/tmp/run-${status}`,
				status,
				mode: "single",
				startedAt: 10,
				updatedAt: 20,
			});
			let widgetFactory: ((tui: unknown, theme: typeof theme) => { render(width: number): string[] }) | undefined;
			let renderRequests = 0;
			const ctx = {
				hasUI: true,
				ui: {
					setWidget(_key: string, content: typeof widgetFactory | undefined) { if (content) widgetFactory = content; },
					onTerminalInput() { return () => {}; },
					getEditorText() { return ""; },
					requestRender() {},
					notify() {},
					theme,
				},
			} as unknown as ExtensionContext;
			const fleet = new SubagentFleetStatus(state, () => {}, { detailMode: "compact", refreshMs: 60_000 });
			try {
				fleet.setContext(ctx);
				assert.ok(widgetFactory);
				widgetFactory!({ requestRender() { renderRequests++; } }, theme);
				fleet.refresh();
				return renderRequests;
			} finally {
				fleet.dispose();
			}
		};

		assert.equal(refreshCount("running"), 1);
		assert.equal(refreshCount("queued"), 0);
	});

	it("counts project panes in compact status", () => {
		const state = stateForTest();
		const projectRoot = path.join("fixtures", "peer-project");
		const asyncDir = path.join("fixtures", "async-run");
		state.asyncJobs.set("run-view", {
			asyncId: "run-view",
			asyncDir,
			status: "running",
			mode: "single",
			agents: ["worker"],
			startedAt: Date.now() - 12_000,
			updatedAt: Date.now() - 1_000,
		});
		state.herdrProjectPanes = new Map([[projectRoot, {
			projectRoot,
			bindingPath: path.join(projectRoot, ".pi/subagents/project-panes/herdr.json"),
			paneId: "w1:p50",
			openedAt: "2026-01-01T00:00:00.000Z",
			state: "open",
			agentStatus: "needs_attention",
			ownership: "verified",
			safeToClose: false,
			refreshedAt: Date.now() - 2_000,
			summary: "worker needs attention",
		}]]);

		let widgetFactory: ((tui: unknown, theme: typeof theme) => { render(width: number): string[] }) | undefined;
		const ctx = {
			hasUI: true,
			ui: {
				setWidget(_key: string, content: typeof widgetFactory | undefined) { if (content) widgetFactory = content; },
				onTerminalInput() { return () => {}; },
				getEditorText() { return ""; },
				requestRender() {},
				notify() {},
				theme,
			},
		} as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { detailMode: "compact", refreshMs: 60_000 });
		try {
			fleet.setContext(ctx);
			const component = widgetFactory!({ requestRender() {}, focusedComponent: Object.create(Editor.prototype) as Editor }, theme);
			const compact = component.render(100)[0]!;
			assert.match(compact, /1 active agent/);
			assert.match(compact, /1 pane \(1 ⚠\)/);
			assert.deepEqual(fleet.handleKey("\x1b[B"), { consume: true });
			const expanded = component.render(100).join("\n");
			assert.match(expanded, /project panes/);
			assert.match(expanded, /peer-project · w1:p50/);
			assert.match(expanded, /peer-project.*needs_attention/);
			assert.doesNotMatch(expanded, /views/);
		} finally {
			fleet.dispose();
		}
	});

	it("registers above the editor when configured", () => {
		const state = stateForTest();
		state.foregroundControls.set("run-worker", {
			runId: "run-worker",
			mode: "single",
			startedAt: 10,
			updatedAt: 20,
			currentAgent: "worker",
		});
		let placement: string | undefined;
		const ctx = {
			hasUI: true,
			ui: {
				setWidget(_key: string, content: unknown, options?: { placement?: string }) {
					if (content) placement = options?.placement;
				},
				onTerminalInput() { return () => {}; },
				getEditorText() { return ""; },
				notify() {},
				theme,
			},
		} as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { detailMode: "compact", refreshMs: 60_000, placement: "aboveEditor" });
		try {
			fleet.setContext(ctx);
			assert.equal(placement, "aboveEditor");
		} finally {
			fleet.dispose();
		}
	});

	it("stops refreshing when the captured extension context becomes stale", () => {
		const state = stateForTest();
		state.foregroundControls.set("run-worker", {
			runId: "run-worker",
			mode: "single",
			startedAt: 10,
			updatedAt: 20,
			currentAgent: "worker",
		});
		let stale = false;
		let contextReads = 0;
		let inputUnsubscribes = 0;
		let widgetRemovals = 0;
		const ctx = {
			get hasUI() {
				contextReads++;
				if (stale) {
					throw new Error("This extension ctx is stale after session replacement or reload.");
				}
				return true;
			},
			ui: {
				setWidget(_key: string, content: unknown) {
					if (content === undefined) widgetRemovals++;
				},
				onTerminalInput() { return () => { inputUnsubscribes++; }; },
				getEditorText() { return ""; },
				notify() {},
				theme,
			},
		} as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { detailMode: "compact", refreshMs: 60_000 });
		try {
			fleet.setContext(ctx);
			stale = true;
			assert.doesNotThrow(() => fleet.refresh());
			assert.equal(inputUnsubscribes, 1);
			assert.equal(widgetRemovals, 1);
			assert.equal((fleet as unknown as { timer?: unknown }).timer, undefined);
			const readsAfterStaleRefresh = contextReads;
			fleet.refresh();
			assert.equal(contextReads, readsAfterStaleRefresh, "later refreshes must not reuse the stale context");
		} finally {
			fleet.dispose();
		}
	});

	it("does not swallow unrelated widget cleanup errors", () => {
		const state = stateForTest();
		state.foregroundControls.set("run-worker", {
			runId: "run-worker",
			mode: "single",
			startedAt: 10,
			updatedAt: 20,
			currentAgent: "worker",
		});
		const ctx = {
			hasUI: true,
			ui: {
				setWidget(_key: string, content: unknown) {
					if (content === undefined) throw new Error("widget cleanup failed");
				},
				onTerminalInput() { return () => {}; },
				getEditorText() { return ""; },
				notify() {},
				theme,
			},
		} as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { detailMode: "compact", refreshMs: 60_000 });
		fleet.setContext(ctx);
		assert.throws(() => fleet.dispose(), /widget cleanup failed/);
	});

	it("preserves multiple unrelated UI cleanup errors", () => {
		const state = stateForTest();
		state.foregroundControls.set("run-worker", {
			runId: "run-worker",
			mode: "single",
			startedAt: 10,
			updatedAt: 20,
			currentAgent: "worker",
		});
		const ctx = {
			hasUI: true,
			ui: {
				setWidget(_key: string, content: unknown) {
					if (content === undefined) throw new Error("widget cleanup failed");
				},
				onTerminalInput() {
					return () => { throw new Error("input cleanup failed"); };
				},
				getEditorText() { return ""; },
				notify() {},
				theme,
			},
		} as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { detailMode: "compact", refreshMs: 60_000 });
		fleet.setContext(ctx);
		assert.throws(
			() => fleet.dispose(),
			(error: unknown) => error instanceof AggregateError
				&& error.errors.map(String).join("\n").includes("input cleanup failed")
				&& error.errors.map(String).join("\n").includes("widget cleanup failed"),
		);
	});

	it("keeps widget ownership through invalidation so an empty refresh removes it", () => {
		const state = stateForTest();
		state.foregroundControls.set("run-worker", {
			runId: "run-worker",
			mode: "single",
			startedAt: 10,
			updatedAt: 20,
			currentAgent: "worker",
		});
		let widgetFactory: ((tui: unknown, theme: typeof theme) => { render(width: number): string[]; invalidate(): void }) | undefined;
		let removals = 0;
		const ctx = {
			hasUI: true,
			ui: {
				setWidget(_key: string, content: typeof widgetFactory | undefined) {
					if (content) widgetFactory = content;
					else removals++;
				},
				onTerminalInput() { return () => {}; },
				getEditorText() { return ""; },
				requestRender() {},
				notify() {},
				theme,
			},
		} as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { detailMode: "compact", refreshMs: 60_000 });
		try {
			fleet.setContext(ctx);
			const component = widgetFactory!({ requestRender() {} }, theme);
			component.invalidate();
			state.foregroundControls.clear();
			fleet.refresh();
			assert.equal(removals, 1);
		} finally {
			fleet.dispose();
		}
	});

	it("removes the dynamic widget while the fleet inspector owns the viewport", () => {
		const state = stateForTest();
		state.foregroundControls.set("run-worker", {
			runId: "run-worker",
			mode: "single",
			startedAt: 10,
			updatedAt: 20,
			currentAgent: "worker",
		});
		const registrations: string[] = [];
		const ctx = {
			hasUI: true,
			ui: {
				setWidget(_key: string, content: unknown) {
					registrations.push(content ? "shown" : "hidden");
				},
				onTerminalInput() { return () => {}; },
				getEditorText() { return ""; },
				requestRender() {},
				notify() {},
				theme,
			},
		} as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { detailMode: "compact", refreshMs: 60_000 });
		try {
			fleet.setContext(ctx);
			state.fleetInspectorOpen = true;
			fleet.refresh();
			state.fleetInspectorOpen = false;
			fleet.refresh();
			assert.deepEqual(registrations, ["shown", "hidden", "shown"]);
		} finally {
			fleet.dispose();
		}
	});

	it("indents a grouped run's steps under its own row", () => {
		const state = stateForTest();
		state.asyncJobs.set("group-owner", {
			asyncId: "group-owner",
			asyncDir: "/tmp/group-owner",
			status: "running",
			mode: "single",
			startedAt: 10,
			updatedAt: 20,
			steps: [{ agent: "owner", index: 0, status: "running" }],
			nestedChildren: [{
				id: "group-child",
				parentRunId: "group-owner",
				parentStepIndex: 0,
				depth: 1,
				path: [{ runId: "group-owner", stepIndex: 0 }],
				mode: "workflow" as const,
				state: "running" as const,
				agent: "scout-owner",
				startedAt: 10,
				steps: [{ agent: "scout-first", status: "running" as const, startedAt: 10 }, { agent: "scout-second", status: "running" as const, startedAt: 10 }],
			}],
		});
		let widgetFactory: ((tui: unknown, theme: typeof theme) => { render(width: number): string[] }) | undefined;
		const ctx = {
			hasUI: true,
			ui: {
				setWidget(_key: string, content: typeof widgetFactory | undefined) { if (content) widgetFactory = content; },
				onTerminalInput() { return () => {}; },
				getEditorText() { return ""; },
				getToolsExpanded() { return true; },
				requestRender() {},
				notify() {},
				theme,
			},
		} as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { detailMode: "compact", maxRows: 8, refreshMs: 60_000 });
		try {
			fleet.setContext(ctx);
			const component = widgetFactory!({ requestRender() {}, focusedComponent: Object.create(Editor.prototype) as Editor }, theme);
			const lines = component.render(120).map((line) => line.replace(/\u001b\[[0-9;]*m/g, ""));
			const parent = lines.find((line) => line.includes("workflow run"));
			const child = lines.find((line) => line.includes("scout-first"));
			assert.ok(parent && child, `expected the grouped row and its step row: ${lines.join("\n")}`);
			const indent = (line: string) => line.match(/^ */)![0].length;
			assert.ok(indent(child!) > indent(parent!), `a step row is indented under its grouped run row: ${JSON.stringify({ parent, child })}`);
		} finally {
			fleet.dispose();
		}
	});

	it("renders retained nested terminal siblings under an active owner with bounded leaves", () => {
		const state = stateForTest();
		state.asyncJobs.set("supervisor", {
			asyncId: "supervisor",
			asyncDir: "/tmp/supervisor",
			status: "running",
			mode: "single",
			startedAt: 10,
			updatedAt: 20,
			steps: [{ agent: "supervisor", index: 0, status: "running" }],
			nestedChildren: [0, 1, 2, 3, 4].map((index) => ({
				id: `nested-${index}`,
				parentRunId: "supervisor",
				parentStepIndex: 0,
				depth: 1,
				path: [{ runId: "supervisor", stepIndex: 0 }],
				state: index === 0 ? "complete" as const : "running" as const,
				agent: `leaf-${index}`,
				model: index === 0 ? "provider/gpt-5.6-luna:medium" : "provider/gpt-5.6-luna",
				thinking: "medium",
				startedAt: 10,
				lastUpdate: 20,
				...(index === 4 ? {
					children: [{
						id: "nested-hidden-child",
						parentRunId: "nested-4",
						depth: 2,
						path: [{ runId: "supervisor", stepIndex: 0 }, { runId: "nested-4" }],
						state: "running" as const,
						agent: "hidden-child",
					}],
				} : {}),
			})),
		});
		let widgetFactory: ((tui: unknown, theme: typeof theme) => { render(width: number): string[] }) | undefined;
		const ctx = {
			hasUI: true,
			ui: {
				setWidget(_key: string, content: typeof widgetFactory | undefined) { if (content) widgetFactory = content; },
				onTerminalInput() { return () => {}; },
				getEditorText() { return ""; },
				getToolsExpanded() { return true; },
				requestRender() {},
				notify() {},
				theme,
			},
		} as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { detailMode: "compact", maxRows: 6, refreshMs: 60_000 });
		try {
			fleet.setContext(ctx);
			const tui = { requestRender() {}, focusedComponent: Object.create(Editor.prototype) as Editor };
			const component = widgetFactory!(tui, theme);
			assert.ok(component.render(120).length > 1, "global full expansion shows retained history without activating input capture");
			assert.deepEqual(fleet.handleKey("\x1b[B"), { consume: true });
			const lines = component.render(120).join("\n");
			assert.match(lines, /supervisor/);
			for (const [index, state] of ["complete", "running", "running", "running"].entries()) {
				const line = lines.split("\n").find((candidate) => candidate.includes(`leaf-${index}`));
				assert.ok(line);
				assert.match(line!, /gpt-5.6-luna/);
				assert.match(line!, /thinking medium/);
				assert.match(line!, new RegExp(state));
			}
			assert.doesNotMatch(lines, /leaf-4.*running/);
			assert.doesNotMatch(lines, /hidden-child/);
			assert.match(lines, /↓ 2 more/, "complete identity tree is bounded only by the configured window");
		} finally {
			fleet.dispose();
		}
	});

	it("counts hidden nested leaves across multiple parallel children", () => {
		const state = stateForTest();
		state.asyncJobs.set("supervisor", {
			asyncId: "supervisor",
			asyncDir: "/tmp/supervisor",
			status: "running",
			mode: "single",
			startedAt: 10,
			updatedAt: 20,
			steps: [{ agent: "supervisor", index: 0, status: "running" }],
			nestedChildren: [
				{
					id: "nested-a",
					parentRunId: "supervisor",
					parentStepIndex: 0,
					depth: 1,
					path: [{ runId: "supervisor", stepIndex: 0 }],
					state: "running",
					mode: "parallel",
					steps: [0, 1, 2, 3].map((index) => ({ agent: `child-a-${index}`, index, status: "running" as const })),
				},
				{
					id: "nested-b",
					parentRunId: "supervisor",
					parentStepIndex: 0,
					depth: 1,
					path: [{ runId: "supervisor", stepIndex: 0 }],
					state: "running",
					mode: "parallel",
					steps: [0, 1].map((index) => ({ agent: `child-b-${index}`, index, status: "running" as const })),
				},
			],
		});
		let widgetFactory: ((tui: unknown, theme: typeof theme) => { render(width: number): string[] }) | undefined;
		const ctx = {
			hasUI: true,
			ui: {
				setWidget(_key: string, content: typeof widgetFactory | undefined) { if (content) widgetFactory = content; },
				onTerminalInput() { return () => {}; },
				getEditorText() { return ""; },
				requestRender() {},
				notify() {},
				theme,
			},
		} as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { detailMode: "compact", maxRows: 6, refreshMs: 60_000 });
		try {
			fleet.setContext(ctx);
			const tui = { requestRender() {}, focusedComponent: Object.create(Editor.prototype) as Editor };
			const component = widgetFactory!(tui, theme);
			assert.equal(component.render(120).length, 1, "parallel nested activity should stay compact until activated");
			assert.deepEqual(fleet.handleKey("\x1b[B"), { consume: true });
			const lines = component.render(120).join("\n");
			for (const index of [0, 1, 2]) assert.match(lines, new RegExp(`child-a-${index}`));
			assert.match(lines, /parallel run/);
			assert.doesNotMatch(lines, /child-b-[01]/);
			assert.match(lines, /↓ 4 more/, "two actual controller contexts also consume the unchanged six-row window");
			for (let index = 0; index < 6; index++) fleet.handleKey("\x1b[B");
			const scrolled = component.render(120);
			assert.equal(scrolled.length, 7, "six configured rows plus exact navigation");
			for (const index of [0, 1, 2, 3]) assert.match(scrolled.join("\n"), new RegExp(`child-a-${index}`));
			assert.doesNotMatch(scrolled.join("\n"), /child-b-[01]/);
			assert.match(scrolled.at(-1)!, /↑ 1 more.*↓ 3 more/);
		} finally {
			fleet.dispose();
		}
	});

	it("shows only the current sequential chain step while retaining active parallel siblings", () => {
		const state = stateForTest();
		state.asyncJobs.set("sequential", {
			asyncId: "sequential",
			asyncDir: "/tmp/sequential",
			status: "running",
			mode: "chain",
			currentStep: 1,
			startedAt: 50,
			updatedAt: 200,
			steps: [
				{ agent: "scout", index: 0, status: "complete" },
				{ agent: "worker", index: 1, status: "running" },
				{ agent: "reviewer", index: 2, status: "pending" },
			],
		});
		state.asyncJobs.set("parallel-group", {
			asyncId: "parallel-group",
			asyncDir: "/tmp/parallel-group",
			status: "running",
			mode: "chain",
			currentStep: 3,
			activeParallelGroup: true,
			startedAt: 100,
			updatedAt: 200,
			steps: [
				{ agent: "reviewer", index: 3, status: "running" },
				{ agent: "tester", index: 4, status: "pending" },
			],
		});
		assert.deepEqual(collectFleetStatusEntries(state).map((entry) => entry.key), [
			"async:sequential:1",
			"async:parallel-group:3",
			"async:parallel-group:4",
		]);
	});

	it("shows every active foreground parallel child", () => {
		const state = stateForTest();
		state.foregroundControls.set("parallel", {
			runId: "parallel",
			mode: "parallel",
			startedAt: 10,
			updatedAt: 30,
			nestedChildren: [0, 1, 2].map((index) => ({
				id: `nested-${index}`,
				parentRunId: "parallel",
				parentStepIndex: index,
				depth: 1,
				path: [{ runId: "parallel", stepIndex: index }],
				state: "running" as const,
				agent: `nested-${index}`,
			})),
			activeChildren: new Map([
				[0, { index: 0, agent: "reviewer", description: "Review correctness", startedAt: 11, updatedAt: 21, tokens: 100 }],
				[1, { index: 1, agent: "reviewer", description: "Review quality", startedAt: 12, updatedAt: 22, tokens: 200 }],
				[2, { index: 2, agent: "reviewer", description: "Review tests", startedAt: 13, updatedAt: 23, tokens: 300 }],
			]),
		});

		const entries = collectFleetStatusEntries(state);
		assert.deepEqual(entries.map((entry) => entry.key), [
			"foreground-active:parallel:0",
			"foreground-active:parallel:1",
			"foreground-active:parallel:2",
		]);
		assert.deepEqual(entries.map((entry) => entry.description), ["Review correctness", "Review quality", "Review tests"]);
		assert.deepEqual(entries.map((entry) => entry.nestedChildren?.map((child) => child.id)), [["nested-0"], ["nested-1"], ["nested-2"]]);
		assert.deepEqual(collectFleetSnapshot(state).items.map((item) => item.key), entries.map((entry) => entry.key));
	});

	it("labels workflow-owned foreground children", () => {
		const state = stateForTest();
		state.foregroundControls.set("child-1", {
			runId: "child-1",
			parentWorkflowRunId: "workflow-1",
			workflowKey: "review",
			mode: "single",
			startedAt: 10,
			updatedAt: 20,
			activeChildren: new Map([[0, { index: 0, agent: "reviewer", description: "Review the change", startedAt: 10, updatedAt: 20 }]]),
		});

		assert.deepEqual(collectFleetStatusEntries(state).map((entry) => ({ agent: entry.agent, description: entry.description })), [{
			agent: "reviewer",
			description: "workflow child: workflow-1 (review) · Review the change",
		}]);
	});

	it("renders a workflow-owned foreground child under its workflow parent", () => {
		const state = stateForTest();
		state.asyncJobs.set("workflow-1", {
			asyncId: "workflow-1",
			asyncDir: "/tmp/workflow-1",
			status: "running",
			mode: "workflow",
			startedAt: 10,
			updatedAt: 20,
			steps: [
				{ agent: "reviewer", workflowKey: "review", label: "Review launch provenance", status: "running" },
				{ agent: "tester", workflowKey: "test", label: "Verify launch provenance", status: "running" },
			],
			nestedChildren: [{
				id: "owner-nested",
				parentRunId: "workflow-1",
				depth: 1,
				path: [{ runId: "workflow-1" }],
				state: "running",
				agent: "owner-nested",
			}],
		});
		state.foregroundControls.set("child-1", {
			runId: "child-1",
			parentWorkflowRunId: "workflow-1",
			workflowKey: "review",
			mode: "single",
			startedAt: 11,
			updatedAt: 20,
			activeChildren: new Map([[0, { index: 0, agent: "reviewer", startedAt: 11, updatedAt: 20 }]]),
			nestedChildren: [{
				id: "nested-review",
				parentRunId: "child-1",
				parentStepIndex: 0,
				depth: 1,
				path: [{ runId: "child-1", stepIndex: 0 }],
				state: "running",
				agent: "nested-reviewer",
			}],
		});
		state.foregroundControls.set("child-2", {
			runId: "child-2",
			parentWorkflowRunId: "workflow-1",
			workflowKey: "test",
			mode: "single",
			startedAt: 12,
			updatedAt: 20,
			activeChildren: new Map([[0, { index: 0, agent: "tester", startedAt: 12, updatedAt: 20 }]]),
			nestedChildren: [{
				id: "nested-test",
				parentRunId: "child-2",
				parentStepIndex: 0,
				depth: 1,
				path: [{ runId: "child-2", stepIndex: 0 }],
				state: "running",
				agent: "nested-tester",
			}],
		});
		const entries = collectFleetStatusEntries(state);
		assert.deepEqual(entries.map((entry) => [entry.key, entry.parentKey]), [
			["async:workflow-1", undefined],
			["foreground-active:child-1:0", "async:workflow-1"],
			["foreground-active:child-2:0", "async:workflow-1"],
		]);

		let widgetFactory: ((tui: unknown, theme: typeof theme) => { render(width: number): string[] }) | undefined;
		const ctx = {
			hasUI: true,
			ui: {
				setWidget(_key: string, content: typeof widgetFactory | undefined) { if (content) widgetFactory = content; },
				onTerminalInput() { return () => {}; },
				getEditorText() { return ""; },
				requestRender() {},
				notify() {},
				theme,
			},
		} as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { detailMode: "compact", refreshMs: 60_000 });
		try {
			fleet.setContext(ctx);
			const component = widgetFactory!({ requestRender() {}, focusedComponent: Object.create(Editor.prototype) as Editor }, theme);
			const compact = component.render(120);
			assert.match(compact[0]!, /2 active agents/, "workflow wrappers must not be counted as leaf agents");
			assert.doesNotMatch(compact[0]!, /3 active agents/);
			assert.deepEqual(fleet.handleKey("\x1b[B"), { consume: true });
			const lines = component.render(120);
			const workflowIndex = lines.findIndex((line) => line.includes("workflow · running"));
			const childIndex = lines.findIndex((line) => line.includes("Review launch provenance · reviewer · running"));
			const nestedIndex = lines.findIndex((line) => line.includes("nested-reviewer"));
			const secondChildIndex = lines.findIndex((line) => line.includes("Verify launch provenance · tester · running"));
			const secondNestedIndex = lines.findIndex((line) => line.includes("nested-tester"));
			const ownerNestedIndex = lines.findIndex((line) => line.includes("owner-nested"));
			assert.ok(workflowIndex >= 0 && childIndex > workflowIndex && nestedIndex > childIndex);
			assert.ok(secondChildIndex > nestedIndex && secondNestedIndex > secondChildIndex && ownerNestedIndex > secondNestedIndex);
			assert.match(lines[childIndex]!, /Review launch provenance/);
			assert.match(lines[secondChildIndex]!, /Verify launch provenance/);
			assert.match(lines[childIndex]!, /├─.*reviewer/);
			assert.match(lines[nestedIndex]!, /├─.*nested-reviewer/);
			assert.match(lines[secondNestedIndex]!, /├─.*nested-tester/);
			assert.match(lines[ownerNestedIndex]!, /└─.*owner-nested/);
		} finally {
			fleet.dispose();
		}
	});

	it("attaches active async workflow children and removes matching shell rows", () => {
		const state = stateForTest();
		state.asyncJobs.set("workflow-1", {
			asyncId: "workflow-1",
			asyncDir: "/tmp/workflow-1",
			status: "running",
			mode: "workflow",
			startedAt: 10,
			updatedAt: 20,
			steps: [
				{ agent: "reviewer", workflowKey: "review", runId: "child-review", label: "Inspect review queue", status: "running" },
				{ agent: "worker", workflowKey: "worker", runId: "child-worker", status: "running" },
			],
		});
		state.asyncJobs.set("child-review", {
			asyncId: "child-review",
			asyncDir: "/tmp/child-review",
			status: "running",
			mode: "single",
			parentWorkflowRunId: "workflow-1",
			workflowKey: "review",
			startedAt: 11,
			updatedAt: 20,
			steps: [{ agent: "reviewer", status: "running" }],
		});

		const entries = collectFleetStatusEntries(state);
		const workflow = entries.find((entry) => entry.key === "async:workflow-1");
		const child = entries.find((entry) => entry.key === "async:child-review:0");
		assert.equal(child?.parentKey, "async:workflow-1");
		assert.equal(child?.displayLabel, "Inspect review queue (reviewer)");
		assert.deepEqual(workflow?.workflowRows?.map((row) => row.name), ["worker (worker)"]);
	});

	it("preserves sibling shell rows when a materialized child has nested step identities", () => {
		const state = stateForTest();
		state.asyncJobs.set("workflow-1", {
			asyncId: "workflow-1",
			asyncDir: "/tmp/workflow-1",
			status: "running",
			mode: "workflow",
			startedAt: 10,
			updatedAt: 20,
			steps: [
				{ agent: "reviewer", workflowKey: "a", status: "running" },
				{ agent: "worker", workflowKey: "b", status: "running" },
			],
		});
		state.asyncJobs.set("child-a", {
			asyncId: "child-a",
			asyncDir: "/tmp/child-a",
			status: "running",
			mode: "single",
			parentWorkflowRunId: "workflow-1",
			workflowKey: "a",
			startedAt: 11,
			updatedAt: 20,
			steps: [{ agent: "nested", workflowKey: "b", status: "running" }],
		});

		const entries = collectFleetStatusEntries(state);
		const workflow = entries.find((entry) => entry.key === "async:workflow-1");
		const child = entries.find((entry) => entry.key === "async:child-a:0");
		assert.equal(child?.parentKey, "async:workflow-1");
		assert.deepEqual(workflow?.workflowRows?.map((row) => row.name), ["b (worker)"]);
	});

	it("keeps missing-parent children top-level and retains completed parent context for live descendants", () => {
		const state = stateForTest();
		state.asyncJobs.set("missing-child", {
			asyncId: "missing-child",
			asyncDir: "/tmp/missing-child",
			status: "running",
			mode: "single",
			parentWorkflowRunId: "missing-parent",
			workflowKey: "missing",
			startedAt: 10,
			updatedAt: 20,
			steps: [{ agent: "reviewer", status: "running" }],
		});
		state.asyncJobs.set("terminal-child", {
			asyncId: "terminal-child",
			asyncDir: "/tmp/terminal-child",
			status: "running",
			mode: "single",
			parentWorkflowRunId: "terminal-parent",
			workflowKey: "terminal",
			startedAt: 11,
			updatedAt: 20,
			steps: [{ agent: "worker", status: "running" }],
		});
		state.asyncJobs.set("terminal-parent", {
			asyncId: "terminal-parent",
			asyncDir: "/tmp/terminal-parent",
			status: "complete",
			mode: "workflow",
			startedAt: 12,
			updatedAt: 20,
		});

		const entries = collectFleetStatusEntries(state);
		assert.deepEqual(entries.map((entry) => [entry.key, entry.parentKey]), [
			["async:missing-child:0", undefined],
			["async:terminal-child:0", "async:terminal-parent"],
			["async:terminal-parent", undefined],
		]);
		assert.equal(entries.find((entry) => entry.key === "async:terminal-parent")!.state, "complete");
	});

	it("keeps workflow shell rows when no materialized child is present", () => {
		const state = stateForTest();
		state.asyncJobs.set("workflow-1", {
			asyncId: "workflow-1",
			asyncDir: "/tmp/workflow-1",
			status: "running",
			mode: "workflow",
			startedAt: 10,
			updatedAt: 20,
			steps: [{ agent: "reviewer", workflowKey: "review", runId: "child-review", status: "running" }],
		});

		const workflow = collectFleetStatusEntries(state).find((entry) => entry.key === "async:workflow-1");
		assert.deepEqual(workflow?.workflowRows?.map((row) => row.name), ["review (reviewer)"]);
	});

	it("keeps advisory preflight declarations out of Fleet runtime rows and counts", () => {
		const state = stateForTest();
		state.asyncJobs.set("workflow-preflight", {
			asyncId: "workflow-preflight",
			asyncDir: "/tmp/workflow-preflight",
			status: "running",
			mode: "workflow",
			startedAt: 10,
			updatedAt: 20,
			preflight: { version: 1, coverage: "partial", lanes: [{ key: "pr14", mode: "review" }] },
			steps: [{ agent: "reviewer", workflowKey: "pr14-quality", status: "running" }],
		});

		const workflow = collectFleetStatusEntries(state).find((entry) => entry.key === "async:workflow-preflight");
		assert.deepEqual(workflow?.workflowRows?.map((row) => [row.name, row.state]), [["pr14-quality (reviewer)", "running"]]);
		assert.deepEqual(
			workflow?.workflowChecklist && { total: workflow.workflowChecklist.total, running: workflow.workflowChecklist.running, queued: workflow.workflowChecklist.queued },
			{ total: 1, running: 1, queued: 0 },
		);
	});

	it("renders bounded workflow progress rows under the workflow parent", () => {
		const state = stateForTest();
		const workflowJob = {
			asyncId: "workflow-1",
			asyncDir: "/tmp/workflow-1",
			sessionId: "session-current",
			status: "running" as const,
			mode: "workflow" as const,
			startedAt: 10,
			updatedAt: 20,
			steps: [
				{ agent: "scout", workflowKey: "scan", phase: "Plan", label: "Find seams", status: "complete" as const, index: 0, context: "fresh" as const, model: "openai-codex/gpt-5.6-luna", thinking: "max", tokens: { input: 10, output: 5, total: 15 } },
				{ agent: "reviewer", workflowKey: "review", phase: "Review", status: "running" as const, index: 1, context: "fork" as const, currentTool: "grep", tokens: { input: 20, output: 5, total: 25 } },
				{ agent: "tester", workflowKey: "test", phase: "Verify", status: "pending" as const, index: 2 },
			],
		};
		state.asyncJobs.set("workflow-1", workflowJob);
		state.fleetJobs!.set("workflow-1", workflowJob);

		assert.deepEqual(collectFleetStatusEntries(state).map((entry) => entry.key), ["async:workflow-1"]);
		assert.deepEqual(collectFleetSnapshot(state).items.map((item) => item.key), ["async:workflow-1"]);

		let widgetFactory: ((tui: unknown, theme: typeof theme) => { render(width: number): string[] }) | undefined;
		const ctx = {
			hasUI: true,
			ui: {
				setWidget(_key: string, content: typeof widgetFactory | undefined) { if (content) widgetFactory = content; },
				onTerminalInput() { return () => {}; },
				getEditorText() { return ""; },
				requestRender() {},
				notify() {},
				theme,
			},
		} as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { detailMode: "compact", refreshMs: 60_000, maxRows: 8 });
		try {
			fleet.setContext(ctx);
			const component = widgetFactory!({ requestRender() {}, focusedComponent: Object.create(Editor.prototype) as Editor }, theme);
			assert.deepEqual(fleet.handleKey("\x1b[B"), { consume: true });
			const lines = component.render(140).join("\n");
			assert.match(lines, /workflow · running/);
			assert.match(lines, /Review: review \(reviewer\) · running/);
			assert.match(lines, /tool grep/);
			assert.match(lines, /Verify: test \(tester\) · queued/);
			assert.doesNotMatch(lines, /Find seams|gpt-5\.6-luna|thinking max|Plan:/);
		} finally {
			fleet.dispose();
		}
	});

	it("renders host CI and gate rows as typed workflow monitors", () => {
		const state = stateForTest();
		const workflowJob = {
			asyncId: "workflow-host",
			asyncDir: "/tmp/workflow-host",
			sessionId: "session-current",
			status: "running" as const,
			mode: "workflow" as const,
			startedAt: 10,
			updatedAt: 20,
			hostSteps: [
				{
					version: 1 as const,
					kind: "host-step" as const,
					monitorKind: "ci" as const,
					id: "ci-check",
					label: "CI checks",
					provider: "github-ci",
					state: "running" as const,
					target: "PR #1614",
					updatedAt: 20,
				},
				{
					version: 1 as const,
					kind: "host-step" as const,
					monitorKind: "gate" as const,
					id: "gate-check",
					label: "Review gate with a very long descriptive producer label",
					provider: "greptile",
					state: "done" as const,
					verdict: "inconclusive" as const,
					reasonCode: "stale-head",
					freshness: { expectedRef: "old", observedRef: "new", stale: true },
					reportPath: "/tmp/reports/gate.json",
					updatedAt: 20,
				},
			],
		};
		state.asyncJobs.set(workflowJob.asyncId, workflowJob);
		state.fleetJobs!.set(workflowJob.asyncId, workflowJob);

		const workflow = collectFleetStatusEntries(state).find((entry) => entry.key === "async:workflow-host");
		assert.deepEqual(workflow?.workflowRows?.map((row) => ({ kind: row.kind, state: row.state })), [
			{ kind: "ci", state: "running" },
			{ kind: "gate", state: "done" },
		]);

		let widgetFactory: ((tui: unknown, theme: typeof theme) => { render(width: number): string[] }) | undefined;
		const ctx = {
			hasUI: true,
			ui: {
				setWidget(_key: string, content: typeof widgetFactory | undefined) { if (content) widgetFactory = content; },
				onTerminalInput() { return () => {}; },
				getEditorText() { return ""; },
				requestRender() {},
				notify() {},
				theme,
			},
		} as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { detailMode: "compact", refreshMs: 60_000, maxRows: 8 });
		try {
			fleet.setContext(ctx);
			const component = widgetFactory!({ requestRender() {}, focusedComponent: Object.create(Editor.prototype) as Editor }, theme);
			assert.deepEqual(fleet.handleKey("\x1b[B"), { consume: true });
			const lines = component.render(160).join("\n");
			assert.match(lines, /CI checks · running/);
			assert.match(lines, /Review gate.*inconclusive.*stale/);
			const narrowRows = component.render(40);
			const narrowGate = narrowRows.find((line) => line.includes("inconclusive"));
			assert.ok(narrowGate);
			assert.match(narrowGate!, /inconclusive.*stale/);
			assert.ok(narrowRows.every((line) => visibleWidth(line) <= 40));
			assert.doesNotMatch(lines, /provider:github-ci|PR #1614|greptile/);
		} finally {
			fleet.dispose();
		}
	});

	it("renders recursive nested runs and steps within the existing row budget", () => {
		const state = stateForTest();
		state.asyncJobs.set("supervisor", {
			asyncId: "supervisor",
			asyncDir: "/tmp/supervisor",
			status: "running",
			mode: "single",
			startedAt: 10,
			updatedAt: 20,
			steps: [{ agent: "supervisor", index: 0, status: "running" }],
			nestedChildren: [{
				id: "level-one",
				parentRunId: "supervisor",
				parentStepIndex: 0,
				depth: 1,
				path: [{ runId: "supervisor", stepIndex: 0 }],
				state: "running",
				agent: "level-one",
				children: [{
					id: "level-two",
					parentRunId: "level-one",
					depth: 2,
					path: [{ runId: "supervisor", stepIndex: 0 }, { runId: "level-one" }],
					state: "running",
					mode: "parallel",
					steps: [{
						agent: "level-two",
						status: "running",
						children: [0, 1, 2, 3].map((index) => ({
							id: `leaf-${index}`,
							parentRunId: "level-two",
							depth: 3,
							path: [{ runId: "level-two" }],
							state: "running" as const,
							agent: `leaf-${index}`,
						})),
					}],
				}],
			}],
		});
		let widgetFactory: ((tui: unknown, theme: typeof theme) => { render(width: number): string[] }) | undefined;
		const ctx = {
			hasUI: true,
			ui: {
				setWidget(_key: string, content: typeof widgetFactory | undefined) { if (content) widgetFactory = content; },
				onTerminalInput() { return () => {}; },
				getEditorText() { return ""; },
				requestRender() {},
				notify() {},
				theme,
			},
		} as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { detailMode: "compact", maxRows: 6, refreshMs: 60_000 });
		try {
			fleet.setContext(ctx);
			const component = widgetFactory!({ requestRender() {}, focusedComponent: Object.create(Editor.prototype) as Editor }, theme);
			assert.deepEqual(fleet.handleKey("\x1b[B"), { consume: true });
			const lines = component.render(140).join("\n");
			assert.match(lines, /level-one/);
			assert.match(lines, /level-two/);
			assert.match(lines, /leaf-0/);
			assert.match(lines, /parallel run/);
			assert.doesNotMatch(lines, /leaf-[23]/);
			assert.match(lines, /↓ 3 more/, "the actual grouped context also consumes the unchanged six-row window");
			for (let index = 0; index < 6; index++) fleet.handleKey("\x1b[B");
			const scrolled = component.render(140);
			assert.equal(scrolled.length, 7, "six configured rows plus exact navigation");
			assert.match(scrolled.join("\n"), /leaf-0/);
			assert.match(scrolled.join("\n"), /leaf-1/);
			assert.doesNotMatch(scrolled.join("\n"), /leaf-[23]/);
			assert.match(scrolled.at(-1)!, /↑ 1 more.*↓ 2 more/);
		} finally {
			fleet.dispose();
		}
	});

	it("uses the same item keys as the full inspector", () => {
		const state = stateForTest();
		state.foregroundControls.set("foreground", {
			runId: "foreground",
			mode: "single",
			startedAt: 10,
			updatedAt: 20,
			currentAgent: "worker",
			currentIndex: 2,
		});
		const asyncJob = {
			asyncId: "background",
			asyncDir: "/tmp/background",
			sessionId: "session-current",
			status: "running" as const,
			mode: "single" as const,
			startedAt: 10,
			updatedAt: 20,
			steps: [{ agent: "reviewer", index: 0, status: "running" as const }],
		};
		state.asyncJobs.set(asyncJob.asyncId, asyncJob);
		state.fleetJobs!.set(asyncJob.asyncId, asyncJob);

		const statusKeys = collectFleetStatusEntries(state).map((entry) => entry.key).sort();
		const inspectorKeys = collectFleetSnapshot(state).items.map((item) => item.key).sort();
		assert.deepEqual(statusKeys, inspectorKeys);
	});

	it("uses async descriptions as assignment fallback and keeps full model/token details expanded-only", () => {
		const state = stateForTest();
		state.asyncJobs.set("async-run", {
			asyncId: "async-run",
			asyncDir: "/tmp/async-run",
			status: "running",
			mode: "parallel",
			description: "Review the authentication changes",
			startedAt: 100,
			updatedAt: 200,
			steps: [
				{ agent: "reviewer", index: 0, status: "running", description: "Review only authentication", startedAt: 120, model: "openai/gpt-5", thinking: "medium", tokens: { input: 4_000, output: 200, total: 4_200 } },
				{ agent: "worker", index: 1, status: "running", description: "Implement only billing", startedAt: 121, tokens: { input: 100, output: 20, total: 120 } },
			],
		});
		const fleet = new SubagentFleetStatus(state, () => {}, { detailMode: "compact", refreshMs: 60_000 });
		let widgetFactory: ((tui: unknown, theme: typeof theme) => { render(width: number): string[] }) | undefined;
		const ctx = {
			hasUI: true,
			ui: {
				setWidget(_key: string, content: typeof widgetFactory | undefined) { if (content) widgetFactory = content; },
				onTerminalInput() { return () => {}; },
				getEditorText() { return ""; },
				requestRender() {},
				notify() {},
				theme,
			},
		} as unknown as ExtensionContext;
		try {
			fleet.setContext(ctx);
			const tui = { requestRender() {}, focusedComponent: Object.create(Editor.prototype) as Editor };
			const component = widgetFactory!(tui, theme);
			assert.deepEqual(fleet.handleKey("\x1b[B"), { consume: true });
			const lines = component.render(180);
			assert.ok(lines.some((line) => line.includes("Review only authentication")));
			assert.ok(lines.some((line) => line.includes("Implement only billing")));
			assert.match(lines.join("\n"), /reviewer · Gpt 5 · running/, "the compact row names the model alias beside the role");
			assert.doesNotMatch(lines.join("\n"), /Review the authentication changes|openai\/gpt-5|thinking|tokens|\b\d{8,}s\b/);
		} finally {
			fleet.dispose();
		}
	});

	it("only captures navigation at an empty editor and opens the selected child", async () => {
		const state = stateForTest();
		state.foregroundControls.set("run-worker", {
			runId: "run-worker",
			mode: "single",
			startedAt: Date.now() - 1_000,
			updatedAt: Date.now(),
			currentAgent: "worker",
			description: "Implement FleetView",
		});
		let editorText = "draft";
		let inputHandler: ((data: string) => { consume?: boolean } | undefined) | undefined;
		let widgetFactory: ((tui: unknown, theme: typeof theme) => { render(width: number): string[] }) | undefined;
		const opened: string[] = [];
		let closeInspector: (() => void) | undefined;
		const ctx = {
			hasUI: true,
			ui: {
				setWidget(_key: string, content: typeof widgetFactory | undefined) { widgetFactory = content; },
				onTerminalInput(handler: typeof inputHandler) { inputHandler = handler; return () => { inputHandler = undefined; }; },
				getEditorText() { return editorText; },
				requestRender() {},
				notify() {},
				theme,
			},
		} as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, (key) => {
			opened.push(key);
			return new Promise<void>((resolve) => { closeInspector = resolve; });
		}, { refreshMs: 60_000, detailMode: "detailed" });
		try {
			fleet.setContext(ctx);
			assert.ok(inputHandler);
			assert.ok(widgetFactory);
			const tui = { requestRender() {}, focusedComponent: Object.create(Editor.prototype) as Editor };
			const component = widgetFactory!(tui, theme);

			assert.equal(inputHandler!("\x1b[B"), undefined, "non-empty editor should retain Down");
			editorText = "";
			tui.focusedComponent = {
				render() { return []; },
				invalidate() {},
				handleInput() {},
			} as unknown as Editor;
			assert.equal(inputHandler!("\x1b[B"), undefined, "non-editor focus should retain Down");

			const crossModuleCustomEditor = {
				render() { return []; },
				invalidate() {},
				handleInput() {},
				getText() { return ""; },
				setText() {},
			} satisfies EditorComponent;
			assert.equal(crossModuleCustomEditor instanceof Editor, false, "regression setup must cross the instanceof boundary");
			tui.focusedComponent = crossModuleCustomEditor as unknown as Editor;
			assert.equal(inputHandler!("j"), undefined, "inactive FleetView should retain printable navigation keys");
			assert.equal(inputHandler!("k"), undefined, "inactive FleetView should retain printable navigation keys");
			assert.ok(component.render(100).some((line) => line.includes("worker")), "detailed roster is visible without taking editor focus");
			assert.deepEqual(inputHandler!("\x1b[B"), { consume: true }, "custom editors should activate FleetView across jiti boundaries");
			assert.ok(component.render(100).length > 1, "keyboard activation should expand the roster");
			assert.deepEqual(inputHandler!("j"), { consume: true }, "active FleetView should navigate down with j");
			assert.ok(component.render(100).some((line) => /(^|\s)> .*worker/.test(line)));
			assert.deepEqual(inputHandler!("k"), { consume: true }, "active FleetView should navigate up with k");
			assert.ok(component.render(100).some((line) => line.includes("> Background work")));

			tui.focusedComponent = Object.create(Editor.prototype) as Editor;
			assert.deepEqual(inputHandler!("\x1b[B"), { consume: true });
			assert.ok(component.render(100).some((line) => /(^|\s)> .*worker/.test(line)));
			assert.deepEqual(inputHandler!("\r"), { consume: true });
			await Promise.resolve();
			assert.deepEqual(opened, ["foreground-active:run-worker:0"]);
			assert.equal(widgetFactory, undefined, "the widget should unregister while the inspector owns the viewport");

			closeInspector!();
			await new Promise<void>((resolve) => setImmediate(resolve));
			assert.ok(widgetFactory, "closing should restore the FleetView widget");
			assert.notEqual(widgetFactory, component, "restoration should install a new component factory");
			const restoredComponent = widgetFactory!(tui, theme);
			assert.ok(restoredComponent.render(100).some((line) => /(^|\s)> .*worker/.test(line)), "closing should restore the prior selected roster row");
			assert.deepEqual(inputHandler!("\x1b"), { consume: true });
			assert.ok(restoredComponent.render(100).some((line) => line.includes("worker")), "Escape should release input while keeping details visible");
		} finally {
			fleet.dispose();
		}
	});

	it("colors a running nested row by the thinking level of the child it stands for", () => {
		const state = stateForTest();
		state.asyncJobs.set("owner", {
			asyncId: "owner", asyncDir: "/tmp/owner", status: "running", startedAt: Date.now(), mode: "single",
			steps: [{ index: 0, agent: "owner", status: "running" }],
			nestedChildren: [
				{ id: "leaf-run", parentRunId: "owner", parentStepIndex: 0, depth: 1, path: [{ runId: "owner", stepIndex: 0 }], state: "running", agent: "leaf-agent", thinking: "max" },
				{ id: "fanout", parentRunId: "owner", parentStepIndex: 0, depth: 1, path: [{ runId: "owner", stepIndex: 0 }], state: "running", mode: "parallel", steps: [{ agent: "step-agent", status: "running", thinking: "medium" }] },
			],
		});
		let widgetFactory: ((tui: unknown, theme: typeof toneTheme) => { render(width: number): string[] }) | undefined;
		const ctx = { hasUI: true, ui: {
			setWidget(_key: string, content: typeof widgetFactory) { if (content) widgetFactory = content; },
			onTerminalInput() { return () => {}; }, getEditorText() { return ""; }, getToolsExpanded() { return true; },
			requestRender() {}, notify() {}, theme: toneTheme,
		} } as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { detailMode: "compact", refreshMs: 60_000 });
		try {
			fleet.setContext(ctx);
			const component = widgetFactory!({ requestRender() {}, focusedComponent: Object.create(Editor.prototype) as Editor }, toneTheme);
			fleet.handleKey("\x1b[B");
			const lines = component.render(240);
			const glyphTone = (label: string) => lines.find((line) => line.includes(label) && /[├└]─/.test(line))?.match(/⟦([^⟧]+)⟧●⟦\/⟧/)?.[1];
			assert.equal(glyphTone("leaf-agent"), "thinking:max");
			assert.equal(glyphTone("step-agent"), "thinking:medium");
		} finally {
			fleet.dispose();
		}
	});

	it("colors a running workflow child row and its state word by the child's thinking level", () => {
		const state = stateForTest();
		state.asyncJobs.set("wf", {
			asyncId: "wf", asyncDir: "/tmp/wf", status: "running", startedAt: Date.now(), mode: "workflow",
			steps: [
				{ index: 0, agent: "wf-writer", status: "running", thinking: "xhigh" },
				{ index: 1, agent: "wf-scout", status: "running" },
			],
		});
		let widgetFactory: ((tui: unknown, theme: typeof toneTheme) => { render(width: number): string[] }) | undefined;
		const ctx = { hasUI: true, ui: {
			setWidget(_key: string, content: typeof widgetFactory) { if (content) widgetFactory = content; },
			onTerminalInput() { return () => {}; }, getEditorText() { return ""; }, getToolsExpanded() { return true; },
			requestRender() {}, notify() {}, theme: toneTheme,
		} } as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { detailMode: "compact", refreshMs: 60_000 });
		try {
			fleet.setContext(ctx);
			const component = widgetFactory!({ requestRender() {}, focusedComponent: Object.create(Editor.prototype) as Editor }, toneTheme);
			fleet.handleKey("\x1b[B");
			const lines = component.render(240);
			const row = (label: string) => lines.find((line) => line.includes(label) && /[\u251c\u2514]\u2500/.test(line)) ?? "";
			assert.match(row("wf-writer"), /\u27e6thinking:xhigh\u27e7\u25cf\u27e6\/\u27e7/);
			assert.match(row("wf-writer"), /\u27e6thinking:xhigh\u27e7running\u27e6\/\u27e7/);
			assert.match(row("wf-scout"), /\u27e6accent\u27e7\u25cf\u27e6\/\u27e7/);
		} finally {
			fleet.dispose();
		}
	});

	it("colors a running workflow phase row by the main session's thinking level", () => {
		setMainThinkingLevelSource(() => "high");
		const state = stateForTest();
		state.asyncJobs.set("wf-phase", {
			asyncId: "wf-phase", asyncDir: "/tmp/wf-phase", status: "running", startedAt: Date.now(), mode: "workflow",
			workflowGraph: {
				runId: "wf-phase", mode: "workflow",
				phases: [{ title: "build-phase", nodeIds: ["a", "b"] }],
				nodes: [
					{ id: "a", kind: "agent", agent: "phase-a", label: "a", status: "running", flatIndex: 0 },
					{ id: "b", kind: "agent", agent: "phase-b", label: "b", status: "running", flatIndex: 1 },
				],
			},
			steps: [
				{ index: 0, agent: "phase-a", status: "running", workflowKey: "a" },
				{ index: 1, agent: "phase-b", status: "running", workflowKey: "b" },
			],
		});
		let widgetFactory: ((tui: unknown, theme: typeof toneTheme) => { render(width: number): string[] }) | undefined;
		const ctx = { hasUI: true, ui: {
			setWidget(_key: string, content: typeof widgetFactory) { if (content) widgetFactory = content; },
			onTerminalInput() { return () => {}; }, getEditorText() { return ""; }, getToolsExpanded() { return true; },
			requestRender() {}, notify() {}, theme: toneTheme,
		} } as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { detailMode: "compact", refreshMs: 60_000 });
		try {
			fleet.setContext(ctx);
			const component = widgetFactory!({ requestRender() {}, focusedComponent: Object.create(Editor.prototype) as Editor }, toneTheme);
			fleet.handleKey("\x1b[B");
			const phaseRow = component.render(240).find((line) => line.includes("build-phase")) ?? "";
			assert.match(phaseRow, /\u27e6thinking:high\u27e7\u25cf\u27e6\/\u27e7/);
		} finally {
			fleet.dispose();
			setMainThinkingLevelSource(() => undefined);
		}
	});
});

describe("semantic tree + actions and ANSI fallback", () => {
	it("emits semantic tree + actions when uiCapabilities.semantic is true and handles semantic_action", async () => {
		const state = stateForTest();
		state.asyncJobs.set("job-sem", {
			asyncId: "job-sem",
			asyncDir: "/tmp/job-sem",
			status: "running",
			startedAt: Date.now(),
			mode: "single",
			agent: "scout",
			steps: [{ index: 0, agent: "scout", status: "running" }],
		});
		const surfaces = new Map<string, { slot: string; node: any }>();
		const widgets = new Map<string, unknown>();
		const actionHandlers = new Set<(ev: any) => void>();
		const inspected: string[] = [];

		const ctx = {
			hasUI: true,
			ui: {
				uiCapabilities: { components: true, overlays: true, semantic: true },
				setWidget(key: string, content: unknown) {
					if (content === undefined) widgets.delete(key);
					else widgets.set(key, content);
				},
				setSemanticSurface(key: string, slot: string, node: any) {
					if (node === undefined) surfaces.delete(key);
					else surfaces.set(key, { slot, node });
				},
				onSemanticAction(handler: (ev: any) => void) {
					actionHandlers.add(handler);
					return () => actionHandlers.delete(handler);
				},
				onTerminalInput() { return () => {}; },
				getEditorText() { return ""; },
				getToolsExpanded() { return true; },
				requestRender() {},
				notify() {},
				theme,
			},
		} as unknown as ExtensionContext;

		const fleet = new SubagentFleetStatus(state, (itemKey) => { inspected.push(itemKey); }, { refreshMs: 60_000 });
		try {
			fleet.setContext(ctx);
			assert.equal(widgets.has(FLEET_STATUS_WIDGET_KEY), false);
			const surf = surfaces.get(FLEET_STATUS_WIDGET_KEY);
			assert.ok(surf, "expected semantic fleet surface");
			assert.equal(surf.slot, "belowEditor");
			assert.equal(surf.node.kind, "tree");
			assert.ok(surf.node.nodes.length >= 1);
			assert.ok(surf.node.actions.some((a: any) => a.id === "refresh"));

			const targetId = surf.node.nodes[0].id;
			for (const h of actionHandlers) {
				h({ surfaceKey: FLEET_STATUS_WIDGET_KEY, actionId: "inspect", targetId });
			}
			await Promise.resolve();
			assert.deepEqual(inspected, [targetId]);
		} finally {
			fleet.dispose();
		}
		assert.equal(surfaces.has(FLEET_STATUS_WIDGET_KEY), false);
	});

	it("falls back to ANSI setWidget when uiCapabilities.semantic is absent", () => {
		const state = stateForTest();
		state.asyncJobs.set("job-ansi", {
			asyncId: "job-ansi",
			asyncDir: "/tmp/job-ansi",
			status: "running",
			startedAt: Date.now(),
			mode: "single",
			agent: "scout",
			steps: [{ index: 0, agent: "scout", status: "running" }],
		});
		const surfaces = new Map<string, unknown>();
		let widgetFactory: ((tui: unknown, theme: typeof toneTheme) => { render(width: number): string[] }) | undefined;
		const ctx = {
			hasUI: true,
			ui: {
				setWidget(key: string, content: typeof widgetFactory) {
					if (key === FLEET_STATUS_WIDGET_KEY && content) widgetFactory = content;
				},
				setSemanticSurface(key: string, slot: string, node: unknown) {
					surfaces.set(key, { slot, node });
				},
				onTerminalInput() { return () => {}; },
				getEditorText() { return ""; },
				getToolsExpanded() { return true; },
				requestRender() {},
				notify() {},
				theme,
			},
		} as unknown as ExtensionContext;

		const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000 });
		try {
			fleet.setContext(ctx);
			assert.equal(surfaces.size, 0);
			assert.ok(widgetFactory, "expected ANSI widget factory fallback");
			const lines = widgetFactory!({ requestRender() {} }, toneTheme).render(120);
			assert.ok(lines.some((l) => l.includes("scout")));
		} finally {
			fleet.dispose();
		}
	});
});



