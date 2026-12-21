import {
	type ActivityState,
	type ControlConfig,
	type ControlEvent,
	type ControlEventType,
	type ControlNotificationChannel,
	type ResolvedControlConfig,
	type WorkflowLaneMode,
} from "../../shared/types.ts";
import { isToolTimeoutExempt } from "./tool-timeout.ts";
import { createHash } from "node:crypto";
import { previewDisplayText } from "../../shared/display-text.ts";
import { toolCall } from "../../shared/tool-call.ts";

const CONTROL_EVENT_TYPES: ControlEventType[] = ["active_long_running", "needs_attention"];
const CONTROL_NOTIFICATION_CHANNELS: ControlNotificationChannel[] = ["event", "async", "intercom"];
/**
 * `active_long_running` is the "this child has held a tool open for 240 s" notice, and by its own
 * wording elapsed time does not prove a stuck command: a test suite, a build and a dev server all
 * trip it while doing exactly what they were asked, and it wakes the parent each time. It is off by
 * default, and a caller can still ask for it per launch or through the `control` config. The
 * genuine-attention signal keeps its default.
 */
const DEFAULT_NOTIFY_ON: ControlEventType[] = ["needs_attention"];
export const CHECK_IN_INTERVAL_MS = 30 * 60_000;
// Matches the 60-character command preview the runners store for an open tool call, so a notice grows by at most one short line.
const CONTROL_TOOL_ARGS_PREVIEW_CHARS = 60;

export const DEFAULT_CONTROL_CONFIG: ResolvedControlConfig = {
	enabled: true,
	needsAttentionAfterMs: 60_000,
	needsAttentionAfterMsIsExplicit: false,
	activeNoticeAfterMs: 240_000,
	failedToolAttemptsBeforeAttention: 3,
	notifyOn: DEFAULT_NOTIFY_ON,
	notifyChannels: CONTROL_NOTIFICATION_CHANNELS,
};

function parsePositiveInt(value: unknown): number | undefined {
	if (typeof value !== "number") return undefined;
	if (!Number.isFinite(value) || !Number.isInteger(value) || value < 1) return undefined;
	return value;
}

function parseControlList<T extends string>(value: unknown, allowed: readonly T[]): T[] | undefined {
	if (!Array.isArray(value)) return undefined;
	if (value.length === 0) return [];
	const allowedSet = new Set(allowed);
	const parsed = value.filter((entry): entry is T => typeof entry === "string" && allowedSet.has(entry as T));
	return parsed.length > 0 ? Array.from(new Set(parsed)) : undefined;
}

export function resolveControlConfig(
	globalConfig?: ControlConfig,
	override?: ControlConfig,
): ResolvedControlConfig {
	const enabled = override?.enabled ?? globalConfig?.enabled ?? DEFAULT_CONTROL_CONFIG.enabled;
	const overrideNeedsAttentionAfterMs = parsePositiveInt(override?.needsAttentionAfterMs);
	const globalNeedsAttentionAfterMs = parsePositiveInt(globalConfig?.needsAttentionAfterMs);
	const globalNeedsAttentionAfterMsIsExplicit = (globalConfig as Partial<ResolvedControlConfig> | undefined)?.needsAttentionAfterMsIsExplicit ?? globalNeedsAttentionAfterMs !== undefined;
	const needsAttentionAfterMs = overrideNeedsAttentionAfterMs
		?? globalNeedsAttentionAfterMs
		?? DEFAULT_CONTROL_CONFIG.needsAttentionAfterMs;
	const needsAttentionAfterMsIsExplicit = overrideNeedsAttentionAfterMs !== undefined
		|| globalNeedsAttentionAfterMsIsExplicit;
	const activeNoticeAfterMs = parsePositiveInt(override?.activeNoticeAfterMs)
		?? parsePositiveInt(globalConfig?.activeNoticeAfterMs)
		?? DEFAULT_CONTROL_CONFIG.activeNoticeAfterMs;
	const activeNoticeAfterTurns = parsePositiveInt(override?.activeNoticeAfterTurns)
		?? parsePositiveInt(globalConfig?.activeNoticeAfterTurns);
	const activeNoticeAfterTokens = parsePositiveInt(override?.activeNoticeAfterTokens)
		?? parsePositiveInt(globalConfig?.activeNoticeAfterTokens);
	const failedToolAttemptsBeforeAttention = parsePositiveInt(override?.failedToolAttemptsBeforeAttention)
		?? parsePositiveInt(globalConfig?.failedToolAttemptsBeforeAttention)
		?? DEFAULT_CONTROL_CONFIG.failedToolAttemptsBeforeAttention;
	const notifyOn = parseControlList(override?.notifyOn, CONTROL_EVENT_TYPES)
		?? parseControlList(globalConfig?.notifyOn, CONTROL_EVENT_TYPES)
		?? DEFAULT_CONTROL_CONFIG.notifyOn;
	const notifyChannels = parseControlList(override?.notifyChannels, CONTROL_NOTIFICATION_CHANNELS)
		?? parseControlList(globalConfig?.notifyChannels, CONTROL_NOTIFICATION_CHANNELS)
		?? DEFAULT_CONTROL_CONFIG.notifyChannels;
	return {
		enabled,
		needsAttentionAfterMs,
		needsAttentionAfterMsIsExplicit,
		activeNoticeAfterMs,
		activeNoticeAfterTurns,
		activeNoticeAfterTokens,
		failedToolAttemptsBeforeAttention,
		notifyOn: [...notifyOn],
		notifyChannels: [...notifyChannels],
	};
}

