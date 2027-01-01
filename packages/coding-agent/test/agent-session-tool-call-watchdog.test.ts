/**
 * The tool-call watchdog: a tool call that stays open is named, never killed.
 *
 * A tool call is the one part of a turn the session does not bound itself. The removed turn-stall
 * watchdog aborted the provider stream on silence, which the owner rejected outright; this one
 * reports a call that is still open past `liveness.toolCallWarnMs` and does nothing else. The tool
 * keeps running, the turn keeps waiting, and the owner still has Escape.
 */

import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionEvent } from "../src/core/agent-session.ts";
import { createHarness, type Harness } from "./test-harness.ts";

/** Comfortably above the bound the tests set, and short enough to keep the suite quick. */
const BOUND_MS = 250;
/**
 * How long to wait for a notice the test expects.
 *
 * The claim is that the notice arrives past the bound, not that it arrives within a fixed slice of
 * wall time: a loaded machine runs the test files in parallel, and a tight wait would make a real
 * notice look missing.
 */
const NOTICE_TIMEOUT_MS = 20_000;

function toolCallStalls(
	events: readonly AgentSessionEvent[],
): Extract<AgentSessionEvent, { type: "tool_call_stall" }>[] {
	return events.filter((event): event is Extract<AgentSessionEvent, { type: "tool_call_stall" }> => {
		return event.type === "tool_call_stall";
	});
}

