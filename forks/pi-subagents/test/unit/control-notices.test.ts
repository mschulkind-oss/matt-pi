import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { clearOpenToolAttentionForTests, getOpenToolAttention, handleSubagentControlNotice } from "../../src/extension/control-notices.ts";
import type { ControlEvent, SubagentState } from "../../src/shared/types.ts";

function makeState(): SubagentState {
	return {
		baseCwd: "/tmp/project",
		currentSessionId: null,
		asyncJobs: new Map(),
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

function needsAttentionEvent(overrides: Partial<ControlEvent> = {}): ControlEvent {
	return {
		type: "needs_attention",
		to: "needs_attention",
		ts: 1,
		runId: "run-1",
		agent: "worker",
		index: 0,
		message: "worker needs attention",
		reason: "idle",
		...overrides,
	};
}

function makeRecorder() {
	const sent: Array<{ message: unknown; options: unknown }> = [];
	return {
		sent,
		pi: {
			sendMessage(message: unknown, options: unknown) {
				sent.push({ message, options });
			},
		},
	};
}

describe("subagent control notice delivery", () => {
	it("delivers async needs-attention notices immediately", () => {
		const state = makeState();
		const recorder = makeRecorder();

		handleSubagentControlNotice({
			pi: recorder.pi,
			state,
			visibleControlNotices: new Set(),
			details: { source: "async", event: needsAttentionEvent() },
		});

		assert.equal(recorder.sent.length, 1);
		assert.deepEqual(recorder.sent[0]?.options, { triggerTurn: true });
	});

	it("delivers goal notices without starting a new turn", () => {
		const state = makeState();
		const recorder = makeRecorder();

		handleSubagentControlNotice({
			pi: recorder.pi,
			state,
			visibleControlNotices: new Set(),
			details: { source: "goal", event: needsAttentionEvent(), noticeText: "Goal is ready." },
		});

		assert.equal(recorder.sent.length, 1);
		assert.deepEqual(recorder.sent[0]?.options, { triggerTurn: false });
	});

	it("sends nothing for a deferred supervisor-request status event", () => {
		const recorder = makeRecorder();
		handleSubagentControlNotice({ pi: recorder.pi, state: makeState(), visibleControlNotices: new Set(), details: { source: "async", event: needsAttentionEvent({ reason: "supervisor_request" }), noticeDeferred: true } });
		assert.deepEqual(recorder.sent, []);
	});

	it("does not queue a foreground notice that Pi could flush after completion", () => {
		const state = makeState();
		state.foregroundControls.set("run-1", {
			runId: "run-1",
			mode: "parallel",
			startedAt: 0,
			updatedAt: 0,
			currentAgent: "worker",
			currentIndex: 0,
			currentActivityState: "needs_attention",
		});
		const queued: Array<{ message: unknown; options: unknown }> = [];
		const visible: Array<{ message: unknown; options: unknown }> = [];
		const pi = {
			sendMessage(message: unknown, options: unknown) {
				queued.push({ message, options });
			},
		};

		handleSubagentControlNotice({
			pi,
			state,
			visibleControlNotices: new Set(),
			details: { source: "foreground", event: needsAttentionEvent() },
		});
		state.foregroundControls.delete("run-1");
		visible.push(...queued);

		assert.deepEqual(visible, []);
	});

	it("wakes the parent with each 30-minute check-in, but not with other long-running signals", () => {
		const recorder = makeRecorder();
		const visibleControlNotices = new Set<string>();
		const checkIn = (elapsedMs: number) => needsAttentionEvent({ type: "active_long_running", to: "active_long_running", runId: "1a2b3c4d-run", reason: "check_in", elapsedMs, message: "worker has been running" });
		for (const event of [checkIn(1_800_000), checkIn(3_600_000), checkIn(3_600_000), needsAttentionEvent({ type: "active_long_running", to: "active_long_running", reason: "time_threshold" })]) {
			handleSubagentControlNotice({ pi: recorder.pi, state: makeState(), visibleControlNotices, details: { source: "async", event } });
		}
		assert.deepEqual(recorder.sent.map((entry) => [(entry.message as { content: string }).content, entry.options]), [
			['worker 1a2b3c4d has been running 30 min. Check it: subagent_status({id:"1a2b3c4d"}); steer or stop it if it\'s stuck.', { triggerTurn: true }],
			['worker 1a2b3c4d has been running 60 min. Check it: subagent_status({id:"1a2b3c4d"}); steer or stop it if it\'s stuck.', { triggerTurn: true }],
		]);
	});
});

describe("open-tool attention cards", () => {
	function openToolEvent(overrides: Partial<ControlEvent> = {}): ControlEvent {
		return {
			type: "needs_attention",
			to: "needs_attention",
			ts: 1,
			runId: "run-1",
			agent: "worker",
			index: 0,
			message: "worker has had tool 'bash' open for 240s",
			reason: "tool_open_threshold",
			currentTool: "bash",
			toolCallId: "call-1",
			currentToolDurationMs: 240_000,
			...overrides,
		};
	}

	it("posts one card for a lane and tool call, then updates it in place on ticks", () => {
		const recorder = makeRecorder();
		const first = openToolEvent({
			toolActionSummary: "running tests/e2e/shard.test.mjs",
			toolCommand: "npm test -- tests/e2e/shard.test.mjs",
			toolOutputTail: ["line 1"],
			toolOutputGrowing: false,
			toolOutputStallMs: 240_000,
		});
		handleSubagentControlNotice({ pi: recorder.pi, state: makeState(), visibleControlNotices: new Set(), details: { source: "async", event: first } });
		assert.equal(recorder.sent.length, 1);

		const tick = openToolEvent({
			ts: 61_000,
			currentToolDurationMs: 300_000,
			toolActionSummary: "running tests/e2e/shard.test.mjs",
			toolCommand: "npm test -- tests/e2e/shard.test.mjs",
			toolOutputTail: ["line 1", "line 2"],
			toolOutputGrowing: true,
		});
		handleSubagentControlNotice({ pi: recorder.pi, state: makeState(), visibleControlNotices: new Set(), details: { source: "async", event: tick, attentionTick: true } });
		assert.equal(recorder.sent.length, 1, "a tick must update the card, not post a new one");

		const live = getOpenToolAttention("run-1:0:call-1");
		assert.ok(live, "expected a live card entry");
		assert.equal(live?.event.currentToolDurationMs, 300_000);
		assert.deepEqual(live?.event.toolOutputTail, ["line 1", "line 2"]);
		assert.equal(live?.event.toolOutputGrowing, true);
		clearOpenToolAttentionForTests();
	});

	it("posts two cards for two lanes with the same tool call id", () => {
		const recorder = makeRecorder();
		handleSubagentControlNotice({ pi: recorder.pi, state: makeState(), visibleControlNotices: new Set(), details: { source: "async", event: openToolEvent({ index: 0 }) } });
		handleSubagentControlNotice({ pi: recorder.pi, state: makeState(), visibleControlNotices: new Set(), details: { source: "async", event: openToolEvent({ index: 1 }) } });
		assert.equal(recorder.sent.length, 2);
		clearOpenToolAttentionForTests();
	});

	it("resolves the card when the tool call ends without posting a new one", () => {
		const recorder = makeRecorder();
		handleSubagentControlNotice({ pi: recorder.pi, state: makeState(), visibleControlNotices: new Set(), details: { source: "async", event: openToolEvent() } });
		assert.equal(recorder.sent.length, 1);
		const resolved = openToolEvent({ ts: 2, reason: "tool_open_resolved", currentToolDurationMs: 303_000 });
		handleSubagentControlNotice({ pi: recorder.pi, state: makeState(), visibleControlNotices: new Set(), details: { source: "async", event: resolved } });
		assert.equal(recorder.sent.length, 1, "resolution must not post a new card");
		const live = getOpenToolAttention("run-1:0:call-1");
		assert.equal(live?.resolved, true);
		assert.equal(live?.event.currentToolDurationMs, 303_000);
		clearOpenToolAttentionForTests();
	});

	it("adopts a tick seen before its first emission without posting a card", () => {
		const recorder = makeRecorder();
		const tick = openToolEvent({ ts: 61_000, currentToolDurationMs: 300_000 });
		handleSubagentControlNotice({ pi: recorder.pi, state: makeState(), visibleControlNotices: new Set(), details: { source: "async", event: tick, attentionTick: true } });
		assert.equal(recorder.sent.length, 0);
		assert.ok(getOpenToolAttention("run-1:0:call-1"));
		clearOpenToolAttentionForTests();
	});
});
