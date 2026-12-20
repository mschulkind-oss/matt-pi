import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AsyncJobState, SubagentState } from "../../src/shared/types.ts";
import { SubagentFleetStatus } from "../../src/tui/fleet-status.ts";
import { buildWidgetLines, renderWidget } from "../../src/tui/render.ts";

const theme = { fg: (_name: string, text: string) => text, bg: (_name: string, text: string) => text, bold: (text: string) => text };

function stateForTest(): SubagentState {
	return { baseCwd: process.cwd(), currentSessionId: "ux-session", asyncJobs: new Map(), fleetJobs: new Map(), foregroundRuns: new Map(), foregroundControls: new Map(),
		lastForegroundControlId: null, cleanupTimers: new Map(), lastUiContext: null, poller: null, completionSeen: new Map(), watcher: null, watcherRestartTimer: null,
		resultFileCoalescer: { schedule: () => false, clear: () => {} } } as unknown as SubagentState;
}

function job(id: string, startedAt: number, facts: Partial<AsyncJobState> = {}, step: Record<string, unknown> = {}): AsyncJobState {
	return { asyncId: id, asyncDir: `/tmp/${id}`, mode: "single", status: "running", startedAt, agents: [`${id}-worker`],
		steps: [{ index: 0, agent: `${id}-worker`, status: facts.status ?? "running", startedAt, ...step }], ...facts } as AsyncJobState;
}

type TreeNode = { id: string; label: string; detail?: string; status?: string; meta?: string; children?: TreeNode[] };
type SemanticTree = { kind: "tree"; nodes: TreeNode[] };

function flattenLines(nodes: TreeNode[]): string[] {
	const out: string[] = [];
	for (const node of nodes) {
		out.push([node.label, node.detail, node.status, node.meta].filter(Boolean).join(" · "));
		if (node.children) out.push(...flattenLines(node.children));
	}
	return out;
}

function harness(state: SubagentState, detailMode: "detailed", expanded = false) {
	let surface: SemanticTree | undefined;
	const ctx = { hasUI: true, ui: { theme, getToolsExpanded: () => expanded, getEditorText: () => "", notify() {}, onTerminalInput: () => () => {},
		setSemanticSurface(_key: string, _slot: string, node: SemanticTree | undefined) { surface = node; } } } as unknown as ExtensionContext;
	const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000, detailMode });
	fleet.setContext(ctx);
	return { fleet, render: () => flattenLines(surface?.nodes ?? []) };
}

function withNow<T>(now: number, run: () => T): T {
	const originalNow = Date.now;
	Date.now = () => now;
	try { return run(); } finally { Date.now = originalNow; }
}

const SECONDS_STYLE = /(?<![\d:])\d+(\.\d)?s\b/;

describe("Fleet compact and detailed rows", () => {
	for (const [mode, expanded] of [["compact", false], ["detailed", true]] as const) {
		it(`${mode} rows use the roster's fixed-width time`, () => withNow(1_000_000, () => {
			const state = stateForTest();
			state.asyncJobs.set("fast", job("fast", 991_000));
			state.asyncJobs.set("slow", job("slow", 620_000));
			const h = harness(state, "detailed", expanded); // collapsed tool output renders compact rows
			try {
				const lines = h.render();
				const frame = lines.join("\n");
				const fast = lines.find((line) => line.includes("fast-worker")) ?? assert.fail(frame);
				const slow = lines.find((line) => line.includes("slow-worker")) ?? assert.fail(frame);
				assert.match(fast, /00:09/, frame);
				assert.match(slow, /06:20/, frame);
				assert.doesNotMatch(frame, SECONDS_STYLE, frame);
			} finally { h.fleet.dispose(); }
		}));
	}

	it("compact rows omit a live clock when a queued row has no start time", () => withNow(100_000, () => {
		const state = stateForTest();
		state.asyncJobs.set("run", job("run", 91_000));
		state.asyncJobs.set("wait", job("wait", 92_000, { status: "queued" }, { status: "pending", startedAt: undefined }));
		const h = harness(state, "detailed");
		try {
			const lines = h.render();
			const frame = lines.join("\n");
			const run = lines.find((line) => line.includes("run-worker")) ?? assert.fail(frame);
			const wait = lines.find((line) => line.includes("wait-worker")) ?? assert.fail(frame);
			assert.doesNotMatch(wait, /00:\d\d/, frame);
			assert.equal(run.indexOf("00:09") >= 0, true, frame);
		} finally { h.fleet.dispose(); }
	}));

	it("names the specific cause in detailed rows", () => withNow(100_000, () => {
		const state = stateForTest();
		state.asyncJobs.set("broken", job("broken", 90_000, { activityState: "needs_attention", attentionCause: "tool_failures" }, { activityState: "needs_attention", attentionCause: "tool_failures" }));
		const h = harness(state, "detailed", true);
		try {
			const frame = h.render().join("\n");
			assert.match(frame, /tool failed/, frame);
			assert.doesNotMatch(frame, /needs attention|needs review/, frame);
		} finally { h.fleet.dispose(); }
	}));
});

describe("upper async widget", () => {
	const jobs = (now: number) => [
		job("broken", now - 9_000, { activityState: "needs_attention", attentionCause: "tool_failures", updatedAt: now - 1_000 }, { activityState: "needs_attention", attentionCause: "tool_failures" }),
		job("old", now - 380_000, { activityState: "needs_attention", updatedAt: now - 1_000 }, { activityState: "needs_attention" }),
		job("calm", now - 9_000, { updatedAt: now - 1_000 }),
		{ ...job("wf", now - 9_000, { activityState: "needs_attention", attentionCause: "no_progress", updatedAt: now - 1_000 }), mode: "workflow", description: "wf" } as AsyncJobState,
	];

	for (const expanded of [false, true]) {
		it(`uses the roster's reason labels and fixed-width time (${expanded ? "expanded" : "collapsed"})`, () => withNow(100_000_000, () => {
			const lines = buildWidgetLines(jobs(100_000_000), theme as never, 120, expanded);
			const frame = lines.join("\n");
			assert.doesNotMatch(frame, /needs attention|\battention\b/, frame);
			assert.match(frame, /tool failed/, frame);
			assert.match(frame, /needs review/, frame);
			assert.match(frame, /watchdog: no progress/, frame);
			assert.match(frame, /00:08|00:09/, frame);
			assert.match(frame, /06:19/, frame, "a non-workflow job's clock stops at its last status write");
			// The workflow checklist bottleneck keeps its own shared text format.
			assert.doesNotMatch(frame.split("\n").filter((line) => !line.includes("bottleneck")).join("\n"), SECONDS_STYLE, frame);
		}));
	}

	it("names reasons in the one-line header signals", () => withNow(100_000_000, () => {
		let factory: ((tui: unknown, theme: unknown) => { render(width: number): string[] }) | undefined;
		const ctx = { hasUI: true, ui: { theme, getToolsExpanded: () => false, setWidget(_key: string, content: typeof factory) { factory = content; } } } as unknown as ExtensionContext;
		renderWidget(ctx, jobs(100_000_000));
		const header = factory!({ terminal: { rows: 12 }, requestRender() {} }, theme).render(120)[0]!;
		assert.match(header, /1 watchdog: no progress · 2 tool failed · 2 needs review/, header);
		assert.doesNotMatch(header, /attention/, header);
	}));
});
