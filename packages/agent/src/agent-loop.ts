/**
 * Agent loop that works with AgentMessage throughout.
 * Transforms to Message[] only at the LLM call boundary.
 */

import {
	type AssistantMessage,
	appendAssistantMessageDiagnostic,
	type ClientIdentity,
	EventStream,
	getCurrentTools,
	getToolStateChanges,
	mergeClientIdentity,
	normalizeContext,
	PI_ATTRIBUTION,
	type SystemMessage,
	type ToolResultMessage,
	type ToolStateChanges,
	toToolDeclaration,
	validateToolArguments,
} from "@earendil-works/pi-ai";
import { getDefaultStreamFn } from "./stream-fn.ts";
import { ThinkingRepetitionDetector } from "./thinking-repetition.ts";
import type {
	AgentContext,
	AgentEvent,
	AgentLoopConfig,
	AgentMessage,
	AgentTool,
	AgentToolCall,
	AgentToolCallOutcome,
	AgentToolResult,
	PrepareNextTurnContext,
	StreamFn,
} from "./types.ts";

export type AgentEventSink = (event: AgentEvent) => Promise<void> | void;

/**
 * Request identity of agent loops: pi-ai's defaults with `client: "pi-agent-core"` and provider attribution to pi.
 * `AgentLoopConfig.identity` overrides it field by field.
 */
export const DEFAULT_AGENT_IDENTITY: ClientIdentity = { attribution: PI_ATTRIBUTION, client: "pi-agent-core" };

/**
 * Start an agent loop with a new prompt message.
 * The prompt is added to the context and events are emitted for it.
 */
export function agentLoop(
	prompts: AgentMessage[],
	context: AgentContext,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
): EventStream<AgentEvent, AgentMessage[]> {
	const stream = createAgentStream();

	void runAgentLoop(
		prompts,
		context,
		config,
		async (event) => {
			stream.push(event);
		},
		signal,
		streamFn,
	).then((messages) => {
		stream.end(messages);
	});

	return stream;
}

/**
 * Continue an agent loop from the current context without adding a new message.
 * Used for retries - context already has user message or tool results.
 *
 * **Important:** The last message in context must convert to a `user` or `toolResult` message
 * via `convertToLlm`. If it doesn't, the LLM provider will reject the request.
 * This cannot be validated here since `convertToLlm` is only called once per turn.
 */
export function agentLoopContinue(
	context: AgentContext,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
): EventStream<AgentEvent, AgentMessage[]> {
	if (context.messages.length === 0) {
		throw new Error("Cannot continue: no messages in context");
	}

	if (context.messages[context.messages.length - 1].role === "assistant") {
		throw new Error("Cannot continue from message role: assistant");
	}

	const stream = createAgentStream();

	void runAgentLoopContinue(
		context,
		config,
		async (event) => {
			stream.push(event);
		},
		signal,
		streamFn,
	).then((messages) => {
		stream.end(messages);
	});

	return stream;
}

export async function runAgentLoop(
	prompts: AgentMessage[],
	context: AgentContext,
	config: AgentLoopConfig,
	emit: AgentEventSink,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
): Promise<AgentMessage[]> {
	const initialMessages = declareToolChanges(context, prompts);
	const newMessages: AgentMessage[] = [];
	const currentContext: AgentContext = { ...context, messages: [...context.messages] };

	await emit({ type: "agent_start" });
	await emit({ type: "turn_start" });
	await runLoop(currentContext, newMessages, config, signal, emit, streamFn ?? getDefaultStreamFn(), initialMessages);
	return newMessages;
}

export async function runAgentLoopContinue(
	context: AgentContext,
	config: AgentLoopConfig,
	emit: AgentEventSink,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
): Promise<AgentMessage[]> {
	if (context.messages.length === 0) {
		throw new Error("Cannot continue: no messages in context");
	}

	if (context.messages[context.messages.length - 1].role === "assistant") {
		throw new Error("Cannot continue from message role: assistant");
	}

	const newMessages: AgentMessage[] = [];
	const currentContext: AgentContext = { ...context };

	await emit({ type: "agent_start" });
	await emit({ type: "turn_start" });

	await runLoop(currentContext, newMessages, config, signal, emit, streamFn ?? getDefaultStreamFn());
	return newMessages;
}

/** Find calls in the last assistant batch that have no transcript result. */
export function getPendingToolCalls(
	messages: AgentMessage[],
): { assistant: AssistantMessage; toolCalls: AgentToolCall[] } | undefined {
	const assistantIndex = messages.findLastIndex((message) => message.role === "assistant");
	const assistant = messages[assistantIndex];
	if (assistant?.role !== "assistant" || assistant.stopReason !== "toolUse") return undefined;
	const completed = new Set(
		messages
			.slice(assistantIndex + 1)
			.filter((message) => message.role === "toolResult")
			.map((message) => message.toolCallId),
	);
	const toolCalls = assistant.content.filter(
		(part): part is AgentToolCall => part.type === "toolCall" && !completed.has(part.id),
	);
	return toolCalls.length > 0 ? { assistant, toolCalls } : undefined;
}

/** Finish an interrupted tool batch without admitting a provider request or new prompt. */
export async function runAgentPendingToolCalls(
	context: AgentContext,
	config: AgentLoopConfig,
	emit: AgentEventSink,
	signal: AbortSignal,
	streamFn: StreamFn,
): Promise<void> {
	const currentContext = { ...context, messages: [...context.messages] };
	await emit({ type: "agent_start" });
	await emit({ type: "turn_start" });
	await runLoop(currentContext, [], config, signal, emit, streamFn, [], true);
}

