import assert from "node:assert/strict";
import { test } from "node:test";
import { agentLoop, type AgentEvent } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, fauxAssistantMessage, type Message, type Model } from "@earendil-works/pi-ai";
import { summarizeAsyncStatus } from "../../src/runs/background/async-status.ts";
import { projectAsyncStatusSnapshot } from "../../src/runs/shared/async-status-projection.ts";
import { runChildSession } from "../../src/runs/background/run-child-session.ts";
import { runSync } from "../../src/runs/foreground/execution.ts";
import { observeNativeProgress, parseNativeProgress, type NativeProgressClock } from "../../src/runs/shared/native-progress-clock.ts";
import type { ChildSession, ChildSessionFactory } from "../../src/runs/shared/child-session.ts";
import type { InProcessChildLaunch } from "../../src/runs/shared/child-launch.ts";
import { makeAgentConfigs } from "../support/helpers.ts";

const model: Model<"openai-responses"> = {
	id: "mock", name: "mock", api: "openai-responses", provider: "openai", baseUrl: "https://example.invalid",
	reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 2048,
};

/**
 * The core, not this extension, produces `request_start`; the two pipeline tests below assert that the
 * runner forwards it. Probe the installed core once, so an environment whose pi-agent-core predates
 * that event skips them with a reason instead of failing on a producer it does not have. The observer
 * the runner drives is covered directly by the last test in this file, with no core producer needed.
 */
async function coreEmitsRequestStart(): Promise<boolean> {
	try {
		const loop = agentLoop([{ role: "user", content: "probe", timestamp: 0 }], { messages: [], tools: [] }, {
			model, convertToLlm: (input) => input.filter((message): message is Message => ["system", "user", "assistant", "toolResult"].includes(message.role)),
		}, undefined, () => {
			const stream = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const message = fauxAssistantMessage("done");
				stream.push({ type: "start", partial: message });
				stream.push({ type: "done", reason: "stop", message });
			});
			return stream;
		});
		const types: string[] = [];
		for await (const event of loop) types.push(event.type);
		return types.includes("request_start");
	} catch { return false; }
}

const requestStartSkip: string | false = await coreEmitsRequestStart() ? false
	: "the installed pi-agent-core emits no request_start event, so there is none for the runner to forward";

for (const mode of ["foreground", "background"] as const) {
	test(`paired native request_start reaches ${mode} child progress without timestamp guessing`, { skip: requestStartSkip }, async () => {
		const originalNow = Date.now;
		const events: AgentEvent[] = [];
		const clocks: NativeProgressClock[] = [];
		let nativeProgress: NativeProgressClock | undefined;
		let listener: Parameters<ChildSession["subscribe"]>[0] = () => {};
		const messages: Message[] = [];
		const session: ChildSession = {
			subscribe(handler) { listener = handler; return () => {}; },
			async prompt() {
				const loop = agentLoop([{ role: "user", content: "hello", timestamp: 1000 }], { messages: [], tools: [] }, {
					model, convertToLlm: (input) => input.filter((message): message is Message => ["system", "user", "assistant", "toolResult"].includes(message.role)),
				}, undefined, () => {
					const stream = createAssistantMessageEventStream();
					queueMicrotask(() => {
						const message = fauxAssistantMessage("done");
						stream.push({ type: "start", partial: message });
						Date.now = () => 2000;
						stream.push({ type: "text_delta", contentIndex: 0, delta: "done", partial: message });
						stream.push({ type: "done", reason: "stop", message });
					});
					return stream;
				});
				for await (const event of loop) { events.push(event); listener(event); }
				messages.push(...await loop.result());
				listener({ type: "agent_settled" });
			},
			async steer() {}, async followUp() {}, async abort() {}, async dispose() {},
			messages, sessionId: "native-clock", modelId: "openai/mock",
		};
		const factory: ChildSessionFactory = { create: async () => session, async dispose() {} };
		try {
			Date.now = () => 1000;
			if (mode === "foreground") {
				await runSync(process.cwd(), makeAgentConfigs(["clock"]), "clock", "Task", {
					childSessionFactory: factory, waitToolEnabled: false,
					onUpdate: (update) => {
						const clock = update.details?.progress?.[0]?.nativeProgress;
						if (clock) clocks.push({ ...clock });
					},
				});
			} else {
				// The runner owns this same observer seam; request_start is forwarded unmodified.
				// SAFETY: this fixture drives runChildSession's observer seam only; the injected factory needs only launch.session, never toolPlan/config/capture.
				await runChildSession({ factory, launch: { session: {
					cwd: process.cwd(), storage: { kind: "memory" }, extensionPaths: [], ambientExtensions: false,
					hooks: [], noSkills: true, noContextFiles: true,
					runtime: { fanoutChild: false, fast: false, depth: 1, waitTool: { enabled: false } },
				} } as InProcessChildLaunch, prompt: "Task", appendChildEvent() {}, writeOutputLine() {},
					onChildEvent: (event) => {
						nativeProgress = observeNativeProgress(nativeProgress, event, Date.now());
						if (nativeProgress) clocks.push({ ...nativeProgress });
					},
				});
			}
			const request = events.find((event) => event.type === "request_start");
			assert.deepEqual(request, { type: "request_start", timestamp: 1000 });
			assert.ok(clocks.some((clock) => clock.currentRequestAt === 1000 && clock.phase === "waiting"));
			assert.ok(clocks.some((clock) => clock.currentRequestAt === 1000 && clock.phase === "streaming"));
			assert.equal(clocks.at(-1)?.currentRequestAt, undefined);
			assert.equal(clocks.at(-1)?.lastRequestAt, 1000);
			const streaming = clocks.find((clock) => clock.phase === "streaming");
			const summary = summarizeAsyncStatus("/tmp/native-clock", {
				runId: "native-clock", mode: "parallel", state: "running", startedAt: 0,
				steps: [{ agent: "native", status: "running", nativeProgress: streaming }, { agent: "old", status: "running" }],
			});
			assert.deepEqual(summary.steps[0]?.nativeProgress, streaming);
			assert.equal(summary.steps[1]?.nativeProgress, undefined);
			assert.equal(summary.nativeProgress, undefined, "no controller request projected onto siblings");
			const projection = projectAsyncStatusSnapshot([{
				asyncId: summary.id, asyncDir: summary.asyncDir, status: summary.state,
				mode: "parallel", steps: summary.steps,
			}]);
			assert.deepEqual(projection.runs[0]?.children?.[0]?.activity?.nativeProgress, streaming);
			assert.equal(projection.runs[0]?.children?.[1]?.activity?.nativeProgress, undefined);
		} finally { Date.now = originalNow; }
	});
}