async function waitFor(predicate: () => boolean, timeoutMs = NOTICE_TIMEOUT_MS, what = "condition"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error(`${what} was not met within ${timeoutMs}ms`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

/** Records whether the tool was ever told to stop, so "reported, never aborted" is checkable. */
function createHangingTool(): { tool: AgentTool; release: () => void; finished: Promise<void> } {
	const { promise: gate, resolve } = Promise.withResolvers<void>();
	const { promise: finished, resolve: markFinished } = Promise.withResolvers<void>();
	const tool: AgentTool = {
		name: "hang",
		label: "Hang",
		description: "Never returns until the test releases it",
		parameters: Type.Object({}),
		execute: async () => {
			await gate;
			markFinished();
			return { content: [{ type: "text", text: "released" }], details: {} };
		},
	};
	return { tool, release: resolve, finished };
}

describe("AgentSession tool-call watchdog", () => {
	let harness: Harness | undefined;

	afterEach(() => {
		harness?.cleanup();
		harness = undefined;
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	async function startHangingCall(
		options: { toolCallWarnMs: number } | undefined,
	): Promise<{ harness: Harness; release: () => void; finished: Promise<void> }> {
		const hanging = createHangingTool();
		harness = await createHarness({
			responses: [{ toolCalls: [{ name: "hang", args: {} }] }, "done after the tool"],
			tools: [hanging.tool],
			baseToolsOverride: { hang: hanging.tool },
			settings: options ? { liveness: { toolCallWarnMs: options.toolCallWarnMs } } : {},
		});
		// The turn does not settle until the tool returns, so its promise is deliberately left alone.
		void harness.session.prompt("call the hanging tool").catch(() => {});
		return { harness, release: hanging.release, finished: hanging.finished };
	}

	it("reschedules an early timer instead of losing the notice", async () => {
		harness = await createHarness({ responses: ["unused"], settings: { liveness: { toolCallWarnMs: BOUND_MS } } });
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		let now = 0;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		const arm = Reflect.get(harness.session, "_armToolCallWatchdog") as (id: string, name: string) => void;
		arm.call(harness.session, "early", "hang");
		now = BOUND_MS - 1;
		await vi.advanceTimersByTimeAsync(BOUND_MS);
		expect(toolCallStalls(harness.events)).toHaveLength(0);
		now = BOUND_MS;
		await vi.advanceTimersByTimeAsync(1);
		expect(toolCallStalls(harness.events)).toHaveLength(1);
	});

	it("names a tool call that is still open past the bound", async () => {
		const { harness: fixture } = await startHangingCall({ toolCallWarnMs: BOUND_MS });

		await waitFor(() => toolCallStalls(fixture.events).length > 0, NOTICE_TIMEOUT_MS, "a tool_call_stall notice");

		const [stall] = toolCallStalls(fixture.events);
		expect(stall?.toolName).toBe("hang");
		expect(stall?.durationMs ?? 0).toBeGreaterThanOrEqual(BOUND_MS);
		expect(stall?.thresholdMs).toBe(BOUND_MS);
		// The notice names the tool and the bound, so the owner knows what is holding the turn.
		expect(stall?.notice).toContain("hang");
		expect(stall?.notice).toMatch(/has been running for \d+\.\ds/);
		expect(stall?.notice).toContain("Escape");

		// The record is in the session, not only in the UI that showed the notice.
		const record = fixture.sessionManager
			.getEntries()
			.find((entry) => entry.type === "custom" && entry.customType === "tool_call_stall");
		expect(record, "the stalled call left no session record").toBeDefined();
		expect(record?.type === "custom" ? record.data : undefined).toMatchObject({ toolName: "hang" });
	});

	it("names it once and leaves the call running", async () => {
		const { harness: fixture, release, finished } = await startHangingCall({ toolCallWarnMs: BOUND_MS });

		await waitFor(() => toolCallStalls(fixture.events).length > 0, NOTICE_TIMEOUT_MS, "a tool_call_stall notice");
		// Several bounds later: a repeating nag is exactly what the owner rejected.
		await new Promise((resolve) => setTimeout(resolve, BOUND_MS * 3));
		expect(toolCallStalls(fixture.events), "the watchdog repeated its notice").toHaveLength(1);

		// Reported, never aborted: the call is still open and the turn is still waiting on it.
		expect(fixture.session.isIdle).toBe(false);
		expect(fixture.events.some((event) => event.type === "agent_settled")).toBe(false);

		// Releasing it lets the turn finish normally, with no error attributed to the notice.
		release();
		await finished;
		await waitFor(() => fixture.session.isIdle, NOTICE_TIMEOUT_MS, "the released turn to settle");
		expect(fixture.events.some((event) => event.type === "agent_settled")).toBe(true);
		expect(
			fixture.session.messages.some((message) => message.role === "assistant" && message.stopReason === "error"),
			"the watchdog turned its notice into a failed turn",
		).toBe(false);
	});

	it("says nothing about a call that finishes inside the bound", async () => {
		const quickTool: AgentTool = {
			name: "quick",
			label: "Quick",
			description: "Returns at once",
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text", text: "quick" }], details: {} }),
		};
		// A bound the call cannot reach even on a loaded machine, so the only way it is reported is
		// a watchdog that fails to notice the call ending.
		harness = await createHarness({
			responses: [{ toolCalls: [{ name: "quick", args: {} }] }, "done"],
			tools: [quickTool],
			baseToolsOverride: { quick: quickTool },
			settings: { liveness: { toolCallWarnMs: 60_000 } },
		});

		await harness.session.prompt("call the quick tool");
		await new Promise((resolve) => setTimeout(resolve, 100));

		expect(toolCallStalls(harness.events), "a call that finished inside the bound was reported").toHaveLength(0);
		expect(
			harness.sessionManager
				.getEntries()
				.filter((entry) => entry.type === "custom" && entry.customType === "tool_call_stall"),
		).toHaveLength(0);
	});

	it("reports nothing when the bound is zero", async () => {
		const { harness: fixture, release } = await startHangingCall({ toolCallWarnMs: 0 });

		await new Promise((resolve) => setTimeout(resolve, BOUND_MS * 2));
		expect(toolCallStalls(fixture.events), "a disabled watchdog still reported").toHaveLength(0);
		release();
	});

	it("stops watching on dispose, so a replaced session names nothing", async () => {
		const { harness: fixture } = await startHangingCall({ toolCallWarnMs: BOUND_MS });

		fixture.session.dispose();
		await new Promise((resolve) => setTimeout(resolve, BOUND_MS * 3));

		expect(toolCallStalls(fixture.events), "a disposed session reported a stall").toHaveLength(0);
		expect(
			fixture.sessionManager
				.getEntries()
				.filter((entry) => entry.type === "custom" && entry.customType === "tool_call_stall"),
		).toHaveLength(0);
	});
});
