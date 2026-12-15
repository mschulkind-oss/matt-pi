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

type Mounted = { render(width: number): string[]; renderVersion?(): number | undefined; invalidate?(): void; dispose?(): void };

/**
 * When `fleetView:false` + `asyncWidget:false` are set, the fallback below-editor panel
 * must still carry running/recent subagents.
 */
function harness(options: { widgetEnabled?: boolean } = {}) {
	const state = stateForTest();
	const mounted = new Map<string, Mounted>();
	const placements = new Map<string, string | undefined>();
	const cleared: string[] = [];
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
			setWidget(key: string, factory: ((t: typeof tui, th: typeof theme) => Mounted) | undefined, setOptions?: { placement?: string }) {
				mounted.get(key)?.dispose?.();
				mounted.delete(key);
				if (factory) {
					mounted.set(key, factory(tui, theme));
					placements.set(key, setOptions?.placement);
				} else cleared.push(key);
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
		state, fleet, ctx, mounted, placements, cleared, asyncJob,
		fallbackLines: (width: number) => mounted.get(FLEET_FALLBACK_WIDGET_KEY)?.render(width) ?? [],
		refresh: () => fleet.refresh(),
		close: () => fleet.dispose(),
	};
}

describe("below-prompt fallback subagent panel", () => {
	it("shows rows with fleetView:false while the roster widget stays unregistered", () => {
		const h = harness({ widgetEnabled: false });
		try {
			h.state.asyncJobs.set("fallback-run", h.asyncJob("fallback-run"));
			h.refresh();
			assert.ok(h.mounted.has(FLEET_FALLBACK_WIDGET_KEY), "fallback must register when the board is absent and rows exist");
			assert.equal(h.placements.get(FLEET_FALLBACK_WIDGET_KEY), "belowEditor");
			assert.ok(!h.mounted.has(FLEET_STATUS_WIDGET_KEY), "fleetView:false keeps the roster widget unregistered");
			const lines = h.fallbackLines(100);
			assert.ok(lines.length >= 1, "fallback must list the running child");
			assert.match(lines.join("\n"), /worker/);
		} finally { h.close(); }
	});

	it("renders content-only rows with model thinking when fleetView is false", () => {
		const h = harness({ widgetEnabled: false });
		try {
			h.state.asyncJobs.set("parity-run", {
				...h.asyncJob("parity-run"),
				modelThinking: "Spark",
			});
			h.refresh();
			const lines = h.fallbackLines(100);
			assert.equal(lines.length, 1);
			assert.match(lines[0]!, /worker · running/);
			assert.doesNotMatch(lines[0]!, /[├└│─]/);
		} finally { h.close(); }
	});

	it("covers foreground children the async widget never sees", () => {
		const h = harness({ widgetEnabled: false });
		try {
			h.state.foregroundControls.set("fg-run", {
				runId: "fg-run", mode: "parallel", sessionId: "session-current",
				startedAt: 1_000, updatedAt: 1_001,
				activeChildren: new Map([[0, { index: 0, agent: "scout", startedAt: 1_000, updatedAt: 1_001 }]]),
			});
			h.refresh();
			assert.match(h.fallbackLines(100).join("\n"), /scout/);
		} finally { h.close(); }
	});

	it("follows empty to running to empty with no stale box", () => {
		const h = harness({ widgetEnabled: false });
		try {
			h.refresh();
			assert.ok(!h.mounted.has(FLEET_FALLBACK_WIDGET_KEY), "empty shows no panel");
			h.state.asyncJobs.set("live-run", h.asyncJob("live-run"));
			h.refresh();
			assert.ok(h.mounted.has(FLEET_FALLBACK_WIDGET_KEY), "first child start appears");
			const job = h.state.asyncJobs.get("live-run")!;
			job.status = "complete";
			h.refresh();
			assert.ok(!h.mounted.has(FLEET_FALLBACK_WIDGET_KEY), "terminal rows retire: no stale empty box");
			h.state.asyncJobs.delete("live-run");
			h.refresh();
			assert.ok(!h.mounted.has(FLEET_FALLBACK_WIDGET_KEY), "no children keeps the panel cleared");
		} finally { h.close(); }
	});

	it("stays out of the way while the roster widget presents rows", () => {
		const h = harness();
		try {
			h.state.asyncJobs.set("roster-run", h.asyncJob("roster-run"));
			h.refresh();
			assert.ok(h.mounted.has(FLEET_STATUS_WIDGET_KEY), "roster stays the surface when enabled");
			assert.ok(!h.mounted.has(FLEET_FALLBACK_WIDGET_KEY), "one below-editor format, not two");
		} finally { h.close(); }
	});

	it("exposes renderVersion on both fleet widgets, bumped only when lastRenderKey changes", () => {
		const originalNow = Date.now;
		let now = 10_000;
		Date.now = () => now;
		try {
			for (const [widgetEnabled, key] of [
				[true, FLEET_STATUS_WIDGET_KEY],
				[false, FLEET_FALLBACK_WIDGET_KEY],
			] as const) {
				const h = harness({ widgetEnabled });
				try {
					h.state.asyncJobs.set("rev-run", { ...h.asyncJob("rev-run"), startedAt: 10_000 });
					h.refresh();
					const widget = h.mounted.get(key);
					assert.ok(widget, `${key} must be mounted`);
					assert.equal(typeof widget.renderVersion, "function", `${key} must implement renderVersion()`);
					const v1 = widget.renderVersion!();
					assert.equal(typeof v1, "number");

					// Same clock second, same state -> lastRenderKey unchanged -> renderVersion unchanged.
					h.refresh();
					assert.equal(widget.renderVersion!(), v1, `${key} renderVersion must not bump when lastRenderKey is unchanged`);

					// Advance 1s -> elapsed seconds change -> lastRenderKey changes -> renderVersion bumps.
					now += 1_000;
					h.refresh();
					const v2 = widget.renderVersion!();
					assert.ok(v2 > v1, `${key} renderVersion must bump when lastRenderKey changes`);
				} finally {
					h.close();
				}
			}
		} finally {
			Date.now = originalNow;
		}
	});

	it("counts zero updateEntries calls on unrelated redraws and one on a clock tick", () => {
		const originalNow = Date.now;
		let now = 20_000;
		Date.now = () => now;
		const h = harness({ widgetEnabled: false });
		try {
			h.state.asyncJobs.set("tick-run", { ...h.asyncJob("tick-run"), startedAt: 20_000 });
			const internal = h.fleet as unknown as { updateEntries: () => void };
			const originalUpdateEntries = internal.updateEntries.bind(h.fleet);
			let updateEntriesCalls = 0;
			internal.updateEntries = () => {
				updateEntriesCalls += 1;
				return originalUpdateEntries();
			};

			// Container-style cached frame renderer using renderVersion() + width.
			let cachedVersion: number | undefined;
			let cachedWidth: number | undefined;
			let cachedLines: string[] = [];
			const drawFrame = (width: number): string[] => {
				const widget = h.mounted.get(FLEET_FALLBACK_WIDGET_KEY)!;
				const version = widget.renderVersion?.();
				if (version !== undefined && version === cachedVersion && width === cachedWidth) {
					return cachedLines;
				}
				cachedVersion = version;
				cachedWidth = width;
				cachedLines = widget.render(width);
				return cachedLines;
			};

			// Initial refresh + first draw.
			h.refresh();
			const initialLines = drawFrame(100);
			assert.equal(updateEntriesCalls, 1, "initial refresh + draw computes entries once");
			assert.match(initialLines.join("\n"), /worker/);

			// Unrelated frame redraw (e.g. keystroke or streaming token): zero updateEntries calls.
			updateEntriesCalls = 0;
			const sameLines = drawFrame(100);
			assert.equal(updateEntriesCalls, 0, "unrelated redraw must count zero updateEntries calls");
			assert.deepEqual(sameLines, initialLines);

			// One-second clock tick: refresh + draw counts one updateEntries call, not two.
			updateEntriesCalls = 0;
			now += 1_000;
			h.refresh();
			const tickedLines = drawFrame(100);
			assert.equal(updateEntriesCalls, 1, "clock tick + draw must count one updateEntries call");
			assert.match(tickedLines.join("\n"), /00:01/);
		} finally {
			h.close();
			Date.now = originalNow;
		}
	});
});
