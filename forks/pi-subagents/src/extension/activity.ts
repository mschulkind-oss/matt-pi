import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, MessageRenderer } from "@earendil-works/pi-coding-agent";

export type ProducerMessage<T> = Parameters<MessageRenderer<T>>[0];

/** Structural compatibility with the accepted public SDK; old peer declarations lack activity registration. */
export type ProducerActivity = {
	disposition: "activity";
	origin: "async" | "supervisor";
	reason: "observation" | "receipt";
	label: string;
	status: "info" | "error";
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
