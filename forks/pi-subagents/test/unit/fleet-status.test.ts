import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AsyncJobState, SubagentState } from "../../src/shared/types.ts";
import {
	FLEET_STATUS_BAR_KEY,
	FLEET_STATUS_WIDGET_KEY,
	SubagentFleetStatus,
	collectFleetStatusEntries,
	fleetStatusOptions,
	formatFleetAge,
	formatFleetElapsed,
	formatFleetTokens,
	resolveFleetViewPlacement,
} from "../../src/tui/fleet-status.ts";

const theme = { fg: (_name: string, text: string) => text, bg: (_name: string, text: string) => text, bold: (text: string) => text };

type SemanticActionEvent = { surfaceKey: string; actionId: string; targetId?: string; payload?: unknown };
type SemanticTreeNode = {
	id: string;
	label: string;
	detail?: string;
	status?: string;
	tone?: string;
	meta?: string;
	expanded?: boolean;
	children?: SemanticTreeNode[];
	actions?: Array<{ id: string; label: string; shortcut?: string }>;
};
type SemanticTree = {
	kind: "tree";
	nodes: SemanticTreeNode[];
	actions?: Array<{ id: string; label: string; shortcut?: string }>;
};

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

function harness(options: { placement?: "aboveEditor" | "belowEditor"; widgetEnabled?: boolean } = {}) {
	const state = stateForTest();
	const inspected: string[] = [];
	const widgetCalls: unknown[] = [];
	const statusCalls: Array<{ key: string; text: string | undefined }> = [];
	const surfaceCalls: Array<{ key: string; slot: string; node: SemanticTree | undefined; options?: { priority?: number } }> = [];
	const actionHandlers = new Set<(event: SemanticActionEvent) => void>();
	const ctx = {
		hasUI: true,
		ui: {
			theme,
			getToolsExpanded: () => false,
			getEditorText: () => "",
			onTerminalInput: () => () => {},
			notify() {},
			requestRender() {},
			setStatus(key: string, text: string | undefined) { statusCalls.push({ key, text }); },
			setWidget(key: string, value: unknown) { widgetCalls.push({ key, value }); },
			setSemanticSurface(key: string, slot: string, node: SemanticTree | undefined, opts?: { priority?: number }) {
				surfaceCalls.push({ key, slot, node, options: opts });
			},
			onSemanticAction(handler: (event: SemanticActionEvent) => void) {
				actionHandlers.add(handler);
				return () => { actionHandlers.delete(handler); };
			},
		},
	} as unknown as ExtensionContext;
	const fleet = new SubagentFleetStatus(state, (key) => { inspected.push(key); }, {
		refreshMs: 60_000,
		...options,
	});
	fleet.setContext(ctx);
	return {
		state,
		fleet,
		ctx,
		inspected,
		widgetCalls,
		statusCalls,
		surfaceCalls,
		lastSurface: () => surfaceCalls.at(-1)?.node,
		emitAction: (event: SemanticActionEvent) => {
			for (const handler of actionHandlers) handler(event);
		},
		close: () => fleet.dispose(),
	};
}

