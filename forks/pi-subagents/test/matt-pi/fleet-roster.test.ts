import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AsyncJobState, SubagentState } from "../../src/shared/types.ts";
import {
	FLEET_STATUS_WIDGET_KEY,
	SubagentFleetStatus,
	fleetAgentIdentityColor,
} from "../../src/tui/fleet-status.ts";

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
					// Workflow row: identity-colored role, running glyph, elapsed MM:SS, assignment
					const wfTagged = taggedLines.find((line) => stripTags(line).includes("workflow"));
					const workerTagged = taggedLines.find((line) => stripTags(line).includes("auth-patch"));
					assert.ok(wfTagged, `missing workflow row:\n${plainText}`);
					assert.ok(workerTagged, `missing worker row:\n${plainText}`);

					const wfColor = fleetAgentIdentityColor("workflow");
					const workerColor = fleetAgentIdentityColor("worker");
					assert.ok(wfTagged.includes(`⟦${wfColor}⟧workflow`), `workflow role should use identity color ${wfColor}: ${wfTagged}`);
					assert.ok(workerTagged.includes(`⟦${workerColor}⟧└ auth-patch`), `worker role should use identity color ${workerColor}: ${workerTagged}`);

					// State glyph (~), elapsed MM:SS, live cell, model + thinking, token counters, assignment
					const wfPlain = stripTags(wfTagged);
					const workerPlain = stripTags(workerTagged);
					assert.match(wfPlain, /~\s+.*02:05/);
					assert.match(wfPlain, /│ Ship auth fix/);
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
				assert.ok(Array.isArray(widgetLines) && widgetLines.length >= 3);
				assert.match(widgetLines[0] ?? "", /^Background work/);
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
});