function createAgentStream(): EventStream<AgentEvent, AgentMessage[]> {
	return new EventStream<AgentEvent, AgentMessage[]>(
		(event: AgentEvent) => event.type === "agent_end",
		(event: AgentEvent) => (event.type === "agent_end" ? event.messages : []),
	);
}

/**
 * Main loop logic shared by agentLoop and agentLoopContinue.
 */
async function runLoop(
	initialContext: AgentContext,
	newMessages: AgentMessage[],
	initialConfig: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
	streamFunction: StreamFn,
	initialMessages: AgentMessage[] = [],
	pendingToolsOnly = false,
): Promise<void> {
	let currentContext = initialContext;
	let config = initialConfig;
	let lastCompletedTurn: PrepareNextTurnContext | undefined;
	let explicitContinuation = false;
	// Replay only unfinished calls from the latest assistant batch, before a new request.
	// Persisted results prevent completed side effects from running twice on resume.
	const pending = getPendingToolCalls(currentContext.messages);
	if (pending) {
		const { assistant, toolCalls: remaining } = pending;
		if (!config.shouldStop?.()) {
			const batch = await executeToolCalls(
				currentContext,
				{ ...assistant, content: remaining },
				config,
				signal,
				emit,
			);
			currentContext.messages.push(...batch.messages);
			newMessages.push(...batch.messages);
			if (batch.parked) {
				await emit({ type: "agent_end", messages: newMessages });
				return;
			}
			lastCompletedTurn = { message: assistant, toolResults: batch.messages, context: currentContext, newMessages };
			const decision = await config.finishTurn?.(lastCompletedTurn, signal);
			await emit({ type: "turn_end", message: assistant, toolResults: batch.messages });
			if (config.shouldStop?.() || signal?.aborted || batch.terminate || decision?.action === "end") {
				await emit({ type: "agent_end", messages: newMessages });
				return;
			}
		}
	}
	if (pendingToolsOnly) {
		await emit({ type: "agent_end", messages: newMessages });
		return;
	}
	if (!config.shouldStop?.()) {
		for (const message of initialMessages) {
			await emit({ type: "message_start", message });
			await emit({ type: "message_end", message });
			currentContext.messages.push(message);
			newMessages.push(message);
		}
	}
	// Check for steering messages at start (user may have typed while waiting)
	let pendingMessages: AgentMessage[] = config.shouldStop?.() ? [] : (await config.getSteeringMessages?.()) || [];

	// Outer loop: continues when queued follow-up messages arrive after agent would stop
	while (true) {
		let hasMoreToolCalls = true;

		// Inner loop: process tool calls and steering messages
		while (hasMoreToolCalls || pendingMessages.length > 0) {
			if (config.shouldStop?.()) {
				await emit({ type: "agent_end", messages: newMessages });
				return;
			}
			let preparedMessages: AgentMessage[] = [];
			if (lastCompletedTurn) {
				const nextTurnSnapshot = await config.prepareNextTurn?.(lastCompletedTurn);
				if (nextTurnSnapshot) {
					currentContext = nextTurnSnapshot.context ?? currentContext;
					preparedMessages = nextTurnSnapshot.messages ?? [];
					config = {
						...config,
						model: nextTurnSnapshot.model ?? config.model,
						reasoning:
							nextTurnSnapshot.thinkingLevel === undefined
								? config.reasoning
								: nextTurnSnapshot.thinkingLevel === "off"
									? undefined
									: nextTurnSnapshot.thinkingLevel,
					};
				}
				// Preparation can be long-running (for example, compaction). Pick up steering
				// queued while it ran. Only poll again if the earlier poll returned nothing;
				// otherwise one-at-a-time mode would deliver two messages in this turn.
				if (pendingMessages.length === 0) {
					pendingMessages = (await config.getSteeringMessages?.()) || [];
				}
				await emit({ type: "turn_start" });
			}

			// Process prepared and queued messages before the next assistant response.
			for (const message of declareToolChanges(currentContext, [...preparedMessages, ...pendingMessages])) {
				await emit({ type: "message_start", message });
				await emit({ type: "message_end", message });
				currentContext.messages.push(message);
				newMessages.push(message);
			}
			pendingMessages = [];

			const requestUpdate = await config.prepareRequest?.(
				{
					context: currentContext,
					model: config.model,
					thinkingLevel: config.reasoning ?? "off",
				},
				signal,
			);
			if (requestUpdate) {
				currentContext = requestUpdate.context ?? currentContext;
				config = {
					...config,
					model: requestUpdate.model ?? config.model,
					reasoning:
						requestUpdate.thinkingLevel === undefined
							? config.reasoning
							: requestUpdate.thinkingLevel === "off"
								? undefined
								: requestUpdate.thinkingLevel,
				};
			}

			// Stream assistant response
			const message = await streamAssistantResponse(currentContext, config, signal, emit, streamFunction);
			if (!message) {
				await emit({ type: "agent_end", messages: newMessages });
				return;
			}
			newMessages.push(message);

			if (message.stopReason === "error" || message.stopReason === "aborted") {
				lastCompletedTurn = {
					message,
					toolResults: [],
					context: currentContext,
					newMessages,
				};
				await config.finishTurn?.(lastCompletedTurn, signal);
				await emit({ type: "turn_end", message, toolResults: [] });
				await emit({ type: "agent_end", messages: newMessages });
				return;
			}

			// Check for tool calls
			const toolCalls = message.content.filter((c) => c.type === "toolCall");

			const toolResults: ToolResultMessage[] = [];
			hasMoreToolCalls = false;
			if (toolCalls.length > 0) {
				// A "length" stop means the output was cut off by the token limit, so
				// every tool call in the message may carry truncated arguments. Fail
				// them all instead of executing potentially borked calls.
				const executedToolBatch =
					message.stopReason === "length"
						? await failToolCallsFromTruncatedMessage(toolCalls, emit)
						: await executeToolCalls(currentContext, message, config, signal, emit);
				toolResults.push(...executedToolBatch.messages);
				hasMoreToolCalls = !executedToolBatch.terminate;

				for (const result of toolResults) {
					currentContext.messages.push(result);
					newMessages.push(result);
				}
				if (executedToolBatch.parked) {
					await emit({ type: "agent_end", messages: newMessages });
					return;
				}
			}

			lastCompletedTurn = {
				message,
				toolResults,
				context: currentContext,
				newMessages,
			};
			const decision = await config.finishTurn?.(lastCompletedTurn, signal);
			await emit({ type: "turn_end", message, toolResults });

			// An abort that cut the batch short ends the turn here. A request on the aborted
			// signal is one no one can use, and draining the steering queue into it would
			// hand the user's message to a turn that is already over; the session delivers
			// that queue with a fresh run instead.
			if (signal?.aborted) {
				// Preserve the terminal transcript entry without making another provider request
				// or carrying over the preceding response's usage and billing.
				const abortedMessage: AssistantMessage = {
					role: "assistant",
					api: message.api,
					provider: message.provider,
					model: message.model,
					content: [],
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "aborted",
					errorMessage: "Request was aborted",
					timestamp: Date.now(),
				};
				newMessages.push(abortedMessage);
				await emit({ type: "message_start", message: { ...abortedMessage } });
				await emit({ type: "message_end", message: abortedMessage });
				await emit({ type: "agent_end", messages: newMessages });
				return;
			}

			if (config.shouldStop?.() || decision?.action === "end") {
				await emit({ type: "agent_end", messages: newMessages });
				return;
			}

			explicitContinuation = decision?.action === "continue";
			pendingMessages = (await config.getSteeringMessages?.()) || [];
			if (hasMoreToolCalls || pendingMessages.length > 0) {
				explicitContinuation = false;
			}
		}

		// Agent would stop here. Check for follow-up messages.
		const followUpMessages = (await config.getFollowUpMessages?.()) || [];
		if (followUpMessages.length > 0) {
			// Set as pending so inner loop processes them
			explicitContinuation = false;
			pendingMessages = followUpMessages;
			continue;
		}

		// No natural request was selected, so fulfill the continuation decision with one context-only turn.
		if (explicitContinuation) {
			explicitContinuation = false;
			continue;
		}

		// No more messages, exit
		break;
	}

	await emit({ type: "agent_end", messages: newMessages });
}

