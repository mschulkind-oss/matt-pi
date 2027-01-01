import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { createAsyncJobTracker } from "../../src/runs/background/async-job-tracker.ts";
import { FLEET_STATUS_BAR_KEY } from "../../src/matt-pi/fleet/semantic-surface.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SubagentState } from "../../src/shared/types.ts";

function makeState(ctx: ExtensionContext): SubagentState {
	return {
		baseCwd: process.cwd(),
		currentSessionId: "sess-1",
		completionOwnerId: "owner-1",
		asyncJobs: new Map(),
		cleanupTimers: new Map(),
		lastUiContext: ctx,
		poller: null,
		completionSeen: new Map(),
		watcher: null,
		watcherRestartTimer: null,
		resultFileCoalescer: {
			schedule: () => {},
			clear: () => {},
		},
	};
}

describe("MATT-PI-10: footer status pill when fleetView=false and asyncWidget=false", () => {
	it("publishes and clears setStatus('subagents', ...) while keeping the async widget cleared", () => {
		const asyncRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-footer-"));
		const statuses: Array<{ key: string; text: string | undefined }> = [];
		const widgetCalls: Array<{ key: string; content: unknown }> = [];
		const ctx = {
			hasUI: true,
			ui: {
				setStatus(key: string, text: string | undefined) {
					statuses.push({ key, text });
				},
				setWidget(key: string, content: unknown) {
					widgetCalls.push({ key, content });
				},
				requestRender() {},
			},
		} as unknown as ExtensionContext;
		const state = makeState(ctx);
		const pi = { events: { emit() {} } };

		try {
			const tracker = createAsyncJobTracker(pi as never, state, asyncRoot, {
				widgetEnabled: false,
				publishFooterStatus: true,
			});

			state.asyncJobs.set("run-1", {
				asyncId: "run-1",
				asyncDir: path.join(asyncRoot, "run-1"),
				status: "running",
				mode: "single",
				updatedAt: Date.now(),
			});
			tracker.refreshWidget(ctx);

			assert.deepEqual(statuses.at(-1), { key: FLEET_STATUS_BAR_KEY, text: "subagents: 1 active" });
			assert.ok(widgetCalls.every((c) => c.content === undefined), "asyncWidget=false must keep widget cleared");

			state.widgetsSuspended = true;
			tracker.refreshWidget(ctx);
			assert.deepEqual(statuses.at(-1), { key: FLEET_STATUS_BAR_KEY, text: undefined });

			state.widgetsSuspended = false;
			tracker.refreshWidget(ctx);
			assert.deepEqual(statuses.at(-1), { key: FLEET_STATUS_BAR_KEY, text: "subagents: 1 active" });

			tracker.dispose();
			assert.deepEqual(statuses.at(-1), { key: FLEET_STATUS_BAR_KEY, text: undefined });
		} finally {
			fs.rmSync(asyncRoot, { recursive: true, force: true });
		}
	});

	it("does not duplicate setStatus when publishFooterStatus is false (fleetView=true owns the pill)", () => {
		const asyncRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-footer-off-"));
		const statuses: Array<{ key: string; text: string | undefined }> = [];
		const ctx = {
			hasUI: true,
			ui: {
				setStatus(key: string, text: string | undefined) {
					statuses.push({ key, text });
				},
				setWidget() {},
				requestRender() {},
			},
		} as unknown as ExtensionContext;
		const state = makeState(ctx);
		const pi = { events: { emit() {} } };

		try {
			const tracker = createAsyncJobTracker(pi as never, state, asyncRoot, {
				widgetEnabled: false,
				publishFooterStatus: false,
			});
			state.asyncJobs.set("run-2", {
				asyncId: "run-2",
				asyncDir: path.join(asyncRoot, "run-2"),
				status: "running",
				mode: "single",
				updatedAt: Date.now(),
			});
			tracker.refreshWidget(ctx);
			assert.equal(statuses.length, 0);
			tracker.dispose();
		} finally {
			fs.rmSync(asyncRoot, { recursive: true, force: true });
		}
	});
});
