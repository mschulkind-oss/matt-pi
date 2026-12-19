import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import { Editor, visibleWidth } from "@earendil-works/pi-tui";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AsyncJobState, ExtensionConfig, NestedRunSummary, SubagentState } from "../../src/shared/types.ts";
import { WIDGET_KEY } from "../../src/shared/types.ts";
import { SubagentFleetStatus, FLEET_STATUS_WIDGET_KEY, fleetStatusOptions, collectFleetStatusEntries } from "../../src/tui/fleet-status.ts";
import { registerLowerPanel } from "../../src/tui/lower-panel-navigation.ts";
import { fleetPhysicalRows } from "../../src/tui/fleet-roster.ts";
import { renderWidget, setInlineWorkflowCoverage } from "../../src/tui/render.ts";
import { attachRootChildrenToSteps } from "../../src/runs/shared/nested-events.ts";
import { loadConfig, getConfigPath } from "../../src/extension/config.ts";

const theme = { fg: (_: string, s: string) => s, bg: (_: string, s: string) => s, bold: (s: string) => s };
type Mounted = { render(w: number): string[]; invalidate?(): void; dispose?(): void; handleMouse?(e: { type: string; button: string; y: number; shift: boolean; alt: boolean; ctrl: boolean }): { handled: boolean } | undefined };
function paired(config: ExtensionConfig = {}, populate = true) {
	// SAFETY: this fixture supplies the two authoritative maps read by Fleet; all optional state is absent.
	const state = { asyncJobs: new Map(), foregroundControls: new Map() } as SubagentState;
	const mounted = new Map<string, Mounted>();
	const placements = new Map<string, string | undefined>();
	const inspections: string[] = [];
	let input: ((data: string) => { consume?: boolean } | undefined) | undefined;
	let editor = "", expanded = false, requests = 0;
	const tui = { terminal: { rows: 80 }, focusedComponent: Object.create(Editor.prototype), requestRender() { requests++; } };
	// SAFETY: actual owners only use the UI methods supplied here; execution/session APIs are never called.
	const ctx = {
		hasUI: true, ui: {
			theme, getToolsExpanded: () => expanded, getEditorText: () => editor, onTerminalInput: (handler: typeof input) => { input = handler; return () => { input = undefined; }; }, notify() {},
			setWidget(key: string, factory: ((t: typeof tui, th: typeof theme) => Mounted) | undefined, options?: { placement?: string }) {
				mounted.get(key)?.dispose?.(); mounted.delete(key);
				if (factory) { mounted.set(key, factory(tui, theme)); placements.set(key, options?.placement); }
			}
		}
	} as ExtensionContext;
	const fleet = new SubagentFleetStatus(state, (key) => { inspections.push(key); }, { ...fleetStatusOptions(config), onWorkflowCoverageChange: setInlineWorkflowCoverage });
	const job = (id: string, start: number): AsyncJobState => ({ asyncId: id, asyncDir: `/tmp/${id}`, mode: "workflow", status: "running", startedAt: start, steps: [{ workflowKey: id, agent: `${id}-worker`, label: `${id} assignment`, status: "running", startedAt: start }] });
	if (populate) { state.asyncJobs.set("older", job("older", 1_000)); state.asyncJobs.set("latest", job("latest", 2_000)); }
	fleet.setContext(ctx); renderWidget(ctx, [...state.asyncJobs.values()]);
	return {
		input(data: string) { return input?.(data); },
		state, fleet, ctx, mounted, placements, inspections, tui, job, get requests() { return requests; },
		setEditor(value: string) { editor = value; }, setExpanded(value: boolean) { expanded = value; },
		paint(w: number) { return { upper: mounted.get(WIDGET_KEY)?.render(w) ?? [], lower: mounted.get(FLEET_STATUS_WIDGET_KEY)?.render(w) ?? [] }; },
		update() { fleet.refresh(); renderWidget(ctx, [...state.asyncJobs.values()]); }, close() { fleet.dispose(); renderWidget(ctx, []); }
	};
}
// oxlint-disable-next-line no-control-regex -- remove only renderer-generated SGR before asserting untrusted controls are absent.
const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");