/**
 * Declare tool loadout changes to the model.
 *
 * `context.tools` is what the runtime can execute; the transcript's system messages declare
 * what the model may call. Before each request the difference becomes `toolsAdded` and
 * `toolsRemoved` on a system message. When a pending system message exists, its tool fields
 * are treated as intent and replaced with the delta between the committed transcript and
 * the executable set, so replay always yields exactly `context.tools`. Otherwise a new
 * system message is inserted before the first non-system pending message.
 */
function declareToolChanges(context: AgentContext, pendingMessages: AgentMessage[]): AgentMessage[] {
	let systemIndex = -1;
	for (let i = pendingMessages.length - 1; i >= 0; i--) {
		if (pendingMessages[i].role === "system") {
			systemIndex = i;
			break;
		}
	}
	const pending = pendingMessages[systemIndex] as SystemMessage | undefined;
	const baseline = pending
		? pendingMessages.map((message, index) =>
				index === systemIndex ? withToolChanges(pending, NO_CHANGES) : message,
			)
		: pendingMessages;
	const changes = getToolStateChanges(
		getCurrentTools([...context.messages, ...baseline]),
		(context.tools ?? []).map(toToolDeclaration),
	);
	const unchanged = changes.toolsAdded.length === 0 && changes.toolsRemoved.length === 0;

	if (pending) {
		// Keep the caller's message object when it already declares no tool changes.
		if (unchanged && !pending.toolsAdded?.length && !pending.toolsRemoved?.length) return pendingMessages;
		return baseline.map((message, index) => (index === systemIndex ? withToolChanges(pending, changes) : message));
	}
	if (unchanged) return pendingMessages;
	const update = withToolChanges({ role: "system", content: "", timestamp: Date.now() }, changes);
	const insertIndex = pendingMessages.findIndex((message) => message.role !== "system");
	const index = insertIndex === -1 ? pendingMessages.length : insertIndex;
	return [...pendingMessages.slice(0, index), update, ...pendingMessages.slice(index)];
}

const NO_CHANGES: ToolStateChanges = { toolsAdded: [], toolsRemoved: [] };

