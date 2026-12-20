import assert from "node:assert/strict";
import { it } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AsyncJobState, ExtensionConfig, SubagentState } from "../../src/shared/types.ts";
import { WIDGET_KEY } from "../../src/shared/types.ts";
import { SubagentFleetStatus, FLEET_STATUS_WIDGET_KEY, fleetStatusOptions } from "../../src/tui/fleet-status.ts";
import { registerLowerPanel } from "../../src/tui/lower-panel-navigation.ts";
import { renderWidget, setInlineWorkflowCoverage } from "../../src/tui/render.ts";

const theme = { fg: (_: string, s: string) => s, bg: (_: string, s: string) => s, bold: (s: string) => s };
type Mounted = { render(w: number): string[]; invalidate?(): void; dispose?(): void };
type SemanticTree = { kind: "tree"; nodes: Array<{ id: string; label: string; detail?: string; status?: string; children?: Array<{ id: string; label: string }> }> };

function paired(config: ExtensionConfig = {}, populate = true) {
	const state = { asyncJobs: new Map(), foregroundControls: new Map() } as SubagentState;
	const mounted = new Map<string, Mounted>();
	const surfaces = new Map<string, { slot: string; node: SemanticTree; priority?: number }>();
	const inspections: string[] = [];
	let input: ((data: string) => { consume?: boolean } | undefined) | undefined;
	let editor = "", expanded = false;
	const tui = { terminal: { rows: 80 }, requestRender() {} };
	const ctx = {
		hasUI: true,
		ui: {
			theme,
			getToolsExpanded: () => expanded,
			getEditorText: () => editor,
			onTerminalInput: (handler: typeof input) => { input = handler; return () => { input = undefined; }; },
			notify() {},
			setWidget(key: string, factory: ((t: typeof tui, th: typeof theme) => Mounted) | undefined) {
				mounted.get(key)?.dispose?.();
				mounted.delete(key);
				if (factory) mounted.set(key, factory(tui, theme));
			},
			setSemanticSurface(key: string, slot: string, node: SemanticTree | undefined, options?: { priority?: number }) {
				if (node) surfaces.set(key, { slot, node, priority: options?.priority });
				else surfaces.delete(key);
			},
		},
	} as unknown as ExtensionContext;
	const fleet = new SubagentFleetStatus(state, (key) => { inspections.push(key); }, {
		...fleetStatusOptions(config),
		onWorkflowCoverageChange: setInlineWorkflowCoverage,
	});
	const job = (id: string, start: number): AsyncJobState => ({
		asyncId: id, asyncDir: `/tmp/${id}`, mode: "workflow", status: "running", startedAt: start,
		steps: [{ workflowKey: id, agent: `${id}-worker`, label: `${id} assignment`, status: "running", startedAt: start }],
	});
	if (populate) {
		state.asyncJobs.set("older", job("older", 1_000));
		state.asyncJobs.set("latest", job("latest", 2_000));
	}
	fleet.setContext(ctx);
	renderWidget(ctx, [...state.asyncJobs.values()]);
	return {
		input(data: string) { return input?.(data); },
		state, fleet, ctx, mounted, surfaces, inspections, job,
		setEditor(value: string) { editor = value; },
		setExpanded(value: boolean) { expanded = value; },
		upperLines: (w: number) => mounted.get(WIDGET_KEY)?.render(w) ?? [],
		update() { fleet.refresh(); renderWidget(ctx, [...state.asyncJobs.values()]); },
		close() { fleet.dispose(); renderWidget(ctx, []); },
	};
}

it("real Fleet keyboard routing visits background first and returns to it from main", () => {
	const h = paired();
	let selected = false;
	const unregister = registerLowerPanel(h.ctx.ui, {
		priority: 10,
		available: () => h.ctx.ui.getEditorText() === "",
		active: () => selected,
		activate: () => { selected = true; },
		deactivate: () => { selected = false; },
		handleKey: () => "next",
	});
	try {
		assert.deepEqual(h.input("\x1b[B"), { consume: true });
		assert.equal(selected, true);
		assert.deepEqual(h.input("\x1b[B"), { consume: true });
		assert.equal(selected, false);
		assert.deepEqual(h.input("\x1b[A"), { consume: true });
		assert.equal(selected, true);
		h.setEditor("typing");
		assert.equal(h.input("x"), undefined);
		assert.equal(selected, false);
	} finally { unregister(); h.close(); }
});

it("suppresses the upper async widget while the Fleet semantic surface is mounted and exposes all workers", () => {
	const h = paired();
	try {
		assert.deepEqual(h.upperLines(120), [], "ownership guard suppresses duplicate upper widget");
		const entry = h.surfaces.get(FLEET_STATUS_WIDGET_KEY);
		assert.ok(entry);
		assert.equal(entry.slot, "belowEditor");
		assert.equal(entry.priority, 20);
		assert.equal(entry.node.kind, "tree");
		assert.equal(entry.node.nodes.length, 2);
		assert.deepEqual(entry.node.nodes.map((n) => n.id), ["async:latest", "async:older"]);
	} finally { h.close(); }
});

it("restores upper async widget when Fleet is disposed", () => {
	const h = paired();
	try {
		assert.deepEqual(h.upperLines(120), []);
		h.fleet.dispose();
		assert.equal(h.surfaces.has(FLEET_STATUS_WIDGET_KEY), false);
		assert.ok(h.upperLines(120).length > 0, "disposing Fleet releases the inline projection ownership guard");
	} finally { h.close(); }
});
