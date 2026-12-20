import assert from "node:assert/strict";
import { it } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AsyncJobState, SubagentState } from "../../src/shared/types.ts";
import { WIDGET_KEY } from "../../src/shared/types.ts";
import { FLEET_STATUS_WIDGET_KEY, SubagentFleetStatus } from "../../src/tui/fleet-status.ts";
import { renderWidget, setInlineWorkflowCoverage } from "../../src/tui/render.ts";

const theme = { fg: (_name: string, text: string) => text, bg: (_name: string, text: string) => text, bold: (text: string) => text };
type Mounted = { render(width: number): string[]; dispose?(): void };
type SemanticTreeNode = { id: string; label: string; detail?: string; status?: string; children?: SemanticTreeNode[] };
type SemanticTree = { kind: "tree"; nodes: SemanticTreeNode[] };

function flattenText(nodes: SemanticTreeNode[]): string {
	return nodes
		.flatMap((n) => [[n.label, n.detail, n.status].filter(Boolean).join(" "), ...(n.children ? [flattenText(n.children)] : [])])
		.join("\n");
}

function harness(inspector: () => Promise<void> = async () => {}) {
	const job: AsyncJobState = {
		asyncId: "workflow", asyncDir: "/tmp/workflow", mode: "workflow", status: "running", startedAt: 1_000,
		steps: [{ workflowKey: "lane-a", agent: "unique-worker", status: "running" }],
	};
	const state = { asyncJobs: new Map([[job.asyncId, job]]), foregroundControls: new Map() } as unknown as SubagentState;
	const mounted = new Map<string, Mounted>();
	const surfaces = new Map<string, SemanticTree>();
	let requests = 0;
	let expanded = false;
	const tui = { terminal: { rows: 80 }, requestRender() { requests++; } };
	const ctx = {
		hasUI: true,
		ui: {
			theme,
			getToolsExpanded: () => expanded,
			getEditorText: () => "",
			onTerminalInput: () => () => {},
			notify() {},
			setWidget(key: string, factory: ((tui: unknown, theme: unknown) => Mounted) | undefined) {
				mounted.get(key)?.dispose?.();
				mounted.delete(key);
				if (factory) mounted.set(key, factory(tui, theme));
			},
			setSemanticSurface(key: string, _slot: string, node: SemanticTree | undefined) {
				if (node) surfaces.set(key, node);
				else surfaces.delete(key);
			},
		},
	} as unknown as ExtensionContext;
	const fleet = new SubagentFleetStatus(state, inspector, {
		refreshMs: 60_000,
		onWorkflowCoverageChange(ui, coverage) { setInlineWorkflowCoverage(ui, coverage); },
	});
	fleet.setContext(ctx);
	renderWidget(ctx, [job]);
	return {
		job, state, ctx, fleet, mounted, surfaces,
		get requests() { return requests; },
		resetRequests() { requests = 0; },
		setExpanded(value: boolean) { expanded = value; },
		asyncText: () => mounted.get(WIDGET_KEY)?.render(160).join("\n") ?? "",
		semanticText: () => flattenText(surfaces.get(FLEET_STATUS_WIDGET_KEY)?.nodes ?? []),
		close() { fleet.dispose(); mounted.get(WIDGET_KEY)?.dispose?.(); renderWidget(ctx, []); },
	};
}

it("does not invalidate a disposed async widget when structural coverage changes", () => {
	const h = harness();
	try {
		h.mounted.get(WIDGET_KEY)!.dispose?.();
		h.resetRequests();
		setInlineWorkflowCoverage(h.ctx.ui, new Map([[h.job.asyncId, "structural-change"]]));
		assert.equal(h.requests, 0);
	} finally { h.close(); }
});

it("suppresses the duplicate async widget while the Fleet semantic surface is mounted and restores on dispose", () => {
	const h = harness();
	try {
		assert.equal(h.asyncText(), "", "ownership guard suppresses duplicate upper async widget");
		assert.match(h.semanticText(), /unique-worker/);
		h.fleet.dispose();
		assert.equal(h.surfaces.has(FLEET_STATUS_WIDGET_KEY), false);
		assert.match(h.asyncText(), /unique-worker|workflow/, "async widget resumes once Fleet unmounts");
	} finally { h.close(); }
});

it("releases ownership guard during suspension and inspector open, and re-acquires on resume", () => {
	const h = harness();
	try {
		assert.equal(h.asyncText(), "");
		h.state.widgetsSuspended = true;
		h.fleet.refresh();
		assert.equal(h.surfaces.has(FLEET_STATUS_WIDGET_KEY), false);
		assert.notEqual(h.asyncText(), "");

		h.state.widgetsSuspended = false;
		h.fleet.refresh();
		assert.equal(h.surfaces.has(FLEET_STATUS_WIDGET_KEY), true);
		assert.equal(h.asyncText(), "");
	} finally { h.close(); }
});