/** Copy a system message with its tool fields replaced by `changes`; empty lists omit the field. */
function withToolChanges(message: SystemMessage, { toolsAdded, toolsRemoved }: ToolStateChanges): SystemMessage {
	const { toolsAdded: _added, toolsRemoved: _removed, ...rest } = message;
	return {
		...rest,
		...(toolsAdded.length > 0 ? { toolsAdded } : {}),
		...(toolsRemoved.length > 0 ? { toolsRemoved } : {}),
	};
}

// Startup extensions may append messages before a replayed result is persisted. Providers require
// all results of an assistant's tool calls immediately after that assistant message.
function orderToolResults(messages: AgentMessage[]): AgentMessage[] {
	const ordered: AgentMessage[] = [];
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index];
		if (message.role !== "assistant") {
			ordered.push(message);
			continue;
		}
		ordered.push(message);
		const ids = new Set(message.content.filter((part) => part.type === "toolCall").map((part) => part.id));
		if (ids.size === 0) continue;
		let end = index + 1;
		while (end < messages.length && messages[end].role !== "assistant") end++;
		const following = messages.slice(index + 1, end);
		ordered.push(...following.filter((item) => item.role === "toolResult" && ids.has(item.toolCallId)));
		ordered.push(...following.filter((item) => item.role !== "toolResult" || !ids.has(item.toolCallId)));
		index = end - 1;
	}
	return ordered;
}

function monotonicStamp(): number | undefined {
	const value = performance.now();
	return Number.isFinite(value) && value > 0 ? value : undefined;
}

function hasNonEmptyDelta(event: object): boolean {
	return (
		"delta" in event &&
		typeof (event as { delta?: unknown }).delta === "string" &&
		(event as { delta: string }).delta.length > 0
	);
}

function hasAnswerContent(message: AssistantMessage): boolean {
	return message.content.some((part) =>
		part.type === "text"
			? !!part.text
			: part.type === "toolCall"
				? !!part.name || (!!part.arguments && Object.keys(part.arguments).length > 0)
				: false,
	);
}

/**
 * Stream an assistant response from the LLM.
 * This is where AgentMessage[] gets transformed to Message[] for the LLM.
 */
