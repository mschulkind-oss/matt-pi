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

/** Routine subagent custom message types that fold into Pi's collapsed activity summary instead of interrupting chat. */
export const ROUTINE_SUBAGENT_MESSAGE_TYPES: readonly string[] = [
	"subagent_control_notice",
	"subagent-notify",
	"subagent-incremental-child-notify",
	"subagent-wait-subscription",
	"subagent_steering_notice",
	"subagent-completion-unanswered",
	"subagent-completion-unhandled",
];

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Classify routine subagent notices so Pi folds them into collapsed activity groups (expandable with Ctrl+O). */
export function classifySubagentMessageActivity(
	message: ProducerMessage<unknown>,
): ProducerActivity | undefined {
	const customType = message.customType;
	if (!ROUTINE_SUBAGENT_MESSAGE_TYPES.includes(customType)) return undefined;
	const details = message.details;
	if (customType === "subagent_control_notice") {
		const event = isRecord(details) && isRecord(details.event) ? details.event : undefined;
		const agent = typeof event?.agent === "string" && event.agent.trim() ? event.agent.trim() : "subagent";
		const action = typeof event?.toolActionSummary === "string" && event.toolActionSummary.trim()
			? event.toolActionSummary.trim()
			: typeof event?.currentTool === "string" && event.currentTool.trim()
				? `tool '${event.currentTool.trim()}'`
				: undefined;
		const resolved = event?.reason === "tool_open_resolved";
		const elapsedMs = typeof event?.currentToolDurationMs === "number"
			? event.currentToolDurationMs
			: typeof event?.elapsedMs === "number"
				? event.elapsedMs
				: undefined;
		return {
			disposition: "activity",
			origin: "async",
			reason: "observation",
			label: action ? `${agent} · ${action}` : agent,
			status: resolved ? "completed" : "warning",
			...(elapsedMs !== undefined ? { elapsedMs } : {}),
		};
	}
	if (customType === "subagent-notify" || customType === "subagent-incremental-child-notify") {
		const runs = isRecord(details) && Array.isArray(details.runs) ? details.runs : undefined;
		const first = runs && runs.length === 1 && isRecord(runs[0]) ? runs[0] : undefined;
		const agent = typeof first?.agent === "string" ? first.agent : isRecord(details) && typeof details.agent === "string" ? details.agent : undefined;
		const hasFailed = runs?.some((r) => isRecord(r) && r.status === "failed")
			|| (isRecord(details) && details.status === "failed");
		return {
			disposition: "activity",
			origin: "async",
			reason: "observation",
			label: agent ? `subagent · ${agent}` : runs && runs.length > 1 ? `${runs.length} subagents` : "subagent",
			status: hasFailed ? "error" : "completed",
		};
	}
	if (customType === "subagent-wait-subscription") {
		const runId = isRecord(details) && typeof details.runId === "string" ? details.runId : undefined;
		const outcome = isRecord(details) && typeof details.outcome === "string" ? details.outcome : undefined;
		return {
			disposition: "activity",
			origin: "async",
			reason: "observation",
			label: runId ? `bg_wait · ${runId}` : "bg_wait",
			status: outcome === "failed" ? "error" : "completed",
		};
	}
	return {
		disposition: "activity",
		origin: "async",
		reason: "observation",
		label: customType.replace(/^subagent[_-]/, "subagent "),
		status: customType === "subagent_steering_notice" && isRecord(details) && details.state === "failed" ? "error" : "info",
	};
}
