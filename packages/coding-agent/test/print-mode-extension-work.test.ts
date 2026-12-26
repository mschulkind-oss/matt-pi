import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryModelsStore } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { createEventBus } from "../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/loader.ts";
import type { ExtensionFactory } from "../src/core/extensions/types.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { runPrintMode } from "../src/modes/print-mode.ts";
import { createTestResourceLoader } from "./utilities.ts";

/**
 * A one-shot session must not exit while an extension still owes it a turn.
 *
 * The background-task `wake` policy is the extension that does: it starts a shell command,
 * lets the model's turn end, and sends the completion back as a message that triggers a new
 * turn. Print mode used to return as soon as the first turn ended, so the process exited with
 * the task still running and the completion had nowhere to land. The tool here is a faithful
 * miniature of that contract — a real child process, a real session hold, a real steer message
 * that triggers the continuation — so the test measures print mode's own behavior rather than
 * a mock of it.
 */

const WAKE_REPORT = "background task finished: hello from the task";

type CompletionPolicy = "notify" | "silent" | "wake";

type WakeExtension = {
	/** Every child the tool started, so a test can clean up one that outlives the session. */
	children: ChildProcess[];
};

function createBackgroundTaskExtension(): { factory: ExtensionFactory; state: WakeExtension } {
	const state: WakeExtension = { children: [] };

	const factory: ExtensionFactory = (pi) => {
		pi.registerTool({
			name: "background_task",
			label: "Background task",
			description: "Start a background command; a wake-policy completion continues the model.",
			parameters: Type.Object({
				command: Type.String(),
				completionPolicy: Type.Optional(
					Type.Union([Type.Literal("notify"), Type.Literal("silent"), Type.Literal("wake")]),
				),
			}),
			async execute(_toolCallId, params) {
				const policy: CompletionPolicy = params.completionPolicy ?? "notify";
				// The hold is taken while the tool call is still inside the model's turn, which is
				// the only moment that can keep print mode from returning when the turn ends.
				const release = policy === "wake" ? pi.holdSessionOpen("background task is still running") : undefined;
				const child = spawn("sh", ["-c", params.command]);
				state.children.push(child);
				let output = "";
				child.stdout.on("data", (chunk: Buffer) => {
					output += chunk.toString();
				});
				child.once("close", () => {
					if (!release) return;
					void (async () => {
						try {
							await pi.sendMessage(
								{
									content: `${WAKE_REPORT}\n${output}`,
									customType: "background-task-completion",
									display: true,
								},
								{ deliverAs: "steer", triggerTurn: true },
							);
						} finally {
							release();
						}
					})();
				});
				return {
					content: [{ type: "text" as const, text: `Started background_task (${policy}).` }],
					details: {},
				};
			},
		});
	};

	return { factory, state };
}

