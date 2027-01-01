import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, MessageRenderer } from "@earendil-works/pi-coding-agent";

export type ProducerMessage<T> = Parameters<MessageRenderer<T>>[0];

/** Structural compatibility with the accepted public SDK; old peer declarations lack activity registration. */
export type ProducerActivity = {
	disposition: "activity";
	origin: "async" | "workflow" | "supervisor";
	reason: "observation" | "receipt" | "event";
	label: string;
	summary?: string;
	status: "info" | "warning" | "error" | "running" | "completed" | "cancelled";
	elapsedMs?: number;
} | {
	disposition: "communication";
	origin: "async" | "workflow" | "supervisor";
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

const OBSERVATION_SUBAGENT_ACTIONS = new Set(["list", "guide", "models", "status", "get", "children.list", "debug.run"]);
const RECEIPT_SUBAGENT_ACTIONS = new Set(["resume", "steer", "stop", "interrupt", "dismiss"]);

function toolActivityStatus(input: ProducerToolActivityInput<unknown, unknown>): "info" | "error" | "running" | "completed" {
	return input.isError ? "error" : input.result && !input.isPartial ? "completed" : input.executionStarted ? "running" : "info";
}

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function shortRunId(value: unknown): string | undefined {
	const id = nonEmptyString(value);
	return id ? id.slice(0, 8) : undefined;
}

function shortRunIds(value: unknown): string | undefined {
	if (!Array.isArray(value)) return undefined;
	const ids = value.map(shortRunId).filter((id): id is string => Boolean(id));
	return ids.length ? ids.join(", ") : undefined;
}

function namedField(value: unknown, key: string): string | undefined {
	return isRecord(value) ? nonEmptyString(value[key]) : undefined;
}

function joinSummary(parts: ReadonlyArray<string | undefined>): string | undefined {
	const joined = parts.filter((part): part is string => Boolean(part)).join(" · ").trim();
	return joined ? joined.slice(0, 160) : undefined;
}

/** Classify routine subagent lookups and async launches for compact transcript grouping. */
export function classifySubagentActivity(
	input: ProducerToolActivityInput<Record<string, unknown> | undefined, unknown>,
): ProducerActivity | undefined {
	const args = input.args;
	if (!args || typeof args !== "object") return undefined;
	const action = nonEmptyString(args.action);
	if (action === "reply") {
		return {
			disposition: "communication",
			origin: "supervisor",
			reason: "dialogue",
		};
	}
	if (action && OBSERVATION_SUBAGENT_ACTIONS.has(action)) {
		return {
			disposition: "activity",
			origin: "async",
			reason: "observation",
			label: `subagent ${action}`,
			status: toolActivityStatus(input),
		};
	}
	if (action && RECEIPT_SUBAGENT_ACTIONS.has(action)) {
		return {
			disposition: "activity",
			origin: "async",
			reason: "receipt",
			label: `subagent ${action}`,
			status: toolActivityStatus(input),
		};
	}
	const isAsyncLaunch = args.async === true
		|| (args.async !== false && (Boolean(nonEmptyString(args.agent)) || Array.isArray(args.tasks)));
	if (isAsyncLaunch && !action && !input.isError) {
		const agent = nonEmptyString(args.agent);
		const label = Array.isArray(args.tasks)
			? `subagent · parallel ×${args.tasks.length}`
			: agent
				? `subagent · ${agent}`
				: "subagent";
		return {
			disposition: "activity",
			origin: "async",
			reason: "receipt",
			label: label.slice(0, 160),
			status: toolActivityStatus(input),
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
		status: toolActivityStatus(input),
	};
}

export const SUBAGENT_REPLY_TOOL_NAME = "subagent_reply";

/** Supervisor replies are human-visible dialogue, never hidden inside routine activity counts. */
export function classifySubagentReplyActivity(): ProducerActivity {
	return {
		disposition: "communication",
		origin: "supervisor",
		reason: "dialogue",
	};
}

interface TypedSubagentToolRule {
	origin: "async" | "workflow" | "supervisor";
	reason: (args: Record<string, unknown> | undefined) => "observation" | "receipt";
	summary?: (args: Record<string, unknown> | undefined) => string | undefined;
}

const TYPED_SUBAGENT_TOOL_RULES: Readonly<Record<string, TypedSubagentToolRule>> = {
	subagent_status: {
		origin: "async",
		reason: () => "observation",
		summary: (args) => joinSummary([shortRunId(args?.id), nonEmptyString(args?.view)]),
	},
	subagent_agents: {
		origin: "async",
		reason: () => "observation",
		summary: (args) => joinSummary([
			nonEmptyString(args?.agent),
			nonEmptyString(args?.search) ? `search ${nonEmptyString(args?.search)}` : undefined,
		]),
	},
	subagent_wait: {
		origin: "async",
		reason: () => "receipt",
		summary: (args) => joinSummary([shortRunId(args?.id) ?? (args?.all === true ? "all" : undefined)]),
	},
	subagent_steer: {
		origin: "async",
		reason: () => "receipt",
		summary: (args) => joinSummary([shortRunId(args?.id)]),
	},
	subagent_resume: {
		origin: "async",
		reason: () => "receipt",
		summary: (args) => joinSummary([shortRunId(args?.id)]),
	},
	subagent_stop: {
		origin: "async",
		reason: () => "receipt",
		summary: (args) => joinSummary([args?.interrupt === true ? "interrupt" : undefined, shortRunIds(args?.ids)]),
	},
	subagent_dismiss: {
		origin: "async",
		reason: () => "receipt",
		summary: (args) => joinSummary([shortRunIds(args?.ids)]),
	},
	subagent_workflow: {
		origin: "workflow",
		reason: (args) => (args?.validate === true ? "observation" : "receipt"),
		summary: (args) => joinSummary([
			nonEmptyString(args?.file) ?? nonEmptyString(args?.name) ?? (args?.script !== undefined ? "(script)" : undefined),
			args?.validate === true ? "validate" : undefined,
		]),
	},
	subagent_schedule: {
		origin: "workflow",
		reason: (args) => {
			const op = nonEmptyString(args?.op);
			return op === "list" || op === "show" || op === "history" ? "observation" : "receipt";
		},
		summary: (args) => joinSummary([nonEmptyString(args?.op), nonEmptyString(args?.name) ?? shortRunId(args?.id)]),
	},
	subagent_mission: {
		origin: "workflow",
		reason: (args) => {
			const op = nonEmptyString(args?.op);
			return op === "list" || op === "show" ? "observation" : "receipt";
		},
		summary: (args) => joinSummary([nonEmptyString(args?.op), nonEmptyString(args?.missionId) ?? namedField(args?.mission, "title")]),
	},
	subagent_lane: {
		origin: "async",
		reason: (args) => (nonEmptyString(args?.op) === "status" ? "observation" : "receipt"),
		summary: (args) => joinSummary([nonEmptyString(args?.op), nonEmptyString(args?.laneId)]),
	},
	subagent_worktree: {
		origin: "async",
		reason: (args) => (nonEmptyString(args?.op) === "cleanup" && nonEmptyString(args?.mode) === "plan" ? "observation" : "receipt"),
		summary: (args) => joinSummary([nonEmptyString(args?.op), nonEmptyString(args?.mode), nonEmptyString(args?.repo)]),
	},
	subagent_agent_edit: {
		origin: "async",
		reason: () => "receipt",
		summary: (args) => joinSummary([nonEmptyString(args?.op), nonEmptyString(args?.agent) ?? namedField(args?.config, "name")]),
	},
	subagent_refine: {
		origin: "async",
		reason: (args) => (nonEmptyString(args?.op) === "show" ? "observation" : "receipt"),
		summary: (args) => joinSummary([nonEmptyString(args?.op), nonEmptyString(args?.agent)]),
	},
	subagent_watchdog: {
		origin: "supervisor",
		reason: (args) => {
			const op = nonEmptyString(args?.op);
			return op === "status" || op === "recommend-model" ? "observation" : "receipt";
		},
		summary: (args) => joinSummary([nonEmptyString(args?.op), nonEmptyString(args?.model) ?? nonEmptyString(args?.scope)]),
	},
	subagent_inspector: {
		origin: "async",
		reason: (args) => {
			const op = nonEmptyString(args?.op);
			return op === "status" || op === "command" ? "observation" : "receipt";
		},
		summary: (args) => joinSummary([nonEmptyString(args?.op), shortRunId(args?.id)]),
	},
	subagent_project: {
		origin: "async",
		reason: (args) => (nonEmptyString(args?.op) === "status" ? "observation" : "receipt"),
		summary: (args) => joinSummary([nonEmptyString(args?.op), nonEmptyString(args?.cwd)]),
	},
	subagent_spawn_budget: {
		origin: "supervisor",
		reason: () => "receipt",
		summary: (args) => (typeof args?.additional === "number" ? `+${args.additional}` : undefined),
	},
	subagent_child_command: {
		origin: "async",
		reason: (args) => (nonEmptyString(args?.op) === "status" ? "observation" : "receipt"),
		summary: (args) => joinSummary([nonEmptyString(args?.op), shortRunId(args?.id)]),
	},
};

/** v0.91.0 typed subagent tool names classified into routine transcript activity (excludes communication tools). */
export const TYPED_SUBAGENT_ACTIVITY_TOOLS: readonly string[] = Object.keys(TYPED_SUBAGENT_TOOL_RULES);

/** Classify any v0.91.0 typed subagent tool (including subagent_reply as communication). */
export function classifyTypedSubagentToolActivity(
	toolName: string,
	input: ProducerToolActivityInput<Record<string, unknown> | undefined, unknown>,
): ProducerActivity | undefined {
	if (toolName === SUBAGENT_REPLY_TOOL_NAME) return classifySubagentReplyActivity();
	const rule = TYPED_SUBAGENT_TOOL_RULES[toolName];
	if (!rule) return undefined;
	const args = isRecord(input.args) ? input.args : undefined;
	const summary = rule.summary?.(args);
	return {
		disposition: "activity",
		origin: rule.origin,
		reason: rule.reason(args),
		label: toolName,
		...(summary ? { summary } : {}),
		status: toolActivityStatus(input),
	};
}

/** Routine subagent custom message types that fold into Pi's collapsed activity summary instead of interrupting chat.
 * Note: "subagent_control_notice" is registered exclusively by registerControlNoticeActivity() in control-notices.ts. */
export const ROUTINE_SUBAGENT_MESSAGE_TYPES: readonly string[] = [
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

/**
 * Thin hook called once from src/extension/index.ts to register transcript activity folding
 * when the host Pi SDK exposes registerToolActivity / registerMessageActivity.
 */
export function registerSubagentActivity(pi: ExtensionAPI): void {
	const api = pi as unknown as ProducerActivityAPI;
	// Legacy tool names retained for resumed pre-v0.91.0 transcripts.
	api.registerToolActivity?.("subagent", (input) => classifySubagentActivity(input as ProducerToolActivityInput<Record<string, unknown> | undefined, unknown>));
	api.registerToolActivity?.("bg_wait", (input) => classifyBgWaitActivity(input as ProducerToolActivityInput<Record<string, unknown> | undefined, unknown>));
	// v0.91.0 typed tools: supervisor replies remain visible communication; routine tools fold with clear categories.
	api.registerToolActivity?.(SUBAGENT_REPLY_TOOL_NAME, () => classifySubagentReplyActivity());
	for (const toolName of TYPED_SUBAGENT_ACTIVITY_TOOLS) {
		api.registerToolActivity?.(toolName, (input) =>
			classifyTypedSubagentToolActivity(toolName, input as ProducerToolActivityInput<Record<string, unknown> | undefined, unknown>),
		);
	}
	for (const customType of ROUTINE_SUBAGENT_MESSAGE_TYPES) {
		api.registerMessageActivity?.(customType, (message) => classifySubagentMessageActivity(message));
	}
}