async function streamAssistantResponse(
	context: AgentContext,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
	streamFunction: StreamFn,
): Promise<AssistantMessage | undefined> {
	// Apply context transform if configured (AgentMessage[] → AgentMessage[])
	let messages = context.messages;
	if (config.transformContext) {
		messages = await config.transformContext(messages, signal);
	}

	// Convert to LLM-compatible messages (AgentMessage[] → Message[])
	const llmMessages = await config.convertToLlm(orderToolResults(messages));

	const llmContext = normalizeContext({ messages: llmMessages });

	// Resolve API key (important for expiring tokens)
	const resolvedApiKey =
		(config.getApiKey ? await config.getApiKey(config.model.provider) : undefined) || config.apiKey;

	if (config.shouldStop?.()) return undefined;
	const requestStartedAt = Date.now();
	const requestStartedAtMs = monotonicStamp();
	await emit({
		type: "request_start",
		timestamp: requestStartedAt,
		...(requestStartedAtMs !== undefined ? { requestStartedAtMs } : {}),
	});
	if (config.shouldStop?.()) return undefined;
	const streamAbortController = new AbortController();
	const onExternalAbort = () => {
		streamAbortController.abort(signal?.reason);
	};
	if (signal) {
		if (signal.aborted) {
			streamAbortController.abort(signal.reason);
		} else {
			signal.addEventListener("abort", onExternalAbort, { once: true });
		}
	}

	try {
		const response = await streamFunction(config.model, llmContext, {
			...config,
			apiKey: resolvedApiKey,
			identity: mergeClientIdentity(DEFAULT_AGENT_IDENTITY, config.identity),
			signal: streamAbortController.signal,
		});
		// Record the requested level, whichever stream function answered.
		const result = async () =>
			Object.assign(await response.result(), { thinkingLevel: config.reasoning ?? "off", requestStartedAt });

		let partialMessage: AssistantMessage | null = null;
		let addedPartial = false;
		let thinkingDetector: ThinkingRepetitionDetector | null = null;
		let responseAtMs: number | undefined;
		let firstDeltaAtMs: number | undefined;
		let answerAtMs: number | undefined;
		let thinkingStartedAtMs: number | undefined;
		let thinkingEndedAtMs: number | undefined;
		const streamTimings = () => ({
			...(requestStartedAtMs !== undefined ? { requestStartedAtMs } : {}),
			...(responseAtMs !== undefined ? { responseAtMs } : {}),
			...(firstDeltaAtMs !== undefined ? { firstDeltaAtMs } : {}),
			...(answerAtMs !== undefined ? { answerAtMs } : {}),
			...(thinkingStartedAtMs !== undefined ? { thinkingStartedAtMs } : {}),
			...(thinkingEndedAtMs !== undefined ? { thinkingEndedAtMs } : {}),
		});

		for await (const event of response) {
			switch (event.type) {
				case "start":
					responseAtMs ??= monotonicStamp();
					partialMessage = { ...event.partial, requestStartedAt };
					context.messages.push(partialMessage);
					addedPartial = true;
					await emit({ type: "message_start", message: { ...partialMessage } });
					break;

				case "thinking_start":
					thinkingStartedAtMs ??= monotonicStamp();
					thinkingDetector = new ThinkingRepetitionDetector(config.thinkingRepetitionThreshold);
					if (partialMessage) {
						partialMessage = { ...event.partial, requestStartedAt };
						context.messages[context.messages.length - 1] = partialMessage;
						await emit({
							type: "message_update",
							assistantMessageEvent: event,
							message: { ...partialMessage },
							...streamTimings(),
						});
					}
					break;

				case "thinking_delta": {
					thinkingStartedAtMs ??= monotonicStamp();
					if (firstDeltaAtMs === undefined && hasNonEmptyDelta(event)) {
						firstDeltaAtMs = monotonicStamp();
					}
					if (partialMessage) {
						partialMessage = { ...event.partial, requestStartedAt };
						context.messages[context.messages.length - 1] = partialMessage;
						await emit({
							type: "message_update",
							assistantMessageEvent: event,
							message: { ...partialMessage },
							...streamTimings(),
						});
					}
					thinkingDetector ??= new ThinkingRepetitionDetector(config.thinkingRepetitionThreshold);
					const repetitionReason = thinkingDetector.push(event.delta);
					if (repetitionReason) {
						streamAbortController.abort(new Error(repetitionReason));
						const baseMessage = partialMessage ?? event.partial;
						const finalMessage: AssistantMessage = {
							...baseMessage,
							thinkingLevel: config.reasoning ?? "off",
							requestStartedAt,
							stopReason: "stop",
							abortReason: repetitionReason,
						};
						appendAssistantMessageDiagnostic(finalMessage, {
							type: "thinking_repetition_aborted",
							timestamp: Date.now(),
							details: { reason: repetitionReason },
						});
						const contentBlock = finalMessage.content[event.contentIndex];
						const thinkingContent = contentBlock?.type === "thinking" ? contentBlock.thinking : "";
						if (addedPartial) {
							context.messages[context.messages.length - 1] = finalMessage;
						} else {
							context.messages.push(finalMessage);
							await emit({ type: "message_start", message: { ...finalMessage } });
						}
						thinkingEndedAtMs = monotonicStamp();
						await emit({
							type: "message_update",
							assistantMessageEvent: {
								type: "thinking_end",
								contentIndex: event.contentIndex,
								content: thinkingContent,
								partial: { ...finalMessage },
							},
							message: { ...finalMessage },
							...streamTimings(),
						});
						await emit({ type: "message_end", message: finalMessage, ...streamTimings() });
						return finalMessage;
					}
					break;
				}

				case "thinking_end":
					thinkingDetector = null;
					thinkingEndedAtMs = monotonicStamp();
					if (partialMessage) {
						partialMessage = { ...event.partial, requestStartedAt };
						context.messages[context.messages.length - 1] = partialMessage;
						await emit({
							type: "message_update",
							assistantMessageEvent: event,
							message: { ...partialMessage },
							...streamTimings(),
						});
					}
					break;

				case "text_start":
				case "text_delta":
				case "text_end":
				case "toolcall_start":
				case "toolcall_delta":
				case "toolcall_end":
					if (firstDeltaAtMs === undefined && hasNonEmptyDelta(event)) {
						firstDeltaAtMs = monotonicStamp();
					}
					if (partialMessage) {
						partialMessage = { ...event.partial, requestStartedAt };
						if (answerAtMs === undefined && hasAnswerContent(partialMessage)) {
							answerAtMs = monotonicStamp();
						}
						context.messages[context.messages.length - 1] = partialMessage;
						await emit({
							type: "message_update",
							assistantMessageEvent: event,
							message: { ...partialMessage },
							...streamTimings(),
						});
					}
					break;

				case "done":
				case "error": {
					const finalMessage = await result();
					if (answerAtMs === undefined && hasAnswerContent(finalMessage)) {
						answerAtMs = monotonicStamp();
					}
					if (addedPartial) {
						context.messages[context.messages.length - 1] = finalMessage;
					} else {
						context.messages.push(finalMessage);
					}
					if (!addedPartial) {
						await emit({ type: "message_start", message: { ...finalMessage } });
					}
					await emit({ type: "message_end", message: finalMessage, ...streamTimings() });
					return finalMessage;
				}
			}
		}

		const finalMessage = await result();
		if (answerAtMs === undefined && hasAnswerContent(finalMessage)) {
			answerAtMs = monotonicStamp();
		}
		if (addedPartial) {
			context.messages[context.messages.length - 1] = finalMessage;
		} else {
			context.messages.push(finalMessage);
			await emit({ type: "message_start", message: { ...finalMessage } });
		}
		await emit({ type: "message_end", message: finalMessage, ...streamTimings() });
		return finalMessage;
	} finally {
		signal?.removeEventListener("abort", onExternalAbort);
	}
}

/**
 * Fail all tool calls from an assistant message that was truncated by the
 * output token limit. Streamed tool-call arguments are finalized with a
 * best-effort JSON salvage parser, so a truncated message can yield tool calls
 * whose arguments parse and validate but are silently incomplete. None of them
 * are safe to execute; report each as an error so the model can re-issue them.
 */
async function failToolCallsFromTruncatedMessage(
	toolCalls: AgentToolCall[],
	emit: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	const messages: ToolResultMessage[] = [];
	for (const toolCall of toolCalls) {
		await emit({
			type: "tool_execution_start",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
		});
		const finalized: FinalizedToolCallOutcome = {
			toolCall,
			result: createErrorToolResult(
				`Tool call "${toolCall.name}" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.`,
			),
			isError: true,
		};
		await emitToolExecutionEnd(finalized, emit);
		const toolResultMessage = createToolResultMessage(finalized);
		await emitToolResultMessage(toolResultMessage, emit);
		messages.push(toolResultMessage);
	}
	return { messages, terminate: false };
}