it("real Fleet keyboard routing visits background first and returns to it from main", () => {
	const h = paired();
	let selected = false;
	const unregister = registerLowerPanel(h.ctx.ui, { priority: 10, available: () => h.ctx.ui.getEditorText() === "", active: () => selected, activate: () => { selected = true; }, deactivate: () => { selected = false; }, handleKey: () => "next" });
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

it("real paired owners default to no upper widget and include latest plus older worker inventory before/after prepaint", () => {
	const h = paired(); const realNow = Date.now;
	try {
		Date.now = () => 11_000;
		for (const width of [1, 2, 40, 80, 120]) {
			const first = h.paint(width);
			assert.deepEqual(first.upper, [], "no automatic upper summary or tree");
			for (let tick = 0; tick < 8; tick++) {
				const step = h.state.asyncJobs.get("latest")!.steps![0]!;
				step.currentTool = tick % 2 ? "read" : "bash command with a very long name";
				step.activityState = tick % 2 ? "needs_attention" : "idle";
				step.tokens = { input: tick < 3 ? 9 : 99, output: 1, total: tick < 3 ? 10 : 100, window: tick };
				step.toolCount = tick < 3 ? 9 : tick < 6 ? 99 : 100;
				step.model = tick % 2 ? "provider/model" : undefined;
				step.context = tick % 2 ? "fresh" : "fork";
				Date.now = () => 11_000 + tick * 1000;
				h.update();
				const current = h.paint(width); // async-first, then cached/prepaint lower
				assert.deepEqual(current.upper, []);
				assert.equal(current.lower.length, first.lower.length);
				assert.ok(current.lower.every(line => visibleWidth(line) === width));
				assert.deepEqual(h.paint(width), current, "repeated projection is stable");
				if (width === 120) {
					const line = current.lower.find(line => line.includes("latest-worker"))!;
					assert.ok(line); assert.match(current.lower.join("\n"), /older-worker/);
					assert.equal(visibleWidth(line.slice(0, line.indexOf("latest-worker"))), 2, "fixed role slot");
					assert.equal(visibleWidth(line.slice(0, line.indexOf(tick % 2 ? "?" : "~"))), 16, "severity stays inside state slot");
					assert.match(line, tick % 2 ? /attention|review|reply|\?/ : /bash com…/);
				}
			}
		}
	} finally { Date.now = realNow; h.close(); }
});

it("roster hides redacted placeholders and emitted report payloads without changing recorded data", () => {
	for (const description of [undefined, "[prompt redacted]", "Readable workflow title"]) for (const view of ["roster", "detailed"] as const) for (const expanded of [false, true]) {
		const h = paired({ fleetViewDetailMode: view }, false);
		try {
			const job = h.job("privacy", 1_000);
			job.description = description;
			job.currentTool = "read";
			job.steps = [{ agent: "writer", status: "running", description: "[prompt redacted]", currentTool: "write" }];
			const report = { stage: "writer", ok: true, output: "private-report-body" };
			job.workflow = { emits: [report], trace: [] };
			h.state.asyncJobs.set(job.asyncId, job); h.setExpanded(expanded); h.update();
			const frame = h.paint(260).lower.join("\n");
			assert.doesNotMatch(frame, /prompt redacted|latest emit|private-report-body|"stage"/);
			// The roster row names the tool in its liveness cell; an expanded or detailed row keeps its clock label.
			assert.match(frame, view === "roster" && !expanded ? /reading/ : /tool read/);
			assert.match(frame, /writer/);
			if (description === "Readable workflow title") assert.match(frame, /Readable workflow title/);
			assert.equal(job.description, description, "presentation must not rewrite recorded task metadata");
			assert.deepEqual(job.workflow.emits, [report], "raw emits remain available to inspection");
		} finally { h.close(); }
	}
});

it("public config to production constructor options to actual window: absent20/high/null/1 and fail-closed invalid values", () => {
	const previous = process.env.PI_CODING_AGENT_DIR;
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "roster-config-"));
	try {
		process.env.PI_CODING_AGENT_DIR = dir;
		fs.mkdirSync(path.dirname(getConfigPath()), { recursive: true });
		for (const [value, count] of [[undefined, 20], [50, 36], [null, 36], [1, 1], [Number.MAX_SAFE_INTEGER, 36]] as const) {
			fs.writeFileSync(getConfigPath(), JSON.stringify({ fleetViewMaxRows: value }));
			const config = loadConfig(); const h = paired(config, false);
			try {
				for (let i = 0; i < 35; i++) h.state.asyncJobs.set(`worker-${i}`, { asyncId: `worker-${i}`, asyncDir: `/tmp/${i}`, mode: "single", status: "running", agents: [`role-${i}`], startedAt: 1_000 + i });
				h.fleet.setContext(h.ctx); h.update();
				const frame = h.paint(120);
				assert.deepEqual(frame.upper, []); assert.equal(frame.lower.length, count + 1, "navigation is extra; main counts");
				assert.equal(config.fleetViewMaxRows, value);
				assert.match(frame.lower[1] ?? "", value === 1 ? /35 more/ : /role-34/, "newest work comes first");
				if (value === undefined) assert.match(frame.lower.at(-1)!, /↓ 16 more/);
			} finally { h.close(); }
		}
		for (const value of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "20", true, [], {}]) {
			fs.writeFileSync(getConfigPath(), JSON.stringify({ fleetViewMaxRows: value }));
			assert.throws(() => loadConfig(), /fleetViewMaxRows.*positive safe integer or null/);
		}
	} finally { if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous; fs.rmSync(dir, { recursive: true, force: true }); }
});

it("window arrows reach every workflow/nested row, exact remaining counts and click/Enter inspector routing", async () => {
	const h = paired({ fleetViewMaxRows: 3 }, false);
	try {
		const job = h.job("wave", 1_000);
		job.steps = Array.from({ length: 8 }, (_, i) => ({ workflowKey: `task-${i}`, agent: `worker-${i}`, label: `Task ${i}`, status: "running" }));
		job.steps[7]!.children = [{ id: "nested", state: "queued", agent: "nested-worker" }];
		h.state.asyncJobs.set(job.asyncId, job); h.fleet.setContext(h.ctx); h.update();
		assert.match(h.paint(120).lower.at(-1)!, /↓ 8 more/); // owner +8 workers +nested =10, two visible
		assert.equal(h.fleet.handleKey("j"), undefined, "no printable-key interception before activation");
		h.fleet.handleKey("\x1b[B");
		const seen = new Set<string>();
		for (let i = 0; i < 10; i++) {
			h.fleet.handleKey("\x1b[B"); const frame = h.paint(120);
			assert.equal(frame.lower.length, 4); assert.deepEqual(frame.upper, []);
			frame.lower.forEach(line => { const match = line.match(/worker-(\d)|nested-worker/); if (match) seen.add(match[0]); });
		}
		assert.equal(seen.size, 9); assert.match(h.paint(120).lower.at(-1)!, /↑ 8 more/);
		h.fleet.handleKey("\r"); await new Promise(resolve => setImmediate(resolve));
		assert.equal(h.inspections.at(-1), "async:wave", "nested and workflow rows open their authoritative run");
		h.paint(120);
		const component = h.mounted.get(FLEET_STATUS_WIDGET_KEY)!;
		component.handleMouse!({ type: "click", button: "left", y: 3, shift: false, alt: false, ctrl: false });
		await new Promise(resolve => setImmediate(resolve)); assert.equal(h.inspections.length, 2, "overflow click opens full inspection");
		assert.equal(component.handleMouse!({ type: "click", button: "left", y: 1, shift: true, alt: false, ctrl: false }), undefined);
	} finally { h.close(); }
});

it("explicit old view/placement semantics remain sole-surface; new membership, resize and explicit full view may reflow", () => {
	for (const mode of ["roster", "compact", "detailed"] as const) {
		const h = paired({ fleetViewDetailMode: mode, fleetViewPlacement: "aboveEditor" });
		try {
			assert.deepEqual(h.paint(120).upper, []); assert.equal(h.placements.get(FLEET_STATUS_WIDGET_KEY), "aboveEditor");
			assert.equal(h.placements.get(WIDGET_KEY), "belowEditor", "unavailable-Fleet fallback is never upper");
			if (mode === "compact") assert.equal(h.paint(120).lower.length, 1);
			else assert.match(h.paint(120).lower.join("\n"), /latest/);
			h.setExpanded(true); assert.deepEqual(h.paint(120).upper, []);
			h.setExpanded(false);
		} finally { h.close(); }
	}
	const h = paired();
	try {
		const before = h.paint(120).lower.length;
		h.state.asyncJobs.set("new", h.job("new", 3_000)); h.update();
		assert.ok(h.paint(120).lower.length > before);
		h.tui.terminal.rows = 10; assert.ok(h.paint(40).lower.length < before);
		h.state.asyncJobs.delete("new"); h.update(); assert.deepEqual(h.paint(40).upper, []);
	} finally { h.close(); }
});

