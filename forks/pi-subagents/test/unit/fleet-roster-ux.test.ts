import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AsyncJobState, SubagentState } from "../../src/shared/types.ts";
import { STATUS_HEARTBEAT_STALE_MS } from "../../src/runs/shared/status-heartbeat.ts";
import { FLEET_STATUS_WIDGET_KEY, SubagentFleetStatus } from "../../src/tui/fleet-status.ts";
import {
	FLEET_ATTENTION_REASON_ORDER,
	FLEET_REASON_CELL,
	FLEET_ROSTER_NO_TIME,
	fleetAttentionReason,
	fleetKnownCounters,
	fleetRosterElapsed,
	recordedAttentionCause,
} from "../../src/tui/fleet-roster.ts";

const theme = { fg: (_name: string, text: string) => text, bg: (_name: string, text: string) => text, bold: (text: string) => text };

type SemanticTreeNode = {
	id: string;
	label: string;
	detail?: string;
	status?: string;
	tone?: string;
	meta?: string;
	expanded?: boolean;
	children?: SemanticTreeNode[];
};
type SemanticTree = { kind: "tree"; nodes: SemanticTreeNode[] };

function stateForTest(): SubagentState {
	return {
		baseCwd: process.cwd(), currentSessionId: "ux-session", asyncJobs: new Map(), fleetJobs: new Map(),
		foregroundRuns: new Map(), foregroundControls: new Map(), lastForegroundControlId: null,
		cleanupTimers: new Map(), lastUiContext: null, poller: null, completionSeen: new Map(),
		watcher: null, watcherRestartTimer: null, resultFileCoalescer: { schedule: () => false, clear: () => {} },
	} as unknown as SubagentState;
}

function job(id: string, startedAt: number, facts: Partial<AsyncJobState> = {}, step: Record<string, unknown> = {}): AsyncJobState {
	return {
		asyncId: id, asyncDir: `/tmp/${id}`, mode: "single", status: "running", startedAt, agents: [`${id}-worker`],
		steps: [{ index: 0, agent: `${id}-worker`, status: facts.status ?? "running", startedAt, ...step }], ...facts,
	} as AsyncJobState;
}

function flatten(nodes: SemanticTreeNode[]): SemanticTreeNode[] {
	const out: SemanticTreeNode[] = [];
	for (const node of nodes) {
		out.push(node);
		if (node.children) out.push(...flatten(node.children));
	}
	return out;
}

function harness(state: SubagentState) {
	let surface: SemanticTree | undefined;
	const ctx = {
		hasUI: true,
		ui: {
			theme, getToolsExpanded: () => false, getEditorText: () => "", notify() {}, onTerminalInput: () => () => {},
			setSemanticSurface(key: string, _slot: string, node: SemanticTree | undefined) {
				if (key === FLEET_STATUS_WIDGET_KEY) surface = node;
			},
		},
	} as unknown as ExtensionContext;
	const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000 });
	fleet.setContext(ctx);
	return {
		fleet,
		nodes: () => {
			fleet.refresh();
			return flatten(surface?.nodes ?? []);
		},
		topNodes: () => {
			fleet.refresh();
			return surface?.nodes ?? [];
		},
	};
}

function withNow<T>(now: number, run: () => T): T {
	const originalNow = Date.now;
	Date.now = () => now;
	try { return run(); } finally { Date.now = originalNow; }
}

describe("Fleet roster semantic ordering", () => {
	it("lists running work before needs-attention and finished rows", () => withNow(100_000, () => {
		const state = stateForTest();
		state.asyncJobs.set("done", job("done", 1_000, { status: "complete", endedAt: 95_000 }, { status: "complete", endedAt: 95_000 }));
		state.asyncJobs.set("stuck", job("stuck", 2_000, { activityState: "needs_attention" }, { activityState: "needs_attention" }));
		state.asyncJobs.set("live", job("live", 3_000));
		const h = harness(state);
		try {
			const labels = h.topNodes().map((n) => n.label);
			assert.equal(labels[0], "live-worker");
			assert.equal(labels[1], "stuck-worker");
			assert.equal(h.topNodes()[0]?.tone, "accent");
			assert.equal(h.topNodes()[1]?.tone, "warning");
		} finally { h.fleet.dispose(); }
	}));

	it("ranks a terminal owner with running nested work as running", () => withNow(100_000, () => {
		const state = stateForTest();
		state.asyncJobs.set("done", job("done", 1_000, { status: "complete" }, { status: "complete" }));
		state.asyncJobs.set("owner", job("owner", 2_000, {
			status: "complete",
			nestedChildren: [{ id: "child-1", parentRunId: "owner", parentStepIndex: 0, depth: 1, path: [], state: "running", agent: "nested-live" }],
		}, { status: "complete" }));
		const h = harness(state);
		try {
			const labels = h.topNodes().map((n) => n.label);
			assert.equal(labels[0], "owner-worker");
			assert.equal(h.nodes().some((n) => n.label === "nested-live" && n.status === "running"), true);
		} finally { h.fleet.dispose(); }
	}));
});