describe("below-editor subagent FleetView semantic surface", () => {
	it("emits SemanticTree unconditionally with priority 20 when setSemanticSurface exists (no uiCapabilities gate)", () => {
		const h = harness({ placement: "belowEditor" });
		try {
			const job: AsyncJobState = {
				asyncId: "run-1",
				asyncDir: "/tmp/run-1",
				mode: "single",
				status: "running",
				startedAt: 1_000,
				agents: ["worker"],
				steps: [{ index: 0, agent: "worker", label: "Audit parser", status: "running", startedAt: 1_000, tokens: 4200 }],
			};
			h.state.asyncJobs.set(job.asyncId, job);
			h.fleet.refresh();
			const call = h.surfaceCalls.at(-1);
			assert.equal(call?.key, FLEET_STATUS_WIDGET_KEY);
			assert.equal(call?.slot, "belowEditor");
			assert.deepEqual(call?.options, { priority: 20 });
			assert.equal(call?.node?.kind, "tree");
			assert.equal(call?.node?.nodes.length, 1);
			assert.equal(call?.node?.nodes[0]?.label, "Audit parser (worker)");
			assert.equal(call?.node?.nodes[0]?.detail, "Audit parser");
			assert.equal(call?.node?.nodes[0]?.status, "running");
			assert.equal(call?.node?.nodes[0]?.tone, "accent");
			assert.deepEqual(call?.node?.actions, [{ id: "refresh", label: "Refresh", shortcut: "r" }]);
			assert.equal(h.widgetCalls.length, 0);
			assert.deepEqual(h.statusCalls.at(-1), { key: FLEET_STATUS_BAR_KEY, text: "subagents: 1 active" });
		} finally { h.close(); }
		assert.deepEqual(h.statusCalls.at(-1), { key: FLEET_STATUS_BAR_KEY, text: undefined });
	});

	it("publishes subagents footer status pill even when widgetEnabled is false and clears when idle", () => {
		const h = harness({ widgetEnabled: false });
		try {
			h.state.asyncJobs.set("run-1", {
				asyncId: "run-1",
				asyncDir: "/tmp/run-1",
				mode: "single",
				status: "running",
				startedAt: 1_000,
				agents: ["worker"],
			});
			h.state.asyncJobs.set("run-2", {
				asyncId: "run-2",
				asyncDir: "/tmp/run-2",
				mode: "single",
				status: "running",
				activityState: "needs_attention",
				startedAt: 1_000,
				agents: ["verifier"],
			});
			h.fleet.refresh();
			assert.deepEqual(h.statusCalls.at(-1), { key: FLEET_STATUS_BAR_KEY, text: "subagents: 2 active · 1 attention" });
			h.state.asyncJobs.clear();
			h.fleet.refresh();
			assert.deepEqual(h.statusCalls.at(-1), { key: FLEET_STATUS_BAR_KEY, text: undefined });
		} finally { h.close(); }
	});

	it("routes semantic inspect/select/refresh actions and clears surface on dispose", async () => {
		const h = harness();
		try {
			h.state.asyncJobs.set("run-a", {
				asyncId: "run-a",
				asyncDir: "/tmp/run-a",
				mode: "single",
				status: "running",
				startedAt: 1_000,
				agents: ["scout"],
			});
			h.fleet.refresh();
			const targetId = h.lastSurface()?.nodes[0]?.id;
			assert.ok(targetId);
			h.emitAction({ surfaceKey: FLEET_STATUS_WIDGET_KEY, actionId: "inspect", targetId });
			await new Promise((resolve) => setTimeout(resolve, 10));
			assert.deepEqual(h.inspected, [targetId]);
			h.emitAction({ surfaceKey: FLEET_STATUS_WIDGET_KEY, actionId: "refresh" });
			assert.ok(h.lastSurface());
		} finally {
			h.close();
		}
		assert.equal(h.surfaceCalls.at(-1)?.node, undefined, "dispose unmounts semantic surface");
	});

	it("clears semantic surface when widgets are suspended or inspector is open", () => {
		const h = harness();
		try {
			h.state.asyncJobs.set("run-b", {
				asyncId: "run-b",
				asyncDir: "/tmp/run-b",
				mode: "single",
				status: "running",
				startedAt: 1_000,
				agents: ["worker"],
			});
			h.fleet.refresh();
			assert.ok(h.lastSurface());

			h.state.widgetsSuspended = true;
			h.fleet.refresh();
			assert.equal(h.lastSurface(), undefined);

			h.state.widgetsSuspended = false;
			h.fleet.refresh();
			assert.ok(h.lastSurface());

			h.state.fleetInspectorOpen = true;
			h.fleet.refresh();
			assert.equal(h.lastSurface(), undefined);
		} finally { h.close(); }
	});

	it("collects entries and formats elapsed, age, tokens, and placement options", () => {
		assert.equal(formatFleetElapsed(65_000), "01:05");
		assert.equal(formatFleetAge(120_000).trim(), "2m");
		assert.equal(formatFleetTokens(12_500), "↓ 12.5k tokens");
		assert.equal(resolveFleetViewPlacement("aboveEditor"), "aboveEditor");
		assert.equal(resolveFleetViewPlacement("unknown"), "belowEditor");
		assert.equal(fleetStatusOptions({ fleetViewPlacement: "aboveEditor" }).placement, "aboveEditor");

		const state = stateForTest();
		state.asyncJobs.set("wf", {
			asyncId: "wf",
			asyncDir: "/tmp/wf",
			mode: "workflow",
			status: "running",
			startedAt: 1_000,
			steps: [{ index: 0, workflowKey: "s0", agent: "worker", status: "running", startedAt: 1_000 }],
		});
		const entries = collectFleetStatusEntries(state, true);
		assert.equal(entries.length, 1);
		assert.equal(entries[0]?.key, "async:wf");
	});
});
