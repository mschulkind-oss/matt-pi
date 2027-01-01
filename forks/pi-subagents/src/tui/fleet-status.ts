import { FLEET_FALLBACK_WIDGET_KEY, FLEET_STATUS_BAR_KEY, buildFleetFooterStatusText, buildFleetSemanticTreeNode, hasSemanticSurface } from "../matt-pi/fleet/semantic-surface.ts";
export { FLEET_FALLBACK_WIDGET_KEY, FLEET_STATUS_BAR_KEY };
import { FLEET_CLOCK_MS, fleetFrameNow, subscribeFleetPulse } from "../matt-pi/fleet/fleet-clock.ts";
import { hasNextLowerPanel, registerLowerPanel } from "../matt-pi/fleet/lower-panel-navigation.ts";
import {
	FLEET_ATTENTION_REASON_ORDER,
	fleetAttentionReason,
	fleetKnownCounters,
	fleetPhysicalRows,
	fleetRosterElapsed,
	fleetRosterLine,
	recordedAttentionCause,
	type AttentionCause,
	type FleetAttentionReason,
	type FleetRosterFacts,
	type FleetRosterLive,
	type FleetRosterTone,
} from "../matt-pi/fleet/fleet-roster.ts";
import { progressLiveness, projectedActivityName } from "../matt-pi/progress-clocks/progress-clocks.ts";
import { parseNativeProgress, type NativeProgressFields } from "../matt-pi/progress-clocks/native-progress-clock.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type EditorComponent, isKeyRelease, Key, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { snapshotExternalRuns } from "../api/external-runs.ts";
import { formatModelThinking } from "../shared/formatters.ts";
import { formatToolUseStat } from "../shared/run-facts.ts";
import type { AsyncJobState, AsyncJobStep, FleetViewPlacement, HerdrProjectPaneSnapshot, HostStepState, HostStepVerdict, NestedRunSummary, NestedStepSummary, SubagentState } from "../shared/types.ts";
import { projectAsyncWorkflowRows, workflowChildOwners, workflowChildrenByOwner, type AsyncStatusWorkflowRow } from "../runs/shared/async-status-projection.ts";
import { contextModeLabel } from "../runs/shared/context-mode.ts";
import { formatWorkflowJsonPreview } from "../workflows/scripted-workflow.ts";
import { hostStepReportName, hostStepVerdictLabel } from "../runs/shared/host-step-status.ts";
import { canRenderComponents, isStaleExtensionContextError } from "../shared/extension-context.ts";
import { reportSessionWarning } from "../shared/session-warnings.ts";
import { PROMPT_REDACTED } from "../shared/utils.ts";
import { inlineWorkflowRenderKey, stepTaskSummary } from "./render.ts";
import { runningTone } from "./running-tone.ts";
import { childThinkingLevel, type ThinkingLevel } from "../shared/model-info.ts";
import { formatWorkflowChecklistBottleneck, formatWorkflowChecklistPhase, formatWorkflowChecklistSummary, projectWorkflowChecklist, type WorkflowChecklistPhase, type WorkflowChecklistProjection } from "../workflows/workflow-checklist.ts";

export const FLEET_STATUS_WIDGET_KEY = "subagent-fleet-status";

export const DEFAULT_FLEET_VIEW_MAX_ROWS = 20;
const REFRESH_MS = FLEET_CLOCK_MS;
const STATUS_HEARTBEAT_STALE_MS = 60_000;

type Theme = ExtensionContext["ui"]["theme"];

function cleanDisplayText(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed && trimmed !== PROMPT_REDACTED ? trimmed : undefined;
}

const FLEET_AGENT_IDENTITY_COLORS = [
	"mdLink",
	"mdHeading",
	"syntaxFunction",
	"syntaxKeyword",
	"syntaxNumber",
	"syntaxType",
	"syntaxVariable",
	"customMessageLabel",
	"toolTitle",
	"thinkingMedium",
	"thinkingHigh",
	"mdQuote",
	"bashMode",
	"userMessageText",
	"mdCode",
	"syntaxOperator",
] as const satisfies readonly Exclude<Parameters<Theme["fg"]>[0], "accent" | "success" | "error" | "warning" | "muted" | "dim">[];

export function fleetAgentIdentityColor(identity: string): (typeof FLEET_AGENT_IDENTITY_COLORS)[number] {
	let hash = 2166136261;
	for (let i = 0; i < identity.length; i++) {
		hash ^= identity.charCodeAt(i);
		hash = Math.imul(hash, 16777619);
	}
	return FLEET_AGENT_IDENTITY_COLORS[(hash >>> 0) % FLEET_AGENT_IDENTITY_COLORS.length]!;
}

type FleetStatusTui = {
	terminal?: { rows?: number };
	requestRender(): void;
};
type FleetStatusEntry = {
	key: string;
	runId?: string;
	surface?: "project-pane";
	parentKey?: string;
	workflowWrapper?: boolean;
	agent: string;
	displayLabel?: string;
	modelThinking?: string;
	description?: string;
	/** The child's task summary shown on its row, from the same source as the async status card. */
	task?: string;
	startedAt: number;
	tokens: number;
	window?: number;
	toolCount?: number;
	turnCount?: number;
	currentTool?: string;
	lastActivityAt?: number;
	activityState?: string;
	attention?: boolean;
	/** A retained active status restored from disk without newer write/heartbeat proof. */
	unverified?: boolean;
	stale?: boolean;
	/** Frozen elapsed time up to the last recorded status write while unverified. */
	recordedElapsedMs?: number;
	attentionCause?: AttentionCause;
	nativeProgress?: NativeProgressFields["nativeProgress"];
	state: string;
	external?: true;
	projectPane?: HerdrProjectPaneSnapshot;
	nestedChildren?: NestedRunSummary[];
	workflowRows?: AsyncStatusWorkflowRow[];
	workflowChecklist?: WorkflowChecklistProjection;
};

type FleetNestedRow = {
	key?: string;
	runId?: string;
	controllerContext?: boolean;
	currentContext?: boolean;
	ownerAttention?: boolean;
	name: string;
	agentIdentity?: string;
	state: NestedRunSummary["state"] | NestedStepSummary["status"];
	modelThinking?: string;
	/** Thinking level of the child this row stands for; it colors the running glyph. */
	thinking?: ThinkingLevel;
	activity?: string;
	attention?: boolean;
	attentionCause?: AttentionCause;
	startedAt?: number;
	endedAt?: number;
	depth: number;
	overflow?: number;
};

type FleetTreeRow =
	| { kind: "owner"; entry: FleetStatusEntry }
	| { kind: "child"; entry: FleetStatusEntry; depth: number; last: boolean }
	| { kind: "workflow-phase"; ownerKey: string; phase: WorkflowChecklistPhase; last: boolean }
	| { kind: "workflow"; ownerKey: string; row: AsyncStatusWorkflowRow; last: boolean; topLevel?: boolean }
	| { kind: "nested"; ownerKey: string; row: FleetNestedRow; last: boolean; topLevel?: boolean };

export interface FleetTreeOptions {
	suppressWorkflowWrappers?: boolean;
	hidePassiveHistory?: boolean;
}

export interface FleetStatusOptions {
	widgetEnabled?: boolean;
	refreshMs?: number;
	maxAgentRows?: number | null;
	maxRows?: number | null;
	placement?: FleetViewPlacement;
	onWorkflowCoverageChange?: (ui: ExtensionContext["ui"], coverage: ReadonlyMap<string, string>) => void;
}

export function resolveFleetViewPlacement(value: unknown): FleetViewPlacement {
	return value === "aboveEditor" ? "aboveEditor" : "belowEditor";
}

export function resolveFleetViewMaxRows(value: unknown): number {
	if (value === null) return Infinity;
	if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
	return DEFAULT_FLEET_VIEW_MAX_ROWS;
}

export function formatFleetOverflowLine(hiddenAbove: number, hiddenBelow: number): string | undefined {
	const parts = [
		hiddenAbove > 0 ? `↑ ${hiddenAbove} more` : undefined,
		hiddenBelow > 0 ? `↓ ${hiddenBelow} more` : undefined,
	].filter((part): part is string => Boolean(part));
	return parts.length > 0 ? parts.join(" · ") : undefined;
}

export function formatFleetElapsed(ms: number): string {
	return `${Math.max(0, Math.round(ms / 1000))}s`;
}

function detailElapsed(row: Pick<AsyncStatusWorkflowRow, "startedAt" | "endedAt" | "durationMs"> & { state: string }): string | undefined {
	const duration = row.state === "running" && row.startedAt !== undefined
		? Date.now() - row.startedAt
		: row.durationMs ?? (row.startedAt !== undefined && row.endedAt !== undefined ? row.endedAt - row.startedAt : undefined);
	return duration !== undefined ? formatFleetElapsed(duration) : undefined;
}

export function formatFleetTokens(count: number, window?: number, windowCount = 1): string {
	const compact = (value: number): string => value >= 1_000_000
		? `${(value / 1_000_000).toFixed(1)}M`
		: value >= 1_000
			? `${(value / 1_000).toFixed(1)}k`
			: `${Math.max(0, Math.round(value))}`;
	return window !== undefined
		? `↓ ${compact(window)} ${windowCount > 1 ? "Σ windows" : "window"} · ${compact(count)} spent`
		: `↓ ${compact(count)} tokens`;
}

function rightAlign(left: string, right: string, width: number): string {
	const rightWidth = visibleWidth(right);
	const maxLeftWidth = Math.max(0, width - rightWidth - 1);
	const leftClamped = truncateToWidth(left, maxLeftWidth);
	const gap = Math.max(1, width - visibleWidth(leftClamped) - rightWidth);
	return truncateToWidth(`${leftClamped}${" ".repeat(gap)}${right}`, width);
}

function isActiveState(value: string): boolean {
	return value === "running" || value === "queued" || value === "pending";
}

function fleetJobProofAt(job: Pick<AsyncJobState, "updatedAt" | "heartbeatAt">): number | undefined {
	const proof = Math.max(job.updatedAt ?? Number.NEGATIVE_INFINITY, job.heartbeatAt ?? Number.NEGATIVE_INFINITY);
	return Number.isFinite(proof) ? proof : undefined;
}

/**
 * Whether an active job's state is observed. "unverified": restored from disk by this process with
 * no newer write or heartbeat since. "stale": no real progress for STATUS_HEARTBEAT_STALE_MS.
 */
function fleetJobLiveness(
	job: Pick<AsyncJobState, "restoredAt" | "updatedAt" | "heartbeatAt" | "status">,
	now: number,
	progressAt: number | undefined,
): "live" | "unverified" | "stale" {
	if (!isActiveState(job.status)) return "live";
	const proof = fleetJobProofAt(job) ?? Number.NEGATIVE_INFINITY;
	if (job.restoredAt !== undefined && !(proof > job.restoredAt)) return "unverified";
	if (progressAt !== undefined && now - progressAt > STATUS_HEARTBEAT_STALE_MS) return "stale";
	return "live";
}

function fleetProgressAt(job: Pick<AsyncJobState, "nativeProgress"> & NativeProgressFields, step: (Pick<AsyncJobStep, "agent"> & NativeProgressFields) | undefined): number | undefined {
	return parseNativeProgress(step?.nativeProgress)?.lastProgressAt ?? parseNativeProgress(job.nativeProgress)?.lastProgressAt;
}

function nestedStateIsCurrent(state: string): boolean {
	return !["complete", "completed", "failed", "partial", "stopped", "rejected"].includes(state);
}

function currentNestedRunIds(children: NestedRunSummary[] | undefined): ReadonlySet<string> {
	const current = new Set<string>();
	const visited = new Set<NestedRunSummary>();
	const parents = new Map<string, Set<string>>();
	const visit = (runs: NestedRunSummary[] | undefined, parentId?: string): void => {
		for (const run of runs ?? []) {
			const ids = parents.get(run.id) ?? new Set<string>();
			if (parentId) ids.add(parentId);
			if (run.parentRunId) ids.add(run.parentRunId);
			parents.set(run.id, ids);
			if (visited.has(run)) continue;
			visited.add(run);
			if (
				nestedStateIsCurrent(run.state)
				|| run.activityState === "needs_attention"
				|| run.steps?.some((step) => nestedStateIsCurrent(step.status) || step.activityState === "needs_attention")
			) {
				current.add(run.id);
			}
			for (const step of run.steps ?? []) visit(step.children, run.id);
			visit(run.children, run.id);
		}
	};
	visit(children);
	// Alias subtrees and recorded-ID cycles share one bounded ancestor closure.
	for (const id of current) for (const parent of parents.get(id) ?? []) current.add(parent);
	return current;
}

function nestedRunLabel(run: NestedRunSummary): string {
	if (run.agent) return run.agent;
	if (run.agents?.length) return run.agents.length === 1 ? run.agents[0]! : `${run.agents.slice(0, 2).join(", ")}${run.agents.length > 2 ? ` +${run.agents.length - 2}` : ""}`;
	return run.id;
}