test("native progress observer pairs a request, streams, settles, and round-trips without guessing", () => {
	const start = observeNativeProgress(undefined, { type: "request_start", timestamp: 1000 }, 1000);
	assert.deepEqual(start, { lastRequestAt: 1000, currentRequestAt: 1000, phase: "waiting", lastProgressAt: 1000 });

	// A request_start the observer cannot date is not progress: no timestamp is invented for it.
	assert.deepEqual(observeNativeProgress(start, { type: "request_start", timestamp: 2001 }, 2000), { lastProgressAt: 1000 });
	assert.deepEqual(observeNativeProgress(start, { type: "request_start" }, 2000), { lastProgressAt: 1000 });

	const streaming = observeNativeProgress(start, { type: "message_update", message: { role: "assistant" }, assistantMessageEvent: { type: "text_delta" } }, 2000);
	assert.deepEqual(streaming, { lastRequestAt: 1000, currentRequestAt: 1000, phase: "streaming", lastProgressAt: 2000 });
	// Events that are not request, assistant, tool, or settlement progress leave the clock alone.
	assert.deepEqual(observeNativeProgress(streaming, { type: "message_start" }, 3000), streaming);

	const quiet = observeNativeProgress(streaming, { type: "agent_settled" }, 3000);
	assert.deepEqual(quiet, { lastRequestAt: 1000, phase: "quiet", lastProgressAt: 2000 });
	assert.equal(parseNativeProgress(streaming)?.phase, "streaming", "the persisted IPC schema round-trips the live clock");

	const summary = summarizeAsyncStatus("/tmp/native-clock", {
		runId: "native-clock", mode: "parallel", state: "running", startedAt: 0,
		steps: [{ agent: "native", status: "running", nativeProgress: streaming }, { agent: "old", status: "running" }],
	});
	assert.deepEqual(summary.steps[0]?.nativeProgress, streaming);
	assert.equal(summary.steps[1]?.nativeProgress, undefined);
	assert.equal(summary.nativeProgress, undefined, "no controller request projected onto siblings");
	const projection = projectAsyncStatusSnapshot([{
		asyncId: summary.id, asyncDir: summary.asyncDir, status: summary.state,
		mode: "parallel", steps: summary.steps,
	}]);
	assert.deepEqual(projection.runs[0]?.children?.[0]?.activity?.nativeProgress, streaming);
	assert.equal(projection.runs[0]?.children?.[1]?.activity?.nativeProgress, undefined);
});