describe("Fleet attention reasons & non-ANSI roster exports", () => {
	it("formats fixed-width elapsed clocks and known counters", () => {
		assert.equal(fleetRosterElapsed(380_000), "06:20");
		assert.equal(FLEET_ROSTER_NO_TIME, "--:--");
		assert.equal(fleetKnownCounters({ tokens: 12400, toolCount: 3, turnCount: 2 }), "↓12.4k tools3 turns2");
		assert.equal(fleetKnownCounters({}), undefined);
	});

	it("preserves attention reason ordering and cause mapping", () => {
		assert.equal(FLEET_ATTENTION_REASON_ORDER[0], "failed");
		assert.equal(FLEET_REASON_CELL["needs reply"], "reply");
		assert.equal(recordedAttentionCause({ activityState: "needs_attention", attentionCause: "tool_failures" }), "tool_failures");
		assert.equal(recordedAttentionCause({ activityState: "idle", attentionCause: "tool_failures" }), undefined);
		assert.equal(fleetAttentionReason("running", undefined, { cause: "no_progress" }), "watchdog: no progress");
		assert.equal(fleetAttentionReason("running", undefined, { cause: "tool_open" }), "watchdog: tool open");
		assert.equal(fleetAttentionReason("running", undefined, { cause: "tool_failures" }), "tool failed");
		assert.equal(fleetAttentionReason("running", undefined, { cause: "steer_failed" }), "steer failed");
		assert.equal(fleetAttentionReason("running", "tool contact_supervisor"), "needs reply");
		assert.equal(fleetAttentionReason("running", undefined, { unverified: true }), "liveness unknown");
		assert.equal(fleetAttentionReason("running", undefined, { stale: true }), "stale");
	});

	it("surfaces specific attention causes in semantic node status", () => withNow(100_000, () => {
		const state = stateForTest();
		state.asyncJobs.set("wf-np", job("wf-np", 90_000, { activityState: "needs_attention", attentionCause: "no_progress" }, { activityState: "needs_attention", attentionCause: "no_progress" }));
		state.asyncJobs.set("wf-tf", job("wf-tf", 91_000, { activityState: "needs_attention", attentionCause: "tool_failures" }, { activityState: "needs_attention", attentionCause: "tool_failures" }));
		const h = harness(state);
		try {
			const nodes = h.nodes();
			assert.match(nodes.find((n) => n.label === "wf-np-worker")?.status ?? "", /watchdog: no progress/);
			assert.match(nodes.find((n) => n.label === "wf-tf-worker")?.status ?? "", /tool failed/);
		} finally { h.fleet.dispose(); }
	}));
});

describe("Fleet restored & heartbeat liveness", () => {
	it("freezes restored row clock and reports liveness unknown until a fresh heartbeat arrives", () => {
		const state = stateForTest();
		state.asyncJobs.set("restored", job("restored", 1_000, { restoredAt: 50_000, updatedAt: 40_000 }));
		const h = withNow(100_000, () => harness(state));
		try {
			withNow(100_000, () => {
				const node = h.nodes().find((n) => n.label === "restored-worker")!;
				assert.match(node.status ?? "", /liveness unknown/);
				assert.equal(node.meta, "00:39");
			});
			state.asyncJobs.get("restored")!.heartbeatAt = 105_000;
			withNow(110_000, () => {
				const node = h.nodes().find((n) => n.label === "restored-worker")!;
				assert.doesNotMatch(node.status ?? "", /liveness unknown/);
				assert.equal(node.tone, "accent");
			});
		} finally { h.fleet.dispose(); }
	});

	it("marks rows stale when heartbeats stop arriving after recorded progress", () => {
		const state = stateForTest();
		const staleAt = 10_000 + STATUS_HEARTBEAT_STALE_MS + 5_000;
		state.asyncJobs.set("quiet", job("quiet", 1_000, {
			heartbeatAt: 10_000,
			updatedAt: 10_000,
			nativeProgress: { phase: "streaming", phaseChangedAt: 10_000, lastProgressAt: 10_000 },
		}));
		const h = withNow(staleAt, () => harness(state));
		try {
			withNow(staleAt, () => {
				const node = h.nodes().find((n) => n.label === "quiet-worker")!;
				assert.match(node.status ?? "", /stale/);
				assert.equal(node.tone, "warning");
			});
		} finally { h.fleet.dispose(); }
	});
});
