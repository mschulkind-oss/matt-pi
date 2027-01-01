/**
 * Print mode (single-shot): Send prompts, output result, exit.
 *
 * Used for:
 * - `pi -p "prompt"` - text output
 * - `pi --mode json "prompt"` - JSON event stream
 */

import type { AssistantMessage, AudioContent, ImageContent } from "@earendil-works/pi-ai";
import { SessionStoppedError } from "../core/agent-session.ts";
import type { AgentSessionRuntime } from "../core/agent-session-runtime.ts";
import { flushRawStdout, waitForRawStdoutBackpressure, writeRawStdout } from "../core/output-guard.ts";
import { formatLoopDetected } from "../core/repeated-tool-calls.ts";
import { killTrackedDetachedChildren } from "../utils/shell.ts";
import { writeDiagnosticsToStderr } from "./diagnostics-stderr.ts";
import { toJsonEvent } from "./json-event.ts";

/**
 * Options for print mode.
 */
export interface PrintModeOptions {
	/** Output mode: "text" for final response only, "json" for all events */
	mode: "text" | "json";
	/** Array of additional prompts to send after initialMessage */
	messages?: string[];
	/** First message to send (may contain @file content) */
	initialMessage?: string;
	/** Images to attach to the initial message */
	initialImages?: ImageContent[];
	/** Audio attachments for the initial message */
	initialAudios?: AudioContent[];
	/** The launch names a saved session; continue its work if there is no new prompt. */
	resumeWithoutPrompt?: boolean;
}

/**
 * Run in print (single-shot) mode.
 * Sends prompts to the agent and outputs the result.
 */
