import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { handleSubagentControlNotice } from "../../src/extension/control-notices.ts";
import { fleetRosterLine, fleetRosterLiveCell } from "../../src/matt-pi/fleet/fleet-roster.ts";
import { resolveModelDisplayName } from "../../src/matt-pi/fleet/model-names.ts";
import { validateSessionModelSettings } from "../../src/matt-pi/model-settings/session-model-settings.ts";
import {
	createQuotaAutoResumeManager,
	findQuotaAutoResumeCandidates,
} from "../../src/matt-pi/quota/quota-auto-resume.ts";
import { quotaResetAtMs } from "../../src/matt-pi/quota/quota-failure.ts";
import {
	clearOpenToolAttention,
	getOpenToolAttention,
	resolveOpenToolAttention,
	upsertOpenToolAttention,
} from "../../src/matt-pi/transcript/open-tool-attention.ts";
import type { AsyncJobState, ControlEvent, SubagentState } from "../../src/shared/types.ts";
import {
	collectFleetStatusEntries,
	FLEET_STATUS_WIDGET_KEY,
	SubagentFleetStatus,
} from "../../src/tui/fleet-status.ts";

function makeTempDir(prefix: string): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeState(): SubagentState {
	return {
		baseCwd: process.cwd(),
		currentSessionId: "session-audit-remediation",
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

const plainTheme = {
	fg: (_name: string, text: string) => text,
	bg: (_name: string, text: string) => text,
	bold: (text: string) => text,
};

describe("static audit remediation (s10)", () => {
	it("1. quota-auto-resume advances readdir cursor across scans beyond maxScanEntries", async (t) => {
		const root = makeTempDir("quota-cursor-");
		t.after(() => fs.rmSync(root, { recursive: true, force: true }));

		for (const id of ["run-01", "run-02", "run-03", "run-04"]) {
			const dir = path.join(root, id);
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(path.join(dir, "status.json"), JSON.stringify({
				runId: id,
				state: "complete",
				startedAt: 1000,
			}));
		}
		const dueDir = path.join(root, "run-05");
		fs.mkdirSync(dueDir, { recursive: true });
		fs.writeFileSync(path.join(dueDir, "status.json"), JSON.stringify({
			runId: "run-05",
			state: "paused",
			startedAt: 1000,
			quotaPause: { resetAt: 2000, reason: "rate limit" },
		}));

		const first = await findQuotaAutoResumeCandidates(root, 3000, { maxEntries: 3 });
		assert.equal(first.candidates.length, 0);
		assert.equal(first.nextCursor, "run-03");

		const second = await findQuotaAutoResumeCandidates(root, 3000, { maxEntries: 3, cursor: first.nextCursor });
		assert.equal(second.candidates.length, 1);
		assert.equal(second.candidates[0]!.runId, "run-05");
		assert.equal(second.nextCursor, undefined);

		const launched: string[] = [];
		const manager = createQuotaAutoResumeManager({
			asyncDirRoot: root,
			sessionLeaseRoot: path.join(root, "leases"),
			now: () => 3000,
			heartbeatIntervalMs: 0,
			minScanIntervalMs: 0,
			maxScanEntries: 3,
			launch: async (params) => {
				launched.push(params.id ?? "");
				return {
					content: [{ type: "text", text: "ok" }],
					details: { mode: "single", results: [], asyncId: "revived-05" },
				};
			},
		});
		try {
			manager.bindSession({} as ExtensionContext);
			const firstCount = await manager.scanRuns("turn-boundary");
			assert.equal(firstCount, 0);
			const secondCount = await manager.scanRuns("turn-boundary");
			assert.equal(secondCount, 1);
			assert.deepEqual(launched, ["run-05"]);
		} finally {
			manager.stop();
		}
	});

	it("2. model-names does not permanently poison cache when agentDir is missing on first call", (t) => {
		const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		const base = makeTempDir("model-names-");
		const missingAgentDir = path.join(base, "agent-dir-not-created-yet");
		process.env.PI_CODING_AGENT_DIR = missingAgentDir;
		t.after(() => {
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			fs.rmSync(base, { recursive: true, force: true });
		});

		assert.equal(resolveModelDisplayName("provider-x/custom-model-id"), "Custom Model Id");

		fs.mkdirSync(missingAgentDir, { recursive: true });
		fs.writeFileSync(path.join(missingAgentDir, "models.json"), JSON.stringify({
			providers: {
				"provider-x": {
					models: [{ id: "custom-model-id", name: "Custom Display Name" }],
				},
			},
		}));

		assert.equal(resolveModelDisplayName("provider-x/custom-model-id"), "Custom Display Name");
	});

	it("3. fleet-status enables keyboard navigation in non-component RPC mode when this.tui is undefined", () => {
		const state = makeState();
		state.asyncJobs.set("run-1", {
			asyncId: "run-1",
			asyncDir: "/tmp/run-1",
			mode: "single",
			status: "running",
			startedAt: Date.now() - 5000,
			steps: [{ index: 0, agent: "worker", status: "running", startedAt: Date.now() - 5000 }],
		});
		let inputHandler: ((data: string) => { consume?: boolean; data?: string } | undefined) | undefined;
		const ctx = {
			mode: "rpc",
			hasUI: true,
			ui: {
				theme: plainTheme,
				uiCapabilities: { components: false, overlays: false, semantic: true },
				getEditorText: () => "",
				onTerminalInput: (handler: (data: string) => { consume?: boolean; data?: string } | undefined) => {
					inputHandler = handler;
					return () => {};
				},
				notify: () => {},
				requestRender: () => {},
				setStatus: () => {},
				setSemanticSurface: () => {},
				setWidget: () => {},
			},
		} as unknown as ExtensionContext;

		const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000 });
		try {
			fleet.setContext(ctx);
			assert.ok(inputHandler);
			assert.deepEqual(inputHandler!("\x1b[B"), { consume: true });
			assert.deepEqual(inputHandler!("\x1b"), { consume: true });
			assert.deepEqual(inputHandler!("\x1b[D"), { consume: true });
		} finally {
			fleet.dispose();
		}
	});

	it("4. fleetRosterLiveCell keeps a 1-column right gutter so 9-col names do not collide with elapsed", () => {
		for (const name of ["streaming", "searching"]) {
			const cell = fleetRosterLiveCell({ name, ageMs: 3_000 });
			assert.ok(cell.endsWith(" "), `expected trailing gutter on '${cell}'`);
			const line = fleetRosterLine(
				{ role: "worker", state: "running", elapsed: "06:20", live: { name, ageMs: 3_000 } },
				120,
			);
			assert.ok(line.includes(`${name} 06:20`), `expected space between ${name} and elapsed in '${line}'`);
		}
	});

	it("5. session-model-settings handles agentOverridesByProvider[provider] = null and defaultModel = null | false", () => {
		const baseRaw = {
			defaultProvider: "github-copilot",
			agentOverrides: {
				worker: { model: "github-copilot/gpt-6.2-sol", thinking: "high" },
			},
			agentOverridesByProvider: {
				"github-copilot": null,
			},
			modelScope: {
				enforce: true,
				strict: true,
				allow: ["github-copilot/gpt-6.2-sol"],
			},
		};

		const withNullDefault = validateSessionModelSettings({ ...baseRaw, defaultModel: null });
		assert.equal(withNullDefault.defaultModel, null);
		assert.equal(withNullDefault.roles.worker, "github-copilot/gpt-6.2-sol");

		const withFalseDefault = validateSessionModelSettings({ ...baseRaw, defaultModel: false });
		assert.equal(withFalseDefault.defaultModel, null);
	});

	it("6. quota-auto-resume bindSession startup scan is not throttled by minScanIntervalMs", async (t) => {
		const root = makeTempDir("quota-startup-");
		t.after(() => fs.rmSync(root, { recursive: true, force: true }));

		const dueDir = path.join(root, "run-startup");
		fs.mkdirSync(dueDir, { recursive: true });
		fs.writeFileSync(path.join(dueDir, "status.json"), JSON.stringify({
			runId: "run-startup",
			state: "paused",
			startedAt: 1000,
			quotaPause: { resetAt: 2000, reason: "rate limit" },
		}));

		const launched: string[] = [];
		const manager = createQuotaAutoResumeManager({
			asyncDirRoot: root,
			sessionLeaseRoot: path.join(root, "leases"),
			now: () => 3000,
			heartbeatIntervalMs: 0,
			minScanIntervalMs: 60_000,
			launch: async (params) => {
				launched.push(params.id ?? "");
				return {
					content: [{ type: "text", text: "ok" }],
					details: { mode: "single", results: [], asyncId: "revived-startup" },
				};
			},
		});
		try {
			manager.bindSession({} as ExtensionContext);
			// First scan sets lastScanAt = 3000.
			assert.equal(await manager.scanRuns("turn-boundary"), 1);
			// Second turn-boundary scan at same timestamp is throttled.
			assert.equal(await manager.scanRuns("turn-boundary"), 0);

			// Add another due run and re-bind session; startup scan must NOT be throttled.
			const dueDir2 = path.join(root, "run-startup-2");
			fs.mkdirSync(dueDir2, { recursive: true });
			fs.writeFileSync(path.join(dueDir2, "status.json"), JSON.stringify({
				runId: "run-startup-2",
				state: "paused",
				startedAt: 1000,
				quotaPause: { resetAt: 2000, reason: "rate limit" },
			}));
			manager.bindSession({} as ExtensionContext);
			await new Promise<void>((resolve) => setImmediate(resolve));
			await new Promise<void>((resolve) => setTimeout(resolve, 20));
			assert.deepEqual(launched, ["run-startup", "run-startup-2"]);
		} finally {
			manager.stop();
		}
	});

	it("7. open-tool-attention ignores out-of-order ticks after resolution and supports lifecycle clear", (t) => {
		t.after(() => clearOpenToolAttention());
		const key = "run-7:0:call-7";
		const openEvent = {
			type: "needs_attention",
			reason: "tool_open_threshold",
			runId: "run-7",
			index: 0,
			toolCallId: "call-7",
			currentTool: "bash",
			currentToolDurationMs: 180_000,
		};
		const resolvedEvent = { ...openEvent, reason: "tool_open_resolved" };

		const sent: unknown[] = [];
		const pi = { sendMessage: (msg: unknown) => sent.push(msg) } as unknown as Pick<ExtensionAPI, "sendMessage">;
		const state = makeState();
		const visible = new Set<string>();

		handleSubagentControlNotice({
			pi,
			state,
			visibleControlNotices: visible,
			details: { source: "async", event: openEvent as ControlEvent, noticeText: "open" },
		});
		assert.equal(sent.length, 1);

		resolveOpenToolAttention(key, resolvedEvent, "resolved");
		assert.equal(getOpenToolAttention(key)?.resolved, true);

		// Out-of-order tick must not resurrect resolved card or repost.
		const upserted = upsertOpenToolAttention(key, openEvent, "late tick");
		assert.equal(upserted.card.resolved, true);
		assert.equal(upserted.created, false);

		handleSubagentControlNotice({
			pi,
			state,
			visibleControlNotices: visible,
			details: { source: "async", event: openEvent as ControlEvent, noticeText: "late tick", attentionTick: true },
		});
		assert.equal(getOpenToolAttention(key)?.resolved, true);
		assert.equal(sent.length, 1);

		clearOpenToolAttention();
		assert.equal(getOpenToolAttention(key), undefined);
	});

	it("8. fleet-status preserves nativeProgress on terminal-job fallback entry and includes it in getRenderKey", () => {
		const state = makeState();
		const job: AsyncJobState & { nativeProgress?: { phase: string; updatedAt: number } } = {
			asyncId: "async-term-1",
			asyncDir: "/tmp/async-term-1",
			mode: "single",
			status: "complete",
			activityState: "needs_attention",
			startedAt: 1_000,
			nativeProgress: { phase: "done", updatedAt: 2_000 },
		};
		state.asyncJobs.set(job.asyncId, job);

		const entries = collectFleetStatusEntries(state);
		const entry = entries.find((e) => e.key === "async:async-term-1");
		assert.ok(entry);
		assert.deepEqual(entry.nativeProgress, { phase: "done", updatedAt: 2_000 });

		let renderCount = 0;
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
						renderCount++;
						(factory as (tui: unknown, theme: unknown) => unknown)({ requestRender: () => { renderCount++; } }, plainTheme);
					}
				},
			},
		} as unknown as ExtensionContext;

		const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000 });
		try {
			fleet.setContext(ctx);
			const before = renderCount;
			job.nativeProgress = { phase: "streaming", updatedAt: 3_000 };
			fleet.refresh();
			assert.ok(renderCount > before, "mutating nativeProgress should invalidate renderKey and trigger re-render");
		} finally {
			fleet.dispose();
		}
	});

	it("9. fleet-status openInspector rejection does not call notify on stale captured ctx", async () => {
		const state = makeState();
		state.asyncJobs.set("run-9", {
			asyncId: "run-9",
			asyncDir: "/tmp/run-9",
			mode: "single",
			status: "running",
			startedAt: Date.now() - 5000,
			steps: [{ index: 0, agent: "worker", status: "running", startedAt: Date.now() - 5000 }],
		});

		const notifications: string[] = [];
		let inputHandler: ((data: string) => { consume?: boolean; data?: string } | undefined) | undefined;
		let rejectInspector!: (err: Error) => void;
		const ctx = {
			mode: "rpc",
			hasUI: true,
			ui: {
				theme: plainTheme,
				uiCapabilities: { components: false, overlays: false, semantic: true },
				getEditorText: () => "",
				onTerminalInput: (handler: (data: string) => { consume?: boolean; data?: string } | undefined) => {
					inputHandler = handler;
					return () => {};
				},
				notify: (msg: string) => notifications.push(msg),
				requestRender: () => {},
				setStatus: () => {},
				setSemanticSurface: () => {},
				setWidget: (_key: string) => {},
			},
		} as unknown as ExtensionContext;

		const fleet = new SubagentFleetStatus(
			state,
			() => new Promise<void>((_resolve, reject) => { rejectInspector = reject; }),
			{ refreshMs: 60_000 },
		);
		try {
			fleet.setContext(ctx);
			assert.ok(inputHandler);
			assert.deepEqual(inputHandler!("\x1b[B"), { consume: true });
			assert.deepEqual(inputHandler!("\x1b[B"), { consume: true });
			assert.deepEqual(inputHandler!("\r"), { consume: true });
			await Promise.resolve();

			// Dispose before inspector rejects so captured ctx is no longer active.
			fleet.dispose();
			rejectInspector(new Error("boom"));
			await new Promise<void>((resolve) => setImmediate(resolve));
			assert.deepEqual(notifications, []);
		} finally {
			fleet.dispose();
		}
	});

	it("10. quotaResetAtMs checks subsequent reset matches when first reset has no timestamp", () => {
		const msg = "Quota reset policy triggered; your usage will reset at 2026-12-31T18:00:00Z";
		assert.equal(quotaResetAtMs(msg), Date.parse("2026-12-31T18:00:00Z"));
	});
});