function nestedActivity(node: NestedRunSummary | NestedStepSummary): string | undefined {
	if (node.currentTool) return `tool ${node.currentTool}`;
	if (node.currentPath) return node.currentPath.split(/[\\/]/).at(-1);
	if (node.activityState === "needs_attention") return "needs attention";
	if (node.activityState === "active_long_running") return "long-running";
	return undefined;
}

function nestedStatusGlyph(state: FleetNestedRow["state"] | "planned", theme: Theme, thinking?: ThinkingLevel): string {
	if (state === "running") return runningTone(theme, thinking)("●");
	if (state === "queued" || state === "pending" || state === "planned") return theme.fg("muted", "◦");
	if (state === "complete" || state === "completed") return theme.fg("success", "✓");
	if (state === "failed" || state === "rejected") return theme.fg("error", "✗");
	return theme.fg("warning", "■");
}

function isAttentionState(value: string): boolean {
	return /fail|error|reject|timed.?out|partial|stop|cancel|interrupt|^unknown$/.test(value);
}

function entryIsStale(entry: Pick<FleetStatusEntry, "stale" | "activityState">): boolean {
	return entry.stale === true || entry.activityState === "stalled";
}

function entryNeedsAttention(entry: FleetStatusEntry): boolean {
	return Boolean(
		entry.attention
		|| entry.activityState === "needs_attention"
		|| entryIsStale(entry)
		|| isAttentionState(entry.state)
		|| (entry.projectPane && projectPaneNeedsAttention(entry.projectPane)),
	);
}

function entryAttentionReason(entry: FleetStatusEntry): FleetAttentionReason {
	const stale = entryIsStale(entry);
	const cause = recordedAttentionCause(entry) ?? entry.attentionCause;
	const activity = entry.currentTool ? `tool ${entry.currentTool}` : undefined;
	return fleetAttentionReason(entry.projectPane ? entry.projectPane.agentStatus : entry.state, activity, {
		stale,
		unverified: entry.unverified && !stale,
		cause,
	});
}

function nestedFleetRows(children: NestedRunSummary[] | undefined, materializedIds?: ReadonlySet<string>): FleetNestedRow[] {
	const rows: FleetNestedRow[] = [];
	const visitedRunIds = new Set<string>();
	const visitedObjects = new Set<NestedRunSummary>();
	const emittedKeys = new Set<string>();
	const current = currentNestedRunIds(children);
	const appendRuns = (runs: NestedRunSummary[] | undefined, depth: number): void => {
		for (const child of runs ?? []) {
			if (visitedObjects.has(child)) continue;
			if (child.id && visitedRunIds.has(child.id)) continue;
			visitedObjects.add(child);
			if (child.id) visitedRunIds.add(child.id);
			const steps = (child.mode === "parallel" || child.mode === "chain") ? child.steps ?? [] : [];
			if (!materializedIds?.has(child.id)) {
				if (steps.length > 0) {
					for (const [stepIndex, step] of steps.entries()) {
						const rowKey = `${child.id}:step:${stepIndex}`;
						if (!emittedKeys.has(rowKey)) {
							emittedKeys.add(rowKey);
							const modelThinking = formatModelThinking(step.requestedModel ?? step.model, step.thinking) || undefined;
							const thinking = childThinkingLevel(step);
							const activity = nestedActivity(step);
							const attentionCause = recordedAttentionCause(step as { activityState?: string; attentionCause?: AttentionCause });
							rows.push({
								key: rowKey,
								runId: child.id,
								currentContext: current.has(child.id),
								name: step.agent,
								agentIdentity: step.agent,
								state: step.status,
								depth,
								...(modelThinking ? { modelThinking } : {}),
								...(thinking ? { thinking } : {}),
								...(activity ? { activity } : {}),
								...(step.activityState === "needs_attention" || isAttentionState(step.status) ? { attention: true } : {}),
								...(attentionCause ? { attentionCause } : {}),
								...(step.startedAt !== undefined ? { startedAt: step.startedAt } : {}),
								...(step.endedAt !== undefined ? { endedAt: step.endedAt } : {}),
							});
						}
						appendRuns(step.children, depth + 1);
					}
				} else if (!emittedKeys.has(child.id)) {
					emittedKeys.add(child.id);
					const firstStep = child.steps?.[0];
					const modelThinking = formatModelThinking(
						child.requestedModel ?? firstStep?.requestedModel ?? child.model ?? firstStep?.model,
						child.thinking ?? firstStep?.thinking,
					) || undefined;
					const thinking = childThinkingLevel(child);
					const activity = nestedActivity(child);
					const attentionCause = recordedAttentionCause(child as { activityState?: string; attentionCause?: AttentionCause });
					const nestedMeta = child as NestedRunSummary & { controllerContext?: boolean; currentContext?: boolean };
					rows.push({
						key: child.id,
						runId: child.id,
						...(nestedMeta.controllerContext ? { controllerContext: true } : {}),
						currentContext: nestedMeta.currentContext ?? current.has(child.id),
						name: nestedRunLabel(child),
						agentIdentity: child.agent ?? child.agents?.join("\0") ?? child.id,
						state: child.state,
						depth,
						...(modelThinking ? { modelThinking } : {}),
						...(thinking ? { thinking } : {}),
						...(activity ? { activity } : {}),
						...(child.activityState === "needs_attention" || isAttentionState(child.state) ? { attention: true } : {}),
						...(attentionCause ? { attentionCause } : {}),
						...(child.startedAt !== undefined ? { startedAt: child.startedAt } : {}),
						...(child.endedAt !== undefined ? { endedAt: child.endedAt } : {}),
					});
				}
			} else {
				for (const step of steps) appendRuns(step.children, depth + 1);
			}
			appendRuns(child.children, depth + 1);
		}
	};
	appendRuns(children, 0);
	return rows;
}

function nestedWorkHasActiveState(children: NestedRunSummary[] | undefined): boolean {
	return nestedFleetRows(children).some((row) => isActiveState(row.state));
}

function nestedWorkIsCurrent(children: NestedRunSummary[] | undefined): boolean {
	return nestedFleetRows(children).some((row) => nestedStateIsCurrent(row.state) || row.attention === true || row.ownerAttention === true);
}

function workflowRowChildren(row: AsyncStatusWorkflowRow): NestedRunSummary[] | undefined {
	return (row as AsyncStatusWorkflowRow & { children?: NestedRunSummary[] }).children;
}

function workflowRowNeedsAttention(row: AsyncStatusWorkflowRow): boolean {
	return (row as AsyncStatusWorkflowRow & { needsAttention?: boolean }).needsAttention === true;
}

function isSuccessfulWorkflowHistory(row: AsyncStatusWorkflowRow): boolean {
	if (workflowRowNeedsAttention(row)) return false;
	if (row.kind) return row.state === "done" && row.verdict === "pass" && row.freshness?.stale !== true;
	return row.state === "complete" || row.state === "completed";
}

function jobHasCurrentDescendants(job: AsyncJobState): boolean {
	if (nestedWorkIsCurrent(job.nestedChildren)) return true;
	if ((job.steps ?? []).some((step) => step.activityState === "needs_attention" || nestedWorkIsCurrent(step.children))) return true;
	return job.mode === "workflow" && projectAsyncWorkflowRows(job.steps, job.workflowGraph ?? job.hostSteps, job.preflight)
		.some((row) => isActiveState(row.state) || workflowRowNeedsAttention(row));
}

function isStalledActivity(state: unknown): boolean {
	return state === "stalled";
}

function entryHasLiveNestedWork(entry: Pick<FleetStatusEntry, "nestedChildren" | "workflowRows">): boolean {
	return nestedWorkHasActiveState(entry.nestedChildren)
		|| (entry.workflowRows ?? []).some((row) => isActiveState(row.state) || nestedWorkHasActiveState(workflowRowChildren(row)));
}

function entryRunId(entry: Pick<FleetStatusEntry, "key" | "runId">): string | undefined {
	if (entry.runId) return entry.runId;
	if (!entry.key.startsWith("async:")) return undefined;
	const rest = entry.key.slice("async:".length);
	const sep = rest.lastIndexOf(":");
	return sep > 0 && /^\d+$/.test(rest.slice(sep + 1)) ? rest.slice(0, sep) : rest;
}

export function fleetTreeRows(entries: FleetStatusEntry[], options: FleetTreeOptions = {}): FleetTreeRow[] {
	const suppressWorkflowWrappers = options.suppressWorkflowWrappers === true;
	const hidePassiveHistory = options.hidePassiveHistory === true;
	const rows: FleetTreeRow[] = [];
	const entryKeys = new Set(entries.map((entry) => entry.key));
	const materializedRunIds = new Set(entries.map(entryRunId).filter((id): id is string => Boolean(id)));
	const unverifiedOwners = new Set(entries.filter((entry) => entry.unverified).map((entry) => entry.key));
	const childrenByParent = new Map<string, FleetStatusEntry[]>();
	for (const entry of entries) {
		if (!entry.parentKey || !entryKeys.has(entry.parentKey)) continue;
		const children = childrenByParent.get(entry.parentKey) ?? [];
		children.push(entry);
		childrenByParent.set(entry.parentKey, children);
	}
	const visited = new Set<string>();
	const emittedNestedKeys = new Set<string>();
	const appendNested = (
		children: NestedRunSummary[] | undefined,
		ownerKey: string,
		baseDepth: number,
		hasLaterSiblings: boolean,
		topLevel = false,
	): void => {
		const nested = nestedFleetRows(children, materializedRunIds)
			.map((row) => unverifiedOwners.has(ownerKey) && isActiveState(row.state)
				? { ...row, startedAt: undefined, activity: undefined }
				: row)
			.filter((row) => {
				if (hidePassiveHistory) {
					const visible = row.controllerContext
						? row.currentContext === true
						: (!["complete", "completed"].includes(row.state) || row.attention === true);
					if (!visible) return false;
				}
				if (row.key && emittedNestedKeys.has(row.key)) return false;
				if (row.key) emittedNestedKeys.add(row.key);
				return true;
			});
		for (const [index, row] of nested.entries()) {
			rows.push({
				kind: "nested",
				ownerKey,
				row: { ...row, depth: row.depth + baseDepth },
				last: !hasLaterSiblings && index === nested.length - 1,
				...(topLevel && row.depth === 0 ? { topLevel: true } : {}),
			});
		}
	};
	const append = (entry: FleetStatusEntry, depth: number, hasLaterSiblings: boolean): void => {
		if (visited.has(entry.key)) return;
		visited.add(entry.key);
		const attached = (childrenByParent.get(entry.key) ?? []).filter((child) => !visited.has(child.key));
		const workflowPhases = hidePassiveHistory ? [] : (entry.workflowChecklist?.phases ?? []);
		const workflowRows = (entry.workflowRows ?? []).filter((row) => !hidePassiveHistory || !isSuccessfulWorkflowHistory(row));
		const hasOwnNested = Boolean(entry.nestedChildren?.length);
		const hasDescendants = attached.length > 0 || workflowPhases.length > 0 || workflowRows.length > 0 || hasOwnNested;
		const suppressedWrapper = suppressWorkflowWrappers && entry.workflowWrapper === true;
		if (!suppressedWrapper) {
			if (depth === 0) {
				rows.push({ kind: "owner", entry });
			} else {
				rows.push({ kind: "child", entry, depth, last: !hasLaterSiblings && !hasDescendants });
			}
		}
		const childDepth = suppressedWrapper ? depth : depth + 1;
		for (const [index, child] of attached.entries()) {
			const childHasLater = index < attached.length - 1 || workflowPhases.length > 0 || workflowRows.length > 0 || hasOwnNested;
			append(child, childDepth, childDepth > 0 && (childHasLater || hasLaterSiblings));
		}
		for (const [index, phase] of workflowPhases.entries()) {
			rows.push({
				kind: "workflow-phase",
				ownerKey: entry.key,
				phase,
				last: index === workflowPhases.length - 1 && workflowRows.length === 0 && !hasOwnNested && !(depth > 0 && hasLaterSiblings),
			});
		}
		for (const [index, recorded] of workflowRows.entries()) {
			const row = entry.unverified && isActiveState(recorded.state)
				? { ...recorded, startedAt: undefined, activity: undefined }
				: recorded;
			const rowHasLater = index < workflowRows.length - 1 || hasOwnNested || (childDepth > 0 && hasLaterSiblings);
			const rowChildren = workflowRowChildren(row);
			rows.push({
				kind: "workflow",
				ownerKey: entry.key,
				row,
				last: !rowHasLater && !(rowChildren?.length),
				...(suppressedWrapper && depth === 0 ? { topLevel: true } : {}),
			});
			appendNested(rowChildren, entry.key, childDepth, rowHasLater);
		}
		appendNested(entry.nestedChildren, entry.key, suppressedWrapper ? depth : depth, childDepth > 0 && hasLaterSiblings, suppressedWrapper && depth === 0);
	};
	for (const entry of entries) {
		if (entry.parentKey && entryKeys.has(entry.parentKey)) continue;
		append(entry, 0, false);
	}
	// A parentKey cycle has no root; visit remaining cyclic entries once so none are hidden.
	for (const entry of entries) append(entry, 0, false);
	return rows;
}