/**
 * Execute tool calls from an assistant message.
 */
async function executeToolCalls(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	const toolCalls = assistantMessage.content.filter((c) => c.type === "toolCall");
	const hasSequentialToolCall = toolCalls.some(
		(tc) => currentContext.tools?.find((t) => t.name === tc.name)?.executionMode === "sequential",
	);
	if (config.toolExecution === "sequential" || hasSequentialToolCall) {
		return executeToolCallsSequential(currentContext, assistantMessage, toolCalls, config, signal, emit);
	}
	return executeToolCallsParallel(currentContext, assistantMessage, toolCalls, config, signal, emit);
}

type ExecutedToolCallBatch = {
	messages: ToolResultMessage[];
	terminate: boolean;
	parked?: boolean;
};

async function executeToolCallsSequential(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	toolCalls: AgentToolCall[],
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	const finalizedCalls: FinalizedToolCallOutcome[] = [];
	const messages: ToolResultMessage[] = [];

	for (const toolCall of toolCalls) {
		if (config.shouldStop?.()) break;
		await emit({
			type: "tool_execution_start",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
		});

		const preparation = await prepareToolCall(currentContext, assistantMessage, toolCall, config, signal);
		let finalized: FinalizedToolCallOutcome;
		if (preparation.kind === "immediate") {
			finalized = {
				toolCall,
				result: preparation.result,
				isError: preparation.isError,
			};
		} else {
			const executed = await executePreparedToolCall(preparation, signal, emitToolExecutionUpdate(toolCall, emit));
			finalized = await finalizeExecutedToolCall(
				currentContext,
				assistantMessage,
				preparation,
				executed,
				config,
				signal,
			);
		}

		finalizedCalls.push(finalized);
		if (finalized.result.park) {
			await emit({ type: "parked", toolCallId: toolCall.id, toolName: toolCall.name });
		} else {
			await emitToolExecutionEnd(finalized, emit);
			const toolResultMessage = createToolResultMessage(finalized);
			await emitToolResultMessage(toolResultMessage, emit);
			messages.push(toolResultMessage);
		}
	}

	return {
		messages,
		terminate: shouldTerminateToolBatch(finalizedCalls),
		parked: finalizedCalls.some((call) => call.result.park === true),
	};
}

async function executeToolCallsParallel(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	toolCalls: AgentToolCall[],
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	const finalizedCalls: FinalizedToolCallEntry[] = [];

	for (const toolCall of toolCalls) {
		if (config.shouldStop?.()) break;
		await emit({
			type: "tool_execution_start",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
		});

		const preparation = await prepareToolCall(currentContext, assistantMessage, toolCall, config, signal);
		if (preparation.kind === "immediate") {
			const finalized = {
				toolCall,
				result: preparation.result,
				isError: preparation.isError,
			} satisfies FinalizedToolCallOutcome;
			await emitToolExecutionEnd(finalized, emit);
			finalizedCalls.push(finalized);
			continue;
		}

		finalizedCalls.push(async () => {
			if (signal?.aborted) {
				const finalized = {
					toolCall,
					result: createErrorToolResult("Operation aborted"),
					isError: true,
				} satisfies FinalizedToolCallOutcome;
				await emitToolExecutionEnd(finalized, emit);
				return finalized;
			}
			const executed = await executePreparedToolCall(preparation, signal, emitToolExecutionUpdate(toolCall, emit));
			const finalized = await finalizeExecutedToolCall(
				currentContext,
				assistantMessage,
				preparation,
				executed,
				config,
				signal,
			);
			if (finalized.result.park) {
				await emit({ type: "parked", toolCallId: toolCall.id, toolName: toolCall.name });
			} else {
				await emitToolExecutionEnd(finalized, emit);
			}
			return finalized;
		});
	}

	const orderedFinalizedCalls = await Promise.all(
		finalizedCalls.map((entry) => (typeof entry === "function" ? entry() : Promise.resolve(entry))),
	);
	const messages: ToolResultMessage[] = [];
	for (const finalized of orderedFinalizedCalls) {
		if (finalized.result.park) continue;
		const toolResultMessage = createToolResultMessage(finalized);
		await emitToolResultMessage(toolResultMessage, emit);
		messages.push(toolResultMessage);
	}

	return {
		messages,
		terminate: shouldTerminateToolBatch(orderedFinalizedCalls),
		parked: orderedFinalizedCalls.some((call) => call.result.park === true),
	};
}

type PreparedToolCall = {
	kind: "prepared";
	toolCall: AgentToolCall;
	tool: AgentTool<any>;
	args: unknown;
};

type ImmediateToolCallOutcome = {
	kind: "immediate";
	result: AgentToolResult<any>;
	isError: boolean;
};

type ExecutedToolCallOutcome = {
	result: AgentToolResult<any>;
	isError: boolean;
	durationMs: number;
};

type FinalizedToolCallOutcome = AgentToolCallOutcome;

/** The `beforeToolCall` and `afterToolCall` hooks of {@link AgentLoopConfig}, and its `missingToolError`. */
export type ToolCallHooks = Pick<AgentLoopConfig, "beforeToolCall" | "afterToolCall" | "missingToolError">;

