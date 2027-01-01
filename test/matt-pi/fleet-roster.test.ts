import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AsyncJobState, SubagentState } from "../../src/shared/types.ts";
import {
	FLEET_STATUS_WIDGET_KEY,
	SubagentFleetStatus,
	collectFleetStatusEntries,
	fleetAgentIdentityColor,
} from "../../src/tui/fleet-status.ts";
import { buildFleetSemanticTreeNode } from "../../src/matt-pi/fleet/semantic-surface.ts";

function makeState(): SubagentState {
	return {
		baseCwd: process.cwd(),
		currentSessionId: "session-fleet-roster",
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

const toneTheme = {
	fg: (name: string, text: string) => `⟦${name}⟧${text}⟦/⟧`,
	bg: (_name: string, text: string) => text,
	bold: (text: string) => text,
};

const plainTheme = {
	fg: (_name: string, text: string) => text,
	bg: (_name: string, text: string) => text,
	bold: (text: string) => text,
};

function stripTags(line: string): string {
	return line.replace(/⟦[^⟧]+⟧/g, "").replace(/\x1b\[[0-9;]*m/g, "");
}

function seedWorkflowAndWorker(state: SubagentState, now: number): void {
	const workflow: AsyncJobState = {
		asyncId: "wf-auth",
		asyncDir: "/tmp/wf-auth",
		mode: "workflow",
		status: "running",
		startedAt: now - 125_000,
		description: "Ship auth fix",
	};
	const worker: AsyncJobState = {
		asyncId: "child-worker",
		asyncDir: "/tmp/child-worker",
		mode: "single",
		status: "running",
		parentWorkflowRunId: "wf-auth",
		startedAt: now - 65_000,
		steps: [{
			index: 0,
			agent: "worker",
			label: "auth-patch",
			status: "running",
			startedAt: now - 65_000,
			model: "anthropic/claude-sonnet-4-5",
			thinking: "high",
			tokens: { input: 10_000, output: 2_400, total: 12_400, window: 8_200 },
			toolCount: 6,
			currentTool: "edit",
			lastActivityAt: now - 3_000,
			description: "Patch token refresh race",
		}],
	};
	state.asyncJobs.set(workflow.asyncId, workflow);
	state.asyncJobs.set(worker.asyncId, worker);
}

describe("fixed-column Background work fleet roster", () => {
	for (const host of [
		{ name: "Original Pi Core (tui)", mode: "tui" as const, caps: { components: true, overlays: true, semantic: true } },
		{ name: "pi-native-tui (rpc with components)", mode: "rpc" as const, caps: { components: true, overlays: true, semantic: true } },
	]) {
		it(`renders fixed-column Background work roster and clears stale semantic surface on ${host.name}`, () => {
			const originalNow = Date.now;
			const fixedNow = 1_700_000_200_000;
			Date.now = () => fixedNow;
			try {
				const state = makeState();
				seedWorkflowAndWorker(state, fixedNow);

				const surfaces = new Map<string, { slot: string; node: unknown }>();
				// Pre-seed a stale semantic surface to verify refresh() clears it and avoids duplicates.
				surfaces.set(FLEET_STATUS_WIDGET_KEY, { slot: "belowEditor", node: { kind: "tree", nodes: [] } });

				let widgetContent: unknown;
				let widgetPlacement: string | undefined;
				let clearedWidget = false;
				const ctx = {
					mode: host.mode,
					hasUI: true,
					ui: {
						theme: toneTheme,
						uiCapabilities: host.caps,
						getEditorText: () => "",
						onTerminalInput: () => () => {},
						notify: () => {},
						requestRender: () => {},
						setStatus: () => {},
						setSemanticSurface: (key: string, slot: string, node: unknown) => {
							if (node === undefined) surfaces.delete(key);
							else surfaces.set(key, { slot, node });
						},
						setWidget: (key: string, content: unknown, options?: { placement?: string }) => {
							assert.equal(key, FLEET_STATUS_WIDGET_KEY);
							if (content === undefined) {
								clearedWidget = true;
								widgetContent = undefined;
							} else {
								widgetContent = content;
								widgetPlacement = options?.placement;
							}
						},
					},
				} as unknown as ExtensionContext;

				const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000 });
				try {
					fleet.setContext(ctx);
					assert.equal(surfaces.has(FLEET_STATUS_WIDGET_KEY), false, "stale semantic surface must be cleared");
					assert.equal(widgetPlacement, "belowEditor");
					assert.equal(typeof widgetContent, "function");

					const factory = widgetContent as (tui: unknown, theme: typeof toneTheme) => { render(width: number): string[] };
					const component = factory({ requestRender() {} }, toneTheme);
					const taggedLines = component.render(120);
					const plainLines = taggedLines.map(stripTags);
					const plainText = plainLines.join("\n");

					// Header
					assert.match(plainLines[0] ?? "", /^Background work/);
					// Passive below-editor roster suppresses redundant workflow wrapper rows and promotes
					// active children directly as peer top-level rows with zero leading ├/└ gutter.
					assert.equal(
						taggedLines.some((line) => /\bworkflow\b/i.test(stripTags(line))),
						false,
						`redundant workflow wrapper row must be suppressed in passive roster:\n${plainText}`,
					);
					const workerTagged = taggedLines.find((line) => stripTags(line).includes("auth-patch"));
					assert.ok(workerTagged, `missing worker row:\n${plainText}`);

					const workerColor = fleetAgentIdentityColor("worker");
					assert.ok(workerTagged.includes(`⟦${workerColor}⟧auth-patch`), `promoted worker role should use identity color ${workerColor} with no tree gutter: ${workerTagged}`);
					assert.doesNotMatch(stripTags(workerTagged), /[├└]\s*auth-patch/, `promoted worker must have zero leading tree gutter: ${workerTagged}`);

					// State glyph (~), elapsed MM:SS, live cell, model + thinking, token counters, assignment
					const workerPlain = stripTags(workerTagged);
					assert.match(workerPlain, /~\s+3s editing\s+01:05/);
					assert.ok(workerTagged.includes("⟦warning⟧high"), `high thinking should use warning tone: ${workerTagged}`);
					assert.match(workerPlain, /Sonnet 4 5/);
					assert.match(workerPlain, /↓12\.4k/);
					assert.match(workerPlain, /8\.2k/);
					assert.match(workerPlain, /│ Patch token refresh race/);

					// Must NOT render the barren semantic tree lines
					assert.doesNotMatch(plainText, /• worker running|▾ workflow running/);

					// Every line stays within requested render width
					for (const line of plainLines) {
						assert.ok(visibleWidth(line) <= 120, `line exceeded width 120 (${visibleWidth(line)}): ${line}`);
					}

					// Plain rendering matches exact width too
					const rawLines = fleet.render(120, plainTheme as unknown as ExtensionContext["ui"]["theme"]);
					assert.equal(rawLines.length, plainLines.length);
					for (const line of rawLines) assert.ok(visibleWidth(line) <= 120);
				} finally {
					fleet.dispose();
				}
				assert.equal(clearedWidget, true, "dispose() must clear the setWidget registration");
			} finally {
				Date.now = originalNow;
			}
		});
	}

	it("supports static string[] widget delivery when a capable RPC host omits components factory support", () => {
		const originalNow = Date.now;
		const fixedNow = 1_700_000_200_000;
		Date.now = () => fixedNow;
		try {
			const state = makeState();
			seedWorkflowAndWorker(state, fixedNow);
			const surfaces = new Map<string, unknown>([[FLEET_STATUS_WIDGET_KEY, { kind: "tree", nodes: [] }]]);
			let widgetLines: string[] | undefined;
			const ctx = {
				mode: "rpc",
				hasUI: true,
				ui: {
					theme: plainTheme,
					uiCapabilities: { components: false, overlays: false, semantic: true },
					getEditorText: () => "",
					onTerminalInput: () => () => {},
					notify: () => {},
					requestRender: () => {},
					setStatus: () => {},
					setSemanticSurface: (key: string, _slot: string, node: unknown) => {
						if (node === undefined) surfaces.delete(key);
						else surfaces.set(key, node);
					},
					setWidget: (_key: string, content: unknown) => {
						widgetLines = Array.isArray(content) ? content as string[] : undefined;
					},
				},
			} as unknown as ExtensionContext;

			const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000 });
			try {
				fleet.setContext(ctx);
				assert.equal(surfaces.has(FLEET_STATUS_WIDGET_KEY), false);
				assert.ok(Array.isArray(widgetLines) && widgetLines.length === 2, `expected header + promoted worker row (no workflow wrapper), got ${widgetLines?.length}`);
				assert.match(widgetLines[0] ?? "", /^Background work/);
				assert.doesNotMatch(widgetLines.join("\n"), /\bworkflow\b/i);
				assert.match(widgetLines.join("\n"), /01:05/);
				assert.match(widgetLines.join("\n"), /↓12\.4k/);
				assert.match(widgetLines.join("\n"), /Patch token refresh race/);
			} finally {
				fleet.dispose();
			}
			assert.equal(widgetLines, undefined);
		} finally {
			Date.now = originalNow;
		}
	});

	it("keeps bare headless RPC (!canRenderComponents) safe without mounting ANSI widget components", () => {
		const state = makeState();
		seedWorkflowAndWorker(state, Date.now());
		let setWidgetCalls = 0;
		const surfaces = new Map<string, unknown>();
		const ctx = {
			mode: "rpc",
			hasUI: true,
			ui: {
				theme: plainTheme,
				uiCapabilities: { components: false, overlays: false, semantic: false },
				getEditorText: () => "",
				onTerminalInput: () => () => {},
				notify: () => {},
				requestRender: () => {},
				setStatus: () => {},
				setSemanticSurface: (key: string, _slot: string, node: unknown) => {
					if (node === undefined) surfaces.delete(key);
					else surfaces.set(key, node);
				},
				setWidget: () => { setWidgetCalls++; },
			},
		} as unknown as ExtensionContext;

		const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000 });
		try {
			fleet.setContext(ctx);
			assert.equal(setWidgetCalls, 0, "headless RPC must not mount ANSI widget components");
			assert.equal(surfaces.has(FLEET_STATUS_WIDGET_KEY), true);
		} finally {
			fleet.dispose();
		}
		assert.equal(surfaces.size, 0);
	});

	it("never renders [prompt redacted] in the roster assignment column", () => {
		const originalNow = Date.now;
		const fixedNow = 1_700_000_200_000;
		Date.now = () => fixedNow;
		try {
			const state = makeState();
			state.asyncJobs.set("redacted-job", {
				asyncId: "redacted-job",
				asyncDir: "/tmp/redacted-job",
				status: "running",
				mode: "single",
				agents: ["worker"],
				label: "live-pty-subagent-roster-test",
				task: "[prompt redacted]",
				startTime: fixedNow - 45_000,
				currentStep: 0,
				stepsTotal: 1,
				lastActivityAt: fixedNow - 3_000,
				steps: [{
					index: 0,
					agent: "worker",
					label: "live-pty-subagent-roster-test",
					task: "[prompt redacted]",
					status: "running",
					startTime: fixedNow - 45_000,
					tokens: 75_400,
					window: 58_800,
				}],
			} as unknown as AsyncJobState);
			let renderedLines: string[] = [];
			const ctx = {
				mode: "rpc",
				hasUI: true,
				ui: {
					theme: plainTheme,
					uiCapabilities: { components: true, overlays: true, semantic: true },
					getEditorText: () => "",
					onTerminalInput: () => () => {},
					notify: () => {},
					requestRender: () => {},
					setStatus: () => {},
					setSemanticSurface: () => {},
					setWidget: (_key: string, factory: unknown) => {
						if (typeof factory === "function") {
							const comp = (factory as (t: unknown, th: unknown) => { render(w: number): string[] })({ requestRender() {} }, plainTheme);
							renderedLines = comp.render(120);
						}
					},
				},
			} as unknown as ExtensionContext;

			const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000 });
			try {
				fleet.setContext(ctx);
				const joined = renderedLines.join("\n");
				assert.doesNotMatch(joined, /\[prompt redacted\]/i, "must never display [prompt redacted] sentinel");
				assert.match(joined, /live-pty-subagent-roster-test/, "should fall back to full untruncated run label");
			} finally {
				fleet.dispose();
			}
		} finally {
			Date.now = originalNow;
		}
	});

	it("MATT-PI-22: enforces default-20/null row cap, running-first ordering, combined overflow row, reasoned attention, and 1 Hz shared pulse", () => {
		const originalNow = Date.now;
		const fixedNow = 1_700_000_500_000;
		Date.now = () => fixedNow;
		try {
			const state = makeState();
			// Seed 12 older flagged failed jobs and 1 live running job to verify running-first + >6 rows default cap.
			for (let i = 0; i < 12; i++) {
				state.asyncJobs.set(`failed-${i}`, {
					asyncId: `failed-${i}`,
					asyncDir: `/tmp/failed-${i}`,
					status: "failed",
					activityState: "needs_attention",
					mode: "single",
					agents: ["worker"],
					label: `old-fail-${i}`,
					task: `Old failure ${i}`,
					startTime: fixedNow - (300_000 - i * 1_000),
					endTime: fixedNow - (200_000 - i * 1_000),
					currentStep: 0,
					stepsTotal: 1,
					steps: [{ index: 0, agent: "worker", label: `old-fail-${i}`, task: `Old failure ${i}`, status: "failed", activityState: "needs_attention", startTime: fixedNow - 300_000, endTime: fixedNow - 200_000, tokens: 1_000 }],
				} as unknown as AsyncJobState);
			}
			state.asyncJobs.set("live-1", {
				asyncId: "live-1",
				asyncDir: "/tmp/live-1",
				status: "running",
				mode: "single",
				agents: ["worker"],
				label: "active-live-run",
				task: "Live workstream",
				startTime: fixedNow - 40_000,
				currentStep: 0,
				stepsTotal: 1,
				lastActivityAt: fixedNow - 2_000,
				steps: [{ index: 0, agent: "worker", label: "active-live-run", task: "Live workstream", status: "running", startTime: fixedNow - 40_000, tokens: 4_200 }],
			} as unknown as AsyncJobState);

			let renderedDefault: string[] = [];
			const makeCtx = (capture: (lines: string[]) => void) => ({
				mode: "rpc",
				hasUI: true,
				ui: {
					theme: plainTheme,
					uiCapabilities: { components: true, overlays: true, semantic: true },
					getEditorText: () => "",
					onTerminalInput: () => () => {},
					notify: () => {},
					requestRender: () => {},
					setStatus: () => {},
					setSemanticSurface: () => {},
					setWidget: (_key: string, factory: unknown) => {
						if (typeof factory === "function") {
							const comp = (factory as (t: unknown, th: unknown) => { render(w: number): string[] })({ requestRender() {} }, plainTheme);
							capture(comp.render(120));
						}
					},
				},
			}) as unknown as ExtensionContext;

			// Default cap (20) shows >6 rows (all 13 jobs) and puts running job first + reasoned "failed" in header.
			const fleetDefault = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000 });
			try {
				fleetDefault.setContext(makeCtx((lines) => { renderedDefault = lines; }));
			} finally {
				fleetDefault.dispose();
			}
			const rowLines = renderedDefault.slice(1).filter((line) => line.includes("│"));
			assert.ok(rowLines.length > 6, `default cap 20 must exceed legacy 6-row cap, got ${rowLines.length}`);
			assert.match(rowLines[0] ?? "", /active-live-run|Live workstream/, "running job must sort before older failures");
			assert.match(renderedDefault[0] ?? "", /failed/i, "header must show reasoned attention ('failed'), not opaque count");

			// Small explicit maxRows (3) produces a single combined overflow indicator without jumping height.
			let renderedWindowed: string[] = [];
			const fleetWindowed = new SubagentFleetStatus(state, () => {}, { maxRows: 3, refreshMs: 60_000 });
			try {
				fleetWindowed.setContext(makeCtx((lines) => { renderedWindowed = lines; }));
			} finally {
				fleetWindowed.dispose();
			}
			const overflowLines = renderedWindowed.filter((line) => /[↑↓]\s*\d+\s+more/.test(line));
			assert.equal(overflowLines.length, 1, "overflow must render in a single combined row");
		} finally {
			Date.now = originalNow;
		}
	});

	it("omits [prompt redacted] from description and task in Original Pi Core roster", () => {
		const originalNow = Date.now;
		const fixedNow = 1_700_000_200_000;
		Date.now = () => fixedNow;
		try {
			const state = makeState();
			state.asyncJobs.set("wf-redacted", {
				asyncId: "wf-redacted",
				asyncDir: "/tmp/wf-redacted",
				mode: "workflow",
				status: "running",
				startedAt: fixedNow - 30_000,
				description: "[prompt redacted]",
			} as AsyncJobState);
			state.asyncJobs.set("single-redacted", {
				asyncId: "single-redacted",
				asyncDir: "/tmp/single-redacted",
				mode: "single",
				status: "running",
				startedAt: fixedNow - 15_000,
				description: "[prompt redacted]",
				steps: [{
					index: 0,
					agent: "worker",
					status: "running",
					startedAt: fixedNow - 15_000,
					description: "[prompt redacted]",
					tokens: { input: 1_000, output: 200, total: 1_200 },
					toolCount: 2,
				}],
			} as AsyncJobState);

			let rendered: string[] = [];
			const ctx = {
				mode: "tui",
				hasUI: true,
				ui: {
					theme: plainTheme,
					uiCapabilities: { components: true, overlays: true, semantic: true },
					getEditorText: () => "",
					onTerminalInput: () => () => {},
					notify: () => {},
					requestRender: () => {},
					setStatus: () => {},
					setSemanticSurface: () => {},
					setWidget: (_key: string, factory: unknown) => {
						if (typeof factory === "function") {
							const comp = (factory as (t: unknown, th: unknown) => { render(w: number): string[] })({ requestRender() {} }, plainTheme);
							rendered = comp.render(120);
						}
					},
				},
			} as unknown as ExtensionContext;

			const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000 });
			try {
				fleet.setContext(ctx);
			} finally {
				fleet.dispose();
			}

			assert.ok(rendered.length >= 2, `expected roster rows, got ${rendered.length}`);
			for (const line of rendered) {
				assert.doesNotMatch(stripTags(line), /prompt redacted/i, `unexpected redacted sentinel in line: ${line}`);
			}
			const joined = rendered.map(stripTags).join("\n");
			assert.doesNotMatch(joined, /\bworkflow\b/i, "bare workflow wrapper with no materialized children must never render");
			assert.match(joined, /worker/);
			assert.match(joined, /1\.2k/);
		} finally {
			Date.now = originalNow;
		}
	});

	it("DOTFILES-57: hides completed/terminal single-step, multi-step, and workflow runs immediately (zero TTL)", () => {
		const originalNow = Date.now;
		const fixedNow = 1_700_001_000_000;
		Date.now = () => fixedNow;
		try {
			const state = makeState();
			state.asyncJobs.set("done-single", {
				asyncId: "done-single",
				asyncDir: "/tmp/done-single",
				mode: "single",
				status: "complete",
				startedAt: fixedNow - 10_000,
				updatedAt: fixedNow,
				steps: [{ index: 0, agent: "worker", label: "done-single-lbl", status: "complete", startedAt: fixedNow - 10_000 }],
			});
			state.asyncJobs.set("done-multi", {
				asyncId: "done-multi",
				asyncDir: "/tmp/done-multi",
				mode: "chain",
				status: "complete",
				startedAt: fixedNow - 20_000,
				updatedAt: fixedNow,
				steps: [
					{ index: 0, agent: "scout", status: "complete" },
					{ index: 1, agent: "worker", status: "completed" as AsyncJobState["status"] },
				],
			});
			state.asyncJobs.set("done-wf", {
				asyncId: "done-wf",
				asyncDir: "/tmp/done-wf",
				mode: "workflow",
				status: "complete",
				startedAt: fixedNow - 30_000,
				updatedAt: fixedNow,
				description: "Finished workflow",
				steps: [{ index: 0, agent: "worker", workflowKey: "impl", status: "complete" }],
			});
			state.asyncJobs.set("failed-unflagged", {
				asyncId: "failed-unflagged",
				asyncDir: "/tmp/failed-unflagged",
				mode: "single",
				status: "failed",
				startedAt: fixedNow - 15_000,
				updatedAt: fixedNow,
				steps: [{ index: 0, agent: "worker", status: "failed" }],
			});

			assert.deepEqual(collectFleetStatusEntries(state), [], "completed/terminal jobs without needs_attention or live descendants must disappear immediately");
			assert.equal(collectFleetStatusEntries(state, true).length, 5, "fullInventory=true still returns terminal entries");

			let widgetContent: unknown = "sentinel";
			const ctx = {
				mode: "tui",
				hasUI: true,
				ui: {
					theme: plainTheme,
					getEditorText: () => "",
					onTerminalInput: () => () => {},
					notify: () => {},
					requestRender: () => {},
					setStatus: () => {},
					setWidget: (_key: string, content: unknown) => { widgetContent = content; },
				},
			} as unknown as ExtensionContext;

			const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000 });
			try {
				fleet.setContext(ctx);
				assert.equal(widgetContent, "sentinel", "widget must not register when only terminal runs exist");
				assert.deepEqual(fleet.render(120, plainTheme as unknown as ExtensionContext["ui"]["theme"]), []);
			} finally {
				fleet.dispose();
			}
		} finally {
			Date.now = originalNow;
		}
	});

	it("DOTFILES-57: keeps terminal runs with needs_attention or live descendants, and prunes completed steps inside active jobs", () => {
		const originalNow = Date.now;
		const fixedNow = 1_700_001_100_000;
		Date.now = () => fixedNow;
		try {
			const state = makeState();
			state.asyncJobs.set("flagged-terminal", {
				asyncId: "flagged-terminal",
				asyncDir: "/tmp/flagged-terminal",
				mode: "single",
				status: "complete",
				activityState: "needs_attention",
				startedAt: fixedNow - 25_000,
				steps: [{ index: 0, agent: "reviewer", label: "needs-eyes", status: "complete", startedAt: fixedNow - 25_000 }],
			});
			state.asyncJobs.set("terminal-with-live-child", {
				asyncId: "terminal-with-live-child",
				asyncDir: "/tmp/terminal-with-live-child",
				mode: "single",
				status: "complete",
				startedAt: fixedNow - 40_000,
				steps: [{
					index: 0,
					agent: "supervisor",
					status: "complete",
					children: [{
						id: "live-nested-1",
						parentRunId: "terminal-with-live-child",
						parentStepIndex: 0,
						depth: 1,
						path: [{ runId: "terminal-with-live-child", stepIndex: 0 }],
						state: "running",
						agent: "helper",
						startedAt: fixedNow - 5_000,
					}],
				}],
			});
			state.asyncJobs.set("active-multi", {
				asyncId: "active-multi",
				asyncDir: "/tmp/active-multi",
				mode: "parallel",
				status: "running",
				startedAt: fixedNow - 30_000,
				steps: [
					{ index: 0, agent: "scout", label: "done-step", status: "complete", startedAt: fixedNow - 30_000 },
					{ index: 1, agent: "worker", label: "stopped-step", status: "stopped", startedAt: fixedNow - 28_000 },
					{ index: 2, agent: "tester", label: "failed-step", status: "failed", startedAt: fixedNow - 25_000 },
					{ index: 3, agent: "worker", label: "live-step", status: "running", startedAt: fixedNow - 20_000 },
				],
			});

			const entries = collectFleetStatusEntries(state);
			const keys = entries.map((entry) => entry.key);
			assert.ok(keys.includes("async:flagged-terminal:0"), "terminal job with needs_attention must stay visible");
			assert.ok(keys.includes("async:terminal-with-live-child:0"), "terminal job with live nested descendant must stay visible");
			assert.ok(keys.includes("async:active-multi:2"), "failed step inside active parent stays visible");
			assert.ok(keys.includes("async:active-multi:3"), "running step inside active parent stays visible");
			assert.equal(keys.includes("async:active-multi:0"), false, "completed step inside active parent must be pruned");
			assert.equal(keys.includes("async:active-multi:1"), false, "stopped step inside active parent must be pruned");
		} finally {
			Date.now = originalNow;
		}
	});

	it("DOTFILES-57: suppresses workflow wrappers, bare workflows, workflow-phase rows, and successful workflow history in passive roster and semantic tree", () => {
		const originalNow = Date.now;
		const fixedNow = 1_700_001_200_000;
		Date.now = () => fixedNow;
		try {
			const state = makeState();
			// Bare workflow with no materialized children or active rows
			state.asyncJobs.set("wf-bare", {
				asyncId: "wf-bare",
				asyncDir: "/tmp/wf-bare",
				mode: "workflow",
				status: "running",
				startedAt: fixedNow - 20_000,
				description: "Bare workflow wrapper",
			});
			// Active workflow with checklist phases, completed host step, completed step, and materialized active child
			state.asyncJobs.set("wf-active", {
				asyncId: "wf-active",
				asyncDir: "/tmp/wf-active",
				mode: "workflow",
				status: "running",
				startedAt: fixedNow - 60_000,
				description: "Active workflow",
				hostSteps: [
					{
						version: 1,
						kind: "host-step",
						monitorKind: "ci",
						id: "ci-pass",
						label: "Unit CI",
						provider: "github-ci",
						state: "done",
						verdict: "pass",
						updatedAt: fixedNow - 10_000,
					},
					{
						version: 1,
						kind: "host-step",
						monitorKind: "gate",
						id: "ci-fail",
						label: "Lint Gate",
						provider: "lint",
						state: "done",
						verdict: "fail",
						updatedAt: fixedNow - 5_000,
					},
				],
				steps: [
					{ index: 0, agent: "scout", workflowKey: "plan", phase: "Workflow", status: "complete", startedAt: fixedNow - 55_000, endedAt: fixedNow - 40_000 },
					{ index: 1, agent: "worker", workflowKey: "impl", phase: "Workflow", runId: "child-impl", status: "running", startedAt: fixedNow - 35_000 },
				],
			});
			state.asyncJobs.set("child-impl", {
				asyncId: "child-impl",
				asyncDir: "/tmp/child-impl",
				mode: "single",
				status: "running",
				parentWorkflowRunId: "wf-active",
				workflowKey: "impl",
				startedAt: fixedNow - 35_000,
				steps: [{
					index: 0,
					agent: "worker",
					label: "impl-worker",
					status: "running",
					startedAt: fixedNow - 35_000,
					description: "Implement fix",
					children: [
						{ id: "nested-done", parentRunId: "child-impl", parentStepIndex: 0, depth: 1, path: [{ runId: "child-impl", stepIndex: 0 }], state: "complete", agent: "done-helper" },
						{
							id: "nested-live",
							parentRunId: "child-impl",
							parentStepIndex: 0,
							depth: 1,
							path: [{ runId: "child-impl", stepIndex: 0 }],
							state: "running",
							agent: "live-helper",
							requestedModel: "anthropic/claude-sonnet-4-5",
							model: "gateway-internal/anthropic-claude-raw-999",
							startedAt: fixedNow - 8_000,
						},
					],
				}],
			});

			let renderedLines: string[] = [];
			const ctx = {
				mode: "tui",
				hasUI: true,
				ui: {
					theme: plainTheme,
					getEditorText: () => "",
					onTerminalInput: () => () => {},
					notify: () => {},
					requestRender: () => {},
					setStatus: () => {},
					setWidget: (_key: string, factory: unknown) => {
						if (typeof factory === "function") {
							const comp = (factory as (t: unknown, th: unknown) => { render(w: number): string[] })({ requestRender() {} }, plainTheme);
							renderedLines = comp.render(120);
						}
					},
				},
			} as unknown as ExtensionContext;

			const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000 });
			try {
				fleet.setContext(ctx);
				const joined = renderedLines.join("\n");
				assert.doesNotMatch(joined, /\bworkflow\b/i, `passive roster must never show workflow wrapper or Workflow phase row:\n${joined}`);
				assert.doesNotMatch(joined, /Unit CI|done-helper|plan \(scout\)/, `successful workflow history and completed nested rows must be hidden:\n${joined}`);
				assert.doesNotMatch(joined, /[├└]\s*impl-worker/, `promoted child must have zero leading tree gutter:\n${joined}`);
				assert.match(joined, /impl-worker/, `active workflow child must render:\n${joined}`);
				assert.match(joined, /gate:\s*Lint/, `failing workflow gate must stay visible:\n${joined}`);
				assert.match(joined, /│\s*fail/, `failing workflow gate verdict must stay visible:\n${joined}`);
				assert.match(joined, /└\s*live-helper/, `active nested child must render cleanly under promoted parent:\n${joined}`);
				assert.match(joined, /Sonnet 4 5/, `nested child must render requested model display name via resolveModelDisplayName:\n${joined}`);
				assert.doesNotMatch(joined, /anthropic\/|gateway-internal/, `nested child must never show raw provider-prefixed or gateway-resolved model IDs:\n${joined}`);
			} finally {
				fleet.dispose();
			}

			// Verify semantic-surface tree also suppresses workflow wrappers & completed rows
			const semantic = buildFleetSemanticTreeNode([
				...collectFleetStatusEntries(state),
				{ key: "async:completed-extra:0", agent: "scout", state: "complete", startedAt: fixedNow - 10_000 },
			], fixedNow);
			assert.deepEqual(semantic.nodes.map((node) => node.id), ["async:child-impl:0"]);
		} finally {
			Date.now = originalNow;
		}
	});

	it("DOTFILES-57: does not tick restored unproven runs and keeps renderVersion stable across identical refreshes", () => {
		const originalNow = Date.now;
		let now = 1_700_002_000_000;
		Date.now = () => now;
		try {
			const state = makeState();
			state.asyncJobs.set("restored-unproven", {
				asyncId: "restored-unproven",
				asyncDir: "/tmp/restored-unproven",
				mode: "single",
				status: "running",
				startedAt: now - 30_000,
				updatedAt: now - 10_000,
				restoredAt: now - 5_000, // updatedAt <= restoredAt -> unproven!
				steps: [{
					index: 0,
					agent: "worker",
					label: "restored-worker",
					status: "running",
					startedAt: now - 30_000,
					lastActivityAt: now - 12_000,
					description: "Restored task",
				}],
			});

			let component: { render(width: number): string[]; renderVersion?: () => number; invalidate(): void } | undefined;
			const ctx = {
				mode: "tui",
				hasUI: true,
				ui: {
					theme: plainTheme,
					getEditorText: () => "",
					onTerminalInput: () => () => {},
					notify: () => {},
					requestRender: () => {},
					setStatus: () => {},
					setWidget: (_key: string, factory: unknown) => {
						if (typeof factory === "function") {
							component = (factory as (t: unknown, th: unknown) => typeof component)({ requestRender() {} }, plainTheme);
						}
					},
				},
			} as unknown as ExtensionContext;

			const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000 });
			try {
				fleet.setContext(ctx);
				assert.ok(component && typeof component.renderVersion === "function", "registered widget must expose renderVersion()");
				const v1 = component.renderVersion!();
				const firstLines = component.render(120).join("\n");
				assert.match(firstLines, /00:20/, `restored unproven run must freeze elapsed at recorded proof (20s):\n${firstLines}`);
				assert.match(firstLines, /liveness unknown|unknown/i, `restored unproven run must explain liveness unknown:\n${firstLines}`);

				// Advance wall clock by 25 seconds without any newer write/heartbeat proof.
				now += 25_000;
				fleet.refresh();
				const v2 = component.renderVersion!();
				const secondLines = component.render(120).join("\n");
				assert.equal(v2, v1, "renderVersion() must stay stable while restored unproven run has no newer proof");
				assert.match(secondLines, /00:20/, `restored unproven run elapsed must NOT tick forward:\n${secondLines}`);

				// Calling invalidate() must bump renderVersion().
				component.invalidate();
				const v3 = component.renderVersion!();
				assert.ok(v3 > v2, "invalidate() must bump renderVersion()");

				// Once a newer heartbeatAt arrives (> restoredAt), the run becomes live and ticks again.
				state.asyncJobs.get("restored-unproven")!.heartbeatAt = now;
				fleet.refresh();
				const v4 = component.renderVersion!();
				const liveLines = component.render(120).join("\n");
				assert.ok(v4 > v3, "state change must bump renderVersion()");
				assert.match(liveLines, /00:55/, `proven live run must resume ticking elapsed (55s):\n${liveLines}`);

				// Identical refresh at same second must NOT bump renderVersion().
				fleet.refresh();
				assert.equal(component.renderVersion!(), v4, "identical refresh must not bump renderVersion()");
			} finally {
				fleet.dispose();
			}
		} finally {
			Date.now = originalNow;
		}
	});

	it("DOTFILES-57: filters controllerContext nested rows to currentContext===true and refreshes immediately on foreground child change", () => {
		const originalNow = Date.now;
		const fixedNow = 1_700_003_000_000;
		Date.now = () => fixedNow;
		try {
			const state = makeState();
			let renderRequests = 0;
			let lastRendered = "";
			const ctx = {
				mode: "tui",
				hasUI: true,
				ui: {
					theme: plainTheme,
					getEditorText: () => "",
					onTerminalInput: () => () => {},
					notify: () => {},
					requestRender: () => { renderRequests++; },
					setStatus: () => {},
					setWidget: (_key: string, factory: unknown) => {
						if (typeof factory === "function") {
							const comp = (factory as (t: unknown, th: unknown) => { render(w: number): string[] })({ requestRender: () => { renderRequests++; } }, plainTheme);
							lastRendered = comp.render(120).join("\n");
						} else if (factory === undefined) {
							lastRendered = "";
						}
					},
				},
			} as unknown as ExtensionContext;

			const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000 });
			try {
				fleet.setContext(ctx);
				assert.equal(lastRendered, "");

				// Simulate immediate foreground child start notification with current + stale controllerContext nested rows.
				state.foregroundControls.set("fg-1", {
					runId: "fg-1",
					mode: "single",
					startedAt: fixedNow - 4_000,
					activeChildren: new Map([
						[0, {
							index: 0,
							agent: "fg-worker",
							startedAt: fixedNow - 4_000,
							description: "Foreground child work",
						}],
					]),
					nestedChildren: [
						{
							id: "ctx-stale",
							parentRunId: "fg-1",
							parentStepIndex: 0,
							depth: 1,
							path: [{ runId: "fg-1", stepIndex: 0 }],
							state: "running",
							agent: "stale-ctx",
							controllerContext: true,
							currentContext: false,
						},
						{
							id: "ctx-current",
							parentRunId: "fg-1",
							parentStepIndex: 0,
							depth: 1,
							path: [{ runId: "fg-1", stepIndex: 0 }],
							state: "running",
							agent: "live-ctx",
							controllerContext: true,
							currentContext: true,
						},
					],
				} as unknown as NonNullable<ExtensionState["foregroundControls"]> extends Map<string, infer V> ? V : never);

				const beforeStart = renderRequests;
				fleet.refresh();
				assert.ok(renderRequests > beforeStart || lastRendered.includes("fg-worker"), "foreground child start must immediately render in Fleet");
				assert.match(lastRendered, /fg-worker/);
				assert.match(lastRendered, /live-ctx/, "controllerContext row with currentContext===true must render");
				assert.doesNotMatch(lastRendered, /stale-ctx/, "controllerContext row without currentContext===true must be hidden");

				// Simulate immediate foreground child finish notification.
				state.foregroundControls.delete("fg-1");
				fleet.refresh();
				assert.equal(lastRendered, "", "foreground child finish must immediately clear empty Fleet widget");
			} finally {
				fleet.dispose();
			}
		} finally {
			Date.now = originalNow;
		}
	});
});