function fleetTreeRowNeedsAttention(row: FleetTreeRow): boolean {
	if (row.kind === "owner" || row.kind === "child") return entryNeedsAttention(row.entry);
	if (row.kind === "workflow") {
		return workflowRowNeedsAttention(row.row)
			|| row.row.freshness?.stale === true
			|| row.row.activity === "needs attention"
			|| isAttentionState(row.row.state);
	}
	if (row.kind === "nested") {
		return row.row.attention === true
			|| row.row.activity === "needs attention"
			|| isAttentionState(row.row.state);
	}
	return row.phase.state === "blocked" || row.phase.state === "failed";
}

function fleetTreeRowReason(row: FleetTreeRow): FleetAttentionReason {
	if (row.kind === "owner" || row.kind === "child") return entryAttentionReason(row.entry);
	if (row.kind === "workflow") {
		const state = row.row.kind ? hostStepVerdictLabel(row.row.state as HostStepState, row.row.verdict as HostStepVerdict | undefined) : row.row.state;
		return fleetAttentionReason(state, row.row.activity, { stale: row.row.freshness?.stale === true });
	}
	if (row.kind === "nested") {
		return fleetAttentionReason(row.row.state, row.row.activity, { cause: row.row.attentionCause });
	}
	return fleetAttentionReason(row.phase.state);
}

export function fleetTreeAttentionSummary(tree: readonly FleetTreeRow[], extraEntries: readonly FleetStatusEntry[] = []): string {
	const counts = new Map<FleetAttentionReason, number>();
	const add = (reason: FleetAttentionReason) => counts.set(reason, (counts.get(reason) ?? 0) + 1);
	for (const row of tree) {
		if (!fleetTreeRowNeedsAttention(row)) continue;
		add(fleetTreeRowReason(row));
	}
	for (const entry of extraEntries) {
		if (!entryNeedsAttention(entry)) continue;
		add(entryAttentionReason(entry));
	}
	return FLEET_ATTENTION_REASON_ORDER
		.filter((reason) => counts.has(reason))
		.map((reason) => `${counts.get(reason)} ${reason}`)
		.join(" · ");
}

function foregroundDescription(control: { parentWorkflowRunId?: string; workflowKey?: string }, description: string | undefined): string | undefined {
	if (!control.parentWorkflowRunId) return description;
	const workflow = `workflow child: ${control.parentWorkflowRunId}${control.workflowKey ? ` (${control.workflowKey})` : ""}`;
	return description ? `${workflow} · ${description}` : workflow;
}

function workflowIdentityCandidates(step: Pick<AsyncJobStep, "workflowKey" | "runId">): string[] {
	return [...new Set([step.workflowKey, step.runId].filter((value): value is string => typeof value === "string" && value.length > 0))];
}

function asyncJobIdentityCandidates(job: AsyncJobState): string[] {
	return [...new Set([job.workflowKey, job.asyncId].filter((value): value is string => typeof value === "string" && value.length > 0))];
}

function linkedWorkflowParentKey(ownerRunId: string | undefined, activeWorkflowKeys: ReadonlySet<string>): string | undefined {
	if (!ownerRunId) return undefined;
	const parentKey = `async:${ownerRunId}`;
	return activeWorkflowKeys.has(parentKey) ? parentKey : undefined;
}

function workflowStepsWithoutMaterializedChildren(steps: AsyncJobStep[] | undefined, materializedChildIds: ReadonlySet<string> | undefined): AsyncJobStep[] | undefined {
	if (!steps?.length || !materializedChildIds?.size) return steps;
	return steps.filter((step) => !workflowIdentityCandidates(step).some((identity) => materializedChildIds.has(identity)));
}

function activeLeafAgentCount(entries: FleetStatusEntry[]): number {
	return entries.filter((entry) => !entry.workflowWrapper && !entry.surface && isActiveState(entry.state)).length;
}

function projectPaneNeedsAttention(pane: HerdrProjectPaneSnapshot): boolean {
	return ["attention", "blocked", "paused", "failed", "error"].some((status) => pane.agentStatus.includes(status))
		|| pane.summary?.includes("⚠") === true;
}

function projectName(projectRoot: string): string {
	return projectRoot.split(/[\\/]/).filter(Boolean).at(-1) ?? projectRoot;
}

function projectPaneEntries(state: SubagentState): FleetStatusEntry[] {
	return [...(state.herdrProjectPanes?.values() ?? [])]
		.filter((pane) => pane.state === "open")
		.sort((left, right) => left.openedAt.localeCompare(right.openedAt) || left.projectRoot.localeCompare(right.projectRoot))
		.map((pane) => ({
			key: `project-pane:${pane.projectRoot}`,
			surface: "project-pane" as const,
			agent: `${projectName(pane.projectRoot)} · ${pane.paneId}`,
			description: pane.summary,
			startedAt: Date.parse(pane.openedAt) || pane.refreshedAt,
			tokens: 0,
			state: pane.agentStatus || "unknown",
			projectPane: pane,
		}));
}

