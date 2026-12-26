import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionRuntime } from "../../src/core/agent-session-runtime.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { runPrintMode } from "../../src/modes/print-mode.ts";
import { createHarness, type Harness } from "./harness.ts";

function deferred() {
	let resolve = () => {};
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

const harnesses: Harness[] = [];
afterEach(() => {
	while (harnesses.length) harnesses.pop()?.cleanup();
	vi.restoreAllMocks();
});

describe.skipIf(process.platform === "win32")("print/JSON graceful stop", () => {
	it.each(["active", "idle"])("exits a real process with code 0 after SIGUSR1 (%s)", async (mode) => {
		const directory = mkdtempSync(join(tmpdir(), "pi-stop-process-"));
		const child = spawn(
			process.execPath,
			[
				"--conditions=source",
				fileURLToPath(new URL("../fixtures/graceful-stop-child.ts", import.meta.url)),
				mode,
				directory,
			],
			{
				stdio: ["ignore", "pipe", "pipe", "ipc"],
			},
		);
		let stderr = "";
		let stdout = "";
		// The spawn options above guarantee both pipes; Node's IPC overload loses their types.
		child.stderr!.on("data", (chunk: Buffer) => {
			stderr += chunk.toString();
		});
		child.stdout!.on("data", (chunk: Buffer) => {
			stdout += chunk.toString();
		});
		let sessionFile = "";
		child.on("message", (message) => {
			if (message === "second" || message === "idle") {
				child.kill("SIGUSR1");
				child.kill("SIGUSR1");
			} else if (message === "requested" && mode === "active") {
				child.send("release");
			} else if (message && typeof message === "object" && "sessionFile" in message) {
				// IPC is an untyped process boundary.
				sessionFile = String(message.sessionFile);
			}
		});
		try {
			const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
				child.once("error", reject);
				child.once("close", (code, signal) => resolve({ code, signal }));
			});
			expect(result, stderr).toEqual({ code: 0, signal: null });
			expect(sessionFile).not.toBe("");
			const messages = SessionManager.open(sessionFile).buildSessionContext().messages;
			if (mode === "active") {
				expect(messages.at(-1)).toMatchObject({ role: "toolResult", toolCallId: "step-2" });
				expect(stdout).not.toContain('"toolCallId":"step-3"');
			} else {
				expect(messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
			}
		} finally {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			rmSync(directory, { recursive: true, force: true });
		}
	});
	it.each([1, 2])("exits while idle with an unreleased extension hold (%i requests)", async (requests) => {
		let release = () => {};
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("session_start", () => {
						release = pi.holdSessionOpen("waiting for work");
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("idle")]);
		const disposed = vi.fn(async () => {
			harness.session.dispose();
		});
		const host = {
			session: harness.session,
			setRebindSession: () => {},
			dispose: disposed,
		} as unknown as AgentSessionRuntime;
		const run = runPrintMode(host, { mode: "text", initialMessage: "finish a turn" });
		await vi.waitFor(() => expect(harness.session.getLastAssistantText()).toBe("idle"));
		await harness.session.waitForIdle();
		expect(disposed).not.toHaveBeenCalled();
		for (let i = 0; i < requests; i++) process.emit("SIGUSR1");
		expect(await run).toBe(0);
		expect(disposed).toHaveBeenCalledTimes(1);
		expect(harness.session.agent.signal).toBeUndefined();
		release();
	});

	it("exits 0 when requested during prompt preparation", async () => {
		const entered = deferred();
		const release = deferred();
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("before_agent_start", async () => {
						entered.resolve();
						await release.promise;
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("must not run")]);
		const host = {
			session: harness.session,
			setRebindSession: () => {},
			dispose: async () => {
				harness.session.dispose();
			},
		} as unknown as AgentSessionRuntime;
		const run = runPrintMode(host, { mode: "text", initialMessage: "start" });
		await entered.promise;
		process.emit("SIGUSR1");
		release.resolve();
		expect(await run).toBe(0);
		expect(harness.eventsOfType("request_start")).toHaveLength(0);
	});

	it("starts no continued run when the pre-settlement hook requests stop", async () => {
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("agent_before_settle", () => {
						process.emit("SIGUSR1");
						return {
							entries: [{ type: "custom_message", customType: "continue", content: "continue", display: false }],
							continue: true,
						};
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("finished"), fauxAssistantMessage("must not run")]);
		const host = {
			session: harness.session,
			setRebindSession: () => {},
			dispose: async () => {
				harness.session.dispose();
			},
		} as unknown as AgentSessionRuntime;
		expect(await runPrintMode(host, { mode: "text", initialMessage: "start" })).toBe(0);
		expect(harness.faux.state.callCount).toBe(1);
	});

	it.each(["hook", "retry"])("starts no new summary request after stop during compaction (%s)", async (stage) => {
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 10000 }],
			settings: {
				compaction: { keepRecentTokens: 1, reserveTokens: 1000, summaryMaxTokens: 1600, targetTokens: 2000 },
				retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
			},
			extensionFactories:
				stage === "hook"
					? [
							(pi) => {
								pi.on("session_before_compact", () => {
									process.emit("SIGUSR1");
								});
							},
						]
					: undefined,
		});
		harnesses.push(harness);
		const model = harness.getModel();
		const assistant = {
			...fauxAssistantMessage("history"),
			api: model.api,
			provider: model.provider,
			model: model.id,
		};
		assistant.usage = { ...assistant.usage, input: 9500, totalTokens: 9500 };
		harness.sessionManager.appendMessage({ role: "user", content: "old work", timestamp: Date.now() - 1000 });
		harness.sessionManager.appendMessage(assistant);
		harness.session.agent.state.messages = harness.sessionManager.buildSessionContext().messages;
		harness.setResponses([
			() => {
				process.emit("SIGUSR1");
				return fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 too many requests" });
			},
			fauxAssistantMessage("must not run"),
		]);
		const host = {
			session: harness.session,
			setRebindSession: () => {},
			dispose: async () => {
				harness.session.dispose();
			},
		} as unknown as AgentSessionRuntime;
		expect(await runPrintMode(host, { mode: "text", initialMessage: "continue" })).toBe(0);
		expect(harness.faux.state.callCount).toBe(stage === "hook" ? 0 : 1);
	});

	it("settles a running response but starts no tools or later model turn", async () => {
		const entered = deferred();
		const release = deferred();
		const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ran" }], details: {} }));
		const harness = await createHarness({
			tools: [
				{
					name: "step",
					label: "Step",
					description: "A step",
					parameters: Type.Object({}),
					execute,
				},
			],
			initialActiveToolNames: ["step"],
		});
		harnesses.push(harness);
		harness.setResponses([
			async () => {
				entered.resolve();
				await release.promise;
				return fauxAssistantMessage(fauxToolCall("step", {}), { stopReason: "toolUse" });
			},
		]);
		const host = {
			session: harness.session,
			setRebindSession: () => {},
			dispose: async () => {
				harness.session.dispose();
			},
		} as unknown as AgentSessionRuntime;
		const run = runPrintMode(host, { mode: "text", initialMessage: "start" });
		await entered.promise;
		process.emit("SIGUSR1");
		release.resolve();
		expect(await run).toBe(0);
		expect(execute).not.toHaveBeenCalled();
		expect(harness.eventsOfType("request_start")).toHaveLength(1);
		expect(harness.session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "toolUse" });
	});
	it.each(["one batch", "separate turns"])(
		"saves the second tool result and resumes three calls (%s)",
		async (shape) => {
			const entered = deferred();
			const release = deferred();
			const calls: number[] = [];
			const parameters = Type.Object({ number: Type.Number() });
			const tool: AgentTool<typeof parameters> = {
				name: "step",
				label: "Step",
				description: "Record one step.",
				parameters,
				executionMode: "sequential",
				execute: async (_id, args, signal) => {
					const number = args.number;
					calls.push(number);
					if (number === 2) {
						entered.resolve();
						await release.promise;
						expect(signal?.aborted).toBe(false);
					}
					return { content: [{ type: "text", text: `finished ${number}` }], details: {} };
				},
			};
			const harness = await createHarness({
				tools: [tool],
				initialActiveToolNames: ["step"],
				settings: { compaction: { enabled: false } },
			});
			harnesses.push(harness);
			// A file-backed manager makes this an assertion about the resumable transcript, not only Agent state.
			const manager = SessionManager.create(harness.tempDir, join(harness.tempDir, "sessions"));
			const live = await createHarness({
				tools: [tool],
				initialActiveToolNames: ["step"],
				sessionManager: manager,
				settings: { compaction: { enabled: false } },
			});
			harnesses.push(live);
			const steps = [1, 2, 3].map((number) => fauxToolCall("step", { number }, { id: `step-${number}` }));
			live.setResponses(
				shape === "one batch"
					? [
							fauxAssistantMessage(steps, { stopReason: "toolUse" }),
							fauxAssistantMessage("complete"),
							fauxAssistantMessage("unwanted"),
						]
					: [
							...steps.map((step) => fauxAssistantMessage(step, { stopReason: "toolUse" })),
							fauxAssistantMessage("complete"),
							fauxAssistantMessage("unwanted"),
						],
			);
			const host = {
				session: live.session,
				setRebindSession: () => {},
				dispose: async () => {
					live.session.dispose();
				},
			} as unknown as AgentSessionRuntime;
			vi.spyOn(process.stdout, "write").mockImplementation((_chunk, encodingOrCallback, callback) => {
				const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
				done?.();
				return true;
			});
			const listenersBefore = process.listenerCount("SIGUSR1");
			const run = runPrintMode(host, {
				mode: "json",
				initialMessage: "run three steps",
				messages: ["must not start"],
			});
			await vi.waitFor(() => expect(calls, JSON.stringify(live.session.messages)).toContain(2));
			await entered.promise;
			process.emit("SIGUSR1");
			process.emit("SIGUSR1");
			expect(calls).toEqual([1, 2]);
			release.resolve();
			expect(await run).toBe(0);
			expect(calls).toEqual([1, 2]);
			expect(process.listenerCount("SIGUSR1")).toBe(listenersBefore);
			const file = manager.getSessionFile()!;
			const saved = SessionManager.open(file).buildSessionContext().messages;
			expect(saved.at(-1)).toMatchObject({ role: "toolResult", toolCallId: "step-2", isError: false });
			expect(saved.filter((message) => message.role === "assistant")).toHaveLength(shape === "one batch" ? 1 : 2);
			expect(JSON.stringify(saved)).not.toContain("must not start");
			const resumed = await createHarness({
				tools: [tool],
				initialActiveToolNames: ["step"],
				sessionManager: SessionManager.open(file),
				settings: { compaction: { enabled: false } },
				extensionFactories:
					shape === "one batch"
						? [
								(pi) => {
									pi.on("input", () => {
										pi.setActiveTools([]);
										return { action: "continue" };
									});
									pi.on("before_agent_start", (event) => {
										expect(calls).toEqual([1, 2, 3]);
										event.systemPromptOptions.selectedTools = [];
									});
								},
							]
						: undefined,
			});
			harnesses.push(resumed);
			// The SDK factory loads this context into Agent; the low-level suite harness does not.
			resumed.session.agent.state.messages = resumed.sessionManager.buildSessionContext().messages;
			resumed.setResponses(
				shape === "one batch"
					? [fauxAssistantMessage("complete")]
					: [fauxAssistantMessage(steps[2], { stopReason: "toolUse" }), fauxAssistantMessage("complete")],
			);
			await resumed.session.prompt("Continue the saved work.");
			expect(calls).toEqual([1, 2, 3]);
			if (shape === "one batch") {
				const resumedMessages = resumed.session.messages;
				const thirdResult = resumedMessages.findIndex(
					(message) => message.role === "toolResult" && message.toolCallId === "step-3",
				);
				const resumePrompt = resumedMessages.findLastIndex((message) => message.role === "user");
				expect(thirdResult).toBeLessThan(resumePrompt);
			}
			expect(resumed.session.getLastAssistantText()).toBe("complete");
			expect(SessionManager.open(file).buildSessionContext().messages.at(-1)).toMatchObject({
				role: "assistant",
				stopReason: "stop",
			});
		},
	);
});
