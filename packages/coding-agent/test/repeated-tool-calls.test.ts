/**
 * Repeated tool calls: a model that repeats one identical call is answered at `noticeAt`, then its
 * run is ended at `endAt`.
 *
 * The scenario is the one two gemini-4-hydrogen drain runs hit on 2026-11-18: the same
 * `read {path, offset, limit}` call, answered with the same valid result every time, made 613 and
 * 470 times in a row. A faux model that always answers with that call stands in for the model.
 */

import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionEvent } from "../src/core/agent-session.ts";
import type { AgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import { type RepeatedToolCallLimits, RepeatedToolCalls } from "../src/core/repeated-tool-calls.ts";
import { SETTINGS_DEFAULTS } from "../src/core/settings-defaults.ts";
import { runPrintMode } from "../src/modes/print-mode.ts";
import { createHarness, createHarnessWithExtensions, type Harness } from "./test-harness.ts";

const written: string[] = [];
vi.mock("../src/core/output-guard.ts", async (importOriginal) => {
	const original = await importOriginal<typeof import("../src/core/output-guard.ts")>();
	return {
		...original,
		writeRawStdout: (text: string) => {
			written.push(text);
		},
		flushRawStdout: async () => {},
		waitForRawStdoutBackpressure: async () => {},
	};
});

const READ_ARGS = { path: "tools/drain/drain/stop.go", offset: 305, limit: 80 };
const READ_TEXT = "305\tfunc stop() {\n306\t}\n\n[120 more lines in file. Use offset=385 to continue.]";

/** A `read` stand-in that counts its runs and answers with `answer(run)`. */
function readTool(answer: (run: number) => string = () => READ_TEXT): { tool: AgentTool; runs: () => number } {
	let runs = 0;
	const tool: AgentTool = {
		name: "read",
		label: "Read",
		description: "Read a file",
		parameters: Type.Object({
			path: Type.String(),
			offset: Type.Optional(Type.Number()),
			limit: Type.Optional(Type.Number()),
		}),
		execute: async () => {
			runs++;
			return { content: [{ type: "text", text: answer(runs) }], details: {} };
		},
	};
	return { tool, runs: () => runs };
}

const readCall = (args: { path: string; offset: number; limit: number } = READ_ARGS) => ({
	toolCalls: [{ name: "read", args }],
});

function toolResults(harness: Harness) {
	return harness.session.state.messages.filter((message) => message.role === "toolResult");
}

function resultText(message: unknown): string {
	const content = (message as { content: Array<{ type: string; text?: string }> }).content;
	return content.map((part) => part.text ?? "").join("");
}

describe("repeated tool calls", () => {
	let harness: Harness | undefined;

	afterEach(() => {
		harness?.cleanup();
		harness = undefined;
		written.length = 0;
		vi.restoreAllMocks();
	});

	it("defaults to a notice at 6 and an end at 9, and is on with action recover", () => {
		expect(SETTINGS_DEFAULTS.repeatedToolCalls).toEqual({
			enabled: true,
			action: "recover",
			noticeAt: 6,
			endAt: 9,
			window: 40,
			maxDistinct: 5,
			rotationEndExtra: 12,
			toollessTurns: 15,
		});
	});

	it("answers the repeated read with a notice at noticeAt and ends the run at endAt when action is end", async () => {
		const read = readTool();
		// The faux model answers every request with the same call, forever, as the looping runs did.
		harness = await createHarness({
			responses: [readCall()],
			tools: [read.tool],
			baseToolsOverride: { read: read.tool },
			settings: { repeatedToolCalls: { action: "end" } },
		});
		const { noticeAt, endAt } = harness.settingsManager.getRepeatedToolCallSettings();

		await harness.session.prompt("read stop.go");

		expect(read.runs()).toBe(noticeAt - 1);
		const results = toolResults(harness);
		expect(results).toHaveLength(endAt);
		for (const result of results.slice(0, noticeAt - 1)) expect(resultText(result)).toBe(READ_TEXT);
		const notices = results.slice(noticeAt - 1, endAt - 1);
		expect(notices).toHaveLength(endAt - noticeAt);
		for (const [index, notice] of notices.entries()) {
			const text = resultText(notice);
			expect(text).toContain(`made ${noticeAt + index} times in a row`);
			expect(text).toContain("identical (unchanged)");
			expect(text).toContain("will not produce anything new");
			expect(text).toContain("[120 more lines in file. Use offset=385 to continue.]");
		}
		expect(resultText(results.at(-1))).toContain(`made ${endAt} times in a row`);

		expect(harness.eventsOfType("loop_detected")).toEqual([
			{
				type: "loop_detected",
				shape: "identical",
				action: "ended",
				toolName: "read",
				args: READ_ARGS,
				streak: endAt,
			},
		]);
		// The run ended after the ending call: no request followed it.
		const lastMessage = harness.session.state.messages.at(-1);
		expect(lastMessage?.role).toBe("toolResult");
		const record = harness.sessionManager
			.getEntries()
			.find((entry) => entry.type === "custom" && entry.customType === "loop_detected");
		expect(record).toBeDefined();
	});

	it("does not count a call whose result changed between identical calls", async () => {
		const read = readTool((run) => `${READ_TEXT}\nrun ${Math.ceil(run / 2)}`);
		harness = await createHarness({
			responses: [...Array.from({ length: 14 }, () => readCall()), "done"],
			tools: [read.tool],
			baseToolsOverride: { read: read.tool },
		});
		await harness.session.prompt("read stop.go");
		expect(read.runs()).toBe(14);
		expect(harness.eventsOfType("loop_detected")).toHaveLength(0);
		expect(toolResults(harness).every((result) => !resultText(result).includes("times in a row"))).toBe(true);
	});

	it("does not count calls whose arguments differ", async () => {
		const read = readTool();
		harness = await createHarness({
			responses: [
				...Array.from({ length: 14 }, (_, index) => readCall({ ...READ_ARGS, offset: index % 2 ? 300 : 305 })),
				"done",
			],
			tools: [read.tool],
			baseToolsOverride: { read: read.tool },
		});
		await harness.session.prompt("read stop.go");
		expect(read.runs()).toBe(14);
		expect(harness.eventsOfType("loop_detected")).toHaveLength(0);
	});

	it("starts a new count at a user message", () => {
		const calls = new RepeatedToolCalls();
		const limits: RepeatedToolCallLimits = {
			enabled: true,
			noticeAt: 3,
			endAt: 4,
			window: 40,
			maxDistinct: 5,
			rotationEndExtra: 12,
			toollessTurns: 15,
		};
		for (let i = 0; i < 2; i++) {
			expect(calls.before("read", READ_ARGS, limits).action).toBe("run");
			calls.after("read", READ_ARGS, [{ type: "text", text: READ_TEXT }], false, limits);
		}
		expect(calls.before("read", READ_ARGS, limits).action).toBe("notice");
		calls.reset();
		expect(calls.before("read", READ_ARGS, limits).action).toBe("run");
	});

	it("treats argument key order as the same call and an error flag as a different result", () => {
		const calls = new RepeatedToolCalls();
		const limits: RepeatedToolCallLimits = {
			enabled: true,
			noticeAt: 3,
			endAt: 4,
			window: 40,
			maxDistinct: 5,
			rotationEndExtra: 12,
			toollessTurns: 15,
		};
		const content = [{ type: "text", text: READ_TEXT }];
		calls.after("read", { path: "a", offset: 1 }, content, false, limits);
		calls.after("read", { offset: 1, path: "a" }, content, false, limits);
		expect(calls.before("read", { offset: 1, path: "a" }, limits).action).toBe("notice");
		calls.reset();
		calls.after("read", READ_ARGS, content, false, limits);
		calls.after("read", READ_ARGS, content, true, limits);
		expect(calls.before("read", READ_ARGS, limits).action).toBe("run");
	});

	it("can be turned off", async () => {
		const read = readTool();
		harness = await createHarness({
			responses: [...Array.from({ length: 14 }, () => readCall()), "done"],
			tools: [read.tool],
			baseToolsOverride: { read: read.tool },
			settings: { repeatedToolCalls: { enabled: false } },
		});
		await harness.session.prompt("read stop.go");
		expect(read.runs()).toBe(14);
		expect(harness.eventsOfType("loop_detected")).toHaveLength(0);
	});

	it("takes noticeAt and endAt from settings", async () => {
		const read = readTool();
		harness = await createHarness({
			responses: [readCall()],
			tools: [read.tool],
			baseToolsOverride: { read: read.tool },
			settings: { repeatedToolCalls: { action: "end", noticeAt: 3, endAt: 2 } },
		});
		expect(harness.settingsManager.getRepeatedToolCallSettings()).toEqual({
			enabled: true,
			action: "end",
			noticeAt: 3,
			endAt: 4,
			window: 40,
			maxDistinct: 5,
			rotationEndExtra: 12,
			toollessTurns: 15,
		});
		await harness.session.prompt("read stop.go");
		expect(read.runs()).toBe(2);
		expect(harness.eventsOfType("loop_detected").map((event) => event.streak)).toEqual([4]);
	});

	function runtimeFor(session: Harness["session"]): AgentSessionRuntime {
		return {
			session,
			newSession: async () => undefined,
			fork: async () => ({ cancelled: true }),
			switchSession: async () => undefined,
			dispose: async () => {},
			setRebindSession: () => {},
		} as unknown as AgentSessionRuntime;
	}

	it("emits one loop_detected line in json mode and ends the run normally when action is end", async () => {
		const read = readTool();
		harness = await createHarness({
			responses: [readCall()],
			tools: [read.tool],
			baseToolsOverride: { read: read.tool },
			settings: { repeatedToolCalls: { action: "end" } },
		});
		const exitCode = await runPrintMode(runtimeFor(harness.session), {
			mode: "json",
			initialMessage: "read stop.go",
		});
		expect(exitCode).toBe(0);
		const events = written
			.join("")
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as AgentSessionEvent);
		const detected = events.filter((event) => event.type === "loop_detected");
		expect(detected).toEqual([
			{
				type: "loop_detected",
				shape: "identical",
				action: "ended",
				toolName: "read",
				args: READ_ARGS,
				streak: 9,
			},
		]);
		const types = events.map((event) => event.type);
		expect(types.indexOf("loop_detected")).toBeLessThan(types.lastIndexOf("agent_end"));
	});

	it("writes the stop to stderr in text print mode when action is end", async () => {
		const read = readTool();
		harness = await createHarness({
			responses: [readCall()],
			tools: [read.tool],
			baseToolsOverride: { read: read.tool },
			settings: { repeatedToolCalls: { action: "end" } },
		});
		const errors: string[] = [];
		vi.spyOn(console, "error").mockImplementation((message: unknown) => {
			errors.push(String(message));
		});
		await runPrintMode(runtimeFor(harness.session), { mode: "text", initialMessage: "read stop.go" });
		expect(errors.filter((line) => line.includes("same tool call 9 times in a row"))).toHaveLength(1);
		expect(errors.join("\n")).toContain('read {"limit":80,"offset":305,"path":"tools/drain/drain/stop.go"}');
	});

	it("notices and ends a 3-call rotation when action is end", async () => {
		const read = readTool((run) => `result for call ${((run - 1) % 3) + 1}`);
		const callA = { ...READ_ARGS, offset: 1 };
		const callB = { ...READ_ARGS, offset: 2 };
		const callC = { ...READ_ARGS, offset: 3 };
		// 3-call rotation, one call per message: 40 calls fill the window, then 12 noticed calls, then call 53 ends.
		harness = await createHarness({
			responses: [readCall(callA), readCall(callB), readCall(callC)],
			tools: [read.tool],
			baseToolsOverride: { read: read.tool },
			settings: { repeatedToolCalls: { action: "end" } },
		});

		await harness.session.prompt("read in rotation");

		expect(read.runs()).toBe(40);
		const results = toolResults(harness);
		expect(results).toHaveLength(53);
		const notices = results.slice(40, 52);
		expect(notices).toHaveLength(12);
		for (const notice of notices) {
			const text = resultText(notice);
			expect(text).toContain("3 distinct calls over the last 40 calls");
			expect(text).toContain("unchanged results");
		}
		expect(resultText(results.at(-1))).toContain("repeated across 53 calls");
		expect(harness.eventsOfType("loop_detected")).toEqual([
			{
				type: "loop_detected",
				shape: "rotation",
				action: "ended",
				toolName: "read",
				args: callB,
				streak: 53,
			},
		]);
	});

	it("ends a rotation delivered as batches of several calls per message when action is end", async () => {
		const read = readTool((run) => `batch result ${((run - 1) % 3) + 1}`);
		const callA = { ...READ_ARGS, offset: 10 };
		const callB = { ...READ_ARGS, offset: 20 };
		const callC = { ...READ_ARGS, offset: 30 };
		// 3 calls per assistant message:
		// Messages 1..13 (39 calls) run all 39.
		// Message 14 has 3 calls prepared together in parallel:
		//   call 40 (callA) runs (window has 39 items so not full yet),
		//   call 41 (callB) runs (40th item not yet recorded when batch prepares),
		//   call 42 (callC) runs (42 calls executed total across 14 batches; window now has 40 items).
		// Message 15 prepares 3 calls: call 1, 2, 3 all see active rotation set and get noticed (extra=1,2,3).
		// Messages 16..18 prepare 3 calls each: extra=4..12 (all noticed).
		// Message 19's 1st call has extra=13 (>12), which triggers end and terminates the batch.
		harness = await createHarness({
			responses: [
				{
					toolCalls: [
						{ name: "read", args: callA },
						{ name: "read", args: callB },
						{ name: "read", args: callC },
					],
				},
			],
			tools: [read.tool],
			baseToolsOverride: { read: read.tool },
			settings: { repeatedToolCalls: { action: "end" } },
		});

		await harness.session.prompt("read in batches");

		expect(read.runs()).toBe(42);
		const detected = harness.eventsOfType("loop_detected");
		expect(detected).toHaveLength(1);
		expect(detected[0]?.shape).toBe("rotation");
		expect(detected[0]?.streak).toBe(53);
	});

	it("leaves a long benign session with many distinct calls untouched", async () => {
		const read = readTool((run) => `distinct result ${run}`);
		const responses = [
			...Array.from({ length: 60 }, (_, index) => readCall({ ...READ_ARGS, offset: index + 1 })),
			"done",
		];
		harness = await createHarness({
			responses,
			tools: [read.tool],
			baseToolsOverride: { read: read.tool },
		});

		await harness.session.prompt("read many sections");

		expect(read.runs()).toBe(60);
		expect(harness.eventsOfType("loop_detected")).toHaveLength(0);
	});

	it("ends the run after 15 identical tool-less turns when an extension refuses stop and action is end", async () => {
		let turns = 0;
		harness = await createHarnessWithExtensions({
			responses: ["I am done, stopping now."],
			settings: { repeatedToolCalls: { action: "end" } },
			extensionFactories: [
				(pi) => {
					pi.on("turn_end", async () => {
						turns++;
						return {
							entries: [
								{
									type: "custom_message",
									customType: "refusal",
									content: "Keep working.",
									display: false,
								},
							],
							continue: true,
						};
					});
				},
			],
		});

		await harness.session.prompt("finish the task");

		expect(turns).toBe(15);
		expect(harness.eventsOfType("loop_detected")).toEqual([
			{ type: "loop_detected", shape: "no-tool", action: "ended", toolName: "", args: {}, streak: 15 },
		]);
	});

	it("does not end the run when tool-less turns have differing assistant texts", async () => {
		let turns = 0;
		const responses = Array.from({ length: 20 }, (_, i) => `Different response number ${i + 1}`);
		harness = await createHarnessWithExtensions({
			responses,
			extensionFactories: [
				(pi) => {
					pi.on("turn_end", async () => {
						turns++;
						if (turns < 20) {
							return {
								entries: [
									{
										type: "custom_message",
										customType: "refusal",
										content: "Keep working.",
										display: false,
									},
								],
								continue: true,
							};
						}
						return undefined;
					});
				},
			],
		});

		await harness.session.prompt("finish with varied text");

		expect(turns).toBe(20);
		expect(harness.eventsOfType("loop_detected")).toHaveLength(0);
	});

	it("recovers once from a rotation by backing up, compacting, and resuming without repeated calls", async () => {
		const read = readTool((run) => {
			if (run === 1) return "prior file 1 contents";
			if (run === 2) return "prior file 2 contents";
			return `rotation result ${((run - 3) % 3) + 1}`;
		});
		const prior1 = { ...READ_ARGS, offset: 1 };
		const prior2 = { ...READ_ARGS, offset: 2 };
		const callA = { ...READ_ARGS, offset: 101 };
		const callB = { ...READ_ARGS, offset: 102 };
		const callC = { ...READ_ARGS, offset: 103 };

		harness = await createHarness({
			responses: [
				readCall(prior1),
				readCall(prior2),
				// 6-call rotation window (3 distinct calls) + 2 notices + 1 end
				readCall(callA),
				readCall(callB),
				readCall(callC),
				readCall(callA),
				readCall(callB),
				readCall(callC),
				readCall(callA),
				readCall(callB),
				readCall(callC),
				// Compaction summarizer response
				"Summary: read prior files and repeated rotation calls.",
				// Resumed model response after recovery
				"Next concrete step: finished without repeating.",
			],
			tools: [read.tool],
			baseToolsOverride: { read: read.tool },
			settings: {
				repeatedToolCalls: {
					action: "recover",
					window: 6,
					maxDistinct: 3,
					rotationEndExtra: 2,
				},
			},
		});

		await harness.session.prompt("investigate stop.go");

		const detected = harness.eventsOfType("loop_detected");
		expect(detected).toHaveLength(1);
		expect(detected[0]).toMatchObject({
			type: "loop_detected",
			shape: "rotation",
			action: "recovered",
			streak: 9,
		});
		expect(detected[0]?.backedUpToEntryId).toBeTruthy();
		expect(typeof detected[0]?.tokensBefore).toBe("number");
		expect(typeof detected[0]?.tokensAfter).toBe("number");

		// Compaction ran once
		expect(harness.eventsOfType("compaction_start")).toHaveLength(1);
		expect(harness.eventsOfType("compaction_end")).toHaveLength(1);

		// Compaction summarizer received the added instruction and repeated call contents
		const compactionContext = harness.faux.contexts.at(-2);
		const compactionPromptText = JSON.stringify(compactionContext?.messages ?? []);
		expect(compactionPromptText).toContain("Record what was being attempted");
		expect(compactionPromptText).toContain("rotation result 1");

		// Next model request after recovery has the summary and resume message, and no repeated calls
		const resumedContext = harness.faux.contexts.at(-1);
		const resumedText = JSON.stringify(resumedContext?.messages ?? []);
		expect(resumedText).toContain("Summary: read prior files and repeated rotation calls.");
		expect(resumedText).toContain("The session was repeating these tool calls with unchanged results");
		expect(resumedText).toContain("State the next concrete step and take it.");
		expect(resumedText).not.toContain('"offset":101');
		expect(resumedText).not.toContain('"offset":102');
		expect(resumedText).not.toContain('"offset":103');

		// Looped entries remain on disk in getEntries(), but are not on the active branch
		const allEntries = harness.sessionManager.getEntries();
		const activeBranch = harness.sessionManager.getBranch();
		expect(allEntries.length).toBeGreaterThan(activeBranch.length);
		expect(activeBranch.some((e) => e.type === "compaction")).toBe(true);
		expect(activeBranch.some((e) => JSON.stringify(e).includes('"offset":101'))).toBe(false);
	});

	it("ends the run on a second loop in the same run", async () => {
		const read = readTool();
		harness = await createHarness({
			responses: [readCall()],
			tools: [read.tool],
			baseToolsOverride: { read: read.tool },
			settings: { repeatedToolCalls: { noticeAt: 3, endAt: 4 } },
		});

		await harness.session.prompt("read stop.go");

		const detected = harness.eventsOfType("loop_detected");
		expect(detected).toHaveLength(2);
		expect(detected[0]?.action).toBe("recovered");
		expect(detected[1]).toMatchObject({
			type: "loop_detected",
			shape: "identical",
			action: "ended",
			toolName: "read",
			args: READ_ARGS,
			streak: 4,
		});
		expect(read.runs()).toBe(4);
	});

	it("recovers from the no-tool shape by backing up before the repeated turns, compacting, and resuming", async () => {
		const read = readTool(() => "prior context read");
		const prior1 = { ...READ_ARGS, offset: 50 };
		let recoveredSeen = false;

		harness = await createHarnessWithExtensions({
			responses: [
				readCall(prior1),
				"I am done, stopping now.",
				"I am done, stopping now.",
				"I am done, stopping now.",
				// Compaction summarizer response
				"Summary: prior read completed before repeated tool-less turns.",
				// Resumed response after recovery
				"Taking the next concrete step now.",
			],
			tools: [read.tool],
			baseToolsOverride: { read: read.tool },
			settings: { repeatedToolCalls: { toollessTurns: 3 } },
			extensionFactories: [
				(pi) => {
					pi.on("turn_end", async (event) => {
						const hasToolCall =
							event.message.role === "assistant" &&
							event.message.content.some((part) => part.type === "toolCall");
						if (!hasToolCall && !recoveredSeen) {
							return {
								entries: [
									{
										type: "custom_message",
										customType: "refusal",
										content: "Keep working.",
										display: false,
									},
								],
								continue: true,
							};
						}
						return undefined;
					});
				},
			],
		});

		harness.session.subscribe((event) => {
			if (event.type === "loop_detected" && event.action === "recovered") {
				recoveredSeen = true;
			}
		});

		await harness.session.prompt("finish the task");

		const detected = harness.eventsOfType("loop_detected");
		expect(detected).toHaveLength(1);
		expect(detected[0]).toMatchObject({
			type: "loop_detected",
			shape: "no-tool",
			action: "recovered",
			streak: 3,
		});
		expect(detected[0]?.backedUpToEntryId).toBeTruthy();
		expect(harness.eventsOfType("compaction_start")).toHaveLength(1);
		expect(harness.eventsOfType("compaction_end")).toHaveLength(1);

		const resumedContext = harness.faux.contexts.at(-1);
		const resumedText = JSON.stringify(resumedContext?.messages ?? []);
		expect(resumedText).toContain("Summary: prior read completed before repeated tool-less turns.");
		expect(resumedText).toContain("State the next concrete step and take it.");
		expect(resumedText).not.toContain("I am done, stopping now.");
	});
});
