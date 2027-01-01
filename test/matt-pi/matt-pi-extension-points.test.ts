import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AsyncJobState, SubagentState } from "../../src/shared/types.ts";
import {
	FLEET_FALLBACK_WIDGET_KEY,
	FLEET_STATUS_BAR_KEY,
	FLEET_STATUS_WIDGET_KEY,
	SubagentFleetStatus,
} from "../../src/tui/fleet-status.ts";
import { defaultToolTimeoutMs, effectiveToolTimeoutMs, isToolTimeoutExempt } from "../../src/runs/shared/tool-timeout.ts";
import { isWriterAgent, writerWorktreeDefaultApplies } from "../../src/matt-pi/worktree/writer-agents.ts";
import { isQuotaFailureText, quotaWaitDecision } from "../../src/matt-pi/quota/quota-failure.ts";
import { formatFixedElapsed } from "../../src/matt-pi/progress-clocks/clock-format.ts";
import { classifySubagentActivity, classifyBgWaitActivity } from "../../src/matt-pi/transcript/activity.ts";

function makeState(): SubagentState {
	return {
		baseCwd: process.cwd(),
		currentSessionId: "session-matt-pi",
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

describe("matt-pi clean-room extension points", () => {
	it("1. Fleet semantic primary, belowEditor fallback (widgetEnabled:false), footer pill, and zero passive action chrome", () => {
		const state = makeState();
		const surfaces = new Map<string, { slot: string; node: { kind: string; nodes?: unknown[]; actions?: unknown[] } }>();
		const statuses = new Map<string, string | undefined>();
		const ctx = {
			hasUI: true,
			ui: {
				theme: { fg: (_n: string, t: string) => t, bg: (_n: string, t: string) => t, bold: (t: string) => t },
				getToolsExpanded: () => false,
				getEditorText: () => "",
				onTerminalInput: () => () => {},
				notify: () => {},
				requestRender: () => {},
				setWidget: () => {},
				setStatus: (key: string, text: string | undefined) => { statuses.set(key, text); },
				setSemanticSurface: (key: string, slot: string, node: { kind: string; nodes?: unknown[]; actions?: unknown[] } | undefined) => {
					if (node) surfaces.set(key, { slot, node });
					else surfaces.delete(key);
				},
			},
		} as unknown as ExtensionContext;

		const job: AsyncJobState = {
			asyncId: "job-1",
			asyncDir: "/tmp/job-1",
			mode: "single",
			status: "running",
			startedAt: Date.now() - 5_000,
			agents: ["worker"],
		};
		state.asyncJobs.set("job-1", job);

		const fallbackFleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000, widgetEnabled: false });
		try {
			fallbackFleet.setContext(ctx);
			fallbackFleet.refresh();
			assert.equal(surfaces.has(FLEET_STATUS_WIDGET_KEY), false);
			const fb = surfaces.get(FLEET_FALLBACK_WIDGET_KEY);
			assert.equal(fb?.slot, "belowEditor");
			assert.equal(fb?.node.kind, "tree");
			assert.equal("actions" in (fb?.node ?? {}), false);
			assert.equal(statuses.get(FLEET_STATUS_BAR_KEY), "subagents: 1 active");
		} finally {
			fallbackFleet.dispose();
		}
		assert.equal(surfaces.size, 0);
	});

	it("2. Native progress clock formatting stays fixed-width", () => {
		assert.equal(formatFixedElapsed(65_000), "01:05");
		assert.equal(formatFixedElapsed(3_665_000), "1h01m");
	});

	it("3. Quota failure classification and quotaMaxWaitMs decision", () => {
		assert.equal(isQuotaFailureText("429 quota exceeded, resets in 120s"), true);
		const now = 1_700_000_000_000;
		const pause = quotaWaitDecision(`{"resets_at": ${Math.floor((now + 60_000) / 1000)}}`, 600_000, now);
		assert.equal(pause.action, "pause");
		const decline = quotaWaitDecision(`{"resets_at": ${Math.floor((now + 3_600_000) / 1000)}}`, 600_000, now);
		assert.equal(decline.action, "decline");
	});

	it("4. Writer worktree isolation default applies only to writer agents", () => {
		assert.equal(isWriterAgent("worker"), true);
		assert.equal(isWriterAgent("scout"), false);
		assert.equal(writerWorktreeDefaultApplies(true, ["worker"]), true);
		assert.equal(writerWorktreeDefaultApplies(true, ["worker", "scout"]), false);
		assert.equal(writerWorktreeDefaultApplies(false, ["worker"]), false);
	});

	it("6. Transcript activity folding classifies routine subagent/bg_wait calls", () => {
		assert.ok(classifySubagentActivity({ args: { action: "status" }, result: { content: [], details: {} }, isError: false }));
		assert.ok(classifyBgWaitActivity({ args: {}, result: { content: [], details: {} }, isError: false }));
	});

	it("7. Runtime policies: bg_wait is exempt and no implicit default tool timeout applies", () => {
		assert.equal(isToolTimeoutExempt("bg_wait"), true);
		assert.equal(defaultToolTimeoutMs("read"), undefined);
		assert.equal(effectiveToolTimeoutMs("read", undefined), undefined);
		assert.equal(effectiveToolTimeoutMs("bash", 10_000), 10_000);
		assert.equal(effectiveToolTimeoutMs("bg_wait", 10_000), undefined);
	});
});