type ToolUpdateSink = (partialResult: AgentToolResult<any>) => Promise<void> | void;

type FinalizedToolCallEntry = FinalizedToolCallOutcome | (() => Promise<FinalizedToolCallOutcome>);

function shouldTerminateToolBatch(finalizedCalls: FinalizedToolCallOutcome[]): boolean {
	return finalizedCalls.length > 0 && finalizedCalls.every((finalized) => finalized.result.terminate === true);
}

function prepareToolCallArguments(tool: AgentTool<any>, toolCall: AgentToolCall): AgentToolCall {
	if (!tool.prepareArguments) {
		return toolCall;
	}
	const preparedArguments = tool.prepareArguments(toolCall.arguments);
	if (preparedArguments === toolCall.arguments) {
		return toolCall;
	}
	return {
		...toolCall,
		arguments: preparedArguments as Record<string, any>,
	};
}

async function prepareToolCall(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	toolCall: AgentToolCall,
	config: ToolCallHooks,
	signal: AbortSignal | undefined,
	tools: readonly AgentTool<any>[] = currentContext.tools ?? [],
): Promise<PreparedToolCall | ImmediateToolCallOutcome> {
	// Once aborted, skip preparation and the hooks; callers still record this result, so no call
	// is left without one (#9986).
	if (signal?.aborted) {
		return {
			kind: "immediate",
			result: createErrorToolResult("Operation aborted"),
			isError: true,
		};
	}
	const tool = tools.find((t) => t.name === toolCall.name);
	if (!tool) {
		return {
			kind: "immediate",
			result: createErrorToolResult(config.missingToolError?.(toolCall) ?? `Tool ${toolCall.name} not found`),
			isError: true,
		};
	}

	try {
		const preparedToolCall = prepareToolCallArguments(tool, toolCall);
		const validatedArgs = validateToolArguments(tool, preparedToolCall);
		if (config.beforeToolCall) {
			const beforeResult = await config.beforeToolCall(
				{
					assistantMessage,
					toolCall,
					args: validatedArgs,
					context: currentContext,
				},
				signal,
			);
			if (signal?.aborted) {
				return {
					kind: "immediate",
					result: createErrorToolResult("Operation aborted"),
					isError: true,
				};
			}
			if (beforeResult?.block) {
				const result = createErrorToolResult(beforeResult.reason || "Tool execution was blocked");
				if (beforeResult.terminate === true) {
					result.terminate = true;
				}
				return {
					kind: "immediate",
					result,
					isError: true,
				};
			}
		}
		return {
			kind: "prepared",
			toolCall,
			tool,
			args: validatedArgs,
		};
	} catch (error) {
		return {
			kind: "immediate",
			result: createErrorToolResult(error instanceof Error ? error.message : String(error)),
			isError: true,
		};
	}
}

function emitToolExecutionUpdate(toolCall: AgentToolCall, emit: AgentEventSink): ToolUpdateSink {
	return (partialResult) =>
		emit({
			type: "tool_execution_update",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
			partialResult,
		});
}

/** Options for {@link runToolCall}. */
export interface RunToolCallOptions extends ToolCallHooks {
	/** Tools the call resolves against. */
	tools: readonly AgentTool<any>[];
	/** Passed to the hooks as the message that issued the call. */
	assistantMessage: AssistantMessage;
	/** Passed to the hooks as the current agent context. */
	context: AgentContext;
	signal?: AbortSignal;
	onUpdate?: ToolUpdateSink;
}

/**
 * Run one tool call through the same steps as a model-issued call: argument preparation, schema
 * validation, `beforeToolCall`, execution, and `afterToolCall`. Emits no events and adds no
 * messages. Tools that call other tools use this so the hooks (for example permission checks)
 * apply to those calls too.
 *
 * Never rejects for tool failures: an aborted `signal`, unknown tools, validation errors, blocked
 * calls, and thrown errors come back as `isError: true`. An aborted `signal` is checked first,
 * before the hooks run.
 */
export async function runToolCall(toolCall: AgentToolCall, options: RunToolCallOptions): Promise<AgentToolCallOutcome> {
	const { assistantMessage, context, signal } = options;
	const preparation = await prepareToolCall(context, assistantMessage, toolCall, options, signal, options.tools);
	if (preparation.kind === "immediate") {
		return { toolCall, result: preparation.result, isError: preparation.isError };
	}
	const executed = await executePreparedToolCall(preparation, signal, options.onUpdate ?? (() => {}));
	return finalizeExecutedToolCall(context, assistantMessage, preparation, executed, options, signal);
}

type ToolSettlement =
	| { kind: "result"; result: AgentToolResult<any> }
	| { kind: "failed"; error: unknown }
	| { kind: "aborted" };

/**
 * Await a tool's own settlement, or return as soon as `signal` aborts.
 *
 * The promise passed in is already running. Its rejection is observed here, so a tool that
 * fails after the abort cut the wait does not surface as an unhandled rejection.
 */