function scaledNeedsAttentionAfterMs(config: ResolvedControlConfig, thinking?: string | false): number {
	if (config.needsAttentionAfterMsIsExplicit !== false) return config.needsAttentionAfterMs;
	switch (thinking) {
		case "medium":
			return config.needsAttentionAfterMs * 2;
		case "high":
			return config.needsAttentionAfterMs * 5;
		case "xhigh":
		case "max":
			return config.needsAttentionAfterMs * 10;
		default:
			return config.needsAttentionAfterMs;
	}
}

export function deriveActivityState(input: {
	config: ResolvedControlConfig;
	startedAt: number;
	lastActivityAt?: number;
	turnCount?: number;
	currentTool?: string;
	thinking?: string | false;
	now?: number;
}): ActivityState | undefined {
	if (!input.config.enabled || input.currentTool || (input.turnCount ?? 0) === 0) return undefined;
	const now = input.now ?? Date.now();
	const lastActivity = input.lastActivityAt ?? input.startedAt;
	const ageMs = Math.max(0, now - lastActivity);
	return ageMs > scaledNeedsAttentionAfterMs(input.config, input.thinking) ? "needs_attention" : undefined;
}

export function shouldEmitOpenToolAttention(input: {
	config: ResolvedControlConfig;
	currentTool?: string;
	currentToolStartedAt?: number;
	now?: number;
}): boolean {
	if (!input.config.enabled || !input.currentTool || input.currentToolStartedAt === undefined) return false;
	if (isToolTimeoutExempt(input.currentTool)) return false;
	const now = input.now ?? Date.now();
	return Math.max(0, now - input.currentToolStartedAt) >= input.config.activeNoticeAfterMs;
}