export function collectFleetStatusEntries(state: SubagentState, fullInventory = false): FleetStatusEntry[] {
	const now = Date.now();
	const entries: FleetStatusEntry[] = [];
	const childOwners = workflowChildOwners(state.asyncJobs.values());
	const currentJobIds = new Set<string>();
	for (const job of state.asyncJobs.values()) {
		try {
			if (
				!["complete", "completed", "failed", "stopped", "rejected", "partial"].includes(job.status)
				|| job.activityState === "needs_attention"
				|| jobHasCurrentDescendants(job)
			) {
				currentJobIds.add(job.asyncId);
			}
		} catch {
			currentJobIds.add(job.asyncId); // Unreadable records must reach incomplete/raw-status disclosure.
		}
	}
	const jobsById = new Map([...state.asyncJobs.values()].map((job) => [job.asyncId, job]));
	for (const control of state.foregroundControls.values()) {
		const ownerId = childOwners.get(control.runId) ?? control.parentWorkflowRunId;
		if (ownerId && jobsById.get(ownerId)?.mode === "workflow") currentJobIds.add(ownerId);
	}
	// Set iteration visits added ancestors once, including cycles, without rewalking each descendant's chain.
	for (const id of currentJobIds) {
		const job = jobsById.get(id);
		const parentId = job ? (childOwners.get(job.asyncId) ?? job.parentWorkflowRunId) : undefined;
		if (parentId && jobsById.get(parentId)?.mode === "workflow") currentJobIds.add(parentId);
	}
	const workflowKeys = new Set([...state.asyncJobs.values()]
		.filter((job) => job.mode === "workflow" && (fullInventory || currentJobIds.has(job.asyncId)))
		.map((job) => `async:${job.asyncId}`));
	const materializedChildrenByWorkflow = new Map<string, Set<string>>();
	for (const job of state.asyncJobs.values()) {
		if (!fullInventory && !currentJobIds.has(job.asyncId)) continue;
		if (!job.parentWorkflowRunId) continue;
		const parentKey = linkedWorkflowParentKey(childOwners.get(job.asyncId) ?? job.parentWorkflowRunId, workflowKeys);
		if (!parentKey) continue;
		const childIds = materializedChildrenByWorkflow.get(parentKey) ?? new Set<string>();
		for (const identity of asyncJobIdentityCandidates(job)) childIds.add(identity);
		materializedChildrenByWorkflow.set(parentKey, childIds);
	}
	for (const control of state.foregroundControls.values()) {
		if (!control.parentWorkflowRunId) continue;
		const parentKey = linkedWorkflowParentKey(childOwners.get(control.runId) ?? control.parentWorkflowRunId, workflowKeys);
		if (!parentKey) continue;
		const childIds = materializedChildrenByWorkflow.get(parentKey) ?? new Set<string>();
		for (const identity of [control.workflowKey, control.runId]) if (identity) childIds.add(identity);
		materializedChildrenByWorkflow.set(parentKey, childIds);
	}
	for (const control of state.foregroundControls.values()) {
		const linkedParentKey = linkedWorkflowParentKey(childOwners.get(control.runId) ?? control.parentWorkflowRunId, workflowKeys);
		if (control.activeChildren) {
			const nestedChildren = control.nestedChildren ?? [];
			const nestedChildrenByParentStep = new Map<number, NestedRunSummary[]>();
			for (const nested of nestedChildren) {
				if (nested.parentStepIndex === undefined) continue;
				const children = nestedChildrenByParentStep.get(nested.parentStepIndex) ?? [];
				children.push(nested);
				nestedChildrenByParentStep.set(nested.parentStepIndex, children);
			}
			for (const child of [...control.activeChildren.values()].sort((left, right) => left.index - right.index)) {
				const modelThinking = formatModelThinking(child.model, child.thinking) || undefined;
				const childNestedChildren = nestedChildrenByParentStep.get(child.index)
					?? (control.activeChildren.size === 1 && nestedChildren.length ? nestedChildren : undefined);
				const task = stepTaskSummary({ sessionName: child.sessionName }, child.agent);
				const attentionCause = recordedAttentionCause({
					activityState: child.currentActivityState,
					attentionCause: (child as { attentionCause?: AttentionCause }).attentionCause,
				});
				entries.push({
					key: `foreground-active:${control.runId}:${child.index}`,
					...(linkedParentKey ? { parentKey: linkedParentKey } : {}),
					agent: child.agent,
					...(modelThinking ? { modelThinking } : {}),
					description: foregroundDescription(control, child.description),
					...(task ? { task } : {}),
					startedAt: child.startedAt,
					tokens: child.tokens ?? 0,
					...(child.window !== undefined ? { window: child.window } : {}),
					...(child.toolCount !== undefined ? { toolCount: child.toolCount } : {}),
					...(child.turnCount !== undefined ? { turnCount: child.turnCount } : {}),
					...(child.currentTool ? { currentTool: child.currentTool } : {}),
					...(child.lastActivityAt !== undefined ? { lastActivityAt: child.lastActivityAt } : {}),
					...(child.currentActivityState ? { activityState: child.currentActivityState } : {}),
					...(child.currentActivityState === "needs_attention" ? { attention: true } : {}),
					...(isStalledActivity(child.currentActivityState) ? { stale: true } : {}),
					...(attentionCause ? { attentionCause } : {}),
					state: "running",
					...(childNestedChildren?.length ? { nestedChildren: childNestedChildren } : {}),
				});
			}
			continue;
		}
		const modelThinking = formatModelThinking(control.model, control.thinking) || undefined;
		const task = stepTaskSummary({ sessionName: control.sessionName }, control.currentAgent);
		const attentionCause = recordedAttentionCause({
			activityState: control.currentActivityState,
			attentionCause: (control as { attentionCause?: AttentionCause }).attentionCause,
		});
		entries.push({
			key: `foreground-active:${control.runId}:${control.currentIndex ?? 0}`,
			...(linkedParentKey ? { parentKey: linkedParentKey } : {}),
			agent: control.currentAgent ?? control.mode,
			...(modelThinking ? { modelThinking } : {}),
			description: foregroundDescription(control, control.description),
			...(task ? { task } : {}),
			startedAt: control.startedAt,
			tokens: control.tokens ?? 0,
			...(control.window !== undefined ? { window: control.window } : {}),
			...(control.toolCount !== undefined ? { toolCount: control.toolCount } : {}),
			...(control.turnCount !== undefined ? { turnCount: control.turnCount } : {}),
			...(control.currentTool ? { currentTool: control.currentTool } : {}),
			...(control.lastActivityAt !== undefined ? { lastActivityAt: control.lastActivityAt } : {}),
			...(control.currentActivityState ? { activityState: control.currentActivityState } : {}),
			...(control.currentActivityState === "needs_attention" ? { attention: true } : {}),
			...(isStalledActivity(control.currentActivityState) ? { stale: true } : {}),
			...(attentionCause ? { attentionCause } : {}),
			state: "running",
			...(control.nestedChildren?.length ? { nestedChildren: control.nestedChildren } : {}),
		});
	}

	for (const job of state.asyncJobs.values()) {
		try {
			if (!fullInventory && !currentJobIds.has(job.asyncId)) continue;
			const startedAt = job.startedAt ?? job.updatedAt ?? now;
			const linkedParentKey = linkedWorkflowParentKey(childOwners.get(job.asyncId) ?? job.parentWorkflowRunId, workflowKeys);
			const jobAttentionCause = (job as { attentionCause?: AttentionCause }).attentionCause;
			const jobStale = isStalledActivity(job.activityState);
			if (job.mode === "workflow") {
				const latestEmit = job.workflow?.emits?.length ? formatWorkflowJsonPreview(job.workflow.emits.at(-1), 120) : undefined;
				const workflowSteps = workflowStepsWithoutMaterializedChildren(job.steps, materializedChildrenByWorkflow.get(`async:${job.asyncId}`));
				const workflowRows = projectAsyncWorkflowRows(workflowSteps, job.workflowGraph ?? job.hostSteps, job.preflight);
				const workflowChecklist = projectWorkflowChecklist({
					graph: job.workflowGraph,
					steps: job.steps,
					hostSteps: job.hostSteps,
					preflight: job.preflight,
					trace: job.workflow?.trace,
					now,
				});
				entries.push({
					key: `async:${job.asyncId}`,
					runId: job.asyncId,
					...(linkedParentKey ? { parentKey: linkedParentKey } : {}),
					workflowWrapper: true,
					agent: "workflow",
					description: latestEmit !== undefined ? `latest emit: ${latestEmit}` : job.description,
					startedAt,
					tokens: job.totalTokens?.total ?? 0,
					...(job.totalTokens?.window !== undefined ? { window: job.totalTokens.window } : {}),
					...(job.currentTool ? { currentTool: job.currentTool } : {}),
					...(job.lastActivityAt !== undefined ? { lastActivityAt: job.lastActivityAt } : {}),
					...(job.activityState ? { activityState: job.activityState } : {}),
					...(job.activityState === "needs_attention" || jobStale || isAttentionState(job.status) ? { attention: true } : {}),
					...(jobStale ? { stale: true } : {}),
					...(jobAttentionCause ? { attentionCause: jobAttentionCause } : {}),
					...((job as NativeProgressFields).nativeProgress !== undefined ? { nativeProgress: (job as NativeProgressFields).nativeProgress } : {}),
					state: job.status,
					...(workflowRows.length ? { workflowRows } : {}),
					...(workflowChecklist.total ? { workflowChecklist } : {}),
					...(job.nestedChildren?.length ? { nestedChildren: job.nestedChildren } : {}),
				});
				continue;
			}
			const steps: AsyncJobStep[] | undefined = job.steps?.length
				? job.steps
				: job.agents?.map((agent, index): AsyncJobStep => {
					if (!isActiveState(job.status)) {
						const terminalStatus: AsyncJobStep["status"] = job.status === "queued" ? "pending" : job.status;
						return { agent, index, status: terminalStatus };
					}
					const pending = job.status === "queued"
						|| (job.mode === "chain" && !job.activeParallelGroup && index !== (job.currentStep ?? 0));
					return { agent, index, status: pending ? "pending" : "running" };
				});
			if (!steps?.length) {
				entries.push({
					key: `async:${job.asyncId}`,
					runId: job.asyncId,
					...(linkedParentKey ? { parentKey: linkedParentKey } : {}),
					agent: job.mode ?? "subagent",
					description: job.description,
					startedAt,
					tokens: job.totalTokens?.total ?? 0,
					...(job.totalTokens?.window !== undefined ? { window: job.totalTokens.window } : {}),
					...(job.toolCount !== undefined ? { toolCount: job.toolCount } : {}),
					...(job.turnCount !== undefined ? { turnCount: job.turnCount } : {}),
					...(job.currentTool ? { currentTool: job.currentTool } : {}),
					...(job.lastActivityAt !== undefined ? { lastActivityAt: job.lastActivityAt } : {}),
					...(job.activityState ? { activityState: job.activityState } : {}),
					...(job.activityState === "needs_attention" || jobStale || isAttentionState(job.status) ? { attention: true } : {}),
					...(jobStale ? { stale: true } : {}),
					...(jobAttentionCause ? { attentionCause: jobAttentionCause } : {}),
					...((job as NativeProgressFields).nativeProgress !== undefined ? { nativeProgress: (job as NativeProgressFields).nativeProgress } : {}),
					state: job.status,
					...(job.nestedChildren?.length ? { nestedChildren: job.nestedChildren } : {}),
				});
				continue;
			}
			let emittedStepCount = 0;
			for (const [offset, step] of steps.entries()) {
				const index = step.index ?? offset;
				const stepNested = (step.children?.length ?? 0) > 0
					? step.children
					: job.nestedChildren?.filter((nested) => nested.parentStepIndex === index || (steps.length === 1 && nested.parentStepIndex === undefined));
				const stepHasCurrentNested = nestedWorkIsCurrent(stepNested);
				const singleStep = steps.length === 1;
				const stepNeedsAttention = step.activityState === "needs_attention"
					|| (singleStep && job.activityState === "needs_attention");
				if (!fullInventory) {
					if (["complete", "completed", "stopped"].includes(step.status) && !stepNeedsAttention && !stepHasCurrentNested) continue;
					if (isActiveState(job.status) && step.status === "pending" && job.mode === "chain" && !job.activeParallelGroup && index !== (job.currentStep ?? 0)) continue;
				}
				emittedStepCount++;
				const stepModel = step.requestedModel ?? step.model;
				const modelThinking = formatModelThinking(stepModel, step.thinking) || undefined;
				// A labeled step already names itself in its display label.
				const task = step.label ? undefined : stepTaskSummary(step, step.agent);
				const toolCount = step.toolCount ?? (singleStep ? job.toolCount : undefined);
				const turnCount = step.turnCount ?? (singleStep ? job.turnCount : undefined);
				const currentTool = step.currentTool ?? (singleStep ? job.currentTool : undefined);
				const lastActivityAt = step.lastActivityAt ?? (singleStep ? job.lastActivityAt : undefined);
				const activityState = step.activityState ?? (singleStep ? job.activityState : undefined);
				const attentionCause = (step as { attentionCause?: AttentionCause }).attentionCause
					?? (singleStep ? jobAttentionCause : undefined);
				const nativeProgress = (step as NativeProgressFields).nativeProgress
					?? (singleStep ? (job as NativeProgressFields).nativeProgress : undefined);
				const stepStale = isStalledActivity(activityState);
				const stepState = singleStep && !isActiveState(job.status) && isActiveState(step.status) ? job.status : step.status;
				entries.push({
					key: `async:${job.asyncId}:${index}`,
					runId: job.asyncId,
					...(linkedParentKey ? { parentKey: linkedParentKey } : {}),
					agent: step.agent,
					...(step.label ? { displayLabel: `${step.label} (${step.agent})` } : {}),
					...(modelThinking ? { modelThinking } : {}),
					description: step.description ?? job.description,
					...(task ? { task } : {}),
					startedAt: step.startedAt ?? startedAt,
					tokens: step.tokens?.total ?? (singleStep ? job.totalTokens?.total ?? 0 : 0),
					...((step.tokens?.window ?? (singleStep ? job.totalTokens?.window : undefined)) !== undefined
						? { window: step.tokens?.window ?? job.totalTokens?.window }
						: {}),
					...(toolCount !== undefined ? { toolCount } : {}),
					...(turnCount !== undefined ? { turnCount } : {}),
					...(currentTool ? { currentTool } : {}),
					...(lastActivityAt !== undefined ? { lastActivityAt } : {}),
					...(activityState ? { activityState } : {}),
					...(activityState === "needs_attention" || stepStale || isAttentionState(stepState) ? { attention: true } : {}),
					...(stepStale ? { stale: true } : {}),
					...(attentionCause ? { attentionCause } : {}),
					...(nativeProgress !== undefined ? { nativeProgress } : {}),
					state: stepState,
					...(stepNested?.length ? { nestedChildren: stepNested } : {}),
				});
			}
			if (emittedStepCount === 0 && (fullInventory || job.activityState === "needs_attention" || nestedWorkIsCurrent(job.nestedChildren) || isActiveState(job.status))) {
				entries.push({
					key: `async:${job.asyncId}`,
					runId: job.asyncId,
					...(linkedParentKey ? { parentKey: linkedParentKey } : {}),
					agent: job.mode ?? "subagent",
					description: job.description,
					startedAt,
					tokens: job.totalTokens?.total ?? 0,
					...(job.totalTokens?.window !== undefined ? { window: job.totalTokens.window } : {}),
					...(job.toolCount !== undefined ? { toolCount: job.toolCount } : {}),
					...(job.turnCount !== undefined ? { turnCount: job.turnCount } : {}),
					...(job.currentTool ? { currentTool: job.currentTool } : {}),
					...(job.lastActivityAt !== undefined ? { lastActivityAt: job.lastActivityAt } : {}),
					...(job.activityState ? { activityState: job.activityState } : {}),
					...(job.activityState === "needs_attention" || jobStale || isAttentionState(job.status) ? { attention: true } : {}),
					...(jobStale ? { stale: true } : {}),
					...(jobAttentionCause ? { attentionCause: jobAttentionCause } : {}),
					...((job as NativeProgressFields).nativeProgress !== undefined ? { nativeProgress: (job as NativeProgressFields).nativeProgress } : {}),
					state: job.status,
					...(job.nestedChildren?.length ? { nestedChildren: job.nestedChildren } : {}),
				});
			}
		} catch {
			entries.push({
				key: `async:${job.asyncId}`,
				runId: job.asyncId,
				agent: "status unavailable",
				description: "incomplete status · inspect status.json/raw logs",
				state: "unknown",
				startedAt: Number.NaN,
				tokens: 0,
				attention: true,
			});
		}
	}

	if (state.currentSessionId) {
		try {
			for (const run of snapshotExternalRuns(state.currentSessionId, { ignoreMalformed: true, onMalformedRecord: (message) => reportSessionWarning(state, `Removed ${message}`) })) {
				if (!isActiveState(run.state)) continue;
				entries.push({
					key: `external:${run.id}`,
					agent: `external · ${run.label}`,
					description: run.currentAction ?? `source: ${run.source}`,
					startedAt: run.startedAt,
					tokens: 0,
					state: run.state,
					external: true,
				});
			}
		} catch (cause) {
			reportSessionWarning(state, `Failed to inspect external jobs: ${cause instanceof Error ? cause.message : String(cause)}`);
		}
	}

	entries.push(...projectPaneEntries(state));

	for (const entry of entries) {
		const job = entry.runId ? state.asyncJobs.get(entry.runId) : undefined;
		if (!job || entry.projectPane) continue;
		const stepIndex = /^async:.+:(\d+)$/.exec(entry.key)?.[1];
		const step = stepIndex !== undefined
			? job.steps?.find((candidate, offset) => (candidate.index ?? offset) === Number(stepIndex))
			: undefined;
		const liveness = fleetJobLiveness(job, now, fleetProgressAt(job as AsyncJobState & NativeProgressFields, step as (AsyncJobStep & NativeProgressFields) | undefined));
		if (liveness === "live" || !isActiveState(entry.state)) continue;
		// A restored run without newer write/heartbeat proof (or stale progress) must not tick live clocks.
		entry.unverified = true;
		if (liveness === "stale") entry.stale = true;
		entry.attention = true;
		const proofAt = fleetJobProofAt(job);
		const recorded = proofAt !== undefined && Number.isFinite(entry.startedAt) ? proofAt - entry.startedAt : undefined;
		if (recorded !== undefined && recorded >= 0) entry.recordedElapsedMs = recorded;
	}

	// Running-first ordering: 0 = running/active (including terminal wrappers with a live child),
	// 1 = needs attention, 2 = finished/failed/stale; recency descending within each bucket.
	const entryKeys = new Set(entries.map((entry) => entry.key));
	const childrenByParent = new Map<string, FleetStatusEntry[]>();
	for (const entry of entries) {
		if (!entry.parentKey || !entryKeys.has(entry.parentKey)) continue;
		const children = childrenByParent.get(entry.parentKey) ?? [];
		children.push(entry);
		childrenByParent.set(entry.parentKey, children);
	}
	const hasLiveDescendant = (entry: FleetStatusEntry, visited = new Set<string>()): boolean => {
		if (visited.has(entry.key)) return false;
		visited.add(entry.key);
		if (entryHasLiveNestedWork(entry)) return true;
		for (const child of childrenByParent.get(entry.key) ?? []) {
			if (!entryIsStale(child) && isActiveState(child.state)) return true;
			if (hasLiveDescendant(child, visited)) return true;
		}
		return false;
	};
	const sortGroupByKey = new Map<string, number>();
	for (const entry of entries) {
		const stale = entryIsStale(entry);
		let group: number;
		if (entry.surface === "project-pane") {
			group = entry.projectPane && projectPaneNeedsAttention(entry.projectPane) ? 1 : 2;
		} else if (!stale && hasLiveDescendant(entry)) {
			group = 0;
		} else if (!stale && isActiveState(entry.state) && entry.activityState !== "needs_attention" && !entry.attention) {
			group = 0;
		} else if (!stale && (entry.activityState === "needs_attention" || entry.state === "unknown" || (isActiveState(entry.state) && Boolean(entry.attention)))) {
			group = 1;
		} else {
			group = 2;
		}
		sortGroupByKey.set(entry.key, group);
	}
	return entries.sort((left, right) => {
		const groupDiff = (sortGroupByKey.get(left.key) ?? 2) - (sortGroupByKey.get(right.key) ?? 2);
		if (groupDiff !== 0) return groupDiff;
		const leftTime = Number.isFinite(left.startedAt) ? left.startedAt : 0;
		const rightTime = Number.isFinite(right.startedAt) ? right.startedAt : 0;
		return rightTime - leftTime || left.key.localeCompare(right.key);
	});
}