it("cell-safe Unicode/ANSI/OSC8 slots, no invented elapsed/counts, own tools and immediate foreground/nested attention", () => {
	const h = paired({}, false);
	try {
		h.state.foregroundControls.set("fg", {
			runId: "fg", mode: "parallel", startedAt: 1_000, updatedAt: 1_001, currentTool: "write", activeChildren: new Map([
				[0, { index: 0, agent: "worker", description: "界é👩‍💻🇬🇧\x1b]8;;https://unsafe.test\x07Linked\x1b]8;;\x07", currentTool: "read\n\x1b[31mANSI\x1b[0m", startedAt: 0, updatedAt: 1_001, currentActivityState: "needs_attention" }],
				[1, { index: 1, agent: "sibling", startedAt: 0, updatedAt: 1_001 }],
			])
		});
		h.fleet.setContext(h.ctx); h.update();
		for (const width of [1, 2, 40, 80, 120]) {
			const frame = h.paint(width); assert.deepEqual(frame.upper, []);
			assert.ok(frame.lower.every(line => visibleWidth(line) === width));
			const text = plain(frame.lower.join("\n"));
			// oxlint-disable-next-line no-control-regex -- assert producer terminal controls do not survive slot sanitation.
			assert.doesNotMatch(text, /unsafe\.test|\x1b\]|\x07|\x1b\[31m|NaN|0s|00:00|↓0|tools0/);
			if (width <= 2) assert.ok(text.includes("!"), "one-cell attention stays visible immediately");
			if (width === 120) { const sibling = frame.lower.find(line => line.includes("sibling"))!; assert.doesNotMatch(sibling, /write|read|attention|review|reply|⚠/); assert.match(text, /⚠/); assert.match(text, /read ANSI/); }
		}
	} finally { h.close(); }
});

it("conservative physical budget handles multiline/cell wrapping and zero space; current async-only arrival and malformed records remain disclosed", () => {
	assert.equal(fleetPhysicalRows(10, 40, ""), 3);
	assert.equal(fleetPhysicalRows(10, 4, "界界"), 2);
	assert.equal(fleetPhysicalRows(10, 40, "a\nb\nc\nd\ne"), 0);
	const h = paired({ fleetViewMaxRows: null });
	try {
		const arrival = h.job("arriving", 3_000);
		h.state.currentSessionId = "own-session";
		const foreign = { ...h.job("foreign", 4_000), sessionId: "other-session" };
		renderWidget(h.ctx, [...h.state.asyncJobs.values(), arrival, foreign]);
		assert.doesNotMatch(h.paint(120).lower.join("\n"), /foreign/, "known foreign-session observation is not current-session inventory");
		assert.match(h.paint(120).lower.join("\n"), /arriving-wor/, "mount inventory is not an older matching-looking workflow");
		// SAFETY: deliberately corrupt producer input exercises the unknown/unrepresented disclosure.
		arrival.hostSteps = [{ kind: "host-step", version: 999 } as never];
		h.state.asyncJobs.set(arrival.asyncId, arrival); h.update();
		assert.match(h.paint(120).lower.join("\n"), /unrepresented|known records/);
		h.setEditor("a\nb\nc\nd\ne"); h.tui.terminal.rows = 10;
		assert.deepEqual(h.paint(40), { upper: [], lower: [] });
		h.setEditor(""); h.tui.terminal.rows = 80;
		// SAFETY: deliberately corrupt producer input must be caught, never treated as coverage.
		arrival.steps = "malformed" as never; h.update();
		assert.match(h.paint(120).lower.join("\n"), /unknown|status unavail/);
	} finally { h.close(); }
});

it("unmounted canonical Fleet retains BELOW-only real adaptive fallback, raw refs, current identities and stable ordinary refresh height", () => {
	const h = paired(); const now = Date.now;
	try {
		h.fleet.dispose();
		Date.now = () => 11_000;
		const component = h.mounted.get(WIDGET_KEY)!;
		const before = component.render(120);
		for (let i = 0; i < 6; i++) {
			const job = h.state.asyncJobs.get("latest")!; job.toolCount = i < 3 ? 9 : 100; job.activityState = i % 2 ? "needs_attention" : "idle";
			job.steps![0]!.currentTool = i % 2 ? "bash" : "read"; job.steps![0]!.tokens = { input: i, output: 1, total: i + 1 };
			Date.now = () => 11_000 + i * 1000;
			renderWidget(h.ctx, [...h.state.asyncJobs.values()]);
			const lines = component.render(120); assert.equal(lines.length, before.length);
			assert.ok(lines.every(line => visibleWidth(line) <= 120)); assert.match(lines.join("\n"), /latest|older/);
		}
		assert.equal(h.placements.get(WIDGET_KEY), "belowEditor");
		// SAFETY: intentionally malformed fallback input must expose the original record's raw path.
		h.state.asyncJobs.get("latest")!.steps = "malformed" as never;
		renderWidget(h.ctx, [...h.state.asyncJobs.values()]);
		assert.match(component.render(240).join("\n"), /incomplete.*raw.*status.json/);
		h.state.asyncJobs.get("latest")!.steps = [];
		renderWidget(h.ctx, [...h.state.asyncJobs.values()]);
		h.setExpanded(true); assert.match(component.render(240).join("\n"), /latest|older/);
	} finally { Date.now = now; h.close(); }
});

it("attached workflows recursively expose workers/materialized grandchildren once, including cycles, attention, exact overflow and navigation", async () => {
	const h = paired({ fleetViewMaxRows: 3 }, false);
	try {
		const outer = h.job("outer", 1_000), inner = h.job("inner", 2_000), grandchild = h.job("grandchild", 3_000);
		outer.steps = [{ workflowKey: "inner", agent: "workflow", status: "running" }];
		inner.parentWorkflowRunId = "outer";
		inner.steps = [{ workflowKey: "deep", agent: "deep-worker", status: "running", activityState: "needs_attention" }, { workflowKey: "grandchild", agent: "grand-worker", status: "running" }];
		grandchild.mode = "single"; grandchild.parentWorkflowRunId = "inner";
		grandchild.steps = [{ agent: "grand-worker", status: "running" }];
		grandchild.nestedChildren = [{ id: "leaf", agent: "nested-leaf", state: "running", activityState: "needs_attention" }];
		inner.nestedChildren = [{ id: "grandchild", agent: "grand-worker", state: "running", children: grandchild.nestedChildren }];
		for (const job of [outer, inner, grandchild]) h.state.asyncJobs.set(job.asyncId, job);
		h.update();
		const initial = h.paint(120);
		assert.deepEqual(initial.upper, []);
		assert.match(initial.lower[0]!, /Background work.*2 needs review/);
		assert.match(initial.lower.at(-1)!, /↓ 3 more/);
		h.fleet.handleKey("\x1b[B");
		const seen = new Set<string>();
		for (let i = 0; i < 5; i++) {
			h.fleet.handleKey("\x1b[B");
			const frame = h.paint(120); assert.deepEqual(frame.upper, []);
			for (const name of ["deep-worker", "grand-worker", "nested-leaf"]) if (frame.lower.some(line => line.includes(name))) seen.add(name);
		}
		assert.equal(seen.size, 3); assert.match(h.paint(120).lower.at(-1)!, /↑ 3 more/);
		h.fleet.handleKey("\r"); await new Promise(resolve => setImmediate(resolve));
		assert.equal(h.inspections.at(-1), "async:inner");
		outer.parentWorkflowRunId = "inner"; // Persistable parent-ID cycle, not a cyclic JS object.
		h.update(); assert.equal(h.fleet["rosterTree"]().length,5); assert.match(h.paint(120).lower[0]!, /Background work/);
	} finally { h.close(); }
});