export function buildControlEvent(input: {
	type?: ControlEventType;
	from?: ActivityState;
	to: ActivityState;
	runId: string;
	agent: string;
	index?: number;
	ts?: number;
	lastActivityAt?: number;
	message?: string;
	reason?: ControlEvent["reason"];
	turns?: number;
	tokens?: number;
	toolCount?: number;
	currentTool?: string;
	toolCallId?: string;
	hasCommandController?: boolean;
	currentToolDurationMs?: number;
	currentPath?: string;
	currentToolArgs?: string;
	laneKey?: string;
	laneMode?: WorkflowLaneMode;
	toolCommand?: string;
	toolActionSummary?: string;
	toolOutputTail?: string[];
	toolOutputGrowing?: boolean;
	toolOutputStallMs?: number;
	elapsedMs?: number;
	recentFailureSummary?: string;
	workflowKey?: string;
	phase?: string;
	label?: string;
	taskPreview?: string;
}): ControlEvent {
	const ts = input.ts ?? Date.now();
	const type = input.type ?? (input.to === "active_long_running" ? "active_long_running" : "needs_attention");
	const elapsedMs = input.elapsedMs ?? (input.lastActivityAt ? Math.max(0, ts - input.lastActivityAt) : undefined);
	const elapsedSeconds = elapsedMs !== undefined ? Math.floor(elapsedMs / 1000) : undefined;
	const message = input.message ?? (type === "active_long_running"
		? `${input.agent} is still active but long-running`
		: elapsedSeconds !== undefined
			? `${input.agent} needs attention (no observed activity for ${elapsedSeconds}s)`
			: `${input.agent} needs attention`);
	return {
		type,
		...(input.from ? { from: input.from } : {}),
		to: input.to,
		ts,
		runId: input.runId,
		agent: input.agent,
		...(input.index !== undefined ? { index: input.index } : {}),
		message,
		reason: input.reason ?? (type === "active_long_running" ? "active_long_running" : "idle"),
		...(input.turns !== undefined ? { turns: input.turns } : {}),
		...(input.tokens !== undefined ? { tokens: input.tokens } : {}),
		...(input.toolCount !== undefined ? { toolCount: input.toolCount } : {}),
		...(input.currentTool ? { currentTool: input.currentTool } : {}),
		...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
		...(input.hasCommandController !== undefined ? { hasCommandController: input.hasCommandController } : {}),
		...(input.currentToolDurationMs !== undefined ? { currentToolDurationMs: input.currentToolDurationMs } : {}),
		...(input.currentPath ? { currentPath: input.currentPath } : {}),
		...(input.currentToolArgs ? { currentToolArgs: previewDisplayText(input.currentToolArgs, CONTROL_TOOL_ARGS_PREVIEW_CHARS) } : {}),
		...(input.laneKey ? { laneKey: input.laneKey } : {}),
		...(input.laneMode ? { laneMode: input.laneMode } : {}),
		...(input.toolCommand ? { toolCommand: previewDisplayText(input.toolCommand, 2000) } : {}),
		...(input.toolActionSummary ? { toolActionSummary: previewDisplayText(input.toolActionSummary, 120) } : {}),
		...(input.toolOutputTail ? { toolOutputTail: input.toolOutputTail.slice(-10).map((line) => previewDisplayText(line, 500)) } : {}),
		...(input.toolOutputGrowing !== undefined ? { toolOutputGrowing: input.toolOutputGrowing } : {}),
		...(input.toolOutputStallMs !== undefined ? { toolOutputStallMs: Math.max(0, Math.floor(input.toolOutputStallMs)) } : {}),
		...(elapsedMs !== undefined ? { elapsedMs } : {}),
		...(input.recentFailureSummary ? { recentFailureSummary: input.recentFailureSummary } : {}),
		...(input.workflowKey ? { workflowKey: input.workflowKey } : {}),
		...(input.phase ? { phase: input.phase } : {}),
		...(input.label ? { label: input.label } : {}),
		...(input.taskPreview ? { taskPreview: previewDisplayText(input.taskPreview, 160) } : {}),
	};
}

export function shouldNotifyControlEvent(config: ResolvedControlConfig, event: ControlEvent): boolean {
	return config.enabled && config.notifyOn.includes(event.type);
}

/**
 * Stable card key for one lane and tool call. Ticks refresh the posted card in place,
 * so this key must not move with elapsed time or output; resolution is a separate key
 * so the runner admits it exactly once. Every other reason keeps its context hash.
 */
export function openToolAttentionKey(event: Pick<ControlEvent, "type" | "reason" | "runId" | "index" | "toolCallId" | "currentTool">): string | undefined {
	if (event.type !== "needs_attention") return undefined;
	if (event.reason !== "tool_open_threshold" && event.reason !== "tool_open_resolved") return undefined;
	if (!event.runId) return undefined;
	return `${event.runId}:${event.index ?? "-"}:${event.toolCallId ?? event.currentTool ?? "tool"}`;
}

export function controlNotificationKey(event: ControlEvent, childIntercomTarget?: string): string {
	const childKey = childIntercomTarget ?? (event.index !== undefined ? `${event.runId}:${event.index}` : event.runId);
	if (event.type === "needs_attention" && (event.reason === "tool_open_threshold" || event.reason === "tool_open_resolved")) {
		const callKey = event.toolCallId ?? event.currentTool ?? "tool";
		return `${childKey}:${event.type}:${event.reason}:${callKey}`;
	}
	const contextHash = createHash("sha256").update(formatControlNudge(event)).digest("hex").slice(0, 8);
	const callKey = event.reason === "tool_open_threshold" && event.toolCallId ? `:${event.toolCallId}` : event.reason === "check_in" ? `:${event.elapsedMs ?? event.ts}` : "";
	return `${childKey}:${event.type}:${event.reason ?? "idle"}${callKey}:${contextHash}`;
}