export class SubagentFleetStatus {
	private ctx: ExtensionContext | undefined;
	private ui: ExtensionContext["ui"] | undefined;
	private tui: FleetStatusTui | undefined;
	private inputUnsubscribe: (() => void) | undefined;
	private stopPulse: (() => void) | undefined;
	private widgetRegistered = false;
	private staticWidgetRegistered = false;
	private semanticWidgetRegistered = false;
	private fallbackRegistered = false;
	private useFixedRoster = false;
	private readonly widgetEnabled: boolean;
	private lastStatusText: string | undefined;
	private active = false;
	private selectedKey = "main";
	private inspectorOpen = false;
	private lastRenderKey = "";
	private renderRevision = 1;
	private lastPaint: { width: number; theme: Theme } | undefined;
	private prepaint: { key: string; width: number; theme: Theme; lines: string[] } | undefined;
	private entries: FleetStatusEntry[] = [];
	private workflowSnapshots = new Map<string, { snapshot: string; childRows: Set<string> }>();
	private readonly onWorkflowCoverageChange: FleetStatusOptions["onWorkflowCoverageChange"];
	private readonly state: SubagentState;
	private readonly openInspector: (itemKey: string) => Promise<void> | void;
	private readonly refreshMs: number;
	private readonly maxAgentRows: number;
	private readonly placement: FleetViewPlacement;

	constructor(
		state: SubagentState,
		openInspector: (itemKey: string) => Promise<void> | void,
		options: FleetStatusOptions = {},
	) {
		this.state = state;
		this.openInspector = openInspector;
		this.refreshMs = options.refreshMs ?? REFRESH_MS;
		const rawMaxRows = options.maxRows !== undefined ? options.maxRows : options.maxAgentRows;
		this.maxAgentRows = resolveFleetViewMaxRows(rawMaxRows);
		this.placement = options.placement ?? "belowEditor";
		this.widgetEnabled = options.widgetEnabled ?? true;
		this.onWorkflowCoverageChange = options.onWorkflowCoverageChange;
	}

	setContext(ctx: ExtensionContext): void {
		if (!ctx.hasUI) {
			this.clearUiRegistration();
			return;
		}
		const ui = ctx.ui;
		if (this.ui === ui) {
			this.ctx = ctx;
			this.refresh();
			return;
		}
		this.clearUiRegistration();
		this.ctx = ctx;
		this.ui = ui;
		if (typeof ui.onTerminalInput === "function") {
			this.inputUnsubscribe = registerLowerPanel(ui, {
				priority: 20,
				available: () => Boolean(this.getActiveUiContext())
					&& this.hasInlineSurface()
					&& !this.state.widgetsSuspended
					&& !this.inspectorOpen
					&& !this.state.fleetInspectorOpen
					&& this.editorHasFocus()
					&& ui.getEditorText() === "",
				active: () => this.active && !this.inspectorOpen && !this.state.fleetInspectorOpen,
				activate: () => {
					this.active = true;
					this.selectedKey = "main";
					this.refresh();
				},
				deactivate: () => this.deactivate(),
				handleKey: (data) => {
					if (this.selectedKey === "main" && (matchesKey(data, "up") || matchesKey(data, "k"))) return "previous";
					const roster = this.rosterKeys();
					if (
						roster.length > 0
						&& this.selectedKey === roster[roster.length - 1]
						&& (matchesKey(data, "down") || matchesKey(data, "j"))
						&& hasNextLowerPanel(ui, 20)
					) {
						return "next";
					}
					return this.handleKey(data);
				},
			});
		}
		this.refresh();
	}

	private updateClockTimer(enabled: boolean): void {
		if (!enabled) {
			this.stopPulse?.();
			this.stopPulse = undefined;
		} else if (!this.stopPulse) {
			this.stopPulse = subscribeFleetPulse(() => this.refresh(), this.refreshMs);
		}
	}

	dispose(): void {
		this.clearUiRegistration();
		this.ctx = undefined;
		this.ui = undefined;
		this.entries = [];
		this.active = false;
		this.selectedKey = "main";
		this.inspectorOpen = false;
		this.lastRenderKey = "";
	}

	refresh(): void {
		this.prepaint = undefined;
		const ctx = this.getActiveUiContext();
		if (!ctx) return;
		if (this.state.widgetsSuspended) {
			this.updateClockTimer(false);
			this.clearWidget();
			return;
		}
		this.entries = collectFleetStatusEntries(this.state);
		this.updateClockTimer(
			!this.inspectorOpen
			&& !this.state.fleetInspectorOpen
			&& this.entries.some((entry) => (!entry.unverified && isActiveState(entry.state)) || entryHasLiveNestedWork(entry)),
		);
		const nextStatus = buildFleetFooterStatusText(this.entries, this.state.activeAsyncCapacity?.used ?? 0);
		if (nextStatus !== this.lastStatusText) { this.lastStatusText = nextStatus; ctx.ui.setStatus?.(FLEET_STATUS_BAR_KEY, nextStatus); }
		this.workflowSnapshots.clear();
		if (this.active && !this.inspectorOpen && !this.state.fleetInspectorOpen && this.onWorkflowCoverageChange) {
			const childrenByParent = workflowChildrenByOwner(this.state.asyncJobs.values(), workflowChildOwners(this.state.asyncJobs.values()));
			const attachedByParent = new Map<string, FleetStatusEntry[]>();
			for (const entry of this.entries) {
				if (!entry.parentKey) continue;
				const attached = attachedByParent.get(entry.parentKey) ?? [];
				attached.push(entry);
				attachedByParent.set(entry.parentKey, attached);
			}
			for (const job of this.state.asyncJobs.values()) {
				// Fleet does not expand attached workflow wrappers or step descendants.
				// Unknown/unsupported coverage deliberately retains the async tree.
				if (job.mode !== "workflow" || !isActiveState(job.status) || job.parentWorkflowRunId
					|| job.nestedChildren?.length || job.steps?.some((step) => step.children?.length)) continue;
				const key = `async:${job.asyncId}`;
				const children = childrenByParent.get(job.asyncId) ?? [];
				const attached = attachedByParent.get(key) ?? [];
				if (children.length && job.status !== "running") continue;
				// Even without workflow rows, these children plus their owner cannot fit.
				if (attached.length >= this.maxAgentRows) continue;
				const rowKeys = new Set<string>();
				let unsupported = false;
				for (const child of children) {
					if (!isActiveState(child.status) || (child.mode !== "single" && child.mode !== "parallel" && child.mode !== "chain")
						|| child.hostSteps?.length || child.workflowGraph
						|| childrenByParent.has(child.asyncId) || child.nestedChildren?.length
						|| child.steps?.some((step) => step.children?.length || step.runner || !isActiveState(step.status))) {
						unsupported = true; break;
					}
					const count = child.steps?.length || child.agents?.length || 0;
					if (!count || (child.stepsTotal ?? 0) > count || (child.chainStepCount ?? 0) > count) {
						unsupported = true; break;
					}
					for (let index = 0; index < count; index++) rowKeys.add(`async:${child.asyncId}:${child.steps?.[index]?.index ?? index}`);
				}
				if (unsupported || attached.length !== rowKeys.size || attached.some((entry) => !rowKeys.has(entry.key))) continue;
				this.workflowSnapshots.set(key, { snapshot: inlineWorkflowRenderKey(job, children), childRows: rowKeys });
			}
		}
		const useFixedRoster = canRenderComponents(ctx);
		this.useFixedRoster = useFixedRoster;
		this.clampSelection();
		if (this.inspectorOpen || this.state.fleetInspectorOpen) {
			this.lastRenderKey = "";
			this.clearWidget();
			return;
		}
		if (!this.hasInlineSurface()) {
			this.active = false;
			this.selectedKey = "main";
			this.lastRenderKey = "";
			this.clearWidget();
			return;
		}

		const renderKey = this.getRenderKey();
		if (!this.widgetEnabled) {
			if (this.widgetRegistered) {
				ctx.ui.setWidget(FLEET_STATUS_WIDGET_KEY, undefined);
				this.widgetRegistered = false;
				this.staticWidgetRegistered = false;
				this.tui = undefined;
			}
			if (hasSemanticSurface(ctx.ui)) {
				if (this.semanticWidgetRegistered) {
					ctx.ui.setSemanticSurface(FLEET_STATUS_WIDGET_KEY, this.placement, undefined);
					this.semanticWidgetRegistered = false;
				}
				this.clearWorkflowCoverage();
				if (!this.fallbackRegistered || renderKey !== this.lastRenderKey) {
					this.lastRenderKey = renderKey;
					this.fallbackRegistered = true;
					ctx.ui.setSemanticSurface(FLEET_FALLBACK_WIDGET_KEY, "belowEditor", buildFleetSemanticTreeNode(this.entries), { priority: 20 });
				}
			}
			return;
		}
		if (hasSemanticSurface(ctx.ui) && !useFixedRoster) {
			if (this.widgetRegistered) {
				ctx.ui.setWidget(FLEET_STATUS_WIDGET_KEY, undefined);
				this.widgetRegistered = false;
				this.staticWidgetRegistered = false;
				this.tui = undefined;
			}
			if (this.fallbackRegistered) {
				ctx.ui.setSemanticSurface(FLEET_FALLBACK_WIDGET_KEY, "belowEditor", undefined);
				this.fallbackRegistered = false;
			}
			if (!this.semanticWidgetRegistered || renderKey !== this.lastRenderKey) {
				this.lastRenderKey = renderKey;
				this.semanticWidgetRegistered = true;
				ctx.ui.setSemanticSurface(FLEET_STATUS_WIDGET_KEY, this.placement, buildFleetSemanticTreeNode(this.entries), { priority: 20 });
			}
			return;
		}
		if (useFixedRoster && hasSemanticSurface(ctx.ui)) {
			if (this.fallbackRegistered) {
				ctx.ui.setSemanticSurface(FLEET_FALLBACK_WIDGET_KEY, "belowEditor", undefined);
				this.fallbackRegistered = false;
			}
			if (!this.widgetRegistered || this.semanticWidgetRegistered) {
				ctx.ui.setSemanticSurface(FLEET_STATUS_WIDGET_KEY, this.placement, undefined);
				this.semanticWidgetRegistered = false;
			}
		}
		const supportsComponentFactory = !useFixedRoster
			|| (ctx.ui as { uiCapabilities?: { components?: boolean } }).uiCapabilities?.components !== false;
		if (useFixedRoster && !supportsComponentFactory) {
			this.clearWorkflowCoverage();
			if (!this.widgetRegistered || !this.staticWidgetRegistered || renderKey !== this.lastRenderKey
				|| this.entries.some((entry) => !entry.unverified && entry.state === "running")) {
				const width = Math.max(40, process.stdout.columns || 120);
				ctx.ui.setWidget(FLEET_STATUS_WIDGET_KEY, this.renderFixedRoster(width, ctx.ui.theme), { placement: this.placement });
				this.widgetRegistered = true;
				this.staticWidgetRegistered = true;
				if (renderKey !== this.lastRenderKey) {
					this.lastRenderKey = renderKey;
					this.renderRevision += 1;
				}
			}
			return;
		}
		if (this.staticWidgetRegistered) {
			this.widgetRegistered = false;
			this.staticWidgetRegistered = false;
		}
		if (!this.active) this.clearWorkflowCoverage();
		// The async widget paints above the roster, so recompute coverage (structure and row fit) now.
		// Clearing it instead would flash the full workflow tree on every live-stat tick.
		else if (renderKey !== this.lastRenderKey && this.lastPaint) {
			const { width, theme } = this.lastPaint;
			this.prepaint = { key: renderKey, width, theme, lines: this.render(width, theme) };
		}
		if (!this.widgetRegistered) {
			ctx.ui.setWidget(FLEET_STATUS_WIDGET_KEY, (tui, theme) => {
				this.tui = tui;
				return {
					render: (width: number) => {
						this.lastPaint = { width, theme };
						const prepaint = this.prepaint;
						this.prepaint = undefined;
						if (prepaint && prepaint.key === this.lastRenderKey && prepaint.key === this.getRenderKey()
							&& prepaint.width === width && prepaint.theme === theme && !this.state.widgetsSuspended
							&& !this.inspectorOpen && !this.state.fleetInspectorOpen) return prepaint.lines;
						return this.render(width, theme);
					},
					renderVersion: () => this.renderRevision,
					invalidate: () => {
						this.lastRenderKey = "";
						this.prepaint = undefined;
						this.renderRevision += 1;
					},
					dispose: () => {
						if (this.tui !== tui) return;
						this.prepaint = undefined;
						this.lastPaint = undefined;
						this.clearWorkflowCoverage();
						this.widgetRegistered = false;
						this.tui = undefined;
					},
				};
			}, { placement: this.placement });
			this.widgetRegistered = true;
			if (renderKey !== this.lastRenderKey) {
				this.lastRenderKey = renderKey;
				this.renderRevision += 1;
			}
			return;
		}
		if (renderKey === this.lastRenderKey) {
			// Repaint anyway while anything verified is running so the wall-clock
			// spinner animates between state changes; renderVersion stays stable.
			if (this.entries.some((entry) => !entry.unverified && entry.state === "running")) this.tui?.requestRender();
			return;
		}
		this.lastRenderKey = renderKey;
		this.renderRevision += 1;
		this.tui?.requestRender();
	}