it("completed workflow wrappers retain actual running/attention descendants beside another mounted job without inventing owner status", () => {
	const h = paired({ fleetViewMaxRows: null }, false);
	try {
		const finished = h.job("finished", 1_000), other = h.job("other", 2_000);
		finished.description = "finished owner"; finished.status = "complete";
		finished.steps = [{ agent: "historic-worker", status: "complete", children: [{ id: "active", agent: "active-desc", state: "running" }] }];
		finished.nestedChildren = [{ id: "historic", agent: "history-wrapper", state: "complete", children: [{ id: "attention", agent: "attn-leaf", state: "complete", activityState: "needs_attention" }] }];
		h.state.asyncJobs.set(finished.asyncId, finished); h.state.asyncJobs.set(other.asyncId, other); h.update();
		const frame = h.paint(120); assert.deepEqual(frame.upper, []);
		assert.match(frame.lower.join("\n"), /active-desc/); assert.match(frame.lower.join("\n"), /attn-leaf.*\?/);
		assert.match(frame.lower.find(line => line.includes("finished owner"))!, /complete/);
		assert.equal(h.fleet["rosterTree"]().length,5); assert.match(frame.lower[0]!, /Background work.*1 needs review/);
		assert.doesNotMatch(frame.lower.join("\n"), /historic-worker|history-wrapper/);
		for (const status of ["failed", "stopped"] as const) { finished.status = status; h.update(); assert.match(h.paint(120).lower.find(line => line.includes("finished owner"))!, new RegExp(status)); }
		finished.steps = []; finished.nestedChildren = []; finished.status = "complete";
		const materialized = h.job("materialized", 3_000); materialized.mode = "single"; materialized.parentWorkflowRunId = "finished";
		materialized.steps = [{ agent: "live-material", status: "running" }]; h.state.asyncJobs.set(materialized.asyncId, materialized); h.update();
		assert.match(h.paint(120).lower.join("\n"), /live-material/);
		assert.match(h.paint(120).lower.find(line => line.includes("finished owner"))!, /complete/);
		materialized.status = "complete"; materialized.steps[0]!.status = "complete"; h.update();
		assert.equal(h.fleet["rosterTree"]().length,2); assert.match(h.paint(120).lower[0]!, /Background work/); assert.doesNotMatch(h.paint(120).lower.join("\n"), /finished owner|live-material/);
	} finally { h.close(); }
});

it("global expanded Fleet uses the same complete identities for navigation, selected markers and windowing in every configured view", async () => {
	for (const mode of ["roster", "compact", "detailed"] as const) {
		const h = paired({ fleetViewDetailMode: mode, fleetViewMaxRows: 3 }, false);
		try {
			const job = h.job("expanded", 1_000);
			job.steps = Array.from({ length: 8 }, (_, i) => ({ workflowKey: "shared-task", runId: `expanded-${i}`, agent: `worker-${i}`, label: `Task ${i}`, status: "running" }));
			h.state.asyncJobs.set(job.asyncId, job); h.setExpanded(true); h.update(); h.fleet.handleKey("\x1b[B");
			const selected = new Set<string>();
			for (let i = 0; i < 20; i++) {
				h.fleet.handleKey("\x1b[B"); const frame = h.paint(120); assert.deepEqual(frame.upper, []);
				const line = frame.lower.find(line => plain(line).includes(">") && /worker-\d/.test(line));
				if (line) selected.add(line.match(/worker-\d/)![0]);
			}
			assert.equal(selected.size, 8, `${mode}: every actual selected worker is rendered/highlighted`);
			assert.match(h.paint(120).lower.at(-1)!, /↑/);
			h.tui.terminal.rows = 10; // Three estimated rows must still render the selected identity, not main.
			const small = h.paint(120); assert.deepEqual(small.upper, []);
			assert.match(small.lower.find(line => plain(line).includes(">"))!, /worker-7/); assert.match(small.lower[0]!, /↑/);
			h.fleet.handleKey("\r"); await new Promise(resolve => setImmediate(resolve)); assert.equal(h.inspections.at(-1), "async:expanded");
		} finally { h.close(); }
	}
});

it("below-only fallback reserves stable expanded and passive detail geometry through immediate attention and late factual arrival/clear", () => {
	for (const expanded of [true, false]) {
		const h = paired({}, false);
		try {
			const job = h.job("fallback", 1_000); job.mode = "single";
			job.steps = [{ agent: "fallback-worker", status: "running", currentTool: "read" }];
			h.state.asyncJobs.set(job.asyncId, job); h.update(); h.fleet.dispose(); h.setExpanded(expanded);
			const component = h.mounted.get(WIDGET_KEY)!; const first = component.render(120);
			const step = job.steps[0]!;
			for (const activity of ["needs_attention", "idle", "needs_attention", "idle"] as const) {
				step.activityState = activity; renderWidget(h.ctx, [job]); component.invalidate?.();
				const lines = component.render(120);
				if (activity === "needs_attention") assert.match(lines.join("\n"), /needs review/, "attention with no recorded cause uses the roster's reason word");
				assert.equal(lines.length, first.length, `${expanded}: attention/reply-like updates do not add/remove detail rows`);
			}
			step.description = "late task"; step.currentPath = "/tmp/late-path"; step.model = "provider/model";
			step.toolCount = 100; step.turnCount = 100; step.recentTools = [{ tool: "read", args: "late args", endMs: 1_100 }]; step.recentOutput = ["late output"];
			renderWidget(h.ctx, [job]); assert.equal(component.render(120).length, first.length);
			assert.match(component.render(120).join("\n"), /late task/);
			step.description = undefined; step.currentPath = undefined; step.currentTool = undefined; step.recentTools = undefined; step.recentOutput = undefined;
			renderWidget(h.ctx, [job]); assert.equal(component.render(120).length, first.length);
			assert.equal(h.placements.get(WIDGET_KEY), "belowEditor");
		} finally { h.close(); }
	}
});