export function claimControlNotification(config: ResolvedControlConfig, event: ControlEvent, seenKeys: Set<string>, childIntercomTarget?: string): boolean {
	if (!shouldNotifyControlEvent(config, event)) return false;
	const key = controlNotificationKey(event, childIntercomTarget);
	if (seenKeys.has(key)) return false;
	seenKeys.add(key);
	return true;
}

function formatLongRunningFacts(event: ControlEvent): string | undefined {
	const facts: string[] = [];
	if (event.elapsedMs !== undefined) facts.push(`elapsed ${Math.floor(Math.max(0, event.elapsedMs) / 1000)}s`);
	if (event.turns !== undefined) facts.push(`${event.turns} turns`);
	if (event.tokens !== undefined) facts.push(`${event.tokens} tokens`);
	if (event.toolCount !== undefined) facts.push(`${event.toolCount} tools`);
	if (event.currentTool) facts.push(`tool ${event.currentTool}${event.currentToolDurationMs !== undefined ? ` ${Math.floor(Math.max(0, event.currentToolDurationMs) / 1000)}s` : ""}`);
	if (event.currentPath) facts.push(`path ${event.currentPath}`);
	return facts.length > 0 ? facts.join(" | ") : undefined;
}

/** Plain-language summary of what an open tool call is doing; the raw command stays on the event for the expanded view. */
export function summarizeToolAction(tool: string | undefined, command?: string, path?: string): string {
	const summary = summarizeToolActionUnbounded(tool, command, path);
	return previewDisplayText(summary, 120);
}

function summarizeToolActionUnbounded(tool: string | undefined, command?: string, path?: string): string {
	if (tool !== undefined && tool !== "bash") {
		if (path) {
			if (tool === "read") return `reading ${path}`;
			if (tool === "edit" || tool === "write") return `editing ${path}`;
			if (tool === "glob" || tool === "grep") return `searching ${path}`;
			return `running ${tool} ${path}`;
		}
		return `running ${tool}`;
	}
	const segment = mainCommandSegment(command ?? "");
	if (!segment) return path ? `running ${tool ?? "tool"} at ${path}` : `running ${tool ?? "tool"}`;
	const testTarget = testRunnerTarget(segment);
	if (testTarget !== undefined) return testTarget;
	const buildMatch = /^(npm|pnpm|yarn|bun)\s+run\s+(\S+)/.exec(segment);
	if (buildMatch) return `building (${buildMatch[1]} run ${buildMatch[2]})`;
	if (/\btsc\b/.test(segment)) return "typechecking";
	if (/^make\b/.test(segment)) return "building (make)";
	const gitMatch = /^git\s+(\S+)/.exec(segment);
	if (gitMatch) {
		const verb = gitMatch[1]!;
		if (verb === "status") return "checking git status";
		if (verb === "log") return "reading git log";
		if (verb === "diff") return "reviewing git diff";
		return `running git ${verb}`;
	}
	const sleepMatch = /^sleep\s+(\S+)/.exec(segment);
	if (sleepMatch) return `waiting ${sleepMatch[1]}s`;
	const runMatch = /^(node|bun|deno|python3?|ruby|bash|sh)\s+(\S+)/.exec(segment);
	if (runMatch) return `running ${runMatch[2]}`;
	const searchMatch = /^(rg|grep|fd|find)\b/.exec(segment);
	if (searchMatch) {
		const pattern = segment.split(/\s+/).slice(1).find((token) => !token.startsWith("-"));
		return pattern ? `searching for ${pattern}` : `searching (${searchMatch[1]})`;
	}
	if (/(--watch\b|\bwatch\b|tail\s+-f|\bserve\b|dev-server|npm\s+run\s+dev)/.test(segment)) return "watching (may never return)";
	return `running \`${previewDisplayText(segment, 60)}\``;
}

/** Strip `VAR=x` prefixes and `cd dir &&` lead-ins, then keep the main `&&` segment. */
function mainCommandSegment(command: string): string {
	let rest = command.trim();
	rest = rest.replace(/^(?:cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*&&\s*)+/, "").trim();
	rest = rest.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)+/, "").trim();
	rest = rest.replace(/^(?:sudo|time|nohup)\s+/, "").trim();
	return rest.split("&&")[0]!.trim();
}

