import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AsyncJobState, SubagentState } from "../../src/shared/types.ts";
import {
	FLEET_FALLBACK_WIDGET_KEY,
	FLEET_STATUS_WIDGET_KEY,
	SubagentFleetStatus,
} from "../../src/tui/fleet-status.ts";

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
};

type SemanticSurfaceCall = {
	key: string;
	slot: string;
	node: { kind: "tree"; nodes: Array<{ id: string; label: string; status?: string }> } | undefined;
	options?: { priority?: number };
};

function harness(options: { widgetEnabled?: boolean } = {}) {
	const state = stateForTest();
	const widgetCalls: Array<{ key: string; factory: unknown }> = [];
	const surfaceCalls: SemanticSurfaceCall[] = [];
	const activeSurfaces = new Map<string, SemanticSurfaceCall["node"]>();
	const ctx = {
		hasUI: true,
		ui: {
			theme,
			getToolsExpanded: () => false,
			getEditorText: () => "",
			onTerminalInput() { return () => {}; },
			notify() {},
			requestRender() {},
			setWidget(key: string, factory: unknown) {
				widgetCalls.push({ key, factory });
			},
			setSemanticSurface(key: string, slot: string, node: SemanticSurfaceCall["node"], opts?: { priority?: number }) {
				surfaceCalls.push({ key, slot, node, options: opts });
				if (node) activeSurfaces.set(key, node);
				else activeSurfaces.delete(key);
			},
		},
	} as unknown as ExtensionContext;
	const fleet = new SubagentFleetStatus(state, () => {}, {
		refreshMs: 60_000,
		...(options.widgetEnabled === undefined ? {} : { widgetEnabled: options.widgetEnabled }),
	});
	fleet.setContext(ctx);
	const asyncJob = (id: string): AsyncJobState => ({
		asyncId: id, asyncDir: `/tmp/${id}`, mode: "single", status: "running",
		startedAt: 1_000, agents: ["worker"],
	});
	return {
		state, fleet, ctx, widgetCalls, surfaceCalls, activeSurfaces, asyncJob,
		refresh: () => fleet.refresh(),
		close: () => fleet.dispose(),
	};
}

describe("Fleet semantic fallback surface when widgetEnabled is false", () => {
	it("mounts belowEditor fallback rows when widgetEnabled is false and clears when idle", () => {
		const h = harness({ widgetEnabled: false });
		try {
			h.state.asyncJobs.set("fallback-run", h.asyncJob("fallback-run"));
			h.refresh();
			assert.equal(h.activeSurfaces.has(FLEET_STATUS_WIDGET_KEY), false, "primary fleet widget stays unregistered when widgetEnabled is false");
			const fallback = h.activeSurfaces.get(FLEET_FALLBACK_WIDGET_KEY);
			assert.equal(fallback?.kind, "tree");
			assert.equal(fallback?.nodes.length, 1);
			assert.equal(fallback?.nodes[0]?.label, "worker");
			assert.equal("actions" in (fallback ?? {}), false, "passive below-editor fallback surface must not emit [r Refresh] action rows");
			assert.equal(h.surfaceCalls.at(-1)?.slot, "belowEditor");
			assert.equal(h.surfaceCalls.at(-1)?.options?.priority, 20);
			assert.equal(h.widgetCalls.length, 0, "semantic mode never mounts a legacy ANSI widget");

			h.state.asyncJobs.clear();
			h.refresh();
			assert.equal(h.activeSurfaces.size, 0, "clearing jobs unmounts the fallback surface");
		} finally { h.close(); }
	});

	it("mounts the semantic surface with priority 20 when widgetEnabled is true and clears when empty", () => {
		const h = harness({ widgetEnabled: true });
		try {
			assert.equal(h.activeSurfaces.size, 0, "empty state mounts no surface");
			h.state.asyncJobs.set("live-run", h.asyncJob("live-run"));
			h.refresh();
			const surface = h.activeSurfaces.get(FLEET_STATUS_WIDGET_KEY);
			assert.equal(surface?.kind, "tree");
			assert.equal(surface?.nodes.length, 1);
			assert.equal(surface?.nodes[0]?.label, "worker");
			assert.equal(h.surfaceCalls.at(-1)?.options?.priority, 20);
			assert.equal(h.widgetCalls.length, 0, "semantic mode never mounts a legacy ANSI widget");

			h.state.asyncJobs.clear();
			h.refresh();
			assert.equal(h.activeSurfaces.size, 0, "clearing jobs unmounts the semantic surface");
		} finally { h.close(); }
	});
});
