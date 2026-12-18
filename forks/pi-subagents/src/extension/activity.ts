import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, MessageRenderer } from "@earendil-works/pi-coding-agent";

export type ProducerMessage<T> = Parameters<MessageRenderer<T>>[0];

/** Structural compatibility with the accepted public SDK; old peer declarations lack activity registration. */
export type ProducerActivity = {
	disposition: "activity";
	origin: "async" | "supervisor";
	reason: "observation" | "receipt";
	label: string;
	status: "info" | "warning" | "error" | "running" | "completed" | "cancelled";
	elapsedMs?: number;
} | {
	disposition: "communication";
	origin: "async" | "supervisor";
	reason: "actionable" | "infrastructure" | "dialogue";
};

export interface ProducerToolActivityInput<TArgs, TDetails> {
	readonly args: TArgs;
	readonly result?: AgentToolResult<TDetails>;
	readonly toolCallId: string;
	readonly cwd: string;
	readonly argsComplete: boolean;
	readonly executionStarted: boolean;
	readonly isPartial: boolean;
	readonly isError: boolean;
}

export interface ProducerCompactHints { label?: string; summary?: string; error?: string; status?: "info" | "warning" | "error"; }

export interface ProducerActivityAPI extends Pick<ExtensionAPI, "sendMessage"> {
	registerMessageHints?<T>(type: string, provider: (message: ProducerMessage<T>) => ProducerCompactHints | undefined): void;
	registerEntryActivity?<T>(type: string, provider: (entry: { readonly data?: T }) => ProducerActivity | undefined): () => void;
	registerEntryHints?<T>(type: string, provider: (entry: { readonly data?: T }) => ProducerCompactHints | undefined): void;
	registerMessageActivity?<T>(type: string, provider: (message: ProducerMessage<T>) => ProducerActivity | undefined): () => void;
	registerToolActivity?<TArgs, TDetails>(name: string, provider: (input: ProducerToolActivityInput<TArgs, TDetails>) => ProducerActivity | undefined): () => void;
}

const ROUTINE_SUBAGENT_ACTIONS = new Set(["list", "guide", "models", "status", "resume", "steer", "stop", "interrupt"]);

/** Classify routine subagent lookups and async launches for compact transcript grouping. */
export function classifySubagentActivity(
	input: ProducerToolActivityInput<Record<string, unknown> | undefined, unknown>,
): ProducerActivity | undefined {
	const args = input.args;
	if (!args || typeof args !== "object") return undefined;
	const action = typeof args.action === "string" ? args.action : undefined;
	if (action && ROUTINE_SUBAGENT_ACTIONS.has(action)) {
		return {
			disposition: "activity",
			origin: "async",
			reason: "receipt",
			label: `subagent ${action}`,
			status: input.isError ? "error" : input.result && !input.isPartial ? "completed" : input.executionStarted ? "running" : "info",
		};
	}
	if (args.async === true && !action && !input.isError) {
		const agent = typeof args.agent === "string" && args.agent.trim() ? args.agent.trim() : undefined;
		return {
			disposition: "activity",
			origin: "async",
			reason: "receipt",
			label: agent ? `subagent · ${agent}` : "subagent",
			status: input.result && !input.isPartial ? "completed" : input.executionStarted ? "running" : "info",
		};
	}
	return undefined;
}

/** Classify bg_wait calls as routine async receipts for compact transcript grouping. */
export function classifyBgWaitActivity(
	input: ProducerToolActivityInput<Record<string, unknown> | undefined, unknown>,
): ProducerActivity {
	return {
		disposition: "activity",
		origin: "async",
		reason: "receipt",
		label: "bg_wait",
		status: input.isError ? "error" : input.result && !input.isPartial ? "completed" : input.executionStarted ? "running" : "info",
	};
}