it("all supported modes preserve terminal step descendants from production nested-event aliases before history filtering", async (t) => {
	for (const mode of ["single", "parallel", "chain", "workflow"] as const) for (const terminal of ["complete", "stopped"] as const) for (const attachment of ["both", "job-only", "step-only", "deep-step"] as const) {
		await t.test(`${mode}/${terminal}/${attachment}`, async () => {
			const h = paired({ fleetViewMaxRows: 2 }, false);
			try {
				const owner = h.job("settled", 1_000), other = h.job("other", 2_000); other.mode = "single";
				owner.mode = mode; owner.status = terminal;
				owner.steps = [{ index: 0, agent: "owner-worker", status: terminal }];
				const leaf: NestedRunSummary = { id: "leaf-id", parentRunId: owner.asyncId, parentStepIndex: 0, depth: 1, path: [], state: "running", agent: "live-worker", currentTool: "read" };
				owner.nestedChildren = [leaf];
				attachRootChildrenToSteps(owner.asyncId, owner.steps, owner.nestedChildren); // Actual production alias projection.
				if (attachment === "job-only") owner.steps[0]!.children = undefined;
				if (attachment === "step-only") owner.nestedChildren = undefined;
				if (attachment === "deep-step") {
					const relay: NestedRunSummary = { id: "relay", parentRunId: owner.asyncId, parentStepIndex: 0, depth: 1, path: [], state: terminal, mode, agent: "relay", steps: [{ agent: "relay-worker", status: terminal, children: [leaf] }] };
					owner.nestedChildren = [relay]; attachRootChildrenToSteps(owner.asyncId, owner.steps, owner.nestedChildren);
				}
				h.state.asyncJobs.set(owner.asyncId, owner); h.state.asyncJobs.set(other.asyncId, other); h.update();
				const known = 3 + (mode === "workflow" && terminal === "stopped" ? 1 : 0) + (attachment === "deep-step" && terminal === "stopped" ? 1 : 0)
					+ (attachment === "deep-step" && mode !== "single" ? 1 : 0); // Actual grouped relay context, not another worker.
				const initial = h.paint(120); assert.deepEqual(initial.upper, []);
				assert.equal(h.fleet["rosterTree"]().length,known); assert.match(initial.lower[0]!, /Background work/, "successful history filters after descendants; stopped context stays factual");
				assert.match(initial.lower.at(-1)!, new RegExp(`↓ ${known - 1} more`));
				h.fleet.handleKey("\x1b[B");
				const seen = new Set<string>();
				for (let i = 0; i < known; i++) {
					h.fleet.handleKey("\x1b[B"); const frame = h.paint(120); assert.deepEqual(frame.upper, []);
					if (frame.lower.some(line => line.includes("live-worker"))) seen.add("leaf");
					if (frame.lower.some(line => line.includes("owner-worker") || line.includes("async:settled"))) assert.match(frame.lower.join("\n"), new RegExp(terminal));
				}
				assert.equal(seen.size, 1); assert.match(h.paint(120).lower.at(-1)!, new RegExp(`↑ ${known - 1} more`));
				leaf.activityState = "needs_attention"; h.update(); assert.match(h.paint(120).lower.join("\n"), /⚠|attention|review|reply/);
				leaf.activityState = "idle"; h.update(); assert.doesNotMatch(h.paint(120).lower.join("\n"), /⚠|attention|review|reply/);
				h.fleet.handleKey("\r"); await new Promise(resolve => setImmediate(resolve));
				assert.match(h.inspections.at(-1)!, /^async:settled/, "original authoritative owner/raw inspection route");
				leaf.state = "complete"; h.update(); assert.equal(h.fleet["rosterTree"]().length,1); assert.match(h.paint(120).lower[0]!, /Background work/);
			} finally { h.close(); }
		});
	}
});

it("typed severity survives every Fleet mode/view/window with an owned current tool, stable slots and immediate clearing", async (t) => {
	for (const mode of ["roster", "compact", "detailed"] as const) for (const expanded of [false, true]) for (const rows of [80, 10]) for (const windowed of [false, true]) for (const source of ["single", "workflow", "foreground", "nested"] as const) {
		await t.test(`${mode}/${expanded ? "full" : "passive"}/${rows}/${windowed ? "windowed" : "all"}/${source}`, () => {
			const h = paired({ fleetViewDetailMode: mode, fleetViewMaxRows: windowed ? 2 : null }, false);
			try {
				const job = h.job("urgent", 1_000); job.mode = source === "workflow" ? "workflow" : "single";
				job.steps = [{ agent: "urgent-worker", status: "running", currentTool: "read", label: "Urgent task" }];
				const step = job.steps[0]!;
				const nested: NestedRunSummary = { id: "nested-urgent", parentRunId: job.asyncId, parentStepIndex: 0, depth: 1, path: [], state: "running", agent: "urgent-worker", currentTool: "read" };
				if (source === "nested") { step.agent = "parent-worker"; job.nestedChildren = [nested]; attachRootChildrenToSteps(job.asyncId, job.steps, job.nestedChildren); }
				if (source === "foreground") h.state.foregroundControls.set("urgent-control", { runId: "urgent-control", mode: "single", startedAt: 1_000, updatedAt: 1_001, currentAgent: "urgent-worker", currentTool: "read" });
				else h.state.asyncJobs.set(job.asyncId, job);
				const sibling = h.job("sibling", 2_000); sibling.mode = "single"; sibling.steps = [{ agent: "sibling-worker", status: "running", currentTool: "write" }];
				h.state.asyncJobs.set(sibling.asyncId, sibling); h.tui.terminal.rows = rows; h.setExpanded(expanded); h.update();
				const width = 120, before = h.paint(width);
				for (const activity of ["needs_attention", "idle", "needs_attention", "idle"] as const) {
					if (source === "foreground") h.state.foregroundControls.get("urgent-control")!.currentActivityState = activity;
					else if (source === "nested") nested.activityState = activity;
					else step.activityState = activity;
					h.update(); const frame = h.paint(width); assert.deepEqual(frame.upper, []);
					assert.equal(frame.lower.length, before.lower.length);
					assert.ok(frame.lower.every(line => visibleWidth(line) <= width));
					const text = plain(frame.lower.join("\n"));
					if (activity === "needs_attention") assert.match(text, /⚠|attention|review|reply/, "including when urgent work is outside the visible window");
					else assert.doesNotMatch(text, /⚠|attention|review|reply/, "not a static/stale marker");
					const siblingLine = frame.lower.find(line => line.includes("sibling-worker"));
					if (siblingLine) assert.doesNotMatch(siblingLine, /read|⚠|attention|review|reply/, "no sibling activity/severity bleed");
					if (mode !== "compact" || expanded) {
						const original = before.lower.find(line => line.includes("urgent-worker")), current = frame.lower.find(line => line.includes("urgent-worker"));
						if (original && current) assert.equal(visibleWidth(current.slice(0, current.indexOf("urgent-worker"))), visibleWidth(original.slice(0, original.indexOf("urgent-worker"))), "role anchor stays fixed");
						if (!windowed && rows === 80) {
							assert.ok(current); assert.match(current, /read/);
							if (activity === "needs_attention") assert.match(current, /⚠|attention|review|reply|\?/);
						}
					}
				}
				// Selecting the last actual identity exercises tiny overview and scroll-to-worker rendering.
				h.fleet.handleKey("\x1b[B"); for (let i = 0; i < 8; i++) h.fleet.handleKey("\x1b[B");
				if (source === "foreground") h.state.foregroundControls.get("urgent-control")!.currentActivityState = "needs_attention";
				else if (source === "nested") nested.activityState = "needs_attention"; else step.activityState = "needs_attention";
				h.update(); assert.match(plain(h.paint(width).lower.join("\n")), /⚠|attention|review|reply/);
			} finally { h.close(); }
		});
	}
});

