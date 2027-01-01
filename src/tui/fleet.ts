import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { getMarkdownTheme, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, type Component, type Focusable, type MarkdownTheme, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";
import { snapshotExternalRuns, type ExternalRun } from "../api/external-runs.ts";
import { getArtifactPaths, getArtifactsDir } from "../shared/artifacts.ts";
import { formatDuration, formatModelThinking, formatTokenUsage, shortenPath } from "../shared/formatters.ts";
import { runFactParts } from "../shared/run-facts.ts";
import { DIRS, type AsyncJobState, type AsyncJobStep, type Details, type FleetKeybindingAction, type FleetKeybindingsConfig, type ForegroundChildControl, type ForegroundResumeChild, type ForegroundResumeRun, type ForegroundRunControl, type SubagentState } from "../shared/types.ts";
import { decodeUtf8Tail } from "../shared/utf8.ts";
import { readStatus } from "../shared/utils.ts";
import { formatAsyncRunTranscript } from "../runs/background/fleet-view.ts";
import { listAsyncRuns, type AsyncRunSummary } from "../runs/background/async-status.ts";
import { steerAsyncRun } from "../runs/foreground/async-steering-action.ts";
import type { SteerDeliveryMode } from "../runs/background/control-channel.ts";
import { stopAsyncRun } from "../runs/foreground/async-stop-action.ts";
import { resolveWorkflowForegroundSteeringTarget, steerWorkflowForegroundTarget } from "../runs/foreground/workflow-foreground-steering.ts";
import { contextModeBadge, contextModeLabel } from "../runs/shared/context-mode.ts";
import { foregroundChildStateLabel } from "../runs/foreground/foreground-history.ts";
import { FLEET_STATUS_WIDGET_KEY } from "./fleet-status.ts";
import { reportSessionWarning } from "../shared/session-warnings.ts";
import { stepTaskSummary } from "./render.ts";
import { renderFleetTranscript } from "./fleet-transcript.ts";
import { readFleetTranscript, type FleetTranscript } from "../shared/fleet-transcript-reader.ts";
import { handleInspectorAction } from "../inspectors/actions.ts";
import type { InspectorPlugin } from "../inspectors/types.ts";
import { getLivePromptAudit, type LivePromptAudit, type PromptAuditView } from "../runs/foreground/prompt-audit.ts";

const MIN_REFRESH_MS = 250;
const MAX_RECENT_ASYNC_RUNS = 20;
const MAX_FLEET_HISTORY_CANDIDATES = 100;
const TRANSCRIPT_LINES = 200;
const OUTPUT_TAIL_BYTES = 64 * 1024;
const PROMPT_AUDIT_SUMMARY_WIDTH = 160;

export const DEFAULT_FLEET_KEYBINDINGS: Record<FleetKeybindingAction, string[]> = {
	close: ["escape", "ctrl+c", "q"],
	scrollUp: ["K"],
	scrollDown: ["J"],
	selectUp: ["up", "k"],
	selectDown: ["down", "j"],
	selectFirst: ["home"],
	selectLast: ["end"],
	pageUp: ["pageUp"],
	pageDown: ["pageDown"],
	refresh: ["r", "R"],
	steer: ["s"],
	inspect: ["return", "H"],
	stop: ["D"],
	toggleTools: ["x", "X", "ctrl+o"],
};

type ResolvedFleetKeybindings = Record<FleetKeybindingAction, string[]>;

export function resolveFleetKeybindings(config: FleetKeybindingsConfig | undefined): ResolvedFleetKeybindings {
	return Object.fromEntries(
		Object.entries(DEFAULT_FLEET_KEYBINDINGS).map(([action, defaults]) => [action, config?.[action as FleetKeybindingAction] ?? defaults]),
	) as ResolvedFleetKeybindings;
}

function matchesFleetBinding(data: string, binding: string): boolean {
	const key = /^[A-Z]$/.test(binding) ? `shift+${binding.toLowerCase()}` : binding;
	return matchesKey(data, key as Parameters<typeof matchesKey>[1]);
}

function matchesFleetAction(data: string, bindings: ResolvedFleetKeybindings, action: FleetKeybindingAction): boolean {
	return bindings[action].some((binding) => matchesFleetBinding(data, binding));
}

function bindingLabel(bindings: ResolvedFleetKeybindings, action: FleetKeybindingAction): string {
	return bindings[action]
		.map((binding) => binding === "up" ? "↑" : binding === "down" ? "↓" : binding === "escape" ? "Esc" : binding === "return" ? "Enter" : binding)
		.join("/");
}

type Theme = ExtensionContext["ui"]["theme"];
type FleetTui = {
	terminal?: { rows: number };
	requestRender(): void;
	getFocusedComponent?(): Component | null;
};
type AsyncStep = AsyncRunSummary["steps"][number];

export type FleetItem = (
	| { key: string; kind: "foreground-active"; runId: string; index?: number; agent: string; state: "running"; updatedAt: number; control: ForegroundRunControl; activeChild?: ForegroundChildControl }
	| { key: string; kind: "foreground-recent"; runId: string; index: number; agent: string; state: ForegroundResumeChild["status"]; updatedAt: number; run: ForegroundResumeRun; child: ForegroundResumeChild }
	| { key: string; kind: "async"; runId: string; index?: number; agent: string; state: string; updatedAt: number; run: AsyncRunSummary; step?: AsyncStep; task?: string }
	| { key: string; kind: "external"; runId: string; agent: string; state: ExternalRun["state"]; updatedAt: number; run: ExternalRun }
) & { description?: string };

export interface FleetSnapshot {
	items: FleetItem[];
	error?: string;
}

export interface FleetActionResult {
	text: string;
	isError?: boolean;
}

export interface FleetActionHandlers {
	steer(input: { runId: string; asyncDir: string; index?: number; message: string; mode: SteerDeliveryMode }): Promise<FleetActionResult>;
	stop(input: { runId: string; asyncDir: string; index?: number }): Promise<FleetActionResult> | FleetActionResult;
	inspect?(input: { runId: string; asyncDir: string; index?: number }): Promise<FleetActionResult>;
	redoPrompt?(input: { runId: string; index: number; guidance: string; control?: ForegroundRunControl }): Promise<FleetActionResult>;
}

export interface FleetViewOptions {
	asyncDirRoot?: string;
	resultsDir?: string;
	refreshMs?: number;
	initialKey?: string;
	markdownTheme?: MarkdownTheme;
	fleetKeybindings?: FleetKeybindingsConfig;
	actions?: FleetActionHandlers;
	copyText?: (text: string) => Promise<void> | void;
	inspectorPlugins?: () => readonly InspectorPlugin[];
	inspectorEnv?: NodeJS.ProcessEnv;
}

function belongsToCurrentSession(sessionId: string | undefined, currentSessionId: string | null): boolean {
	return !currentSessionId || sessionId === currentSessionId;
}

function trackedJobSummary(job: AsyncJobState): AsyncRunSummary {
	const startedAt = job.startedAt ?? job.updatedAt ?? Date.now();
	return {
		id: job.asyncId,
		asyncDir: job.asyncDir,
		...(job.sessionId ? { sessionId: job.sessionId } : {}),
		state: job.status,
		activityState: job.activityState,
		lastActivityAt: job.lastActivityAt,
		currentTool: job.currentTool,
		currentToolStartedAt: job.currentToolStartedAt,
		currentPath: job.currentPath,
		turnCount: job.turnCount,
		toolCount: job.toolCount,
		steering: job.steering,
		mode: job.mode ?? "single",
		...(job.context ? { context: job.context } : {}),
		...(job.cwd ? { cwd: job.cwd } : {}),
		startedAt,
		...(job.updatedAt !== undefined ? { lastUpdate: job.updatedAt } : {}),
		...(job.timeoutMs !== undefined ? { timeoutMs: job.timeoutMs } : {}),
		...(job.deadlineAt !== undefined ? { deadlineAt: job.deadlineAt } : {}),
		...(job.timedOut !== undefined ? { timedOut: job.timedOut } : {}),
		...(job.stopped !== undefined ? { stopped: job.stopped } : {}),
		...(job.turnBudget ? { turnBudget: job.turnBudget } : {}),
		...(job.turnBudgetExceeded !== undefined ? { turnBudgetExceeded: job.turnBudgetExceeded } : {}),
		...(job.wrapUpRequested !== undefined ? { wrapUpRequested: job.wrapUpRequested } : {}),
		...(job.currentStep !== undefined ? { currentStep: job.currentStep } : {}),
		...(job.chainStepCount !== undefined ? { chainStepCount: job.chainStepCount } : {}),
		...(job.parallelGroups?.length ? { parallelGroups: job.parallelGroups } : {}),
		...(job.preflight ? { preflight: job.preflight } : {}),
		steps: (job.steps ?? job.agents?.map((agent, index) => ({ agent, index, status: job.status === "queued" ? "pending" as const : job.status })) ?? []).map((step, index) => ({
			...step,
			index: step.index ?? index,
		})),
		...(job.sessionDir ? { sessionDir: job.sessionDir } : {}),
		...(job.outputFile ? { outputFile: job.outputFile } : {}),
		...(job.totalTokens ? { totalTokens: job.totalTokens } : {}),
		...(job.sessionFile ? { sessionFile: job.sessionFile } : {}),
		...(job.nestedChildren?.length ? { nestedChildren: job.nestedChildren } : {}),
	};
}

function asyncItems(run: AsyncRunSummary, description?: string): FleetItem[] {
	const updatedAt = run.lastUpdate ?? run.endedAt ?? run.startedAt;
	if (run.steps.length === 0 || run.mode === "workflow") {
		return [{ key: `async:${run.id}`, kind: "async", runId: run.id, agent: run.mode, state: run.state, updatedAt, run, ...(description ? { description } : {}) }];
	}
	return run.steps.map((step) => {
		const task = stepTaskSummary(step, step.agent);
		return {
			key: `async:${run.id}:${step.index}`,
			kind: "async" as const,
			runId: run.id,
			index: step.index,
			agent: step.label ? `${step.label} (${step.agent})` : step.agent,
			state: step.status,
			updatedAt: step.lastActivityAt ?? updatedAt,
			run,
			step,
			...(task ? { task } : {}),
			...(description ? { description } : {}),
		};
	});
}

function orderFleetAsyncRuns(runs: AsyncRunSummary[], terminalLimit: number, trackedJobs: Map<string, AsyncJobState>): AsyncRunSummary[] {
	const updatedAt = (run: AsyncRunSummary) => run.lastUpdate ?? run.endedAt ?? run.startedAt;
	const byNewest = (left: AsyncRunSummary, right: AsyncRunSummary) => updatedAt(right) - updatedAt(left);
	// Missing tracked starts must not inherit the summary's heartbeat-based display fallback.
	const startedAt = (run: AsyncRunSummary) => {
		const job = trackedJobs.get(run.id);
		return job ? job.startedAt ?? 0 : run.startedAt;
	};
	const byStartedAt = (left: AsyncRunSummary, right: AsyncRunSummary) => startedAt(left) - startedAt(right) || left.id.localeCompare(right.id);
	const active = runs.filter((run) => run.state === "queued" || run.state === "running").sort(byStartedAt);
	const terminal = runs.filter((run) => run.state !== "queued" && run.state !== "running").sort(byNewest);
	return [...active, ...terminal.slice(0, terminalLimit)];
}

export function collectFleetSnapshot(
	state: SubagentState,
	options: { asyncDirRoot?: string; resultsDir?: string; limit?: number } = {},
): FleetSnapshot {
	const items: FleetItem[] = [];
	const activeForegroundIds = new Set<string>();
	const trackedJobs = state.fleetJobs ?? state.asyncJobs;
	const workflowParentIds = new Set([...trackedJobs.values()]
		.filter((job) => job.mode === "workflow" && belongsToCurrentSession(job.sessionId, state.currentSessionId))
		.map((job) => job.asyncId));
	const workflowForegroundChildCounts = new Map<string, number>();
	const liveWorkflowForegroundControls = new Set<ForegroundRunControl>();
	for (const control of state.foregroundControls.values()) {
		const activeChildCount = control.activeChildren?.size ?? 0;
		if (!control.parentWorkflowRunId
			|| !workflowParentIds.has(control.parentWorkflowRunId)
			|| !belongsToCurrentSession(control.sessionId, state.currentSessionId)
			|| activeChildCount === 0) continue;
		liveWorkflowForegroundControls.add(control);
		workflowForegroundChildCounts.set(control.parentWorkflowRunId, (workflowForegroundChildCounts.get(control.parentWorkflowRunId) ?? 0) + activeChildCount);
	}
	for (const control of [...state.foregroundControls.values()].sort((left, right) => left.startedAt - right.startedAt || left.runId.localeCompare(right.runId))) {
		activeForegroundIds.add(control.runId);
		if (control.parentWorkflowRunId && workflowParentIds.has(control.parentWorkflowRunId)
			&& ((workflowForegroundChildCounts.get(control.parentWorkflowRunId) ?? 0) <= 1 || !liveWorkflowForegroundControls.has(control))) continue;
		if (control.activeChildren) {
			for (const child of [...control.activeChildren.values()].sort((left, right) => left.index - right.index)) {
				items.push({
					key: `foreground-active:${control.runId}:${child.index}`,
					kind: "foreground-active",
					runId: control.runId,
					index: child.index,
					agent: child.agent,
					state: "running",
					updatedAt: child.updatedAt,
					control,
					activeChild: child,
					...(child.description ? { description: child.description } : {}),
				});
			}
			continue;
		}
		items.push({
			key: `foreground-active:${control.runId}:${control.currentIndex ?? 0}`,
			kind: "foreground-active",
			runId: control.runId,
			...(control.currentIndex !== undefined ? { index: control.currentIndex } : {}),
			agent: control.currentAgent ?? control.mode,
			state: "running",
			updatedAt: control.updatedAt,
			control,
			...(control.description ? { description: control.description } : {}),
		});
	}

	let error: string | undefined;
	try {
		let runs: AsyncRunSummary[];
		const descriptions = new Map<string, string>();
		const tracked = [...trackedJobs.values()]
			.filter((job) => belongsToCurrentSession(job.sessionId, state.currentSessionId));
		const byUpdate = (left: AsyncJobState, right: AsyncJobState) => (right.updatedAt ?? right.startedAt ?? 0) - (left.updatedAt ?? left.startedAt ?? 0);
		const active = tracked.filter((job) => job.status === "queued" || job.status === "running");
		const recent = tracked.filter((job) => job.status !== "queued" && job.status !== "running").sort(byUpdate).slice(0, options.limit ?? MAX_RECENT_ASYNC_RUNS);
		const trackedRuns: AsyncRunSummary[] = [];
		for (const job of [...active, ...recent]) {
			try {
				trackedRuns.push(trackedJobSummary(job));
				if (job.description) descriptions.set(job.asyncId, job.description);
			} catch (cause) {
				error = `Failed to inspect async run '${job.asyncId}': ${cause instanceof Error ? cause.message : String(cause)}`;
			}
		}
		if (options.asyncDirRoot !== undefined) {
			const trackedIds = new Set(trackedRuns.map((run) => run.id));
			const history = listAsyncRuns(options.asyncDirRoot, {
				...(state.currentSessionId ? { sessionId: state.currentSessionId } : {}),
				entryLimit: MAX_FLEET_HISTORY_CANDIDATES,
				resultsDir: options.resultsDir ?? DIRS.results,
				reconcile: false,
				includeNested: false,
				onCorruptStatus: (warning) => reportSessionWarning(state, warning),
			}).filter((run) => !trackedIds.has(run.id));
			runs = [...trackedRuns, ...history];
		} else {
			runs = trackedRuns;
		}
		for (const run of orderFleetAsyncRuns(runs, options.limit ?? MAX_RECENT_ASYNC_RUNS, trackedJobs)) {
			items.push(...asyncItems(run, descriptions.get(run.id)));
		}
	} catch (cause) {
		error = cause instanceof Error ? cause.message : String(cause);
	}

	if (state.currentSessionId) {
		try {
			for (const run of snapshotExternalRuns(state.currentSessionId, { ignoreMalformed: true, onMalformedRecord: (message) => reportSessionWarning(state, `Removed ${message}`) })) {
				items.push({
					key: `external:${run.id}`,
					kind: "external",
					runId: run.id,
					agent: run.label,
					state: run.state,
					updatedAt: run.updatedAt ?? run.endedAt ?? run.startedAt,
					run,
					...(run.currentAction ? { description: run.currentAction } : {}),
				});
			}
		} catch (cause) {
			const message = `Failed to inspect external jobs: ${cause instanceof Error ? cause.message : String(cause)}`;
			error = error ? `${error}; ${message}` : message;
		}
	}

	const recentForeground = [...(state.foregroundRuns?.values() ?? [])]
		.filter((run) => belongsToCurrentSession(run.sessionId, state.currentSessionId) && !activeForegroundIds.has(run.runId))
		.sort((left, right) => right.updatedAt - left.updatedAt);
	for (const run of recentForeground) {
		for (const child of run.children) {
			items.push({
				key: `foreground-recent:${run.runId}:${child.index}`,
				kind: "foreground-recent",
				runId: run.runId,
				index: child.index,
				agent: child.agent,
				state: child.status,
				updatedAt: child.updatedAt ?? run.updatedAt,
				run,
				child,
			});
		}
	}
	return { items, ...(error ? { error } : {}) };
}

function visibleWorkflowParentKeyForForegroundKey(state: SubagentState, key: string, items: FleetItem[]): string | undefined {
	for (const control of state.foregroundControls.values()) {
		if (!control.parentWorkflowRunId) continue;
		let matches = false;
		if (control.activeChildren) {
			for (const child of control.activeChildren.values()) {
				if (`foreground-active:${control.runId}:${child.index}` === key) {
					matches = true;
					break;
				}
			}
		} else {
			matches = `foreground-active:${control.runId}:${control.currentIndex ?? 0}` === key;
		}
		if (!matches) continue;
		const parentKey = `async:${control.parentWorkflowRunId}`;
		return items.some((item) => item.key === parentKey) ? parentKey : undefined;
	}
	return undefined;
}

function foregroundPromptAuditCount(item: Extract<FleetItem, { kind: "foreground-active" }>, state: SubagentState): number {
	if (!state.currentSessionId || item.control.sessionId !== state.currentSessionId) return 0;
	if (!item.control.activeChildren) return getLivePromptAudit(item.control, item.index ?? 0) ? 1 : 0;
	return [...item.control.activeChildren.keys()].filter((index) => getLivePromptAudit(item.control, index)).length;
}

function promptAuditString(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function authoredPromptSummary(text: unknown): string | undefined {
	if (typeof text !== "string") return undefined;
	const summary = text.replace(/\s+/g, " ").trim();
	return summary ? truncateToWidth(summary, PROMPT_AUDIT_SUMMARY_WIDTH, "…") : undefined;
}

function foregroundAuthoredPromptSummary(item: Extract<FleetItem, { kind: "foreground-active" }>, state: SubagentState): string | undefined {
	if (!state.currentSessionId || item.control.sessionId !== state.currentSessionId) return undefined;
	const prompt = getLivePromptAudit(item.control, item.index ?? 0);
	return prompt ? authoredPromptSummary(prompt.authoredTask) : undefined;
}

function promptAuditText(prompt: LivePromptAudit, view: PromptAuditView): string | undefined {
	switch (view) {
		case "authored": return promptAuditString(prompt.authoredTask);
		case "runtime": return promptAuditString(prompt.runtimeAdditions);
		case "effective": return promptAuditString(prompt.finalEffectivePrompt);
	}
}

function promptAuditViewLabel(view: PromptAuditView): string {
	switch (view) {
		case "authored": return "[1] Authored task";
		case "runtime": return "[2] Runtime additions";
		case "effective": return "[3] Final effective prompt";
	}
}

function foregroundActiveDetail(item: Extract<FleetItem, { kind: "foreground-active" }>, state: SubagentState): string[] {
	const { control } = item;
	const live = item.activeChild ?? control;
	const modelThinking = formatModelThinking(live.model, live.thinking);
	const promptAuditCount = foregroundPromptAuditCount(item, state);
	const promptSummary = foregroundAuthoredPromptSummary(item, state);
	const lines = [
		`Run: ${item.runId}`,
		"Source: foreground",
		`State: running`,
		`Mode: ${control.mode}`,
		control.parentWorkflowRunId ? `Workflow child of: ${control.parentWorkflowRunId}${control.workflowKey ? ` (${control.workflowKey})` : ""}` : undefined,
		control.sourceRunId ? `Redo source: ${control.sourceRunId}` : undefined,
		control.supersededByRunId ? `Superseded by: ${control.supersededByRunId}` : undefined,
		item.index !== undefined ? `Child: ${item.index} (${item.agent})` : `Agent: ${item.agent}`,
		modelThinking ? `Model: ${modelThinking}` : undefined,
		promptSummary ? `Task: ${promptSummary}` : undefined,
		`Started: ${new Date(live.startedAt).toISOString()}`,
		live.currentTool ? `Current tool: ${live.currentTool}${live.currentPath ? ` · ${shortenPath(live.currentPath)}` : ""}` : undefined,
		live.turnCount !== undefined ? `Turns: ${live.turnCount}` : undefined,
		live.toolCount !== undefined ? `Tools: ${live.toolCount}` : undefined,
		live.tokens !== undefined
			? `Tokens: ${formatTokenUsage({ total: live.tokens, window: live.window }, "tokens")}`
			: undefined,
		promptAuditCount > 0 ? `Prompt audit: ${promptAuditCount} live · 3 views · p opens` : undefined,
		"",
		"Transcript",
		"Live foreground output remains in the expanded subagent tool result. Persisted output and session paths appear here after the child settles.",
	];
	return lines.filter((line): line is string => line !== undefined);
}

function pathWithin(base: string, candidate: string): boolean {
	const resolvedBase = path.resolve(base);
	const resolvedCandidate = path.resolve(candidate);
	return resolvedCandidate === resolvedBase || resolvedCandidate.startsWith(`${resolvedBase}${path.sep}`);
}

function trustedFileTail(filePath: string, trustedRoots: string[]): { text?: string; warning?: string; unavailable?: string } {
	const resolvedPath = path.resolve(filePath);
	if (trustedRoots.length === 0 || !trustedRoots.some((root) => pathWithin(root, resolvedPath))) return { warning: `output artifact is outside trusted roots: ${filePath}` };
	let stat: fs.Stats;
	try {
		stat = fs.lstatSync(resolvedPath);
	} catch (error) {
		if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return { unavailable: `output artifact unavailable: ${filePath}` };
		return { warning: `output artifact could not be inspected: ${error instanceof Error ? error.message : String(error)}` };
	}
	if (stat.isSymbolicLink()) return { warning: `output artifact refused a symlink: ${filePath}` };
	if (!stat.isFile()) return { warning: `output artifact is not a file: ${filePath}` };
	try {
		const realPath = fs.realpathSync(resolvedPath);
		const realRoots = trustedRoots.filter((root) => fs.existsSync(root)).map((root) => fs.realpathSync(root));
		if (!realRoots.some((root) => pathWithin(root, realPath))) return { warning: `output artifact resolves outside trusted roots: ${filePath}` };
		const fd = fs.openSync(realPath, "r");
		try {
			const bytes = Math.min(stat.size, OUTPUT_TAIL_BYTES);
			const buffer = Buffer.alloc(bytes);
			fs.readSync(fd, buffer, 0, bytes, stat.size - bytes);
			return { text: decodeUtf8Tail(buffer) };
		} finally {
			fs.closeSync(fd);
		}
	} catch (error) {
		return { warning: `output artifact could not be read: ${error instanceof Error ? error.message : String(error)}` };
	}
}

function foregroundRecentOutputLines(item: Extract<FleetItem, { kind: "foreground-recent" }>, state: SubagentState): string[] {
	const outputPath = item.child.artifactPaths?.outputPath ?? item.child.savedOutputPath;
	const output = item.child.finalOutput
		? { text: item.child.finalOutput }
		: outputPath
			? trustedFileTail(path.isAbsolute(outputPath) ? outputPath : path.resolve(item.run.cwd, outputPath), uniquePaths([
				fleetArtifactsRoot(state, item.run.cwd),
				fleetArtifactsRoot(state, state.baseCwd),
			]))
			: undefined;
	if (output?.warning) return [`(${output.warning})`];
	if (output?.unavailable) return [`(${output.unavailable})`];
	const outputLines = (output?.text ?? "").split(/\r?\n/).filter((line) => line.trim()).slice(-TRANSCRIPT_LINES);
	return outputLines.length ? outputLines : ["(no recovered output available)"];
}

function foregroundRecentDetail(item: Extract<FleetItem, { kind: "foreground-recent" }>, state: SubagentState): string[] {
	const { child, run } = item;
	const outputPath = child.artifactPaths?.outputPath ?? child.savedOutputPath;
	const modelThinking = formatModelThinking(child.model, child.thinking);
	const lines = [
		`Run: ${item.runId}`,
		"Source: foreground",
		`State: ${foregroundChildStateLabel(run, child)}`,
		`Mode: ${run.mode}`,
		`Child: ${child.index} (${child.agent})${contextModeLabel(child.context) ? ` ${contextModeLabel(child.context)}` : ""}`,
		modelThinking ? `Model: ${modelThinking}` : undefined,
		`Updated: ${new Date(child.updatedAt ?? run.updatedAt).toISOString()}`,
		outputPath ? `Output: ${outputPath}` : undefined,
		child.sessionFile ? `Session: ${child.sessionFile}` : undefined,
		child.transcriptPath ? `Transcript file: ${child.transcriptPath}` : undefined,
		child.error ? `Error: ${child.error}` : undefined,
		child.outputSaveError ? `Output warning: ${child.outputSaveError}` : undefined,
		child.transcriptError ? `Transcript warning: ${child.transcriptError}` : undefined,
		"",
		"Result transcript tail",
	];
	lines.push(...foregroundRecentOutputLines(item, state));
	return lines.filter((line): line is string => line !== undefined);
}

function externalElapsedEnd(run: ExternalRun): number {
	const terminal = run.state !== "queued" && run.state !== "running";
	return terminal ? (run.endedAt ?? run.updatedAt ?? Date.now()) : Date.now();
}

function workflowStepLabel(step: AsyncJobStep, index: number): string {
	const key = step.workflowKey ?? `step ${index + 1}`;
	const label = step.label && step.label !== key ? ` · ${step.label}` : "";
	const phase = step.phase ? `${step.phase}: ` : "";
	return `${phase}${key}${label} (${step.agent})`;
}

function workflowStepActivity(step: AsyncJobStep): string | undefined {
	if (step.currentTool) return `tool ${step.currentTool}`;
	if (step.currentPath) return shortenPath(step.currentPath);
	if (step.activityState === "needs_attention") return "needs attention";
	if (step.activityState === "active_long_running") return "long-running";
	return undefined;
}

function visibleWorkflowProgressSteps(steps: AsyncJobStep[], visibleLimit: number): Array<{ step: AsyncJobStep; index: number } | { hidden: number }> {
	if (steps.length <= visibleLimit) return steps.map((step, index) => ({ step, index }));
	const selected = new Set<number>();
	for (const [index, step] of steps.entries()) {
		if (step.status !== "complete" && step.status !== "completed") selected.add(index);
		if (selected.size >= visibleLimit) break;
	}
	for (let index = steps.length - 1; index >= 0 && selected.size < visibleLimit; index--) selected.add(index);
	const visible = [...selected].sort((left, right) => left - right).map((index) => ({ step: steps[index]!, index }));
	return [{ hidden: steps.length - visible.length }, ...visible];
}

function workflowProgressLines(steps: AsyncJobStep[] | undefined): string[] {
	if (!steps?.length) return [];
	const lines = ["Workflow progress:"];
	for (const row of visibleWorkflowProgressSteps(steps, 8)) {
		if ("hidden" in row) {
			lines.push(`  +${row.hidden} hidden workflow steps`);
			continue;
		}
		const activity = workflowStepActivity(row.step);
		const context = contextModeLabel(row.step.context);
		const facts = runFactParts({ turns: row.step.turnCount, tools: row.step.toolCount, tokens: row.step.tokens, contextLimit: row.step.contextLimit, durationMs: row.step.durationMs });
		const details = [context, row.step.status, ...facts, activity].filter(Boolean).join(" · ");
		lines.push(`  ${row.index + 1}. ${workflowStepLabel(row.step, row.index)}${details ? ` — ${details}` : ""}`);
	}
	return lines;
}

function asyncDetail(item: Extract<FleetItem, { kind: "async" }>, state: SubagentState): string[] {
	const status = readStatus(item.run.asyncDir);
	if (status) {
		const trackedJob = state.fleetJobs?.get(item.runId) ?? state.asyncJobs.get(item.runId);
		const lines = formatAsyncRunTranscript(status, item.run.asyncDir, {
			index: item.index,
			lines: TRANSCRIPT_LINES,
			sessionRoots: uniquePaths([...(state.trustedSessionRoots ?? []), trackedJob?.sessionRoot]),
			trustedSessionFiles: [item.step?.sessionFile ?? item.run.sessionFile].filter((value): value is string => Boolean(value)),
			trustedSessionFileRoot: state.trustedSessionFileRoot,
		}).split("\n");
		if (status.mode === "workflow" && item.index === undefined) {
			const progress = workflowProgressLines((status.steps ?? item.run.steps) as AsyncJobStep[]);
			if (progress.length) {
				const modeIndex = lines.findIndex((line) => line.startsWith("Mode:"));
				lines.splice(modeIndex >= 0 ? modeIndex + 1 : 0, 0, "", ...progress);
			}
		}
		return lines;
	}
	const outputPath = item.index !== undefined ? path.join(item.run.asyncDir, `output-${item.index}.log`) : undefined;
	return [
		`Run: ${item.runId}`,
		"Source: async",
		`State: ${item.state}`,
		`Mode: ${item.run.mode}${contextModeLabel(item.run.context) ? ` ${contextModeLabel(item.run.context)}` : ""}`,
		item.index !== undefined ? `Child: ${item.index} (${item.agent})${contextModeLabel(item.step?.context) ? ` ${contextModeLabel(item.step?.context)}` : ""}` : `Agent: ${item.agent}${contextModeLabel(item.run.context) ? ` ${contextModeLabel(item.run.context)}` : ""}`,
		outputPath ? `Output: ${outputPath}` : undefined,
		item.step?.sessionFile ? `Session: ${item.step.sessionFile}` : item.run.sessionFile ? `Session: ${item.run.sessionFile}` : undefined,
		"",
		"Transcript",
		"(status is no longer available)",
	].filter((line): line is string => line !== undefined);
}

function externalDetail(item: Extract<FleetItem, { kind: "external" }>): string[] {
	return [
		`Run: ${item.runId}`,
		"Source: external · display-only",
		`Owner: ${item.run.source}`,
		`State: ${item.state}`,
		`Started: ${new Date(item.run.startedAt).toISOString()}`,
		item.run.updatedAt !== undefined ? `Updated: ${new Date(item.run.updatedAt).toISOString()}` : undefined,
		item.run.endedAt !== undefined ? `Ended: ${new Date(item.run.endedAt).toISOString()}` : undefined,
		`Elapsed: ${formatDuration(Math.max(0, externalElapsedEnd(item.run) - item.run.startedAt))}`,
		item.run.currentAction ? `Current action: ${item.run.currentAction}` : undefined,
		item.run.reportPath ? `Report path: ${item.run.reportPath}` : undefined,
		item.run.transcriptPath ? `Transcript path: ${item.run.transcriptPath}` : undefined,
		"",
		"Preview",
		item.run.preview ?? "(no preview supplied)",
		"",
		"The owning extension controls execution, persistence, cancellation, and results.",
	].filter((line): line is string => line !== undefined);
}

function detailLines(item: FleetItem | undefined, error: string | undefined, state: SubagentState): string[] {
	if (!item) return [error ? `Fleet scan failed: ${error}` : "No current-session Fleet jobs.", "", "New jobs appear here automatically while this inspector remains open."];
	const lines = item.kind === "foreground-active"
		? foregroundActiveDetail(item, state)
		: item.kind === "foreground-recent"
			? foregroundRecentDetail(item, state)
			: item.kind === "external"
				? externalDetail(item)
				: asyncDetail(item, state);
	if (error) lines.unshift(`Fleet scan warning: ${error}`, "");
	return lines;
}

function isActionableAsyncState(state: string): boolean {
	return state === "running" || state === "queued" || state === "pending";
}

function firstToolResultText(result: AgentToolResult<Details> | null, fallback: string): FleetActionResult {
	if (!result) return { text: fallback, isError: true };
	const text = result.content.find((item) => item.type === "text")?.text ?? fallback;
	return { text, ...(result.isError ? { isError: true } : {}) };
}

function uniquePaths(values: Array<string | undefined>): string[] {
	return [...new Set(values.filter((value): value is string => Boolean(value)).map((value) => path.resolve(value)))];
}

function fleetArtifactsRoot(state: SubagentState, cwd: string): string {
	return getArtifactsDir(
		state.parentSessionFile ?? null,
		cwd,
		state.artifactDirPreference,
	);
}

function transcriptTarget(item: FleetItem, state: SubagentState): { path: string; trustedRoots: string[]; trustedFiles?: string[]; trustedFileRoot?: string } | undefined {
	if (item.kind === "external") return undefined;
	if (item.kind === "foreground-active") {
		const artifactsRoot = fleetArtifactsRoot(state, item.control.cwd ?? state.baseCwd);
		return {
			path: getArtifactPaths(artifactsRoot, item.runId, item.agent, item.index ?? 0).transcriptPath,
			trustedRoots: [artifactsRoot],
		};
	}
	if (item.kind === "foreground-recent") {
		if (!item.child.transcriptPath) return undefined;
		const transcriptPath = path.isAbsolute(item.child.transcriptPath)
			? item.child.transcriptPath
			: path.resolve(item.run.cwd, item.child.transcriptPath);
		return {
			path: transcriptPath,
			trustedRoots: uniquePaths([
				fleetArtifactsRoot(state, item.run.cwd),
				fleetArtifactsRoot(state, state.baseCwd),
			]),
		};
	}
	const step = item.step ?? (item.run.steps.length === 1 ? item.run.steps[0] : undefined);
	// External CLI logs are plain text, not structured session JSONL. Let the
	// bounded async detail formatter select final output/stderr/stdout instead.
	if (step?.runner?.type === "external-cli") return undefined;
	const recordedSessionFile = step?.sessionFile ?? item.run.sessionFile;
	const recordedPath = step?.transcriptPath ?? recordedSessionFile;
	if (!recordedPath) return undefined;
	const transcriptPath = path.isAbsolute(recordedPath)
		? recordedPath
		: path.resolve(item.run.asyncDir, recordedPath);
	const trackedJob = state.fleetJobs?.get(item.runId) ?? state.asyncJobs.get(item.runId);
	return {
		path: transcriptPath,
		trustedRoots: uniquePaths([
			item.run.asyncDir,
			fleetArtifactsRoot(state, state.baseCwd),
			trackedJob?.cwd ? fleetArtifactsRoot(state, trackedJob.cwd) : undefined,
			item.run.sessionFile ? getArtifactsDir(item.run.sessionFile, item.run.cwd ?? state.baseCwd, state.artifactDirPreference) : undefined,
		]),
		...(!step?.transcriptPath && recordedSessionFile ? { trustedFiles: [recordedSessionFile], trustedFileRoot: state.trustedSessionFileRoot } : {}),
	};
}

function itemMode(item: FleetItem): string {
	if (item.kind === "external") return "display-only";
	return item.kind === "foreground-active" ? item.control.mode : item.run.mode;
}

function itemSource(item: FleetItem): string {
	if (item.kind === "foreground-active") return "foreground · live";
	if (item.kind === "foreground-recent") return "foreground · recent";
	if (item.kind === "external") return "external · display-only";
	return "async";
}

function itemModelThinking(item: FleetItem): string | undefined {
	if (item.kind === "foreground-active") {
		const live = item.activeChild ?? item.control;
		return formatModelThinking(live.model, live.thinking) || undefined;
	}
	if (item.kind === "foreground-recent") return formatModelThinking(item.child.model, item.child.thinking) || undefined;
	if (item.kind === "async") return formatModelThinking(item.step?.model, item.step?.thinking) || undefined;
	return undefined;
}

interface FleetTranscriptCache {
	path: string;
	fingerprint: string;
	width: number;
	expandedTools: boolean;
	transcript: FleetTranscript;
	body: string[];
}

function transcriptFingerprint(filePath: string): string {
	try {
		// ino and ctime catch a same-size, same-mtime replacement. Bigint keeps
		// Windows file ids, which exceed 2^53, exact.
		const stat = fs.statSync(filePath, { bigint: true });
		return `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
	} catch {
		return "missing";
	}
}

// Structural semantic shim: pi-subagents is released against an older registry
// SDK and must not import the sibling fork's unpublished semantic types.
export type SemanticTone = "muted" | "accent" | "warning" | "error" | "success" | "text" | "dim" | "cyan";
export type SemanticAction = { id: string; label: string; shortcut?: string; destructive?: boolean };
export type SemanticListItem = { id: string; label: string; icon?: string; detail?: string; checked?: boolean; badge?: string; tone?: SemanticTone; actions?: SemanticAction[] };
export type SemanticTextLine = { text: string; tone?: SemanticTone };
export type SemanticInputNode = {
	kind: "input";
	id: string;
	label: string;
	inputType?: "text" | "secret" | "select";
	value?: string;
	placeholder?: string;
	options?: Array<{ id: string; label: string; description?: string }>;
	required?: boolean;
};
export type SemanticNode =
	| { kind: "panel"; layout: "stack" | "split"; title?: string; children: SemanticNode[]; actions?: SemanticAction[] }
	| { kind: "list"; title?: string; items: SemanticListItem[]; actions?: SemanticAction[] }
	| { kind: "tree"; title?: string; nodes: Array<SemanticListItem & { status?: string; meta?: string; expanded?: boolean; children?: SemanticNode[] }>; actions?: SemanticAction[] }
	| { kind: "text"; title?: string; lines: SemanticTextLine[]; wrap?: boolean; actions?: SemanticAction[] }
	| { kind: "log"; title?: string; lines: SemanticTextLine[]; followEnd?: boolean; maxHeight?: number; actions?: SemanticAction[] }
	| { kind: "form"; title?: string; description?: string; fields: SemanticInputNode[]; submitLabel?: string; cancelLabel?: string; actions?: SemanticAction[] }
	| SemanticInputNode
	| { kind: "actions"; items: SemanticAction[] };
export type SemanticActionEvent = { id?: string; surfaceKey: string; actionId: string; targetId?: string; payload?: unknown };
export type SemanticDialogOptions = { title?: string; width?: number; maxHeight?: number; stayOpen?: boolean };
export type SemanticSurfaceUi = {
	onSemanticAction?(handler: (event: SemanticActionEvent) => void): () => void;
	requestSemanticDialog?<T>(key: string, node: SemanticNode, options?: SemanticDialogOptions): Promise<T | undefined>;
	updateSemanticDialog?(key: string, node: SemanticNode): void;
	closeSemanticDialog?(key: string): void;
};

export const FLEET_DIALOG_KEY = "subagent-fleet";
export const FLEET_CLOCK_MS = 750;
const REFRESH_MS = FLEET_CLOCK_MS;

function plainLine(line: string): string {
	return line.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
}

function semanticLines(node: SemanticNode, output: string[] = []): string[] {
	if (node.kind === "panel") {
		if (node.title) output.push(node.title);
		for (const child of node.children) semanticLines(child, output);
		for (const action of node.actions ?? []) output.push(`${action.shortcut ? `${action.shortcut} ` : ""}${action.label}`);
	} else if (node.kind === "list") {
		if (node.title) output.push(node.title);
		for (const item of node.items) output.push([item.checked ? "›" : " ", item.icon, item.label, item.detail, item.badge].filter(Boolean).join(" "));
	} else if (node.kind === "tree") {
		for (const item of node.nodes) output.push([item.label, item.status, item.meta].filter(Boolean).join(" · "));
	} else if (node.kind === "text" || node.kind === "log") {
		if (node.title) output.push(node.title);
		output.push(...node.lines.map((line) => line.text));
	} else if (node.kind === "form") {
		if (node.title) output.push(node.title);
		if (node.description) output.push(node.description);
		for (const field of node.fields) output.push(`${field.label}: ${field.value ?? ""}`);
	} else if (node.kind === "actions") {
		output.push(...node.items.map((action) => `${action.shortcut ? `${action.shortcut} ` : ""}${action.label}`));
	}
	return output;
}

/** Pure semantic dashboard controller for the Fleet dialog. */
export class SubagentFleetComponent implements Component, Focusable {
	private snapshot: FleetSnapshot = { items: [] };
	private selected = 0;
	private selectedKey: string | undefined;
	private expandedTools = false;
	private promptAuditOpen = false;
	private promptAuditView: PromptAuditView = "authored";
	private actionNotice: FleetActionResult | undefined;
	private steerDraft: string | undefined;
	private redoGuidanceDraft: string | undefined;
	private steerMode: SteerDeliveryMode = "steer";
	private stopConfirming = false;
	private actionBusy = false;
	private transcriptCache: FleetTranscriptCache | undefined;
	private disposed = false;
	private hasFocus: boolean | undefined;
	private readonly openedOver: Component | null | undefined;
	private refreshTimer: ReturnType<typeof setTimeout> | undefined;
	private readonly refreshMs: number;
	private readonly tui: FleetTui;
	private readonly theme: Theme;
	private readonly markdownTheme: MarkdownTheme;
	private readonly state: SubagentState;
	private readonly done: (result: undefined) => void;
	private readonly options: FleetViewOptions;
	private readonly keybindings: ResolvedFleetKeybindings;
	private onUpdate: ((node: SemanticNode) => void) | undefined;

	constructor(
		tui: FleetTui,
		theme: Theme,
		state: SubagentState,
		done: (result: undefined) => void,
		options: FleetViewOptions = {},
	) {
		this.tui = tui;
		this.openedOver = tui.getFocusedComponent?.();
		this.theme = theme;
		this.markdownTheme = options.markdownTheme ?? getMarkdownTheme();
		this.state = state;
		this.done = done;
		this.options = options;
		this.keybindings = resolveFleetKeybindings(options.fleetKeybindings);
		this.refreshMs = Math.max(MIN_REFRESH_MS, options.refreshMs ?? REFRESH_MS);
		this.selectedKey = options.initialKey;
		this.refresh();
		this.scheduleRefresh();
	}

	setUpdateHandler(handler: (node: SemanticNode) => void): void {
		this.onUpdate = handler;
	}

	private scheduleRefresh(): void {
		if (this.disposed || this.refreshTimer) return;
		this.refreshTimer = setTimeout(() => {
			this.refreshTimer = undefined;
			if (this.disposed) return;
			try {
				this.refresh();
				this.emitUpdate();
			} finally {
				this.scheduleRefresh();
			}
		}, this.refreshMs);
		this.refreshTimer.unref?.();
	}

	private emitUpdate(): void {
		if (this.disposed) return;
		this.onUpdate?.(this.buildSemanticNode());
		this.tui.requestRender();
	}

	private refresh(): void {
		const previousKey = this.snapshot.items[this.selected]?.key ?? this.selectedKey;
		this.snapshot = collectFleetSnapshot(this.state, this.options);
		let preserved = previousKey ? this.snapshot.items.findIndex((item) => item.key === previousKey) : -1;
		if (preserved < 0 && previousKey) {
			const parentKey = visibleWorkflowParentKeyForForegroundKey(this.state, previousKey, this.snapshot.items);
			if (parentKey) preserved = this.snapshot.items.findIndex((item) => item.key === parentKey);
		}
		this.selected = preserved >= 0 ? preserved : Math.min(this.selected, Math.max(0, this.snapshot.items.length - 1));
		this.selectedKey = this.snapshot.items[this.selected]?.key;
	}

	private selectItem(index: number): void {
		if (!this.snapshot.items[index]) return;
		this.selected = index;
		this.selectedKey = this.snapshot.items[this.selected]?.key;
		this.resetActionInput();
		this.emitUpdate();
	}

	private moveSelection(delta: number): void {
		this.selectItem(Math.max(0, Math.min(this.snapshot.items.length - 1, this.selected + delta)));
	}

	private selectedPromptAudit(): LivePromptAudit | undefined {
		const item = this.snapshot.items[this.selected];
		if (item?.kind !== "foreground-active") return undefined;
		if (!this.state.currentSessionId || item.control.sessionId !== this.state.currentSessionId) return undefined;
		return getLivePromptAudit(item.control, item.index ?? 0);
	}

	private promptAuditItems(): Array<{ item: Extract<FleetItem, { kind: "foreground-active" }>; prompt: LivePromptAudit }> {
		const selected = this.snapshot.items[this.selected];
		if (selected?.kind !== "foreground-active" || !this.state.currentSessionId || selected.control.sessionId !== this.state.currentSessionId) return [];
		return this.snapshot.items.flatMap((item) => {
			if (item.kind !== "foreground-active" || item.control !== selected.control) return [];
			const prompt = getLivePromptAudit(item.control, item.index ?? 0);
			return prompt ? [{ item, prompt }] : [];
		});
	}

	private selectedPromptText(): string | undefined {
		const prompt = this.selectedPromptAudit();
		return prompt ? promptAuditText(prompt, this.promptAuditView) : undefined;
	}

	private movePromptSelection(delta: number): void {
		const items = this.promptAuditItems();
		if (!items.length) return;
		const currentKey = this.snapshot.items[this.selected]?.key;
		const current = Math.max(0, items.findIndex(({ item }) => item.key === currentKey));
		const target = items[Math.max(0, Math.min(items.length - 1, current + delta))]?.item;
		if (!target) return;
		const index = this.snapshot.items.findIndex((item) => item.key === target.key);
		if (index >= 0) this.selectItem(index);
	}

	private resetActionInput(): void {
		this.steerDraft = undefined;
		this.redoGuidanceDraft = undefined;
		this.steerMode = "steer";
		this.stopConfirming = false;
	}

	private selectedAsyncAction(): { item: Extract<FleetItem, { kind: "async" }> } | { reason: string } {
		const item = this.snapshot.items[this.selected];
		if (!item) return { reason: "No child is selected." };
		if (item.kind === "external") return { reason: "External jobs are display-only and remain controlled by their owning extension." };
		if (item.kind !== "async") return { reason: "Fleet controls are available for current-session top-level async runs only." };
		if (!isActionableAsyncState(item.run.state) || !isActionableAsyncState(item.state)) return { reason: `Selected child is ${item.state}; controls require a running or queued async child.` };
		return { item };
	}

	private selectedSteerAction(): { runId: string; asyncDir: string; index?: number } | { reason: string } {
		const item = this.snapshot.items[this.selected];
		if (item?.kind === "foreground-active" && item.control.parentWorkflowRunId) {
			const parent = this.state.asyncJobs.get(item.control.parentWorkflowRunId) ?? this.state.fleetJobs?.get(item.control.parentWorkflowRunId);
			if (!parent || !isActionableAsyncState(parent.status)) return { reason: "The parent workflow is no longer available for steering." };
			return { runId: item.runId, asyncDir: parent.asyncDir, ...(item.index !== undefined ? { index: item.index } : {}) };
		}
		const target = this.selectedAsyncAction();
		if ("reason" in target) return target;
		return { runId: target.item.runId, asyncDir: target.item.run.asyncDir, ...(target.item.index !== undefined ? { index: target.item.index } : {}) };
	}

	private selectedInspectAction(): { runId: string; asyncDir: string; index?: number } | { reason: string } {
		const item = this.snapshot.items[this.selected];
		if (!item) return { reason: "No child is selected." };
		if (item.kind === "external") return { reason: "External jobs are display-only and have no inspector controls." };
		if (item.kind === "async") {
			if (!isActionableAsyncState(item.run.state) || !isActionableAsyncState(item.state)) return { reason: `Selected child is ${item.state}; controls require a running or queued async child.` };
			return { runId: item.runId, asyncDir: item.run.asyncDir, ...(item.index !== undefined ? { index: item.index } : {}) };
		}
		if (item.kind !== "foreground-active" || !item.control.parentWorkflowRunId) return { reason: "Fleet controls are available for current-session top-level async runs only." };
		const parent = this.state.asyncJobs.get(item.control.parentWorkflowRunId) ?? this.state.fleetJobs?.get(item.control.parentWorkflowRunId);
		if (!parent || !isActionableAsyncState(parent.status)) return { reason: "The parent workflow is no longer available for inspection." };
		return { runId: parent.asyncId, asyncDir: parent.asyncDir };
	}

	private setActionNotice(result: FleetActionResult): void {
		this.actionNotice = result;
		this.resetActionInput();
		this.refresh();
		this.emitUpdate();
	}

	private runAction(action: () => Promise<FleetActionResult>): void {
		if (this.actionBusy) return;
		this.actionBusy = true;
		this.actionNotice = undefined;
		this.emitUpdate();
		void action()
			.then((result) => this.setActionNotice(result))
			.catch((error) => this.setActionNotice({ text: error instanceof Error ? error.message : String(error), isError: true }))
			.finally(() => {
				this.actionBusy = false;
				if (!this.disposed) this.emitUpdate();
			});
	}

	private inspectSelected(): void {
		const target = this.selectedInspectAction();
		if ("reason" in target || !this.options.actions?.inspect) this.setActionNotice({ text: "reason" in target ? target.reason : "Inspector controls are unavailable in this context.", isError: true });
		else this.runAction(() => this.options.actions!.inspect!(target));
	}

	private renderedTranscript(target: { path: string; trustedRoots: string[]; trustedFiles?: string[]; trustedFileRoot?: string }, width: number): { transcript: FleetTranscript; body: string[] } {
		const fingerprint = `${target.trustedRoots.join("\0")}|${target.trustedFiles?.join("\0") ?? ""}|${target.trustedFileRoot ?? ""}|${transcriptFingerprint(target.path)}`;
		if (this.transcriptCache && this.transcriptCache.path === target.path && this.transcriptCache.fingerprint === fingerprint
			&& this.transcriptCache.width === width && this.transcriptCache.expandedTools === this.expandedTools) {
			return { transcript: this.transcriptCache.transcript, body: [...this.transcriptCache.body] };
		}
		const transcript = readFleetTranscript(target.path, {
			trustedRoots: target.trustedRoots,
			...(target.trustedFiles ? { trustedFiles: target.trustedFiles } : {}),
			...(target.trustedFileRoot ? { trustedFileRoot: target.trustedFileRoot } : {}),
		});
		const body = transcript.events.length > 0
			? renderFleetTranscript(transcript, width, this.theme, this.markdownTheme, { expandedTools: this.expandedTools })
			: [];
		this.transcriptCache = transcript.readFailed ? undefined : { path: target.path, fingerprint, width, expandedTools: this.expandedTools, transcript, body };
		return { transcript, body: [...body] };
	}

	private rosterNode(): SemanticNode {
		return {
			kind: "list",
			title: `Roster · ${this.snapshot.items.length}`,
			items: this.snapshot.items.map((item, index) => ({
				id: item.key,
				label: item.agent,
				icon: item.state === "failed" || item.state === "stopped" ? "×" : item.state === "complete" || item.state === "completed" ? "✓" : "●",
				checked: index === this.selected,
				detail: [item.description ?? (item.kind === "async" ? item.task : undefined), item.runId.slice(0, 8), itemMode(item)].filter(Boolean).join(" · "),
				badge: item.state,
				tone: item.state === "failed" ? "error" : item.state === "stopped" ? "warning" : index === this.selected ? "accent" : "muted",
			})),
		};
	}

	private formNode(): SemanticNode | undefined {
		if (this.steerDraft !== undefined) return {
			kind: "form", title: "Steer selected run", description: "A steering message is delivered to the selected child.",
			fields: [
				{ kind: "input", id: "mode", label: "Delivery mode", inputType: "select", value: this.steerMode, options: ["steer", "follow_up", "auto"].map((id) => ({ id, label: id })), required: true },
				{ kind: "input", id: "message", label: "Message", inputType: "text", value: this.steerDraft, placeholder: "Describe the course correction…", required: true },
			], submitLabel: "Steer", cancelLabel: "Cancel",
		};
		if (this.redoGuidanceDraft !== undefined) return {
			kind: "form", title: "Redo prompt with guidance",
			fields: [{ kind: "input", id: "guidance", label: "Guidance", inputType: "text", value: this.redoGuidanceDraft, placeholder: "What should change?", required: true }],
			submitLabel: "Redo", cancelLabel: "Cancel",
		};
		if (this.stopConfirming) return {
			kind: "form", title: "Confirm stop", description: `Stop async run ${this.snapshot.items[this.selected]?.runId ?? "selected run"}? This ends the run; use interrupt for a resumable pause.`,
			fields: [{ kind: "input", id: "confirm", label: "Confirmation", inputType: "select", value: "no", options: [{ id: "no", label: "Keep running" }, { id: "yes", label: "Stop run" }], required: true }],
			submitLabel: "Confirm", cancelLabel: "Cancel",
		};
		return undefined;
	}

	private detailNode(width = 74): SemanticNode {
		const form = this.formNode();
		if (form) return form;
		const selected = this.snapshot.items[this.selected];
		if (this.promptAuditOpen) {
			const promptText = this.selectedPromptText() ?? "Selected prompt unavailable.";
			const items = this.promptAuditItems();
			const position = selected ? items.findIndex(({ item }) => item.key === selected.key) : -1;
			const auditLines: SemanticTextLine[] = [
				{ text: "Retention: live memory only · no storage", tone: "dim" },
				{ text: selected ? `Run: ${selected.runId} · Agent: ${selected.agent}` : "Selected prompt unavailable" },
				{ text: "" },
				...promptText.split(/\r?\n/).map((text) => ({ text })),
			];
			if (this.actionNotice) auditLines.unshift({ text: plainLine(this.actionNotice.text), tone: this.actionNotice.isError ? "error" : "success" });
			if (this.actionBusy) auditLines.unshift({ text: "Action pending…", tone: "accent" });
			return { kind: "text", title: `Prompt Audit · ${promptAuditViewLabel(this.promptAuditView)} · ${position >= 0 ? `${position + 1}/${items.length}` : "unavailable"}`, wrap: true, lines: auditLines };
		}
		if (selected) {
			const target = transcriptTarget(selected, this.state);
			if (target) {
				const { transcript, body } = this.renderedTranscript(target, Math.max(24, width));
				if (transcript.events.length > 0) {
					const childPart = "index" in selected && selected.index !== undefined ? ` · child ${selected.index + 1}` : "";
					const modelThinking = itemModelThinking(selected);
					const logLines: SemanticTextLine[] = [
						{ text: `${itemSource(selected)} · ${selected.runId.slice(0, 8)}${childPart} · ${itemMode(selected)}`, tone: "dim" },
						...(modelThinking ? [{ text: modelThinking, tone: "muted" as const }] : []),
						...(this.snapshot.error ? [{ text: `Fleet scan warning: ${this.snapshot.error}`, tone: "warning" as const }] : []),
						...(transcript.warning ? [{ text: `Transcript preview warning: ${transcript.warning}`, tone: "warning" as const }] : []),
						...body.map((text) => ({ text: plainLine(text) })),
					];
					if (this.actionNotice) logLines.unshift({ text: plainLine(this.actionNotice.text), tone: this.actionNotice.isError ? "error" : "success" });
					if (this.actionBusy) logLines.unshift({ text: "Action pending…", tone: "accent" });
					return {
						kind: "log", title: `${selected.agent} · ${selected.state} · ${this.expandedTools ? "tools expanded" : "tools folded"}`,
						lines: logLines, followEnd: true, maxHeight: 28,
					};
				}
			}
		}
		const lines: SemanticTextLine[] = detailLines(selected, this.snapshot.error, this.state).map((text) => ({ text: plainLine(text) }));
		if (selected?.kind === "async") {
			const modelThinking = itemModelThinking(selected);
			if (modelThinking && !lines.some((line) => line.text.includes(modelThinking))) {
				lines.unshift({ text: `Model: ${modelThinking}`, tone: "muted" });
			}
		}
		if (this.actionNotice) lines.unshift({ text: plainLine(this.actionNotice.text), tone: this.actionNotice.isError ? "error" as const : "success" as const });
		if (this.actionBusy) lines.unshift({ text: "Action pending…", tone: "accent" as const });
		return { kind: "text", title: selected ? `${selected.agent} · ${selected.state} · ${this.expandedTools ? "tools expanded" : "tools folded"}` : "Fleet detail", lines, wrap: true };
	}

	private actionItems(): SemanticAction[] {
		if (this.steerDraft !== undefined || this.redoGuidanceDraft !== undefined || this.stopConfirming) return [
			{ id: "cancel-input", label: "Cancel", shortcut: "esc" },
		];
		if (this.promptAuditOpen) return [
			{ id: "prompt-authored", label: "Authored", shortcut: "1" },
			{ id: "prompt-runtime", label: "Runtime", shortcut: "2" },
			{ id: "prompt-effective", label: "Effective", shortcut: "3" },
			{ id: "prompt-redo", label: "Redo", shortcut: "g" },
			{ id: "prompt-copy", label: "Copy", shortcut: "c" },
			{ id: "prompt-close", label: "Back", shortcut: "esc" },
		];
		return [
			{ id: "refresh", label: "Refresh", shortcut: bindingLabel(this.keybindings, "refresh").toLowerCase() },
			{ id: "steer", label: "Steer", shortcut: bindingLabel(this.keybindings, "steer") },
			{ id: "stop", label: "Stop", shortcut: bindingLabel(this.keybindings, "stop"), destructive: true },
			{ id: "toggle-tools", label: "Tools", shortcut: bindingLabel(this.keybindings, "toggleTools") },
			{ id: "prompt-audit", label: "Prompt Audit", shortcut: "p" },
			{ id: "inspect", label: "Inspect", shortcut: "enter" },
			{ id: "close", label: "Close", shortcut: bindingLabel(this.keybindings, "close").toLowerCase() },
		];
	}

	/** Build a side-effect-free snapshot for either semantic TUI frontend. */
	buildSemanticNode(width = 120): SemanticNode {
		return {
			kind: "panel", layout: "split", title: "Subagent Fleet · live",
			children: [this.rosterNode(), this.detailNode(Math.max(24, Math.floor(width * 0.62) - 2))],
			actions: this.actionItems(),
		};
	}

	/** Handle semantic actions emitted by classic Pi or pi-native-tui. */
	handleSemanticAction(actionId: string, targetId?: string, payload?: unknown): void {
		if (this.disposed) return;
		if (actionId === "select" && targetId) {
			const index = this.snapshot.items.findIndex((item) => item.key === targetId);
			if (index >= 0) this.selectItem(index);
			return;
		}
		if (actionId === "cancel" || actionId === "cancel-input") {
			if (this.steerDraft !== undefined || this.redoGuidanceDraft !== undefined || this.stopConfirming) { this.resetActionInput(); this.emitUpdate(); }
			else this.close();
			return;
		}
		switch (actionId) {
			case "close": case "escape": return this.close();
			case "refresh": this.transcriptCache = undefined; this.refresh(); this.emitUpdate(); return;
			case "activate": if (targetId) this.selectByTarget(targetId); this.inspectSelected(); return;
			case "inspect": return this.inspectSelected();
			case "toggle-tools": this.expandedTools = !this.expandedTools; this.transcriptCache = undefined; this.emitUpdate(); return;
			case "prompt-audit":
				if (!this.selectedPromptAudit()) this.setActionNotice({ text: "Prompt Audit is available only for a live child owned by this session.", isError: true });
				else { this.promptAuditOpen = true; this.promptAuditView = "authored"; this.actionNotice = undefined; this.emitUpdate(); }
				return;
			case "prompt-authored": this.promptAuditView = "authored"; this.emitUpdate(); return;
			case "prompt-runtime": this.promptAuditView = "runtime"; this.emitUpdate(); return;
			case "prompt-effective": this.promptAuditView = "effective"; this.emitUpdate(); return;
			case "prompt-close": this.promptAuditOpen = false; this.resetActionInput(); this.emitUpdate(); return;
			case "prompt-copy": {
				const text = this.selectedPromptText();
				if (!text) this.setActionNotice({ text: "No prompt view is available to copy.", isError: true });
				else if (!this.options.copyText) this.setActionNotice({ text: "Clipboard is unavailable in this context.", isError: true });
				else this.runAction(async () => { await this.options.copyText!(text); return { text: "Copied visible prompt view." }; });
				return;
			}
			case "prompt-redo": {
				const prompt = this.selectedPromptAudit();
				if (!prompt) this.setActionNotice({ text: "Prompt Audit is available only for a live child owned by this session.", isError: true });
				else if (!prompt.rerun) this.setActionNotice({ text: "Redo is not safe for this prompt in this slice.", isError: true });
				else if (!this.options.actions?.redoPrompt) this.setActionNotice({ text: "Redo controls are unavailable in this context.", isError: true });
				else { this.redoGuidanceDraft = ""; this.actionNotice = undefined; this.emitUpdate(); }
				return;
			}
			case "steer": {
				const target = this.selectedSteerAction();
				if ("reason" in target || !this.options.actions) this.setActionNotice({ text: "reason" in target ? target.reason : "Fleet controls are unavailable in this context.", isError: true });
				else { this.steerDraft = ""; this.steerMode = "steer"; this.actionNotice = undefined; this.emitUpdate(); }
				return;
			}
			case "stop": {
				const target = this.selectedAsyncAction();
				if ("reason" in target || !this.options.actions) this.setActionNotice({ text: "reason" in target ? target.reason : "Fleet controls are unavailable in this context.", isError: true });
				else { this.stopConfirming = true; this.actionNotice = undefined; this.emitUpdate(); }
				return;
			}
			case "submit": this.handleDialogResult(payload); return;
			default: return;
		}
	}

	private selectByTarget(targetId: string): void {
		const index = this.snapshot.items.findIndex((item) => item.key === targetId);
		if (index >= 0) this.selected = index;
	}

	/** Process values returned when a native semantic form settles. */
	handleDialogResult(result: unknown): void {
		const values = result && typeof result === "object" ? result as Record<string, unknown> : {};
		if (this.steerDraft !== undefined) {
			const target = this.selectedSteerAction();
			const message = String(values.message ?? this.steerDraft ?? "").trim();
			const mode = values.mode === "follow_up" || values.mode === "auto" ? values.mode : "steer";
			this.resetActionInput();
			if ("reason" in target || !this.options.actions) this.setActionNotice({ text: "reason" in target ? target.reason : "Fleet controls are unavailable in this context.", isError: true });
			else if (!message) this.setActionNotice({ text: "Steer message cannot be empty.", isError: true });
			else this.runAction(() => this.options.actions!.steer({ ...target, message, mode }));
			return;
		}
		if (this.redoGuidanceDraft !== undefined) {
			const guidance = String(values.guidance ?? this.redoGuidanceDraft ?? "").trim();
			const selected = this.snapshot.items[this.selected];
			this.resetActionInput();
			if (!guidance) this.setActionNotice({ text: "Redo guidance cannot be empty.", isError: true });
			else if (selected?.kind !== "foreground-active" || !this.options.actions?.redoPrompt) this.setActionNotice({ text: "Redo is unavailable for this prompt.", isError: true });
			else this.runAction(() => this.options.actions!.redoPrompt!({ runId: selected.runId, index: selected.index ?? 0, guidance, control: selected.control }));
			return;
		}
		if (this.stopConfirming) {
			const confirmed = values.confirm === "yes";
			const target = this.selectedAsyncAction();
			this.resetActionInput();
			if (!confirmed) { this.emitUpdate(); return; }
			if ("reason" in target || !this.options.actions) this.setActionNotice({ text: "reason" in target ? target.reason : "Fleet controls are unavailable in this context.", isError: true });
			else this.runAction(() => Promise.resolve(this.options.actions!.stop({ runId: target.item.runId, asyncDir: target.item.run.asyncDir, ...(target.item.index !== undefined ? { index: target.item.index } : {}) })));
		}
	}

	isInlineFormOpen(): boolean {
		return this.steerDraft !== undefined || this.redoGuidanceDraft !== undefined || this.stopConfirming;
	}

	private close(): void {
		this.dispose();
		this.done(undefined);
	}

	get focused(): boolean { return this.hasFocus === true; }
	set focused(value: boolean) { if (value !== this.hasFocus) { this.hasFocus = value; this.tui.requestRender(); } }

	invalidate(): void { this.transcriptCache = undefined; this.refresh(); this.emitUpdate(); }
	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		if (this.refreshTimer) clearTimeout(this.refreshTimer);
		this.refreshTimer = undefined;
	}

	/** Compatibility renderer for direct component tests; semantic hosts use buildSemanticNode. */
	render(width: number): string[] {
		if (this.hasFocus === false && this.tui.getFocusedComponent?.() !== this.openedOver) return [];
		return semanticLines(this.buildSemanticNode(width)).map((line) => line.slice(0, Math.max(0, width)));
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		return event.type === "wheel" ? { handled: true, render: false } : undefined;
	}

	/** Compatibility input path for direct component tests. Native hosts emit semantic actions. */
	handleInput(data: string): void {
		if (this.redoGuidanceDraft !== undefined) {
			if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) return this.handleSemanticAction("cancel-input");
			if (matchesKey(data, "return") || data === "\r" || data === "\n") return this.handleDialogResult({ guidance: this.redoGuidanceDraft });
			if (matchesKey(data, "backspace") || data === "\x7f") this.redoGuidanceDraft = this.redoGuidanceDraft.slice(0, -1);
			else if (data.length === 1 && data >= " ") this.redoGuidanceDraft += data;
			this.emitUpdate(); return;
		}
		if (this.steerDraft !== undefined) {
			if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) return this.handleSemanticAction("cancel-input");
			if (matchesKey(data, "tab") || data === "\t") { const modes: SteerDeliveryMode[] = ["steer", "follow_up", "auto"]; this.steerMode = modes[(modes.indexOf(this.steerMode) + 1) % modes.length]!; }
			else if (matchesKey(data, "return") || data === "\r" || data === "\n") return this.handleDialogResult({ message: this.steerDraft, mode: this.steerMode });
			else if (matchesKey(data, "backspace") || data === "\x7f") this.steerDraft = this.steerDraft.slice(0, -1);
			else if (data.length === 1 && data >= " ") this.steerDraft += data;
			this.emitUpdate(); return;
		}
		if (this.stopConfirming) {
			if (matchesKey(data, "return") || data.toLowerCase() === "y") return this.handleDialogResult({ confirm: "yes" });
			if (matchesKey(data, "escape") || data.toLowerCase() === "n") return this.handleSemanticAction("cancel-input");
			return;
		}
		if (this.promptAuditOpen) {
			if (matchesKey(data, "escape")) return this.handleSemanticAction("prompt-close");
			if (data === "1" || data === "2" || data === "3") return this.handleSemanticAction(data === "1" ? "prompt-authored" : data === "2" ? "prompt-runtime" : "prompt-effective");
			if (data === "g") return this.handleSemanticAction("prompt-redo");
			if (data === "c") return this.handleSemanticAction("prompt-copy");
			if (data === "j") return this.movePromptSelection(1);
			if (data === "k") return this.movePromptSelection(-1);
			return;
		}
		if (matchesFleetAction(data, this.keybindings, "close")) return this.handleSemanticAction("close");
		if (matchesFleetAction(data, this.keybindings, "selectUp")) return this.moveSelection(-1);
		if (matchesFleetAction(data, this.keybindings, "selectDown")) return this.moveSelection(1);
		if (matchesFleetAction(data, this.keybindings, "refresh")) return this.handleSemanticAction("refresh");
		if (matchesFleetAction(data, this.keybindings, "steer")) return this.handleSemanticAction("steer");
		if (matchesFleetAction(data, this.keybindings, "stop")) return this.handleSemanticAction("stop");
		if (matchesFleetAction(data, this.keybindings, "toggleTools")) return this.handleSemanticAction("toggle-tools");
		if (matchesFleetAction(data, this.keybindings, "inspect")) return this.handleSemanticAction("inspect");
		if (data === "p") this.handleSemanticAction("prompt-audit");
	}
}

export async function openSubagentFleet(ctx: ExtensionContext, state: SubagentState, options: FleetViewOptions = {}): Promise<void> {
	const wasOpen = state.fleetInspectorOpen === true;
	state.fleetInspectorOpen = true;
	if (typeof ctx.ui.setWidget === "function") ctx.ui.setWidget(FLEET_STATUS_WIDGET_KEY, undefined);
	const ui = ctx.ui as unknown as SemanticSurfaceUi;
	const copyText = options.copyText ?? (async (text: string) => {
		const module = await import("@earendil-works/pi-coding-agent");
		const copyToClipboard = (module as { copyToClipboard?: (value: string) => Promise<void> | void }).copyToClipboard;
		if (!copyToClipboard) throw new Error("Clipboard is unavailable in this Pi version.");
		await copyToClipboard(text);
	});
	const actions = options.actions ?? {
		steer: async (input: { runId: string; asyncDir: string; index?: number; message: string; mode: SteerDeliveryMode }) => {
			const status = readStatus(input.asyncDir);
			const liveWorkflowRunId = status?.mode === "workflow" && state.workflowControllers?.has(status.runId || input.runId)
				? status.runId || input.runId
				: undefined;
			if (liveWorkflowRunId) {
				const route = state.foregroundControls.get(input.runId)?.parentWorkflowRunId === liveWorkflowRunId
					? resolveWorkflowForegroundSteeringTarget({ state, childRunId: input.runId, asyncDirRoot: options.asyncDirRoot ?? DIRS.async })
					: resolveWorkflowForegroundSteeringTarget({ state, workflowRunId: liveWorkflowRunId, asyncDirRoot: options.asyncDirRoot ?? DIRS.async });
				if (!route.ok) return { text: route.message, isError: true };
				return firstToolResultText(await steerWorkflowForegroundTarget({ target: route.target, message: input.message, mode: input.mode, ...(input.index !== undefined ? { index: input.index } : {}) }), `Failed to steer foreground run ${input.runId}.`);
			}
			return firstToolResultText(await steerAsyncRun({
				state,
				runId: input.runId,
				...(input.index !== undefined ? { index: input.index } : {}),
				message: input.message,
				mode: input.mode,
				location: { asyncDir: input.asyncDir, resolvedId: input.runId } as Parameters<typeof steerAsyncRun>[0]["location"],
			}), `Failed to steer async run ${input.runId}.`);
		},
		stop: (input: { runId: string; asyncDir: string; index?: number }) => firstToolResultText(stopAsyncRun(state, input.runId, undefined, { asyncDir: input.asyncDir, resolvedId: input.runId }), `Failed to stop async run ${input.runId}.`),
		inspect: async (input: { runId: string; asyncDir: string; index?: number }) => firstToolResultText(await handleInspectorAction("inspector.open", {
			id: input.runId,
			dir: input.asyncDir,
			focus: true,
			...(input.index !== undefined ? { index: input.index } : {}),
		}, {
			state,
			sessionRoots: state.trustedSessionRoots,
			cwd: state.baseCwd,
			...(state.authorityPolicy ? { authorityPolicy: state.authorityPolicy } : {}),
			...(state.missionStoreConfig ? { missions: state.missionStoreConfig } : {}),
			plugins: options.inspectorPlugins?.(),
			...(options.inspectorEnv ? { env: options.inspectorEnv } : {}),
		}), `Failed to open inspector for async run ${input.runId}.`),
		redoPrompt: async (input: { runId: string; index: number; guidance: string; control?: ForegroundRunControl }) => {
			const control = input.control ?? state.foregroundControls.get(input.runId);
			if (!control?.promptAuditRedo) return { text: "Redo is not available for this live child.", isError: true };
			return control.promptAuditRedo(input.index, input.guidance);
		},
	} satisfies FleetActionHandlers;
	if (typeof ui.requestSemanticDialog !== "function") {
		state.fleetInspectorOpen = wasOpen;
		if (ctx.hasUI) ctx.ui.notify("Subagent Fleet requires semantic dialog UI support", "error");
		return;
	}

	let dashboard: SubagentFleetComponent | undefined;
	let unsubscribe: (() => void) | undefined;
	try {
		const semanticTheme = (ctx.ui as unknown as { theme: Theme }).theme;
		dashboard = new SubagentFleetComponent(
			{ terminal: { rows: 36 }, requestRender() {} },
			semanticTheme,
			state,
			() => ui.closeSemanticDialog?.(FLEET_DIALOG_KEY),
			{ ...options, actions, copyText },
		);
		dashboard.setUpdateHandler((node) => ui.updateSemanticDialog?.(FLEET_DIALOG_KEY, node));
		unsubscribe = ui.onSemanticAction?.((event) => {
			if (event.surfaceKey === FLEET_DIALOG_KEY) dashboard?.handleSemanticAction(event.actionId, event.targetId, event.payload);
		});
		while (true) {
			const result = await ui.requestSemanticDialog<unknown>(FLEET_DIALOG_KEY, dashboard.buildSemanticNode(), {
				title: "Subagent Fleet", width: 120, maxHeight: 36, stayOpen: true,
			});
			// Inline forms can be opened after the dashboard itself was mounted. Read
			// the live controller state when the native dialog settles, not state from
			// before requestSemanticDialog() began awaiting user input.
			if (dashboard.isInlineFormOpen()) {
				if (result === undefined) dashboard.handleSemanticAction("cancel-input");
				else dashboard.handleDialogResult(result);
				continue;
			}
			if (result === undefined) break;
		}
	} finally {
		unsubscribe?.();
		dashboard?.dispose();
		state.fleetInspectorOpen = wasOpen;
	}
}