async function settleToolOrAbort(
	execution: Promise<AgentToolResult<any>>,
	signal: AbortSignal | undefined,
): Promise<ToolSettlement> {
	const settled: Promise<ToolSettlement> = execution.then(
		(result) => ({ kind: "result", result }),
		(error) => ({ kind: "failed", error }),
	);
	if (!signal) return settled;
	if (signal.aborted) {
		// A tool can abort synchronously and already have settled when execute returns.
		// Let that outcome win without waiting for a tool whose promise is still pending.
		return Promise.race([settled, Promise.resolve().then(() => ({ kind: "aborted" as const }))]);
	}
	let onAbort: (() => void) | undefined;
	const aborted = new Promise<ToolSettlement>((resolve) => {
		onAbort = () => resolve({ kind: "aborted" });
		signal.addEventListener("abort", onAbort, { once: true });
	});
	try {
		return await Promise.race([settled, aborted]);
	} finally {
		if (onAbort) signal.removeEventListener("abort", onAbort);
	}
}

async function executePreparedToolCall(
	prepared: PreparedToolCall,
	signal: AbortSignal | undefined,
	onUpdate: ToolUpdateSink,
): Promise<ExecutedToolCallOutcome> {
	const updateEvents: Promise<void>[] = [];
	let acceptingUpdates = true;
	const startedAt = performance.now();
	const elapsed = () => Math.round(performance.now() - startedAt);

	try {
		// The tool receives the run's signal, but nothing forces it to return when the signal
		// fires: a foreground command or a dispatch keeps running. Awaiting it unconditionally
		// is what held a cancelled turn, the send-now status line and every queued message
		// behind one long call, so the abort ends the wait here and the batch is cut short.
		// The tool promise keeps running; it is observed so a late rejection is not unhandled.
		const settlement = await settleToolOrAbort(
			prepared.tool.execute(prepared.toolCall.id, prepared.args as never, signal, (partialResult) => {
				if (!acceptingUpdates) return;
				updateEvents.push(Promise.resolve(onUpdate(partialResult)));
			}),
			signal,
		);
		const durationMs = elapsed();
		acceptingUpdates = false;
		await Promise.all(updateEvents);
		if (settlement.kind === "aborted") {
			return { result: createErrorToolResult("Operation aborted"), isError: true, durationMs };
		}
		if (settlement.kind === "failed") {
			return {
				result: createErrorToolResult(
					settlement.error instanceof Error ? settlement.error.message : String(settlement.error),
				),
				isError: true,
				durationMs,
			};
		}
		return { result: settlement.result, isError: settlement.result.isError === true, durationMs };
	} catch (error) {
		const durationMs = elapsed();
		acceptingUpdates = false;
		await Promise.all(updateEvents);
		return {
			result: createErrorToolResult(error instanceof Error ? error.message : String(error)),
			isError: true,
			durationMs,
		};
	} finally {
		acceptingUpdates = false;
	}
}

async function finalizeExecutedToolCall(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	prepared: PreparedToolCall,
	executed: ExecutedToolCallOutcome,
	config: ToolCallHooks,
	signal: AbortSignal | undefined,
): Promise<FinalizedToolCallOutcome> {
	let result = executed.result;
	let isError = executed.isError;

	if (result.park) return { toolCall: prepared.toolCall, result, isError, durationMs: executed.durationMs };

	if (config.afterToolCall) {
		try {
			const afterResult = await config.afterToolCall(
				{
					assistantMessage,
					toolCall: prepared.toolCall,
					args: prepared.args,
					result,
					isError,
					context: currentContext,
				},
				signal,
			);
			if (afterResult) {
				// Structured content not replaced along with the content may no longer match it.
				const structuredContent =
					afterResult.structuredContent ?? (afterResult.content ? undefined : result.structuredContent);
				result = {
					...result,
					content: afterResult.content ?? result.content,
					details: afterResult.details ?? result.details,
					usage: afterResult.usage ?? result.usage,
					terminate: afterResult.terminate ?? result.terminate,
				};
				if (structuredContent === undefined) delete result.structuredContent;
				else result.structuredContent = structuredContent;
				isError = afterResult.isError ?? isError;
			}
		} catch (error) {
			result = createErrorToolResult(error instanceof Error ? error.message : String(error));
			isError = true;
		}
	}

	return {
		toolCall: prepared.toolCall,
		result,
		isError,
		durationMs: executed.durationMs,
	};
}

function createErrorToolResult(message: string): AgentToolResult<any> {
	return {
		content: [{ type: "text", text: message }],
		details: {},
	};
}

async function emitToolExecutionEnd(finalized: FinalizedToolCallOutcome, emit: AgentEventSink): Promise<void> {
	await emit({
		type: "tool_execution_end",
		toolCallId: finalized.toolCall.id,
		toolName: finalized.toolCall.name,
		result: finalized.result,
		isError: finalized.isError,
		...(finalized.durationMs === undefined ? {} : { durationMs: finalized.durationMs }),
	});
}

function createToolResultMessage(finalized: FinalizedToolCallOutcome): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: finalized.toolCall.id,
		toolName: finalized.toolCall.name,
		// Untyped tools (JS extensions) can return results without content; normalize
		// so the null never enters session history or provider payloads.
		content: finalized.result.content ?? [],
		details: finalized.result.details,
		usage: finalized.result.usage,
		isError: finalized.isError,
		...(finalized.durationMs === undefined ? {} : { durationMs: finalized.durationMs }),
		timestamp: Date.now(),
	};
}

async function emitToolResultMessage(toolResultMessage: ToolResultMessage, emit: AgentEventSink): Promise<void> {
	await emit({ type: "message_start", message: toolResultMessage });
	await emit({ type: "message_end", message: toolResultMessage });
}