it("recorded identity dedup visits every alias subtree and bounds cyclic references without sibling tool or controller-attention bleed", () => {
	for (const mode of ["single", "parallel", "chain", "workflow"] as const) {
		const h = paired({}, false);
		try {
			const job = h.job("alias-owner"); job.mode = mode;
			job.steps = [{ index: 0, agent: "first-worker", status: "running", currentTool: "write" }, { index: 1, agent: "second-worker", status: "running", currentTool: "bash" }];
			const leaf: NestedRunSummary = { id: "unique-leaf", parentRunId: "shared", depth: 2, path: [], state: "running", agent: "leaf-worker", currentTool: "read" };
			const a: NestedRunSummary = { id: "shared", parentRunId: job.asyncId, parentStepIndex: 0, depth: 1, path: [], state: "complete", agent: "shared-wrapper" };
			const b: NestedRunSummary = { ...a, children: [leaf] }; leaf.children = [a]; a.children = [b];
			job.steps[0]!.children = [a, b]; job.nestedChildren = [a, b]; h.state.asyncJobs.set(job.asyncId, job); h.update();
			const frame = h.paint(120); assert.deepEqual(frame.upper, []); assert.equal(frame.lower.filter(line => line.includes("leaf-worker")).length, 1);
			job.activityState = "needs_attention"; h.update(); const flagged = h.paint(120);
			assert.match(flagged.lower[0]!, /1 (needs )?review/);
			for (const agent of ["first-worker", "second-worker", "leaf-worker"]) assert.doesNotMatch(flagged.lower.find(line => line.includes(agent))!, /⚠|attention|review|reply/);
			job.activityState = "idle"; h.update(); assert.doesNotMatch(h.paint(120).lower.join("\n"), /⚠|attention|review|reply/);
		} finally { h.close(); }
	}
});

it("every text view discloses typed terminal run/controller attention without assigning it or its tool to sibling workers", () => {
	for (const mode of ["single", "parallel", "chain", "workflow"] as const) for (const view of ["roster", "compact", "detailed"] as const) for (const expanded of [false, true]) {
		const h = paired({ fleetViewDetailMode: view }, false);
		try {
			const job = h.job("terminal-request"); job.mode = mode; job.status = "complete"; job.activityState = "needs_attention"; job.currentTool = "ask";
			job.steps = [{ index: 0, agent: "first-worker", status: "complete", currentTool: "read" }, ...(mode === "single" ? [] : [{ index: 1, agent: "second-worker", status: "complete" as const, currentTool: "write" }])];
			const other = h.job("other"); other.mode = "single"; h.state.asyncJobs.set(job.asyncId, job); h.state.asyncJobs.set(other.asyncId, other); h.setExpanded(expanded); h.update();
			const frame = h.paint(120); assert.deepEqual(frame.upper, []); assert.match(frame.lower.join("\n"), /⚠|attention|review|reply/);
			assert.ok(collectFleetStatusEntries(h.state, true).some(entry => entry.runId === job.asyncId && entry.state === "complete"));
			if (view !== "compact" || expanded) assert.match(frame.lower.join("\n"), /complete|completed|complet…/);
			const sibling = frame.lower.find(line => line.includes("second-worker")); if (sibling) assert.doesNotMatch(sibling, /⚠|attention|review|reply|ask|read/);
		} finally { h.close(); }
	}
});

it("severity remains visible and cell-bounded at narrow widths in passive/full and tiny/windowed text views", () => {
	for (const view of ["roster", "compact", "detailed"] as const) for (const expanded of [false, true]) for (const rows of [80, 10]) for (const width of [1, 2, 40, 80, 120]) {
		const h = paired({ fleetViewDetailMode: view, fleetViewMaxRows: 2 }, false);
		try {
			const job = h.job("narrow"); job.mode = "single"; job.steps = [{ agent: "urgent\x1b[2J-worker", status: "running", currentTool: "read\x1b]8;;https://invalid\x1b\\\r\n" }];
			job.steps[0]!.activityState = "needs_attention"; h.state.asyncJobs.set(job.asyncId, job); h.tui.terminal.rows = rows; h.setExpanded(expanded); h.update();
			const frame = h.paint(width); assert.deepEqual(frame.upper, []); assert.match(frame.lower.join("\n"), /!|⚠|attention|review|reply/);
			assert.ok(frame.lower.every(line => visibleWidth(line) <= width));
			assert.equal(plain(frame.lower.join("\n")).includes("\x1b"), false); assert.equal(plain(frame.lower.join("\n")).includes("\r"), false);
			job.steps[0]!.activityState = "idle"; h.update(); assert.equal(h.paint(width).lower.length, frame.lower.length); assert.doesNotMatch(h.paint(width).lower.join("\n"), /!|⚠|attention|review|reply/);
		} finally { h.close(); }
	}
});

it("multi-worker foreground controller flags stay inventory-owned and retain the original standalone foreground inspector reference", async () => {
	for (const view of ["roster", "compact", "detailed"] as const) for (const expanded of [false, true]) {
		const h = paired({ fleetViewDetailMode: view }, false);
		try {
			h.state.foregroundControls.set("controller", { runId: "controller", mode: "parallel", startedAt: 1_000, updatedAt: 1_001, currentTool: "ask", currentActivityState: "needs_attention", activeChildren: new Map([
				[0, { index: 0, agent: "first-worker", startedAt: 1_000, updatedAt: 1_001, currentTool: "read" }],
				[1, { index: 1, agent: "second-worker", startedAt: 1_000, updatedAt: 1_001, currentTool: "write" }],
			]) });
			h.setExpanded(expanded); h.update(); const frame = h.paint(120); assert.deepEqual(frame.upper, []); assert.match(frame.lower[0]!, /1 (needs )?review/);
			for (const name of ["first-worker", "second-worker"]) {
				const line = frame.lower.find(row => row.includes(name)); if (line) assert.doesNotMatch(line, /⚠|attention|review|reply|ask/);
			}
			h.fleet.handleKey("\x1b[B"); h.fleet.handleKey("\x1b[B"); h.fleet.handleKey("\r"); await new Promise(resolve => setImmediate(resolve));
			assert.equal(h.inspections.at(-1), "foreground-active:controller:0");
		} finally { h.close(); }
	}
});

