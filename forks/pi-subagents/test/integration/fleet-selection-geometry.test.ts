import assert from "node:assert/strict";
import { it } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { FLEET_STATUS_WIDGET_KEY, SubagentFleetStatus } from "../../src/tui/fleet-status.ts";
import type { AsyncJobState, SubagentState } from "../../src/shared/types.ts";

const theme = { fg: (_name: string, text: string) => text, bg: (_name: string, text: string) => text, bold: (text: string) => text };
type SemanticTree = { kind: "tree"; nodes: Array<{ id: string; label: string; status?: string }> };

function harness() {
	const state = { currentSessionId: "geometry-test", asyncJobs: new Map(), foregroundControls: new Map() } as unknown as SubagentState;
	const surfaces = new Map<string, SemanticTree>();
	const inspected: string[] = [];
	let inputHandler: ((data: string) => { consume?: boolean } | undefined) | undefined;
	let editorText = "";
	const ctx = {
		hasUI: true,
		ui: {
			theme,
			getToolsExpanded: () => false,
			getEditorText: () => editorText,
			notify() {},
			onTerminalInput: (handler: typeof inputHandler) => { inputHandler = handler; return () => { inputHandler = undefined; }; },
			setSemanticSurface(key: string, _slot: string, node: SemanticTree | undefined) {
				if (node) surfaces.set(key, node);
				else surfaces.delete(key);
			},
		},
	} as unknown as ExtensionContext;
	let releaseInspector: (() => void) | undefined;
	const fleet = new SubagentFleetStatus(
		state,
		(key) => {
			inspected.push(key);
			return new Promise<void>((resolve) => { releaseInspector = resolve; });
		},
		{ refreshMs: 60_000 },
	);
	fleet.setContext(ctx);
	return {
		state, fleet, surfaces, inspected,
		setEditor(text: string) { editorText = text; },
		key(data: string) { return inputHandler?.(data); },
		finishInspector() { releaseInspector?.(); },
		close() { fleet.dispose(); },
	};
}

it("navigates Fleet rows with Down/j/Up/k/Enter/Escape and clears semantic surface while inspector is open", async () => {
	const h = harness();
	try {
		const jobA: AsyncJobState = { asyncId: "a", asyncDir: "/tmp/a", mode: "single", status: "running", startedAt: 1_000, agents: ["alpha"] };
		const jobB: AsyncJobState = { asyncId: "b", asyncDir: "/tmp/b", mode: "single", status: "running", startedAt: 2_000, agents: ["beta"] };
		h.state.asyncJobs.set("a", jobA);
		h.state.asyncJobs.set("b", jobB);
		h.fleet.refresh();
		assert.equal(h.surfaces.get(FLEET_STATUS_WIDGET_KEY)?.nodes.length, 2);

		// Down activates Fleet at main, second Down selects first row ("async:b", most recent), Enter inspects it.
		assert.deepEqual(h.key("\x1b[B"), { consume: true });
		assert.deepEqual(h.key("\x1b[B"), { consume: true });
		assert.deepEqual(h.key("\r"), { consume: true });
		assert.equal(h.surfaces.has(FLEET_STATUS_WIDGET_KEY), false, "inspector open hides semantic strip");

		await new Promise((resolve) => setTimeout(resolve, 10));
		assert.deepEqual(h.inspected, ["async:b:0"]);
		h.finishInspector();
		await new Promise((resolve) => setTimeout(resolve, 10));
		assert.equal(h.surfaces.has(FLEET_STATUS_WIDGET_KEY), true, "closing inspector restores semantic strip");

		// Escape deactivates selection cleanly.
		assert.deepEqual(h.key("\x1b"), { consume: true });
	} finally { h.close(); }
});

it("ignores navigation keys when the editor has text", () => {
	const h = harness();
	try {
		h.state.asyncJobs.set("a", { asyncId: "a", asyncDir: "/tmp/a", mode: "single", status: "running", startedAt: 1_000, agents: ["alpha"] });
		h.fleet.refresh();
		h.setEditor("draft message");
		assert.equal(h.key("\x1b[B"), undefined);
	} finally { h.close(); }
});
