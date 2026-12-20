import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SubagentState } from "../../src/shared/types.ts";
import { fleetFrameNow, fleetPulseTimerCount, subscribeFleetPulse } from "../../src/tui/fleet-clock.ts";
import { SubagentFleetStatus } from "../../src/tui/fleet-status.ts";
import { progressClockLabel } from "../../src/tui/progress-clocks.ts";

const theme = { fg: (_name: string, text: string) => text, bg: (_name: string, text: string) => text, bold: (text: string) => text };

type TreeNode = { id: string; label: string; meta?: string };
type SemanticTree = { kind: "tree"; nodes: TreeNode[] };

function rosterHarness(controls: Array<{ runId: string; startedAt: number }>) {
	const state = { baseCwd: process.cwd(), currentSessionId: "clock-session", asyncJobs: new Map(), fleetJobs: new Map(), foregroundRuns: new Map(), foregroundControls: new Map(),
		lastForegroundControlId: null, cleanupTimers: new Map(), lastUiContext: null, poller: null, completionSeen: new Map(), watcher: null, watcherRestartTimer: null,
		resultFileCoalescer: { schedule: () => false, clear: () => {} } } as unknown as SubagentState;
	for (const control of controls) state.foregroundControls.set(control.runId, { ...control, mode: "single", updatedAt: control.startedAt, currentAgent: control.runId } as never);
	let surface: SemanticTree | undefined;
	let renders = 0;
	const ctx = { hasUI: true, ui: { theme, getToolsExpanded: () => false, getEditorText: () => "", notify() {}, onTerminalInput: () => () => {},
		setSemanticSurface(_key: string, _slot: string, node: SemanticTree | undefined) { surface = node; if (node) renders++; } } } as unknown as ExtensionContext;
	const fleet = new SubagentFleetStatus(state, () => {});
	fleet.setContext(ctx);
	return {
		fleet,
		render: () => {
			fleet.refresh();
			return (surface?.nodes ?? []).map((n) => `${n.label} ${n.meta ?? ""}`.trim());
		},
		renders: () => renders,
	};
}

describe("shared Fleet display clock", () => {
	it("snaps frame time to the whole second", () => {
		assert.equal(fleetFrameNow(10_999), 10_000);
		assert.equal(fleetFrameNow(11_000), 11_000);
	});

	it("keeps an observation inside the snapped second instead of dropping it", () => {
		assert.equal(progressClockLabel({ lastActivityAt: 10_400 }, 10_000, true, undefined, 1000), "observed     now");
		assert.equal(progressClockLabel({ lastActivityAt: 10_400 }, 10_000), undefined, "wall-clock callers keep rejecting future observations");
	});

	it("shares one timer per period and fires every subscriber on the same tick", (t) => {
		t.mock.timers.enable({ apis: ["setInterval"] });
		const before = fleetPulseTimerCount();
		const fired: string[] = [];
		const stopA = subscribeFleetPulse(() => fired.push("a"));
		const stopB = subscribeFleetPulse(() => fired.push("b"));
		assert.equal(fleetPulseTimerCount(), before + 1);
		t.mock.timers.tick(999);
		assert.deepEqual(fired, []);
		t.mock.timers.tick(1);
		assert.deepEqual(fired, ["a", "b"]);
		stopA(); stopB();
		assert.equal(fleetPulseTimerCount(), before);
	});

	it("changes every roster clock in the same frame, never in a cascade between pulses", () => {
		const originalNow = Date.now;
		let now = 10_300;
		Date.now = () => now;
		try {
			const h = rosterHarness([{ runId: "early", startedAt: 0 }, { runId: "late", startedAt: 600 }]);
			const first = h.render();
			now = 10_700; // past the second boundary of the late row, not of the frame clock
			assert.deepEqual(h.render(), first, "no row clock may advance before the shared pulse");
			now = 11_000;
			const next = h.render();
			const changed = next.filter((line, index) => line !== first[index] && /early|late/.test(line));
			assert.equal(changed.length, 2, `both rows advance together:\n${first.join("\n")}\n---\n${next.join("\n")}`);
			h.fleet.dispose();
		} finally { Date.now = originalNow; }
	});

	it("runs the widgets on the one shared 1 Hz pulse", () => {
		const originalNow = Date.now;
		Date.now = () => 10_000;
		const before = fleetPulseTimerCount();
		try {
			const a = rosterHarness([{ runId: "a", startedAt: 0 }]);
			const b = rosterHarness([{ runId: "b", startedAt: 0 }]);
			assert.equal(fleetPulseTimerCount(), before + 1);
			a.fleet.dispose(); b.fleet.dispose();
			assert.equal(fleetPulseTimerCount(), before);
		} finally { Date.now = originalNow; }
	});
});