it("terminal-owner-only current nested assignment arrival/clear repaints immediately without another running primary", async (t) => {
	for (const mode of ["single", "parallel", "chain", "workflow"] as const) for (const view of ["roster", "detailed"] as const) {
		await t.test(`${mode}/${view}`, () => {
			const now = Date.now; Date.now = () => 11_000;
			const h = paired({ fleetViewDetailMode: view }, false);
			try {
				const job = h.job("terminal-only"); job.mode = mode; job.status = "complete"; job.steps = [{ index: 0, agent: "owner-worker", status: "complete" }];
				const leaf: NestedRunSummary = { id: "only-live", parentRunId: job.asyncId, parentStepIndex: 0, depth: 1, path: [], state: "running", agent: "live-worker", currentTool: "read", startedAt: 2_000 };
				job.nestedChildren = [leaf]; attachRootChildrenToSteps(job.asyncId, job.steps, job.nestedChildren); h.state.asyncJobs.set(job.asyncId, job); h.update();
				const initial = h.paint(120), anchor = initial.lower.find(line => line.includes("live-worker"))!;
				for (const assignment of ["Late observed task", undefined]) {
					const requests = h.requests; leaf.sessionName = assignment; h.fleet.refresh();
					assert.ok(h.requests > requests, "displayed facts must not depend on an unrelated primary job requesting a frame");
					const frame = h.paint(120); assert.deepEqual(frame.upper, []); assert.equal(frame.lower.length, initial.lower.length);
					const line = frame.lower.find(row => row.includes("live-worker"))!;
					if (assignment) assert.match(line, /Late observed task/); else assert.doesNotMatch(line, /Late observed task/);
					assert.equal(visibleWidth(line.slice(0, line.indexOf("live-worker"))), visibleWidth(anchor.slice(0, anchor.indexOf("live-worker"))));
				}
			} finally { h.close(); Date.now = now; }
		});
	}
});

it("terminal-owner-only running descendants drive the existing refresh tick from the shared graph, with observed clocks and disposed timers", async (t) => {
	for (const mode of ["single", "parallel", "chain", "workflow"] as const) for (const view of ["roster", "compact", "detailed"] as const) for (const expanded of [false, true]) for (const knownStart of [false, true]) {
		await t.test(`${mode}/${view}/${expanded}/${knownStart ? "observed-start" : "unknown-start"}`, (childTest) => {
			const intervalSpy = childTest.mock.method(globalThis, "setInterval"), clearSpy = childTest.mock.method(globalThis, "clearInterval");
			const now = Date.now; Date.now = () => 11_000;
			const h = paired({ fleetViewDetailMode: view }, false);
			try {
				const job = h.job("terminal-only"); job.mode = mode; job.status = "complete"; job.steps = [{ index: 0, agent: "owner-worker", status: "complete" }];
				const leaf: NestedRunSummary = { id: "only-live", parentRunId: job.asyncId, parentStepIndex: 0, depth: 1, path: [], state: "running", agent: "live-worker", currentTool: "read", startedAt: knownStart ? 2_000 : undefined };
				job.nestedChildren = [leaf]; attachRootChildrenToSteps(job.asyncId, job.steps, job.nestedChildren); h.state.asyncJobs.set(job.asyncId, job); h.setExpanded(expanded); h.update();
				const initial = h.paint(120), requests = h.requests; Date.now = () => 12_000; h.fleet.refresh();
				assert.ok(h.requests > requests, "no primary entry is running; the actual running descendant must still trigger the existing tick");
				const frame = h.paint(120); assert.deepEqual(frame.upper, []); assert.equal(frame.lower.length, initial.lower.length);
				const before = initial.lower.find(line => line.includes("live-worker")), after = frame.lower.find(line => line.includes("live-worker"));
				if (before && after) {
					assert.equal(visibleWidth(after.slice(0, after.indexOf("live-worker"))), visibleWidth(before.slice(0, before.indexOf("live-worker"))));
					if (knownStart) { assert.match(before, /9(?:\.0)?s|00:09/); assert.match(after, /10(?:\.0)?s|00:10/); }
					else { assert.doesNotMatch(before, /\d+s|\d\d:\d\d/); assert.doesNotMatch(after, /\d+s|\d\d:\d\d/); }
				}
				for (const line of frame.lower.filter(row => row.includes("owner-worker") || row.includes("terminal-only assignment"))) {
					assert.match(line, /complete/); assert.doesNotMatch(line, /\d+s|\d\d:\d\d/, "no invented terminal owner duration");
				}
				for (let i = 0; i < 3; i++) h.fleet.setContext(h.ctx);
				const fleetIntervals = intervalSpy.mock.calls.filter(call => call.arguments[1] === 1000); assert.equal(fleetIntervals.length, 1);
				leaf.state = "complete"; leaf.endedAt = 12_000; h.fleet.refresh(); assert.equal(h.mounted.has(FLEET_STATUS_WIDGET_KEY), false);
				const doneRequests = h.requests; Date.now = () => 13_000; h.fleet.refresh(); assert.equal(h.requests, doneRequests);
				h.close(); assert.ok(clearSpy.mock.calls.some(call => call.arguments[0] === fleetIntervals[0]!.result));
				leaf.state = "running"; h.fleet.refresh(); assert.equal(h.requests, doneRequests, "disposed Fleet does not repaint or restart a timer");
			} finally { h.close(); Date.now = now; }
		});
	}
});