	handleKey(data: string): { consume?: boolean; data?: string } | undefined {
		if (this.state.widgetsSuspended) return undefined;
		const ctx = this.getActiveUiContext();
		if (!ctx || this.entries.length === 0 || isKeyRelease(data)) return undefined;
		if (this.inspectorOpen) return undefined;
		if (!this.editorHasFocus()) {
			if (this.active) this.deactivate();
			return undefined;
		}

		if (!this.active) {
			const activates = matchesKey(data, "down") || matchesKey(data, "left");
			if (!activates || ctx.ui.getEditorText() !== "") return undefined;
			this.active = true;
			this.selectedKey = "main";
			this.refresh();
			return { consume: true };
		}

		const roster = this.rosterKeys();
		const selectedIndex = Math.max(0, roster.indexOf(this.selectedKey));
		if (matchesKey(data, "down") || matchesKey(data, "j")) {
			this.selectedKey = roster[Math.min(roster.length - 1, selectedIndex + 1)] ?? "main";
			this.refresh();
			return { consume: true };
		}
		if (matchesKey(data, "up") || matchesKey(data, "k")) {
			if (selectedIndex === 0) {
				this.deactivate();
				return { consume: true };
			}
			this.selectedKey = roster[selectedIndex - 1] ?? "main";
			this.refresh();
			return { consume: true };
		}
		if (matchesKey(data, "escape")) {
			this.deactivate();
			return { consume: true };
		}
		if (matchesKey(data, Key.enter)) {
			if (this.selectedKey === "main") {
				this.deactivate();
				return { consume: true };
			}
			this.inspectorOpen = true;
			this.refresh();
			const selectedKey = this.selectedKey;
			void Promise.resolve()
				.then(() => this.openInspector(selectedKey))
				.catch((error) => {
					const activeCtx = this.getActiveUiContext();
					if (!activeCtx) return;
					try {
						activeCtx.ui.notify(error instanceof Error ? error.message : String(error), "error");
					} catch (notifyError) {
						if (!isStaleExtensionContextError(notifyError)) throw notifyError;
					}
				})
				.finally(() => {
					this.inspectorOpen = false;
					this.refresh();
				});
			return { consume: true };
		}

		this.deactivate();
		return undefined;
	}

	render(width: number, theme: Theme): string[] {
		if (!this.hasInlineSurface() || this.state.widgetsSuspended || this.inspectorOpen || this.state.fleetInspectorOpen) {
			this.clearWorkflowCoverage();
			return [];
		}
		if (this.useFixedRoster) {
			this.clearWorkflowCoverage();
			return this.renderFixedRoster(width, theme);
		}
		if (!this.active) {
			this.clearWorkflowCoverage();
			const workEntries = this.entries.filter((entry) => !entry.surface);
			const projectEntries = this.entries.filter((entry) => entry.surface === "project-pane");
			// Workflow totals can overlap child usage and omit live lanes. Do not
			// present either wrapper totals or an active-only sum as workflow spend.
			const hasWorkflow = workEntries.some((entry) => entry.workflowWrapper);
			const nativeEntries = workEntries.filter((entry) => !entry.external && !entry.workflowWrapper && !entry.parentKey);
			const tokens = nativeEntries.reduce((total, entry) => total + entry.tokens, 0);
			const window = nativeEntries.length > 0 && nativeEntries.every((entry) => entry.window !== undefined)
				? nativeEntries.reduce((total, entry) => total + entry.window!, 0)
				: undefined;
			const capacity = this.state.activeAsyncCapacity;
			const hasNativeRows = nativeEntries.length > 0 || hasWorkflow;
			const showNativeSummary = hasNativeRows || Boolean(capacity?.used);
			const asyncRuns = capacity && showNativeSummary && (capacity.used > 0 || capacity.limit > 0) ? `Async runs ${capacity.used}/${capacity.limit || "∞"}` : "";
			const activeEntries = activeLeafAgentCount(workEntries);
			const noun = workEntries.some((entry) => entry.external) ? "job" : "agent";
			const agents = activeEntries > 0 ? `${activeEntries} active ${noun}${activeEntries === 1 ? "" : "s"}` : "";
			const paneAttention = projectEntries.filter((entry) => entry.projectPane && projectPaneNeedsAttention(entry.projectPane)).length;
			const panes = projectEntries.length > 0 ? `${projectEntries.length} pane${projectEntries.length === 1 ? "" : "s"}${paneAttention ? ` (${paneAttention} ⚠)` : ""}` : "";
			const label = [agents, asyncRuns, panes].filter(Boolean).join(" · ");
			const nativeUsage = formatFleetTokens(tokens, window, nativeEntries.length);
			const usage = hasWorkflow
				? nativeEntries.length > 0 ? `standalone: ${nativeUsage} · workflow usage on child rows` : "usage on child rows"
				: nativeUsage;
			const detail = [showNativeSummary ? usage : undefined, "↓/← to inspect"].filter(Boolean).join(" · ");
			return [truncateToWidth(`  ${theme.fg("muted", label)}${label && detail ? " · " : ""}${theme.fg("dim", detail)}`, width)];
		}
		const roster = this.rosterKeys();
		const selectedIndex = Math.max(0, roster.indexOf(this.selectedKey));
		const rosterIndexByKey = new Map<string, number>();
		for (const [index, key] of roster.entries()) {
			if (!rosterIndexByKey.has(key)) rosterIndexByKey.set(key, index);
		}
		const lines = [truncateToWidth(`  ${theme.fg("dim", "↑↓/jk select · enter inspect · esc back")}`, width), ""];
		lines.push(truncateToWidth(`  ${this.bullet(0, selectedIndex, theme)} main`, width));

		const workEntries = this.entries.filter((entry) => !entry.surface);
		const projectEntries = this.entries.filter((entry) => entry.surface === "project-pane");
		const tree = fleetTreeRows(workEntries);
		const selectedTreeIndex = Math.max(0, tree.findIndex((row) => (row.kind === "owner" || row.kind === "child") && row.entry.key === this.selectedKey));
		const terminalRows = this.tui?.terminal?.rows ?? (process.stdout.rows || 30);
		const physical = fleetPhysicalRows(terminalRows, width, this.ui?.getEditorText?.() ?? "");
		const projectSectionLines = projectEntries.length > 0 ? 2 + projectEntries.length : 0;
		const remainingForTree = Math.max(0, physical - lines.length - projectSectionLines);
		const fitsWithoutOverflow = tree.length <= this.maxAgentRows && tree.length <= remainingForTree;
		const visibleCount = fitsWithoutOverflow
			? tree.length
			: Math.min(this.maxAgentRows, Math.max(0, remainingForTree - 1), tree.length);
		const start = visibleCount === 0 || selectedTreeIndex < visibleCount ? 0 : selectedTreeIndex - visibleCount + 1;
		const hiddenBelow = tree.length - (start + visibleCount);
		for (let index = start; index < start + visibleCount; index++) {
			const row = tree[index]!;
			if (row.kind === "owner" || row.kind === "child") {
				const rosterIndex = rosterIndexByKey.get(row.entry.key) ?? 0;
				const branch = row.kind === "child" ? `${"    ".repeat(Math.max(0, row.depth - 1))}${row.last ? "└─" : "├─"}` : undefined;
				lines.push(this.renderEntry(rosterIndex, selectedIndex, row.entry, width, theme, branch));
			} else if (row.kind === "workflow") {
				lines.push(this.renderWorkflowRow(row.row, row.last, width, theme));
			} else if (row.kind === "workflow-phase") {
				lines.push(this.renderWorkflowPhaseRow(row.phase, row.last, width, theme));
			} else {
				lines.push(this.renderNestedRow(row.row, row.last, width, theme));
			}
		}
		const overflowText = formatFleetOverflowLine(start, hiddenBelow);
		if (overflowText) lines.push(rightAlign("", theme.fg("dim", overflowText), width));
		if (this.ui && this.widgetRegistered && this.onWorkflowCoverageChange) {
			const coverage = new Map<string, string>();
			for (const [key, { snapshot, childRows }] of this.workflowSnapshots) {
				const ownerIndex = tree.findIndex((row) => row.kind === "owner" && row.entry.key === key);
				const owner = tree[ownerIndex];
				if (owner?.kind !== "owner" || ownerIndex < start) continue;
				const count = childRows.size + (owner.entry.workflowRows?.length ?? 0) + (owner.entry.workflowChecklist?.phases.length ?? 0);
				if (!count || ownerIndex + count >= start + visibleCount) continue;
				const descendants = tree.slice(ownerIndex + 1, ownerIndex + count + 1);
				if (!descendants.every((row) => (row.kind === "workflow" && row.ownerKey === key && !row.row.overflow
					&& visibleWidth(this.renderWorkflowRow(row.row, row.last, Infinity, theme)) <= width)
					|| (row.kind === "workflow-phase" && row.ownerKey === key
						&& visibleWidth(this.renderWorkflowPhaseRow(row.phase, row.last, Infinity, theme)) <= width)
					|| (row.kind === "child" && childRows.has(row.entry.key)
						&& visibleWidth(this.renderEntry(rosterIndexByKey.get(row.entry.key) ?? 0, selectedIndex, row.entry, 0, theme, row.last ? "└─" : "├─", true)) <= width))) continue;
				if (childRows.size && visibleWidth(this.renderEntry(rosterIndexByKey.get(key) ?? 0, selectedIndex, owner.entry, 0, theme, undefined, true)) > width) continue;
				coverage.set(key.slice("async:".length), snapshot);
			}
			this.onWorkflowCoverageChange(this.ui, coverage);
		}
		this.renderProjectPaneSection(lines, selectedIndex, width, theme, rosterIndexByKey);
		return lines;
	}

	private renderProjectPaneSection(lines: string[], selectedIndex: number, width: number, theme: Theme, rosterIndexByKey: ReadonlyMap<string, number>): void {
		const entries = this.entries.filter((entry) => entry.surface === "project-pane");
		if (!entries.length) return;
		lines.push("", truncateToWidth(`  ${theme.fg("dim", "project panes")}`, width));
		for (const entry of entries) {
			const rosterIndex = rosterIndexByKey.get(entry.key) ?? 0;
			lines.push(this.renderEntry(rosterIndex, selectedIndex, entry, width, theme));
		}
	}


	private renderEntry(rosterIndex: number, selectedIndex: number, entry: FleetStatusEntry, width: number, theme: Theme, branch?: string, unclipped = false): string {
		const label = entry.displayLabel ?? entry.agent;
		const agent = entry.modelThinking ? `${label} (${entry.modelThinking})` : label;
		const prefix = branch ? `    ${branch}` : " ";
		const checklist = entry.workflowWrapper && entry.workflowChecklist
			? ` · checklist ${formatWorkflowChecklistSummary(entry.workflowChecklist)}${entry.workflowChecklist.bottleneck ? ` · bottleneck ${formatWorkflowChecklistBottleneck(entry.workflowChecklist.bottleneck, { toolStat: formatToolUseStat })}` : ""}`
			: "";
		// The coverage check renders unclipped; a truncated task must not count as hidden workflow progress.
		const cleanTask = cleanDisplayText(entry.task);
		const task = cleanTask && !unclipped ? ` · ${cleanTask}` : "";
		const left = `${prefix} ${this.bullet(rosterIndex, selectedIndex, theme)} ${theme.fg(fleetAgentIdentityColor(entry.agent), agent)} · ${entry.state}${checklist}${task}`;
		const elapsed = Date.now() - entry.startedAt;
		const rightText = entry.projectPane
			? `${cleanDisplayText(entry.projectPane.summary) ?? "—"} · ${formatFleetElapsed(Date.now() - entry.projectPane.refreshedAt)} ago`
				: entry.external ? formatFleetElapsed(elapsed) : `${formatFleetElapsed(elapsed)} · ${entry.workflowWrapper ? "usage on child rows" : formatFleetTokens(entry.tokens, entry.window)}`;
		const right = theme.fg("dim", rightText);
		if (unclipped) return `${left} ${right}`;
		return rightAlign(left, right, width);
	}

	private renderNestedRow(row: FleetNestedRow, last: boolean, width: number, theme: Theme): string {
		const marker = last ? "└─" : "├─";
		const indent = "    ".repeat(row.depth + 1);
		if (row.overflow !== undefined) return truncateToWidth(`${indent}${marker} ${theme.fg("dim", `+${row.overflow} nested leaves`)}`, width);
		const modelThinking = row.modelThinking ? ` (${row.modelThinking})` : "";
		const activity = row.activity ? ` · ${row.activity}` : "";
		const left = `${indent}${marker} ${nestedStatusGlyph(row.state, theme, row.thinking)} ${theme.fg(fleetAgentIdentityColor(row.agentIdentity ?? row.name), `${row.name}${modelThinking}`)} · ${row.state}${activity}`;
		const elapsed = detailElapsed(row);
		return truncateToWidth(`${left}${elapsed !== undefined ? theme.fg("dim", ` · ${elapsed}`) : ""}`, width);
	}