/** A test-runner invocation and its target file or suite, or undefined when it is not one. */
function testRunnerTarget(segment: string): string | undefined {
	const runner = /^((npm|pnpm|yarn|bun|npx)\s+(test|vitest|jest|mocha|playwright|cypress|cucumber)|(pytest|vitest|jest|mocha|playwright|rspec|gotestsum)|cargo\s+test|go\s+test)\b/.exec(segment);
	if (!runner) return undefined;
	const rest = segment.slice(runner[0].length).trim();
	const tokens = rest.split(/\s+/).filter((token) => token.length > 0 && token !== "--" && !token.startsWith("-"));
	const target = tokens.find((token) => token.includes("/") || /\.(test|spec)\.[a-z]+$/.test(token) || /_test\.(go|py|rs)$/.test(token))
		?? tokens.find((token) => token !== "run" && token !== "exec");
	return target ? `running ${target}` : "running test suite";
}

/** Lane clause for the attention card: the lane role and item id when known, else the task label. */
export function formatOpenToolLane(event: { laneMode?: string; laneKey?: string; label?: string }): string | undefined {
	const parts: string[] = [];
	if (event.laneMode) parts.push(`${event.laneMode} lane`);
	if (event.laneKey) parts.push(`item ${event.laneKey}`);
	else if (event.label) parts.push(event.label);
	return parts.length > 0 ? parts.join(" · ") : undefined;
}

export function formatControlNudge(event: ControlEvent): string {
	const scope = event.label ?? event.phase ?? event.workflowKey ?? event.taskPreview;
	if (event.recentFailureSummary) return previewDisplayText(`Resolve the recent failure${scope ? ` for ${scope}` : ""}: ${event.recentFailureSummary}. Report the smallest next step or ask for a decision.`, 160);
	if (event.currentTool || event.currentPath) {
		const current = [event.currentTool ? `tool ${event.currentTool}` : undefined, event.currentPath ? `path ${event.currentPath}` : undefined].filter(Boolean).join(" at ");
		const action = event.reason === "tool_open_threshold" && event.toolActionSummary ? ` (${event.toolActionSummary})` : "";
		return previewDisplayText(`Check ${current}${action}${scope ? ` for ${scope}` : ""}. Report the smallest next step or ask for a decision.`, 160);
	}
	if (scope) return previewDisplayText(`Continue ${scope}. Report the smallest next step or ask for a decision.`, 160);
	return "What are you blocked on? Reply with the smallest next step or ask for a decision.";
}

/** Lane, action, command and output-tail lines shared by the open and resolved tool cards. */
function openToolSections(event: ControlEvent): string[] {
	const laneClause = formatOpenToolLane(event);
	const laneLine = laneClause && event.label && event.laneKey ? `${laneClause} · ${event.label}` : (laneClause ?? event.label);
	const tail = event.toolOutputTail ?? [];
	const outputHead = event.toolOutputGrowing === true
		? `Output: growing · last ${tail.length} line${tail.length === 1 ? "" : "s"}:`
		: event.toolOutputStallMs !== undefined
			? `Output: no output for ${Math.floor(Math.max(0, event.toolOutputStallMs) / 1000)}s · last ${tail.length} line${tail.length === 1 ? "" : "s"}:`
			: undefined;
	const outputLines = outputHead
		? [outputHead, ...(tail.length > 0 ? tail.map((line) => `> ${line}`) : ["(no output captured yet)"])]
		: [];
	return [
		...(laneLine ? [`Lane: ${laneLine}`] : []),
		...(event.toolActionSummary ? [`Action: ${event.toolActionSummary}`] : []),
		...(event.toolCommand ? [`Command: ${event.toolCommand}`] : []),
		...outputLines,
	];
}