describe("print mode and extension work", () => {
	let tempDir: string;
	let children: ChildProcess[] = [];

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-print-wake-"));
		children = [];
	});

	afterEach(() => {
		for (const child of children) {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		}
		rmSync(tempDir, { recursive: true, force: true });
		vi.restoreAllMocks();
	});

	async function openPrintSession(
		sessionManager = SessionManager.inMemory(tempDir),
		configureExtension?: ExtensionFactory,
	) {
		const faux = fauxProvider({ models: [{ id: "faux-1", contextWindow: 100_000, maxTokens: 4096 }] });
		const modelRuntime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory(),
			modelsStore: new InMemoryModelsStore(),
			modelsPath: null,
			allowModelNetwork: false,
		});
		modelRuntime.registerNativeProvider(faux.provider);
		await modelRuntime.refresh({ allowNetwork: false });

		const { factory, state } = createBackgroundTaskExtension();
		const extensionRuntime = createExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			async (pi) => {
				await factory(pi);
				await configureExtension?.(pi);
			},
			tempDir,
			createEventBus(),
			extensionRuntime,
			"test:background-task",
		);
		const resourceLoader = createTestResourceLoader({
			extensionsResult: { extensions: [extension], errors: [], runtime: extensionRuntime },
		});

		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			modelRuntime,
			model: modelRuntime.getModel(faux.provider.id, "faux-1")!,
			sessionManager,
			settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }),
			resourceLoader,
		});
		const host = {
			session,
			setRebindSession: () => {},
			dispose: async () => {
				await session.abort();
				session.dispose();
			},
		} as unknown as AgentSessionRuntime;

		children = state.children;
		return { faux, host };
	}

	function captureStdout(): string[] {
		const printed: string[] = [];
		vi.spyOn(process.stdout, "write").mockImplementation(((
			chunk: string | Uint8Array,
			encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
			callback?: (error?: Error | null) => void,
		) => {
			printed.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
			const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
			done?.();
			return true;
		}) as typeof process.stdout.write);
		return printed;
	}

	/** A command the test releases by creating a file, so no assertion depends on wall time. */
	function gatedCommand(flag: string, output: string): string {
		return `while [ ! -f '${flag}' ]; do sleep 0.02; done; printf '${output}'`;
	}

	it("stays alive until a wake-policy task reports, and the report reaches the model", async () => {
		const { faux, host } = await openPrintSession();
		const flag = join(tempDir, "release-wake-task");
		const requests: string[] = [];
		faux.appendResponses([
			(context) => {
				requests.push(JSON.stringify(context.messages));
				return fauxAssistantMessage(
					fauxToolCall("background_task", {
						command: gatedCommand(flag, "hello from the task"),
						completionPolicy: "wake",
					}),
					{ stopReason: "toolUse" },
				);
			},
			(context) => {
				requests.push(JSON.stringify(context.messages));
				return fauxAssistantMessage("started the task");
			},
			(context) => {
				requests.push(JSON.stringify(context.messages));
				return fauxAssistantMessage("woken: hello from the task");
			},
		]);
		const printed = captureStdout();

		let settled = false;
		const run = runPrintMode(host, { mode: "text", initialMessage: "start the task" }).finally(() => {
			settled = true;
		});

		// Wait until the model's turn is over (its last request is answered). The task cannot
		// finish until the test creates the flag, so from here on only the hold can keep print
		// mode waiting - a fact about state, not about how long anything took.
		while (requests.length < 2) {
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		expect(settled).toBe(false);
		expect(children[0]?.exitCode).toBeNull();

		writeFileSync(flag, "");
		const exitCode = await run;
		expect(exitCode).toBe(0);

		// The completion was delivered as a message the model saw, and the continuation turn ran.
		expect(requests).toHaveLength(3);
		expect(requests[2]).toContain("hello from the task");
		expect(printed.join("")).toContain("woken: hello from the task");
	});

	it
		.skipIf(process.platform === "win32")
		.each([
			"session_start",
			"session_start settling",
			"session_start without a prompt",
			{ delayMs: 0, hold: false },
			{ delayMs: 40, hold: false },
			{ delayMs: 0, hold: true },
			{ delayMs: 40, hold: true },
			"slash command",
			"no replay and no prompt",
			"input",
			"before_agent_start",
			"input then pause again",
			"custom wake preparation then pause again",
		] as const)("reopens a paused session that was waiting for a child: %s", async (arrival) => {
		const waitingOnChild = Promise.withResolvers<void>();
		const flag = join(tempDir, "release-child-agent");
		const manager = SessionManager.create(tempDir, join(tempDir, "sessions"));
		const { faux, host } = await openPrintSession(manager, (pi) => {
			pi.on("agent_end", async () => {
				const childExited = once(children[0]!, "close");
				const paused = once(process, "SIGUSR1");
				waitingOnChild.resolve();
				// Model teardown of the old wait without killing the detached child.
				await Promise.race([childExited, paused]);
			});
		});
		faux.appendResponses([
			fauxAssistantMessage(fauxToolCall("background_task", { command: gatedCommand(flag, "child report") }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("waiting for child agent"),
		]);
		const printed = captureStdout();
		const original = runPrintMode(host, { mode: "json", initialMessage: "ask a child agent to investigate" });
		await waitingOnChild.promise;
		const child = children[0]!;
		const childExited = once(child, "close");
		expect(child.exitCode).toBeNull();
		process.emit("SIGUSR1");
		expect(await original).toBe(0);
		expect(child.exitCode).toBeNull();

		writeFileSync(flag, "");
		expect(await childExited).toEqual([0, null]);
		const reopened = SessionManager.open(manager.getSessionFile()!);
		expect(reopened.buildSessionContext().messages.at(-1)).toMatchObject({
			role: "assistant",
			content: [{ type: "text", text: "waiting for child agent" }],
		});

		const wakeStarted = Promise.withResolvers<void>();
		const finishWake = Promise.withResolvers<void>();
		const wakeSettling = Promise.withResolvers<void>();
		const settlingDuringStartup = arrival === "session_start settling";
		const delayedReplay = typeof arrival === "object" ? arrival : undefined;
		const slashCommand = arrival === "slash command";
		const noReplay = arrival === "no replay and no prompt";
		const promptless = arrival === "session_start without a prompt" || delayedReplay || noReplay;
		let exited = false;
		const preparationStarted = Promise.withResolvers<void>();
		const reportSent = Promise.withResolvers<void>();
		const pauseDuringInput = arrival === "input then pause again";
		const pauseDuringWake = arrival === "custom wake preparation then pause again";
		const releaseReportDuringPreparation = async () => {
			preparationStarted.resolve();
			// Queued delivery can return immediately. Without a reservation it instead
			// starts a competing turn, which must be active when the hook returns.
			return Promise.race([reportSent.promise.then(() => true), wakeStarted.promise.then(() => false)]);
		};
		let commandSendReachedModel: boolean | undefined;
		let settlementReportSent = false;
		const resumed = await openPrintSession(reopened, (pi) => {
			const sendReport = () =>
				pi.sendMessage(
					{ customType: "child-completion", content: "child report", display: true },
					{ triggerTurn: true },
				);
			pi.registerCommand("continue-child", {
				async handler() {
					await sendReport();
					commandSendReachedModel = contexts.length > 0;
				},
			});
			pi.on("session_start", async () => {
				if (noReplay || slashCommand) return;
				if (delayedReplay) {
					const deliver = async () => {
						await delay(delayedReplay.delayMs);
						// The send is admitted before releasing ownership, but the report's turn
						// need not finish before the hold is released.
						void sendReport().then(reportSent.resolve, reportSent.reject);
					};
					if (delayedReplay.hold) {
						const release = pi.holdSessionOpen("checking for retained child reports");
						void deliver().finally(release).catch(reportSent.reject);
					} else {
						// Returning the promise declares startup work without needing a hold.
						await deliver();
					}
				} else if (arrival === "session_start" || promptless) {
					void sendReport();
					await wakeStarted.promise;
				} else if (settlingDuringStartup) {
					void sendReport();
					await wakeSettling.promise;
				} else {
					// Restoration starts at session_start, but delivery only races prompt preparation.
					void preparationStarted.promise.then(sendReport).then(reportSent.resolve, reportSent.reject);
				}
			});
			pi.on("agent_settled", async () => {
				if (!settlingDuringStartup || settlementReportSent) return;
				settlementReportSent = true;
				wakeSettling.resolve();
				await finishWake.promise;
				await pi.sendMessage(
					{ customType: "settlement-report", content: "report deferred during settlement", display: true },
					{ triggerTurn: true },
				);
			});
			pi.on("input", async () => {
				if (arrival === "input" || pauseDuringInput || pauseDuringWake) {
					const accepted = await releaseReportDuringPreparation();
					if (pauseDuringInput && accepted) process.emit("SIGUSR1");
				}
			});
			pi.on("before_agent_start", async (event) => {
				if (arrival === "before_agent_start" && event.messageType === "user") {
					await releaseReportDuringPreparation();
				}
				if (pauseDuringWake && event.messageType === "custom") process.emit("SIGUSR1");
			});
		});
		const contexts: string[] = [];
		resumed.faux.appendResponses([
			async (context) => {
				const messages = JSON.stringify(context.messages);
				contexts.push(messages);
				if (!messages.includes("continue the investigation")) {
					wakeStarted.resolve();
					if (!settlingDuringStartup && !delayedReplay && !slashCommand) await finishWake.promise;
				}
				return fauxAssistantMessage("first resumed response");
			},
			...(settlingDuringStartup
				? [
						(context: { messages: unknown[] }) => {
							contexts.push(JSON.stringify(context.messages));
							return fauxAssistantMessage("handled the deferred report");
						},
					]
				: []),
			(context) => {
				contexts.push(JSON.stringify(context.messages));
				return fauxAssistantMessage("continued the task");
			},
		]);
		const waitForDelivery = vi.spyOn(resumed.host.session, "waitForPrintExtensionDeliveries");
		const dispose = vi.spyOn(resumed.host, "dispose");
		const resume = runPrintMode(resumed.host, {
			mode: "json",
			resumeWithoutPrompt: true,
			...(promptless
				? {}
				: arrival === "input"
					? { messages: ["continue the investigation"] }
					: { initialMessage: slashCommand ? "/continue-child" : "continue the investigation" }),
		}).finally(() => {
			exited = true;
		});
		let disposedBeforeWakeFinished: boolean;
		try {
			if (arrival === "session_start" || arrival === "session_start without a prompt" || settlingDuringStartup) {
				await vi.waitFor(() => expect(exited || waitForDelivery.mock.calls.length > 0).toBe(true));
			} else {
				finishWake.resolve();
			}
			disposedBeforeWakeFinished = dispose.mock.calls.length > 0;
		} finally {
			finishWake.resolve();
		}
		const exitCode = await resume;
		if (exitCode === 0 && delayedReplay) await reportSent.promise;
		if (slashCommand) expect(commandSendReachedModel).toBe(true);
		const error = printed.find((line) => line.startsWith('{"type":"error"'));
		if (noReplay) {
			expect(exitCode).toBe(1);
			expect(error).toContain("No unanswered tool call or trailing tool result");
			expect(contexts).toHaveLength(0);
			return;
		}
		expect(exitCode, error).toBe(0);
		if (settlingDuringStartup) expect(disposedBeforeWakeFinished).toBe(false);
		const saved = SessionManager.open(reopened.getSessionFile()!);
		expect(
			saved
				.buildSessionContext()
				.messages.filter((message) => message.role === "custom" && message.customType === "child-completion"),
		).toEqual([expect.objectContaining({ content: "child report" })]);
		if (pauseDuringInput || pauseDuringWake) {
			expect(contexts).toHaveLength(pauseDuringInput ? 0 : 1);
		} else if (promptless || slashCommand) {
			expect(contexts).toHaveLength(1);
			expect(contexts[0]).toContain("child report");
			expect(printed.join("")).toContain("first resumed response");
		} else {
			expect(contexts).toHaveLength(settlingDuringStartup ? 3 : 2);
			if (settlingDuringStartup) {
				expect(contexts[1]).toContain("report deferred during settlement");
				expect(contexts[1]).not.toContain("continue the investigation");
			}
			expect(contexts[0]).toContain(
				arrival === "session_start" || settlingDuringStartup ? "child report" : "continue the investigation",
			);
			expect(saved.buildSessionContext().messages).toContainEqual(
				expect.objectContaining({
					role: "user",
					content: [{ type: "text", text: "continue the investigation" }],
				}),
			);
			expect(contexts.at(-1)).toContain("continue the investigation");
			expect(contexts.at(-1)).toContain("child report");
			expect(printed.join("")).toContain("continued the task");
		}
	});

	it("reports a fatal fresh prompt error without waiting for a hold that needs a turn", async () => {
		let release: (() => void) | undefined;
		const { host } = await openPrintSession(undefined, (pi) => {
			pi.on("session_start", () => {
				release = pi.holdSessionOpen("waiting for the first turn");
			});
			pi.on("agent_start", () => release?.());
		});
		vi.spyOn(host.session, "model", "get").mockReturnValue(undefined);
		const printed = captureStdout();
		const waiting = Promise.withResolvers<"waiting">();
		const waitForHolds = host.session.extensionRunner.waitForSessionHolds.bind(host.session.extensionRunner);
		vi.spyOn(host.session.extensionRunner, "waitForSessionHolds").mockImplementation(() => {
			waiting.resolve("waiting");
			return waitForHolds();
		});

		const run = runPrintMode(host, { mode: "json", initialMessage: "start" });
		try {
			expect(await Promise.race([run, waiting.promise])).toBe(1);
			expect(printed.find((line) => line.startsWith('{"type":"error"'))).toContain("No model selected");
		} finally {
			release?.();
			await run;
		}
	});

	it("does not wait for a notify-policy task", async () => {
		const { faux, host } = await openPrintSession();
		const flag = join(tempDir, "release-notify-task");
		const requests: string[] = [];
		faux.appendResponses([
			(context) => {
				requests.push(JSON.stringify(context.messages));
				return fauxAssistantMessage(
					fauxToolCall("background_task", {
						command: gatedCommand(flag, "never delivered"),
						completionPolicy: "notify",
					}),
					{ stopReason: "toolUse" },
				);
			},
			(context) => {
				requests.push(JSON.stringify(context.messages));
				return fauxAssistantMessage("started the task");
			},
		]);
		captureStdout();

		const exitCode = await runPrintMode(host, { mode: "text", initialMessage: "start the task" });

		expect(exitCode).toBe(0);
		// The task is still running: a notify task never holds the session open.
		expect(requests).toHaveLength(2);
		expect(children[0]?.exitCode).toBeNull();
	});

	it("does not wait when no extension holds the session", async () => {
		const { faux, host } = await openPrintSession();
		faux.appendResponses([fauxAssistantMessage("done")]);
		captureStdout();

		// Resolving at all is the assertion: nothing held the session open.
		expect(await runPrintMode(host, { mode: "text", initialMessage: "say done" })).toBe(0);
	});
});