export async function runPrintMode(runtimeHost: AgentSessionRuntime, options: PrintModeOptions): Promise<number> {
	const { mode, messages = [], initialMessage, initialImages, initialAudios } = options;
	let exitCode = 0;
	let session = runtimeHost.session;
	let requestedModel = false;
	let keepAlive: ReturnType<typeof setInterval> | undefined;
	// Check the saved transcript before session_start extensions append messages to it.
	let canResumeFromToolResult =
		options.resumeWithoutPrompt && session.agent.state.messages.at(-1)?.role === "toolResult";
	let unsubscribe: (() => void) | undefined;
	let unsubscribeBackpressure: (() => void) | undefined;
	let disposing: Promise<void> | undefined;
	// SIGTERM/SIGHUP received so far. Only a repeated signal forces exit during disposal.
	let signalCount = 0;
	const signalCleanupHandlers: Array<() => void> = [];
	let stopRequested = false;
	let resolveStop = () => {};
	const stopped = new Promise<void>((resolve) => {
		resolveStop = resolve;
	});

	// Callers share one disposal, so a signal during the final disposal waits for it to finish.
	const disposeRuntime = (): Promise<void> => {
		disposing ??= (async () => {
			unsubscribe?.();
			unsubscribeBackpressure?.();
			await runtimeHost.dispose();
		})();
		return disposing;
	};

	const registerSignalHandlers = (): void => {
		if (process.platform !== "win32") {
			const handler = () => {
				if (stopRequested) return;
				stopRequested = true;
				session.agent.requestStop();
				resolveStop();
			};
			process.on("SIGUSR1", handler);
			signalCleanupHandlers.push(() => process.off("SIGUSR1", handler));
		}
		const signals: NodeJS.Signals[] = ["SIGTERM", "SIGHUP"];

		for (const signal of signals) {
			const exitCode = signal === "SIGHUP" ? 129 : 143;
			const handler = () => {
				signalCount++;
				killTrackedDetachedChildren();
				if (signalCount > 1) process.exit(exitCode);
				void disposeRuntime().finally(async () => {
					process.exit(exitCode);
				});
			};
			process.on(signal, handler);
			signalCleanupHandlers.push(() => process.off(signal, handler));
		}
	};

	const canContinue = () => !stopRequested && !session.parked;
	const hasExtensionWork = () =>
		!stopRequested &&
		// A parked tool returns control to the caller, but finish recording the turn that parked it.
		(session.hasPrintExtensionDeliveries || (!session.parked && session.extensionRunner.hasSessionHolds()));
	const waitForWork = (work: Promise<void>) => {
		// A pending promise alone does not keep Node alive. This interval does not decide when work ends.
		keepAlive ??= setInterval(() => {}, 60_000);
		return Promise.race([work, stopped]);
	};
	const waitForExtensionWork = () =>
		waitForWork(
			session.hasPrintExtensionDeliveries
				? session.waitForPrintExtensionDeliveries()
				: session.extensionRunner.waitForSessionHolds(),
		);

	registerSignalHandlers();

	runtimeHost.setRebindSession(async () => {
		await rebindSession();
		writeDiagnosticsToStderr(runtimeHost.takeUnreportedDiagnostics());
	});

	const rebindSession = async (): Promise<void> => {
		session = runtimeHost.session;
		session.sessionManager.setDehydrateOnCompaction(true);
		if (stopRequested) session.agent.requestStop();
		// Subscribe before binding so events emitted by session_start handlers (e.g. appended entries) reach the JSON output.
		unsubscribe?.();
		unsubscribeBackpressure?.();
		unsubscribe = session.subscribe((event) => {
			if (event.type === "request_start") requestedModel = true;
			if (mode === "json") {
				writeRawStdout(`${JSON.stringify(toJsonEvent(event))}\n`);
			} else if (event.type === "loop_detected") {
				console.error(formatLoopDetected(event));
			}
		});
		unsubscribeBackpressure =
			mode === "json"
				? session.agent.subscribe(async () => {
						await waitForRawStdoutBackpressure();
					})
				: undefined;
		await session.bindExtensions({
			mode: mode === "json" ? "json" : "print",
			commandContextActions: {
				waitForIdle: () => session.waitForIdle(),
				newSession: async (newSessionOptions) => runtimeHost.newSession(newSessionOptions),
				fork: async (entryId, forkOptions) => {
					const result = await runtimeHost.fork(entryId, forkOptions);
					return { cancelled: result.cancelled };
				},
				navigateTree: async (targetId, navigateOptions) => {
					const result = await session.navigateTree(targetId, {
						summarize: navigateOptions?.summarize,
						customInstructions: navigateOptions?.customInstructions,
						replaceInstructions: navigateOptions?.replaceInstructions,
						label: navigateOptions?.label,
					});
					return { cancelled: result.cancelled };
				},
				switchSession: async (sessionPath, switchOptions) => {
					return runtimeHost.switchSession(sessionPath, switchOptions);
				},
				reload: async () => {
					await session.reload();
				},
			},
			onError: (err) => {
				console.error(`Extension error (${err.extensionPath}): ${err.error}`);
			},
		});
	};

	try {
		if (mode === "json") {
			const header = session.sessionManager.getHeader();
			if (header) {
				writeRawStdout(`${JSON.stringify(header)}\n`);
			}
		}

		await rebindSession();

		if (options.resumeWithoutPrompt && !initialMessage && messages.length === 0) {
			// Join admitted startup sends first: a wake can replay the calls and continue itself.
			// A hold prevents refusal, not replay; the tool may itself release the hold.
			while (canContinue() && !requestedModel) {
				if (session.hasPrintExtensionDeliveries) {
					await waitForWork(session.waitForPrintExtensionDeliveries());
				} else if (session.agent.hasPendingToolCalls()) {
					await session.replayPendingToolCallsForPrintResume();
					canResumeFromToolResult = true;
					// Replay settlement can admit a wake that continues the model itself. Recheck
					// requests and deliveries before attempting the implicit continuation.
				} else if (canResumeFromToolResult || !hasExtensionWork()) {
					await session.resumeWithoutPrompt(canResumeFromToolResult);
					break;
				} else {
					// Detached startup must take a hold before returning from its hook.
					await waitForExtensionWork();
				}
			}
		} else {
			const prompts = initialMessage ? [initialMessage, ...messages] : messages;
			for (const [index, message] of prompts.entries()) {
				const promptOptions =
					initialMessage && index === 0 ? { images: initialImages, audios: initialAudios } : undefined;
				if (options.resumeWithoutPrompt) {
					// Await admitted sends through agent_settled and any deferred continuation.
					// Do not wait for holds here: those extensions may need this prompt to proceed.
					while (!stopRequested && session.hasPrintExtensionDeliveries) {
						await waitForWork(session.waitForPrintExtensionDeliveries());
					}
				}
				if (!canContinue()) break;
				if (options.resumeWithoutPrompt) await session.promptForPrintResume(message, promptOptions);
				else if (promptOptions) await session.prompt(message, promptOptions);
				else await session.prompt(message);
			}
		}

		while (hasExtensionWork()) await waitForExtensionWork();
		if (stopRequested || session.parked) {
			await session.waitForIdle();
			return 0;
		}

		// Both text and json modes must return a non-zero exit code when the terminal
		// assistant message failed (stopReason "error") or was aborted without an
		// explicit stop/park request (handled above with exit code 0). In json mode,
		// the terminal message is already emitted on stdout as NDJSON, so stderr stays
		// silent; text mode prints the error message or assistant text.
		const state = session.state;
		const lastMessage = state.messages[state.messages.length - 1];

		if (lastMessage?.role === "assistant") {
			const assistantMsg = lastMessage as AssistantMessage;
			if (assistantMsg.stopReason === "error" || assistantMsg.stopReason === "aborted") {
				if (mode === "text") {
					console.error(assistantMsg.errorMessage || `Request ${assistantMsg.stopReason}`);
				}
				exitCode = 1;
			} else if (mode === "text") {
				for (const content of assistantMsg.content) {
					if (content.type === "text") {
						writeRawStdout(`${content.text}\n`);
					}
				}
				if (assistantMsg.stopReason === "length") {
					console.error("Response was truncated: the model reached its output token limit.");
					exitCode = 1;
				}
			}
		}

		return exitCode;
	} catch (error: unknown) {
		// A fresh prompt that cannot start must report its error even if a hold needs that turn.
		if (options.resumeWithoutPrompt) {
			while (hasExtensionWork()) await waitForExtensionWork();
		}
		if (stopRequested && error instanceof SessionStoppedError) return 0;
		const message = error instanceof Error ? error.message : String(error);
		if (mode === "json") writeRawStdout(`${JSON.stringify({ type: "error", message })}\n`);
		else console.error(message);
		return 1;
	} finally {
		clearInterval(keepAlive);
		// Keep the signal handlers until disposal is done: without one, a signal would kill the
		// process mid-dispose (for example during a pending MCP token refresh).
		await disposeRuntime();
		for (const cleanup of signalCleanupHandlers) {
			cleanup();
		}
		await flushRawStdout();
	}
}