export function formatControlNoticeMessage(event: ControlEvent, childIntercomTarget?: string): string {
	if (event.reason === "check_in") {
		const id = event.runId.slice(0, 8);
		return `${event.agent} ${id} has been running ${Math.round((event.elapsedMs ?? 0) / 60_000)} min. Check it: ${toolCall("subagent_status", { id })}; steer or stop it if it's stuck.`;
	}
	const runTarget = event.runId;
	const nudgeMessage = formatControlNudge(event);
	const steerCommand = toolCall("subagent_steer", { id: runTarget, message: nudgeMessage, index: event.index });
	const nestedResumeCommand = toolCall("subagent_resume", { id: runTarget, message: nudgeMessage });
	const facts = formatLongRunningFacts(event);
	const head = (title: string) => [
		`${title}: ${event.agent}`,
		`Run: ${runTarget}${event.index !== undefined ? ` step ${event.index + 1}` : ""}`,
		`Signal: ${event.message}`,
		facts ? `Facts: ${facts}` : undefined,
	];
	const status = `Status: ${toolCall("subagent_status", { id: runTarget })}`;
	const interrupt = `Interrupt: ${toolCall("subagent_stop", { ids: [runTarget], interrupt: true })}`;
	const lines = (items: Array<string | undefined>) => items.filter((line): line is string => Boolean(line)).join("\n");
	if (event.type === "active_long_running") {
		return lines([
			...head("Subagent active but long-running"),
			"Hint: Inspect status first. Use steer for a top-level live async child, routed resume for a live nested child, or resume to revive a paused/completed/failed child.",
			`Top-level live async nudge: ${steerCommand}`,
			`Routed live nested nudge: ${nestedResumeCommand}`,
			childIntercomTarget ? `Direct intercom target: ${childIntercomTarget}` : undefined,
			status,
			interrupt,
		]);
	}

	if (event.reason === "tool_open_resolved") {
		const totalSeconds = event.currentToolDurationMs !== undefined ? Math.floor(Math.max(0, event.currentToolDurationMs) / 1000) : undefined;
		return lines([
			...head("Subagent open tool resolved"),
			...openToolSections(event),
			`Outcome: tool call ended${totalSeconds !== undefined ? ` after ${totalSeconds}s` : ""}.`,
		]);
	}

	if (event.reason === "tool_open_threshold" && event.currentTool === "bash") {
		const command = (label: string, op: string) => `${label}: ${toolCall("subagent_child_command", { op, id: runTarget, index: event.index, toolCallId: event.toolCallId })}`;
		return lines([
			...head("Subagent needs attention"),
			event.currentToolArgs ? `Running: ${event.currentToolArgs}` : undefined,
			...openToolSections(event),
			"Hint: Inspect the running command and recent output before nudging. A queued steer does not cancel an in-flight bash call. A dev server or watch command may intentionally never return. Elapsed time alone does not prove the command is stuck.",
			"Recovery: For a local Pi child explicitly granted subagent_command, yield a needed persistent command or cancel the exact incorrect command, then steer the child. Query the command's status to confirm the result. If command controls are unavailable, inspect partial changes and interruption scope before interrupt/resume; interrupt is run-scoped and may affect siblings.",
			...(event.toolCallId && event.hasCommandController ? [command("Command", "status"), command("Yield", "yield"), command("Cancel", "cancel")] : []),
			status,
			`Transcript: ${toolCall("subagent_status", { id: runTarget, view: "transcript", index: event.index })}`,
		]);
	}

	const supervisorHint = event.reason === "supervisor_request"
		? "Supervisor request: reply to the pending request. If subagent_status lists no child question, check intercom pending because an external intercom tool may own the request."
		: undefined;
	return lines([
		...head("Subagent needs attention"),
		event.recentFailureSummary ? `Recent failures: ${event.recentFailureSummary}` : undefined,
		supervisorHint,
		"Hint: Inspect status first unless the run is clearly blocked. Use steer for a top-level live async child, routed resume for a live nested child, or resume to revive a paused/completed/failed child.",
		`Top-level live async nudge: ${steerCommand}`,
		`Routed live nested nudge: ${nestedResumeCommand}`,
		childIntercomTarget ? `Direct intercom target: ${childIntercomTarget}` : undefined,
		status,
		interrupt,
	]);
}


export function formatControlIntercomMessage(event: ControlEvent, childIntercomTarget?: string): string {
	const statusLabel = event.type === "active_long_running"
			? "subagent active but long-running"
			: "subagent needs attention";
	return [
		statusLabel,
		"",
		event.type === "active_long_running"
				? `${event.agent} is still active but long-running in run ${event.runId}.`
				: `${event.agent} needs attention in run ${event.runId}.`,
		"",
		formatControlNoticeMessage(event, childIntercomTarget),
	].join("\n");
}