it("actual completed grouped-controller attention remains an owning context across default/passive/full/tiny/windowed views, never a sibling observation", async (t) => {
	for (const mode of ["parallel", "chain", "workflow"] as const) for (const view of [undefined, "roster", "compact", "detailed"] as const) for (const expanded of [false, true]) for (const rows of [80, 10]) for (const maxRows of [2, null]) {
		await t.test(`${mode}/${view ?? "default"}/${expanded}/${rows}/${maxRows ?? "null"}`, async () => {
			const h = paired({ fleetViewDetailMode: view, fleetViewMaxRows: maxRows }, false);
			try {
				const controller: NestedRunSummary = { id: "nested-controller", parentRunId: "settled", parentStepIndex: 0, depth: 1, path: [], mode, state: "complete", activityState: "needs_attention", currentTool: "ask",
					model: "controller-model", startedAt: 1_000, endedAt: 2_000, toolCount: 99, steps: [
						{ agent: "first-worker", status: "complete", currentTool: "read" }, { agent: "second-worker", status: "complete", currentTool: "write" },
					] };
				const owner = h.job("settled", 1_000); owner.mode = "single"; owner.status = "complete"; owner.steps = [{ index: 0, agent: "owner-worker", status: "complete" }]; owner.nestedChildren = [controller];
				attachRootChildrenToSteps(owner.asyncId, owner.steps, owner.nestedChildren);
				const other = h.job("ordinary", 2_000); other.mode = "single"; other.steps = [{ agent: "ordinary-worker", status: "running", currentTool: "bash" }];
				h.state.asyncJobs.set(owner.asyncId, owner); h.state.asyncJobs.set(other.asyncId, other); h.setExpanded(expanded); h.tui.terminal.rows = rows; h.update();
				const known = expanded ? 5 : 3;
				const initial = h.paint(120); assert.deepEqual(initial.upper, []); assert.match(plain(initial.lower.join("\n")), /⚠|attention|review|reply|!/);
				for (const width of [1, 2, 40, 80, 120]) {
					const frame = h.paint(width); assert.deepEqual(frame.upper, []); assert.ok(frame.lower.every(line => visibleWidth(line) <= width));
					assert.match(plain(frame.lower[0]!), width <= 2 ? /!|⚠/ : /attention|review|reply|⚠|!/);
				}
				// Activate aggregate compact, then visit every actual current identity through the same final window.
				h.fleet.handleKey("\x1b[B"); let contextSeen = 0;
				for (let index = 0; index < known; index++) {
					h.fleet.handleKey("\x1b[B"); const frame = h.paint(120); assert.deepEqual(frame.upper, []);
					assert.match(plain(frame.lower[0]!), /1 (needs )?review/);
					if (rows === 10 || (!expanded && (!view || view === "roster"))) {assert.equal(h.fleet["rosterTree"]().length,known); assert.match(frame.lower[0]!, /Background work/);}
					for (const line of frame.lower.filter(line => /first-worker|second-worker/.test(line))) assert.doesNotMatch(line, /ask|⚠|attention|review|reply|controller-model/);
					const context = frame.lower.find(line => line.includes(`${mode} run`) && plain(line).includes(">"));
					if (context) {
						contextSeen++; assert.match(context, /complete/); assert.match(context, /⚠|!|\?/);
						assert.doesNotMatch(context, /controller-model|\d+s|\d\d:\d\d|↓\d|tools99/);
						if (rows === 80) assert.match(context, /ask/);
						h.fleet.handleKey("\r"); await new Promise(resolve => setImmediate(resolve)); assert.equal(h.inspections.at(-1), "async:settled:0");
					}
				}
				assert.equal(contextSeen, 1, "one actual controller context after production job/step alias dedup");
				if (maxRows === 2 && rows === 80) assert.match(h.paint(120).lower.at(-1)!, new RegExp(`↑ ${known - 1} more`));
				controller.activityState = "idle"; h.update(); assert.doesNotMatch(plain(h.paint(120).lower.join("\n")), /attention|review|reply|⚠|!/);
				controller.activityState = "needs_attention"; h.update(); assert.match(plain(h.paint(120).lower.join("\n")), /attention|review|reply|⚠|!/);
				assert.equal(controller.state, "complete"); assert.ok(controller.steps!.every(step => step.status === "complete" && step.activityState === undefined));
				// A live cohort must already carry context before its independent owner flag arrives.
				controller.steps![0]!.status = "running"; controller.activityState = "idle"; h.update(); h.fleet.handleKey("\x1b[A");
				const liveBefore = h.paint(120);
				for (const flag of ["needs_attention", "idle", "needs_attention", "idle"] as const) {
					controller.activityState = flag; h.update(); const frame = h.paint(120); assert.deepEqual(frame.upper, []); assert.equal(frame.lower.length, liveBefore.lower.length);
					if (flag === "needs_attention") assert.match(plain(frame.lower[0]!), /attention|review|reply|⚠|!/); else assert.doesNotMatch(plain(frame.lower.join("\n")), /attention|review|reply|⚠|!/);
					for (const line of frame.lower.filter(line => /first-worker|second-worker/.test(line))) assert.doesNotMatch(line, /ask|⚠|attention|review|reply/);
				}
			} finally { h.close(); }
		});
	}
});

it("grouped terminal context precedes owner flags for live grandchildren across reference aliases, recorded parent IDs and cycles", async (t) => {
	for (const mode of ["parallel", "chain", "workflow"] as const) for (const attachment of ["attached-cycle", "flat-parent-id", "zero-step-direct"] as const) {
		await t.test(`${mode}/${attachment}`, () => {
			const h = paired({}, false);
			try {
				const owner = h.job("settled", 1_000); owner.mode = "single"; owner.status = "complete"; owner.steps = [{ index: 0, agent: "owner-worker", status: "complete" }];
				const controller: NestedRunSummary = { id: "nested-controller", parentRunId: owner.asyncId, parentStepIndex: 0, depth: 1, path: [], mode, state: "complete", activityState: "idle", currentTool: "ask", steps: [{ agent: "first-worker", status: "complete", currentTool: "read" }, { agent: "second-worker", status: "complete", currentTool: "write" }] };
				const leaf: NestedRunSummary = { id: "grandchild", parentRunId: controller.id, depth: 2, path: [], state: "running", agent: "leaf-worker", currentTool: "bash" };
				if (attachment === "attached-cycle") { controller.steps![1]!.children = [leaf]; leaf.children = [controller]; owner.nestedChildren = [controller]; }
				else if (attachment === "zero-step-direct") { controller.steps = []; controller.children = [leaf]; owner.nestedChildren = [controller]; }
				else owner.nestedChildren = [controller, leaf];
				attachRootChildrenToSteps(owner.asyncId, owner.steps, owner.nestedChildren);
				const other = h.job("ordinary", 2_000); other.mode = "single"; h.state.asyncJobs.set(owner.asyncId, owner); h.state.asyncJobs.set(other.asyncId, other); h.update();
				const before = h.paint(120); assert.deepEqual(before.upper, []); assert.equal(h.fleet["rosterTree"]().length,4); assert.match(before.lower[0]!, /Background work/);
				const context = before.lower.find(line => line.includes(`${mode} run`))!; assert.ok(context); assert.match(context, /complete/); assert.doesNotMatch(context, /attention|review|reply|⚠/);
				for (const flag of ["needs_attention", "idle", "needs_attention", "idle"] as const) {
					controller.activityState = flag; h.update(); const frame = h.paint(120); assert.deepEqual(frame.upper, []); assert.equal(h.fleet["rosterTree"]().length,4); assert.match(frame.lower[0]!, /Background work/); assert.equal(frame.lower.length, before.lower.length);
					assert.equal(frame.lower.filter(line => line.includes(`${mode} run`)).length, 1); assert.equal(frame.lower.filter(line => line.includes("leaf-worker")).length, 1);
					if (flag === "needs_attention") assert.match(frame.lower[0]!, /1 (needs )?review/); else assert.doesNotMatch(frame.lower.join("\n"), /attention|review|reply|⚠|!/);
					assert.doesNotMatch(frame.lower.find(line => line.includes("leaf-worker"))!, /ask|read|write|attention|review|reply|⚠/);
				}
				leaf.state = "complete"; h.update(); assert.equal(h.fleet["rosterTree"]().length,1); assert.match(h.paint(120).lower[0]!, /Background work/);
			} finally { h.close(); }
		});
	}
});