	private workflowRowGlyph(row: AsyncStatusWorkflowRow, theme: Theme): string {
		if (!row.kind) return nestedStatusGlyph(row.state as FleetNestedRow["state"], theme, row.thinking);
		const state = row.state as HostStepState;
		if (state === "pending") return theme.fg("muted", "◦");
		if (state === "running") return theme.fg("accent", "●");
		if (state === "done") return row.verdict === "pass" ? theme.fg("success", "✓") : row.verdict === "fail" ? theme.fg("error", "✗") : theme.fg("warning", "■");
		if (state === "error") return theme.fg("error", "✗");
		return theme.fg("warning", "■");
	}

	private workflowRowStateLabel(row: AsyncStatusWorkflowRow, theme: Theme): string {
		const state = row.kind ? hostStepVerdictLabel(row.state as HostStepState, row.verdict as HostStepVerdict | undefined) : row.state;
		if (state === "running") return row.kind ? theme.fg("accent", state) : runningTone(theme, row.thinking)(state);
		if (state === "pending" || state === "queued") return theme.fg("muted", state);
		if (state === "pass" || state === "complete" || state === "completed") return theme.fg("success", state === "pass" ? "pass" : "complete");
		if (state === "fail" || state === "failed" || state === "error") return theme.fg("error", state === "fail" ? "fail" : state);
		return theme.fg("warning", state);
	}

	private renderWorkflowPhaseRow(phase: WorkflowChecklistPhase, last: boolean, width: number, theme: Theme): string {
		const marker = last ? "└─" : "├─";
		const glyph = phase.state === "complete"
			? theme.fg("success", "✓")
			: phase.state === "running"
				? runningTone(theme)("●")
				: phase.state === "blocked" || phase.state === "failed"
					? theme.fg("error", phase.state === "blocked" ? "!" : "✗")
					: phase.state === "queued"
						? theme.fg("muted", "◦")
						: theme.fg("warning", "■");
		return truncateToWidth(`    ${marker} ${glyph} ${theme.fg("muted", formatWorkflowChecklistPhase(phase))}`, width);
	}

	private renderWorkflowRow(row: AsyncStatusWorkflowRow, last: boolean, width: number, theme: Theme): string {
		const marker = last ? "└─" : "├─";
		const indent = "    ";
		if (row.overflow !== undefined) return truncateToWidth(`${indent}${marker} ${theme.fg("dim", `+${row.overflow} hidden workflow steps`)}`, width);
		const context = contextModeLabel(row.context);
		const modelThinking = row.modelThinking ? ` (${row.modelThinking})` : "";
		const activity = row.activity ? ` · ${row.activity}` : "";
		const kind = row.kind ? `${row.kind}: ` : "";
		const hints = row.preflight ? [
			row.preflight.mode ? `mode:${row.preflight.mode}` : undefined,
			row.preflight.decision ? `decision:${row.preflight.decision}` : undefined,
			row.preflight.claims?.length ? `claims:${row.preflight.claims.join(",")}` : undefined,
			row.preflight.expectedOutput ? `expected:${row.preflight.expectedOutput}` : undefined,
			row.preflight.independence ? `independence:${row.preflight.independence}` : undefined,
		].filter((value): value is string => Boolean(value)).join(" · ") : "";
		const left = `${indent}${marker} ${this.workflowRowGlyph(row, theme)} ${theme.fg("muted", `${kind}${row.name}${context ? ` ${context}` : ""}${modelThinking}`)} · ${this.workflowRowStateLabel(row, theme)}${activity}${hints ? ` · ${hints}` : ""}`;
		const details = [
			detailElapsed(row),
			row.tokens !== undefined ? formatFleetTokens(row.tokens, row.window) : undefined,
			row.provider ? `provider:${row.provider}` : undefined,
			row.role ? `role:${row.role}` : undefined,
			row.target,
			row.detail,
			row.reasonCode ? `reason:${row.reasonCode}` : undefined,
			row.freshness?.stale ? "stale" : row.freshness?.observedRef ? `ref:${row.freshness.observedRef}` : undefined,
			row.reportPath ? `out:${hostStepReportName(row.reportPath)}` : undefined,
		].filter(Boolean).join(" · ");
		return truncateToWidth(`${left}${details ? theme.fg("dim", ` · ${details}`) : ""}`, width);
	}

	private bullet(rosterIndex: number, selectedIndex: number, theme: Theme): string {
		return rosterIndex === selectedIndex ? theme.fg("accent", ">") : " ";
	}

	private passiveWorkTree(): FleetTreeRow[] {
		const workEntries = this.entries.filter((entry) => !entry.surface);
		return fleetTreeRows(workEntries, { suppressWorkflowWrappers: true, hidePassiveHistory: true });
	}

	private rosterKeys(): string[] {
		const workEntries = this.entries.filter((entry) => !entry.surface);
		const keys = ["main"];
		const tree = this.useFixedRoster ? this.passiveWorkTree() : fleetTreeRows(workEntries);
		for (const row of tree) {
			if (row.kind === "owner" || row.kind === "child") keys.push(row.entry.key);
		}
		for (const entry of this.entries) {
			if (entry.surface === "project-pane") keys.push(entry.key);
		}
		return keys;
	}

	private clampSelection(): void {
		if (!this.rosterKeys().includes(this.selectedKey)) this.selectedKey = "main";
	}

	private deactivate(): void {
		this.active = false;
		this.selectedKey = "main";
		this.refresh();
	}

	private editorHasFocus(): boolean {
		// In non-component RPC mode (semantic surface or static fallback), this.tui is never
		// instantiated; keyboard navigation should remain enabled while the surface is registered.
		if (!this.tui) {
			return this.semanticWidgetRegistered || this.fallbackRegistered || this.staticWidgetRegistered;
		}
		// pi-tui exposes focus mutation but no focus getter, so inspect the focused
		// component structurally. instanceof is unreliable across jiti module boundaries.
		const focused = (this.tui as { focusedComponent?: unknown } | undefined)?.focusedComponent;
		if (!focused || typeof focused !== "object") return false;
		const candidate = focused as Partial<EditorComponent>;
		return typeof candidate.render === "function"
			&& typeof candidate.invalidate === "function"
			&& typeof candidate.handleInput === "function"
			&& typeof candidate.getText === "function"
			&& typeof candidate.setText === "function";
	}

	private renderFixedRoster(width: number, theme: Theme): string[] {
		const terminalRows = this.tui?.terminal?.rows ?? (process.stdout.rows || 30);
		const physical = fleetPhysicalRows(terminalRows, width, this.ui?.getEditorText?.() ?? "");
		if (physical <= 0) return [];

		const workEntries = this.entries.filter((entry) => !entry.surface);
		const projectEntries = this.entries.filter((entry) => entry.surface === "project-pane");
		const tree = this.passiveWorkTree();
		if (tree.length === 0 && projectEntries.length === 0 && !this.state.activeAsyncCapacity?.used) return [];
		const activeLeafCount = activeLeafAgentCount(workEntries);
		const activeCount = activeLeafCount > 0 ? activeLeafCount : workEntries.filter((entry) => !entry.workflowWrapper && isActiveState(entry.state)).length;
		const attentionSummary = fleetTreeAttentionSummary(tree, projectEntries);
		const capacity = this.state.activeAsyncCapacity;
		const asyncRuns = capacity && (capacity.used > 0 || capacity.limit > 0)
			? `Async runs ${capacity.used}/${capacity.limit || "∞"}`
			: "";
		const panes = projectEntries.length > 0
			? `${projectEntries.length} pane${projectEntries.length === 1 ? "" : "s"}`
			: "";
		const summaryParts = [
			activeCount > 0 ? `${activeCount} active` : undefined,
			attentionSummary || undefined,
			asyncRuns || undefined,
			panes || undefined,
		].filter(Boolean);
		const title = theme.fg("muted", "Background work");
		const left = summaryParts.length ? `${title}${theme.fg("dim", ` · ${summaryParts.join(" · ")}`)}` : title;
		const right = theme.fg("dim", this.active ? "↑↓/jk select · enter inspect · esc back" : "↓/← to inspect");
		const lines = [width < 32 ? truncateToWidth(left, width) : rightAlign(left, right, width)];
		if (physical === 1) return lines;
		if (this.active) {
			lines.push(truncateToWidth(`${this.selectedKey === "main" ? theme.fg("accent", ">") : " "} main`, width));
		}

		const now = fleetFrameNow();
		const metadataTone = (text: string, color: FleetRosterTone) => theme.fg(color, text);
		const selectedTreeIndex = this.active
			? Math.max(0, tree.findIndex((row) => (row.kind === "owner" || row.kind === "child") && row.entry.key === this.selectedKey))
			: 0;
		const projectSectionLines = projectEntries.length > 0 ? 1 + projectEntries.length : 0;
		const remainingForTree = Math.max(0, physical - lines.length - projectSectionLines);
		const fitsWithoutOverflow = tree.length <= this.maxAgentRows && tree.length <= remainingForTree;
		const visibleCount = fitsWithoutOverflow
			? tree.length
			: Math.min(this.maxAgentRows, Math.max(0, remainingForTree - 1), tree.length);
		const start = visibleCount === 0 || selectedTreeIndex < visibleCount ? 0 : selectedTreeIndex - visibleCount + 1;
		const hiddenBelow = tree.length - (start + visibleCount);
		for (let index = start; index < start + visibleCount; index++) {
			const row = tree[index]!;
			if (row.kind === "owner" || row.kind === "child") {
				const branch = row.kind === "child"
					? `${" ".repeat(Math.min(Math.max(0, row.depth - 1), 2))}${row.last ? "└" : "├"}`
					: undefined;
				const selected = this.active && row.entry.key === this.selectedKey;
				const facts = this.entryRosterFacts(row.entry, now, selected, branch);
				lines.push(fleetRosterLine(facts, width, (text) => theme.fg(fleetAgentIdentityColor(row.entry.agent), text), metadataTone));
			} else if (row.kind === "workflow") {
				if (row.row.overflow !== undefined) {
					lines.push(truncateToWidth(`  ${theme.fg("dim", `${row.last ? "└" : "├"} +${row.row.overflow} hidden workflow steps`)}`, width));
				} else {
					const agentIdentity = row.row.role ?? /\(([^)]+)\)$/.exec(row.row.name)?.[1] ?? row.row.name;
					const facts = this.workflowRowRosterFacts(row.row, now, row.topLevel ? undefined : (row.last ? "└" : "├"));
					lines.push(fleetRosterLine(facts, width, (text) => theme.fg(fleetAgentIdentityColor(agentIdentity), text), metadataTone));
				}
			} else if (row.kind === "workflow-phase") {
				const facts: FleetRosterFacts = {
					role: `${row.last ? "└" : "├"} ${row.phase.label || row.phase.key}`,
					state: row.phase.state,
					assignment: formatWorkflowChecklistPhase(row.phase),
				};
				lines.push(fleetRosterLine(facts, width, (text) => theme.fg("muted", text), metadataTone));
			} else if (row.row.overflow !== undefined) {
				lines.push(truncateToWidth(`  ${theme.fg("dim", `${row.last ? "└" : "├"} +${row.row.overflow} nested leaves`)}`, width));
			} else {
				const facts = this.nestedRowRosterFacts(row.row, now, row.topLevel ? undefined : (row.last ? "└" : "├"));
				lines.push(fleetRosterLine(facts, width, (text) => theme.fg(fleetAgentIdentityColor(row.row.agentIdentity ?? row.row.name), text), metadataTone));
			}
		}
		const overflowText = formatFleetOverflowLine(start, hiddenBelow);
		if (overflowText) lines.push(rightAlign("", theme.fg("dim", overflowText), width));
		if (projectEntries.length > 0 && lines.length < physical) {
			lines.push(truncateToWidth(theme.fg("dim", "project panes"), width));
			for (const entry of projectEntries) {
				if (lines.length >= physical) break;
				const facts = this.entryRosterFacts(entry, now, this.active && entry.key === this.selectedKey);
				lines.push(fleetRosterLine(facts, width, (text) => theme.fg(fleetAgentIdentityColor(entry.agent), text), metadataTone));
			}
		}
		return lines;
	}

	private entryRosterFacts(entry: FleetStatusEntry, now: number, selected: boolean, branch?: string): FleetRosterFacts {
		const label = entry.displayLabel ?? entry.agent;
		const role = branch ? `${branch} ${label}` : label;
		const stale = entryIsStale(entry);
		const liveActive = isActiveState(entry.state) && (!entry.unverified || stale);
		const nativeLive = progressLiveness({ nativeProgress: entry.nativeProgress, currentTool: entry.currentTool }, now, liveActive);
		const fallbackAgeMs = nativeLive?.ageMs === undefined && liveActive && entry.lastActivityAt !== undefined
			&& Number.isFinite(entry.lastActivityAt) && entry.lastActivityAt >= 0 && entry.lastActivityAt <= now + 1_000
			? Math.max(0, now - entry.lastActivityAt)
			: undefined;
		const liveAgeMs = nativeLive?.ageMs ?? fallbackAgeMs;
		const live: FleetRosterLive | undefined = nativeLive?.name || liveAgeMs !== undefined || stale
			? {
				...(nativeLive?.name ? { name: nativeLive.name } : {}),
				...(liveAgeMs !== undefined ? { ageMs: liveAgeMs } : {}),
				...(stale ? { stale: true } : {}),
			}
			: undefined;
		const attention = entryNeedsAttention(entry);
		const reason = attention ? entryAttentionReason(entry) : undefined;
		const elapsedMs = entry.unverified
			? entry.recordedElapsedMs
			: entry.projectPane
				? Math.max(0, now - entry.projectPane.refreshedAt)
				: Number.isFinite(entry.startedAt)
					? Math.max(0, now - entry.startedAt)
					: undefined;
		const modelOnlyThinking = entry.modelThinking?.startsWith("thinking ") === true;
		const counters = entry.workflowWrapper || entry.external || entry.projectPane
			? undefined
			: fleetKnownCounters({
				tokens: Math.max(0, Math.round(entry.tokens)),
				...(entry.window !== undefined ? { window: Math.max(0, Math.round(entry.window)) } : {}),
				...(entry.toolCount !== undefined ? { toolCount: entry.toolCount } : {}),
				...(entry.turnCount !== undefined ? { turnCount: entry.turnCount } : {}),
			});
		const checklistSummary = entry.workflowWrapper && entry.workflowChecklist
			? formatWorkflowChecklistSummary(entry.workflowChecklist)
			: undefined;
		const cleanTask = cleanDisplayText(entry.task);
		const cleanDescription = cleanDisplayText(entry.description);
		const fullLabelFallback = entry.displayLabel && entry.displayLabel !== entry.agent ? cleanDisplayText(entry.displayLabel) : undefined;
		const baseAssignment = entry.projectPane
			? cleanDisplayText(entry.projectPane.summary) ?? cleanDescription
			: cleanTask ?? cleanDescription ?? fullLabelFallback;
		const assignment = [baseAssignment, checklistSummary].filter(Boolean).join(" · ") || undefined;
		return {
			...(selected ? { marker: ">" } : {}),
			role,
			state: entry.state,
			...(elapsedMs !== undefined ? { elapsed: fleetRosterElapsed(elapsedMs) } : {}),
			...(live ? { live } : {}),
			...(entry.modelThinking ? (modelOnlyThinking ? { thinking: entry.modelThinking.slice("thinking ".length) } : { model: entry.modelThinking }) : {}),
			...(counters ? { counters } : {}),
			...(assignment ? { assignment } : {}),
			...(attention ? { attention: true } : {}),
			...(reason ? { reason } : {}),
		};
	}

	private workflowRowRosterFacts(row: AsyncStatusWorkflowRow, now: number, branch?: string): FleetRosterFacts {
		const state = row.kind ? hostStepVerdictLabel(row.state as HostStepState, row.verdict as HostStepVerdict | undefined) : row.state;
		const elapsedMs = row.state === "running" && row.startedAt !== undefined
			? Math.max(0, now - row.startedAt)
			: row.durationMs ?? (row.startedAt !== undefined && row.endedAt !== undefined ? Math.max(0, row.endedAt - row.startedAt) : undefined);
		const liveName = projectedActivityName(row.activity);
		const stale = row.freshness?.stale === true;
		const live: FleetRosterLive | undefined = liveName || stale
			? { ...(liveName ? { name: liveName } : {}), ...(stale ? { stale: true } : {}) }
			: undefined;
		const attention = workflowRowNeedsAttention(row) || isAttentionState(row.state) || stale || row.activity === "needs attention";
		const reason = attention ? fleetAttentionReason(state, row.activity, { stale }) : undefined;
		const modelOnlyThinking = row.modelThinking?.startsWith("thinking ") === true;
		const counters = row.tokens !== undefined || row.window !== undefined
			? fleetKnownCounters({
				...(row.tokens !== undefined ? { tokens: Math.max(0, Math.round(row.tokens)) } : {}),
				...(row.window !== undefined ? { window: Math.max(0, Math.round(row.window)) } : {}),
			})
			: undefined;
		const assignment = [
			row.target,
			row.detail,
			row.activity && !liveName && row.activity !== "needs attention" ? row.activity : undefined,
			row.reasonCode ? `reason:${row.reasonCode}` : undefined,
		].filter(Boolean).join(" · ") || undefined;
		const label = row.kind ? `${row.kind}: ${row.name}` : row.name;
		return {
			role: branch ? `${branch} ${label}` : label,
			state,
			...(elapsedMs !== undefined ? { elapsed: fleetRosterElapsed(elapsedMs) } : {}),
			...(live ? { live } : {}),
			...(row.modelThinking
				? (modelOnlyThinking ? { thinking: row.modelThinking.slice("thinking ".length) } : { model: row.modelThinking })
				: (row.thinking ? { thinking: row.thinking } : {})),
			...(counters ? { counters } : {}),
			...(assignment ? { assignment } : {}),
			...(attention ? { attention: true } : {}),
			...(reason ? { reason } : {}),
		};
	}

	private nestedRowRosterFacts(row: FleetNestedRow, now: number, branch?: string): FleetRosterFacts {
		const elapsedMs = row.state === "running" && row.startedAt !== undefined
			? Math.max(0, now - row.startedAt)
			: row.startedAt !== undefined && row.endedAt !== undefined
				? Math.max(0, row.endedAt - row.startedAt)
				: undefined;
		const liveName = projectedActivityName(row.activity);
		const attention = row.attention === true || isAttentionState(row.state) || row.activity === "needs attention";
		const reason = attention ? fleetAttentionReason(row.state, row.activity, { cause: row.attentionCause }) : undefined;
		const modelOnlyThinking = row.modelThinking?.startsWith("thinking ") === true;
		const assignment = row.activity && !liveName && row.activity !== "needs attention" ? row.activity : undefined;
		const prefix = branch ? `${" ".repeat(Math.min(row.depth, 2))}${branch} ` : "";
		return {
			role: `${prefix}${row.name}`,
			state: row.state,
			...(elapsedMs !== undefined ? { elapsed: fleetRosterElapsed(elapsedMs) } : {}),
			...(liveName ? { live: { name: liveName } } : {}),
			...(row.modelThinking
				? (modelOnlyThinking ? { thinking: row.modelThinking.slice("thinking ".length) } : { model: row.modelThinking })
				: (row.thinking ? { thinking: row.thinking } : {})),
			...(assignment ? { assignment } : {}),
			...(attention ? { attention: true } : {}),
			...(reason ? { reason } : {}),
		};
	}

	private getRenderKey(): string {
		const now = this.useFixedRoster ? fleetFrameNow() : Date.now();
		const detailed = this.active || this.useFixedRoster;
		return JSON.stringify({
			active: this.active,
			fixedRoster: this.useFixedRoster,
			selected: this.selectedKey,
			inspectorOpen: this.inspectorOpen,
			entries: this.entries.map((entry) => detailed
				? [
					entry.key,
					entry.surface,
					entry.parentKey,
					entry.agent,
					entry.displayLabel,
					entry.state,
					entry.modelThinking,
					entry.description,
					entry.task,
					entry.external,
					entry.unverified ? entry.recordedElapsedMs : Math.round((now - entry.startedAt) / 1000),
					entry.unverified,
					entry.tokens,
					entry.window,
					entry.toolCount,
					entry.turnCount,
					entry.currentTool,
					entry.lastActivityAt,
					entry.activityState,
					entry.attention,
					entry.stale,
					entry.attentionCause,
					entry.nativeProgress,
					entry.workflowChecklist ? [
						entry.workflowChecklist.total,
						entry.workflowChecklist.done,
						entry.workflowChecklist.running,
						entry.workflowChecklist.queued,
						entry.workflowChecklist.blocked,
						entry.workflowChecklist.failed,
						entry.workflowChecklist.phases.map((phase) => [phase.key, phase.state, phase.done, phase.total, phase.running, phase.queued, phase.blocked, phase.failed, phase.items.map((item) => [item.key, item.state, item.currentTool, item.currentPath, item.durationMs, item.toolCount, item.error])]),
					] : undefined,
					(entry.workflowRows ?? []).map((row) => [
						row.kind,
						row.name,
						row.state,
						row.context,
						row.modelThinking,
						row.activity,
						row.startedAt,
						row.endedAt,
						row.durationMs,
						row.tokens,
						row.provider,
						row.role,
						row.verdict,
						row.reasonCode,
						row.detail,
						row.target,
						row.freshness,
						row.reportPath,
						row.overflow,
					]),
					nestedFleetRows(entry.nestedChildren).map((row) => [
						row.key,
						row.runId,
						row.name,
						row.agentIdentity,
						row.state,
						row.modelThinking,
						row.activity,
						row.attention,
						row.attentionCause,
						row.startedAt,
						row.endedAt,
						row.depth,
						row.overflow,
					]),
				]
				: [entry.key, entry.state, entry.external, entry.surface, entry.tokens, entry.projectPane?.refreshedAt, entry.projectPane?.summary]),
		});
	}

	private hasInlineSurface(): boolean {
		if (this.state.activeAsyncCapacity?.used) return true;
		if (this.useFixedRoster) {
			return this.passiveWorkTree().length > 0 || this.entries.some((entry) => entry.surface === "project-pane");
		}
		if (hasSemanticSurface(this.ui)) {
			return buildFleetSemanticTreeNode(this.entries).nodes.length > 0;
		}
		return this.entries.length > 0;
	}

	private getActiveUiContext(): ExtensionContext | undefined {
		const ctx = this.ctx;
		if (!ctx) return undefined;
		try {
			return ctx.hasUI ? ctx : undefined;
		} catch (error) {
			if (!isStaleExtensionContextError(error)) throw error;
			this.clearUiRegistration();
			return undefined;
		}
	}

	private clearWidget(): void {
		this.prepaint = undefined;
		this.clearWorkflowCoverage();
		if (!this.widgetRegistered && !this.semanticWidgetRegistered && !this.fallbackRegistered) return;
		try {
			if (this.widgetRegistered) this.ui?.setWidget(FLEET_STATUS_WIDGET_KEY, undefined);
			if (hasSemanticSurface(this.ui)) {
				if (this.semanticWidgetRegistered) this.ui.setSemanticSurface(FLEET_STATUS_WIDGET_KEY, this.placement, undefined);
				if (this.fallbackRegistered) this.ui.setSemanticSurface(FLEET_FALLBACK_WIDGET_KEY, "belowEditor", undefined);
			}
		} catch (error) {
			if (!isStaleExtensionContextError(error)) throw error;
			this.clearUiRegistration();
			return;
		}
		this.widgetRegistered = false;
		this.staticWidgetRegistered = false;
		this.semanticWidgetRegistered = false;
		this.fallbackRegistered = false;
		this.tui = undefined;
	}

	private clearUiRegistration(): void {
		this.prepaint = undefined;
		this.clearWorkflowCoverage();
		this.stopPulse?.();
		this.stopPulse = undefined;

		const inputUnsubscribe = this.inputUnsubscribe;
		const ui = this.ui;
		const widgetRegistered = this.widgetRegistered;
		const semanticWidgetRegistered = this.semanticWidgetRegistered;
		const fallbackRegistered = this.fallbackRegistered;
		const hadStatus = this.lastStatusText !== undefined;
		this.fallbackRegistered = false;
		this.semanticWidgetRegistered = false;
		this.staticWidgetRegistered = false;
		this.useFixedRoster = false;
		this.lastStatusText = undefined;
		this.inputUnsubscribe = undefined;
		this.ctx = undefined;
		this.ui = undefined;
		this.widgetRegistered = false;
		this.tui = undefined;

		const cleanupErrors: unknown[] = [];
		try {
			inputUnsubscribe?.();
		} catch (error) {
			if (!isStaleExtensionContextError(error)) cleanupErrors.push(error);
		}
		if (ui && hadStatus) {
			try { ui.setStatus?.(FLEET_STATUS_BAR_KEY, undefined); } catch (error) { if (!isStaleExtensionContextError(error)) cleanupErrors.push(error); }
		}
		if (ui && (widgetRegistered || semanticWidgetRegistered || fallbackRegistered)) {
			try {
				if (widgetRegistered) ui.setWidget(FLEET_STATUS_WIDGET_KEY, undefined);
				if (hasSemanticSurface(ui)) {
					if (semanticWidgetRegistered) ui.setSemanticSurface(FLEET_STATUS_WIDGET_KEY, this.placement, undefined);
					if (fallbackRegistered) ui.setSemanticSurface(FLEET_FALLBACK_WIDGET_KEY, "belowEditor", undefined);
				}
			} catch (error) {
				if (!isStaleExtensionContextError(error)) cleanupErrors.push(error);
			}
		}
		if (cleanupErrors.length === 1) throw cleanupErrors[0];
		if (cleanupErrors.length > 1) {
			throw new AggregateError(cleanupErrors, "Failed to clean up FleetView UI registration");
		}
	}

	private clearWorkflowCoverage(): void {
		if (this.ui) this.onWorkflowCoverageChange?.(this.ui, new Map());
	}
}
