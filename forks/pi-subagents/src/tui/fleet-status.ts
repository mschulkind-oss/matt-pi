import { parseNativeProgress, type NativeProgressFields } from "../runs/shared/native-progress-clock.ts";
import { progressClockLabel, progressLiveness, projectedActivityName, type ProgressLiveness } from "./progress-clocks.ts";
import { formatRelativeAge } from "../shared/clock-format.ts";
import { FLEET_CLOCK_MS, fleetFrameNow, subscribeFleetPulse } from "./fleet-clock.ts";
import { STATUS_HEARTBEAT_STALE_MS } from "../runs/shared/status-heartbeat.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

type SemanticSurfaceSlot = "header" | "aboveEditor" | "belowEditor" | "footer";
type SemanticAction = { id: string; label: string; shortcut?: string };
type SemanticTreeNode = {
	id: string;
	label: string;
	detail?: string;
	status?: string;
	expanded?: boolean;
	children?: SemanticTreeNode[];
	actions?: SemanticAction[];
};
type SemanticNode = {
	kind: "tree";
	nodes: SemanticTreeNode[];
	actions?: SemanticAction[];
};
type SemanticActionEvent = {
	surfaceKey: string;
	actionId: string;
	targetId?: string;
	payload?: unknown;
};
type SemanticExtensionUIContext = ExtensionContext["ui"] & {
	uiCapabilities?: { components?: boolean; overlays?: boolean; semantic?: boolean };
	setSemanticSurface?: (key: string, slot: SemanticSurfaceSlot, node: SemanticNode | undefined) => void;
	onSemanticAction?: (handler: (event: SemanticActionEvent) => void) => () => void;
};
import { type EditorComponent, isKeyRelease, Key, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { snapshotExternalRuns } from "../api/external-runs.ts";
import { formatModelThinking } from "../shared/formatters.ts";
import { resolveModelDisplayName } from "../shared/model-names.ts";
import type { AsyncJobState, AsyncJobStep, AttentionCause, ExtensionConfig, FleetViewPlacement, HerdrProjectPaneSnapshot, HostStepState, HostStepVerdict, NestedRunSummary, NestedStepSummary, SubagentState } from "../shared/types.ts";
import { projectAsyncWorkflowRows, type AsyncStatusWorkflowRow } from "../runs/shared/async-status-projection.ts";
import { contextModeLabel } from "../runs/shared/context-mode.ts";
import { hostStepReportName, hostStepVerdictLabel } from "../runs/shared/host-step-status.ts";
import { isStaleExtensionContextError, withCachedUiContext } from "../shared/extension-context.ts";
import { reportSessionWarning } from "../shared/session-warnings.ts";
import { getInlineAsyncInventory, compactJobSignals, compactTaskText, COMPACT_TASK_MAX_CHARS, inlineWorkflowRenderKey, registerInlineFleetProjection, type InlineFleetProjection } from "./render.ts";
import { runningTone } from "./running-tone.ts";
import { childThinkingLevel, type ThinkingLevel } from "../shared/model-info.ts";
import { formatWorkflowChecklistBottleneck, formatWorkflowChecklistPhase, formatWorkflowChecklistSummary, projectWorkflowChecklist, type WorkflowChecklistPhase, type WorkflowChecklistProjection } from "../workflows/workflow-checklist.ts";

import { hasNextLowerPanel, registerLowerPanel } from "./lower-panel-navigation.ts";
import { fleetRosterLine, fleetRosterCell, fleetPhysicalRows, fleetKnownCounters, FLEET_REASON_CELL, FLEET_ATTENTION_REASON_ORDER, FLEET_ROSTER_NO_TIME, fleetRosterElapsed, fleetAttentionReason, recordedAttentionCause, type FleetAttentionReason } from "./fleet-roster.ts";
import { sanitizeDisplayText } from "../shared/display-text.ts";

export const FLEET_STATUS_WIDGET_KEY = "subagent-fleet-status";
/**
 * Below-prompt fallback panel. When `fleetView:false` + `asyncWidget:false` are set,
 * this panel carries the running or recent subagent rows so they are never left with no
 * surface at all.
 */
export const FLEET_FALLBACK_WIDGET_KEY = "subagent-fleet-fallback";

const DEFAULT_MAX_ROWS = 20;
const REFRESH_MS = FLEET_CLOCK_MS;

/** The frame being rendered reads one snapped time; outside a frame, wall time. */
let activeFrameNow: number | undefined;
function displayNow(): number {
	return activeFrameNow ?? Date.now();
}

type Theme = ExtensionContext["ui"]["theme"];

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
	terminal?: { rows: number };
	requestRender(): void;
};
type FleetStatusEntry = {
	key: string;
	runId?: string;
	surface?: "project-pane";
	parentKey?: string;
	workflowWrapper?: boolean;
	aggregate?: boolean;
	agent: string;
	displayLabel?: string;
	assignment?: string;
	activity?: string;
	/** The roster's one liveness fact; absent while the row records none. */
	live?: ProgressLiveness;
	modelThinking?: string;
	description?: string;
	startedAt: number;
	tokens: number;
	counters?: string;
	window?: number;
	state: string;
	attention?: boolean;
	/** A retained active status from before this process started, with no fresh observation since. */
	unverified?: boolean;
	/** Unverified because nothing has progressed for the stale bound, not because of a restore. */
	stale?: boolean;
	/** Recorded trigger for this row's attention, or for its owner run's (ownerAttentionCause). */
	attentionCause?: AttentionCause;
	ownerAttentionCause?: AttentionCause;
	/** Elapsed up to the last recorded status write; shown frozen while the row is unverified. */
	recordedElapsedMs?: number;
	ownerAttention?: boolean;
	/** Controller identity is not an async inspector address. */
	ownerRunId?: string;
	ownerState?: string;
	external?: true;
	projectPane?: HerdrProjectPaneSnapshot;
	nestedChildren?: NestedRunSummary[];
	workflowRows?: AsyncStatusWorkflowRow[];
	workflowChecklist?: WorkflowChecklistProjection;
};

type FleetNestedRow = {
	attentionCause?: AttentionCause;
	/** A recorded run context, not an additional worker or a rollup of worker metrics. */
	controllerContext?: boolean;
	currentContext?: boolean;
	key?: string;
	runId?: string;
	ownerAttention?: boolean;
	ownerState?: string;
	name: string;
	agentIdentity?: string;
	state: NestedRunSummary["state"] | NestedStepSummary["status"];
	modelThinking?: string;
	counters?: string;
	/** Thinking level of the child this row stands for; it colors the running glyph. */
	thinking?: ThinkingLevel;
	assignment?: string;
	activity?: string;
	/** The roster's one liveness fact; absent while the row records none. */
	live?: ProgressLiveness;
	attention?: boolean;
	startedAt?: number;
	endedAt?: number;
	depth: number;
	overflow?: number;
};

type FleetTreeRow =
	| { kind: "owner"; entry: FleetStatusEntry }
	| { kind: "child"; entry: FleetStatusEntry; last: boolean }
	| { kind: "workflow-phase"; ownerKey: string; phase: WorkflowChecklistPhase; last: boolean }
	| { kind: "workflow"; ownerKey: string; row: AsyncStatusWorkflowRow; last: boolean }
	| { kind: "nested"; ownerKey: string; row: FleetNestedRow; last: boolean };

export interface FleetStatusOptions {
	refreshMs?: number;
	maxRows?: number | null;
	placement?: FleetViewPlacement;
	/** Detailed rows remain visible without capturing editor navigation. */
	detailMode?: "roster" | "compact" | "detailed";
	/** False keeps row production alive for the fallback panel while the Fleet roster widget stays unregistered. */
	widgetEnabled?: boolean;
	onWorkflowCoverageChange?: (ui: ExtensionContext["ui"], coverage: ReadonlyMap<string, string>) => void;
}

/** Shared config-to-constructor plumbing; null is deliberately not a nullish default. */
export function fleetStatusOptions(config: Pick<ExtensionConfig, "fleetViewPlacement" | "fleetViewDetailMode" | "fleetViewMaxRows">): FleetStatusOptions {
	return { placement: resolveFleetViewPlacement(config.fleetViewPlacement), detailMode: config.fleetViewDetailMode ?? "roster", maxRows: config.fleetViewMaxRows === undefined ? DEFAULT_MAX_ROWS : config.fleetViewMaxRows };
}

export function resolveFleetViewPlacement(value: unknown): FleetViewPlacement {
	return value === "aboveEditor" ? "aboveEditor" : "belowEditor";
}

/** The roster's fixed-width time ("00:09", "1h05m"), rounded to the whole second. Elapsed clocks only; "X ago" text uses formatFleetAge. */
export function formatFleetElapsed(ms: number): string {
	return fleetRosterElapsed(Math.max(0, Math.round(ms / 1000)) * 1000);
}

/** How long ago something happened, in readable words ("6m", "2h"); "now" needs no "ago". Not an elapsed clock. */
export function formatFleetAge(ms: number): string {
	return formatRelativeAge(ms);
}

/** "6m ago", or "now" without "ago". */
function fleetAgeAgo(ms: number): string {
	const age = formatFleetAge(ms);
	return age === "now" ? "now" : `${age} ago`;
}

// Persisted startAt values are epoch milliseconds; reject small sentinel values in real sessions.
const MIN_EPOCH_TIMESTAMP_MS = 1_000_000_000_000;

function liveElapsedMs(startedAt: number, now = displayNow()): number | undefined {
	const elapsed = now - startedAt;
	// A frame clock snapped to the second may trail a start inside the current second.
	const slack = activeFrameNow === undefined ? 0 : FLEET_CLOCK_MS;
	return Number.isFinite(startedAt) && elapsed >= -slack && (now < MIN_EPOCH_TIMESTAMP_MS || startedAt >= MIN_EPOCH_TIMESTAMP_MS) ? Math.max(0, elapsed) : undefined;
}

function detailElapsed(row: Pick<AsyncStatusWorkflowRow, "startedAt" | "endedAt" | "durationMs"> & { state: string }): string | undefined {
	const duration = row.state === "running" && row.startedAt !== undefined
		? liveElapsedMs(row.startedAt)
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

/** The last time the runner proved it was alive: an event write or a liveness heartbeat. */
function fleetJobProofAt(job: Pick<AsyncJobState, "updatedAt" | "heartbeatAt">): number | undefined {
	const proof = Math.max(job.updatedAt ?? Number.NEGATIVE_INFINITY, job.heartbeatAt ?? Number.NEGATIVE_INFINITY);
	return Number.isFinite(proof) ? proof : undefined;
}

/**
 * Whether an active job's state is observed. "unverified": restored from disk by this process with
 * no write or heartbeat since. "stale": no real progress for the stale bound — the one verdict the
 * roster's liveness cell also tones by. A heartbeat keeps proving a runner alive to "unverified" and
 * is not progress, so a stalled runner and a dead one both read stale, and a runner that records no
 * progress at all is not judged.
 */
function fleetJobLiveness(job: Pick<AsyncJobState, "restoredAt" | "updatedAt" | "heartbeatAt" | "status">, now: number, progressAt: number | undefined): "live" | "unverified" | "stale" {
	if (!isActiveState(job.status)) return "live";
	const proof = fleetJobProofAt(job) ?? Number.NEGATIVE_INFINITY;
	if (job.restoredAt !== undefined && !(proof > job.restoredAt)) return "unverified";
	if (progressAt !== undefined && now - progressAt > STATUS_HEARTBEAT_STALE_MS) return "stale";
	return "live";
}

/** The last real progress the entry's own record carries: its step's when it has one, else its run's. */
function fleetProgressAt(job: Pick<AsyncJobState, "nativeProgress">, step: Pick<AsyncJobStep, "nativeProgress"> | undefined): number | undefined {
	return parseNativeProgress(step?.nativeProgress)?.lastProgressAt ?? parseNativeProgress(job.nativeProgress)?.lastProgressAt;
}

function nestedRunLabel(run: NestedRunSummary): string {
	if (run.agent) return run.agent;
	if (run.agents?.length) return run.agents.length === 1 ? run.agents[0]! : `${run.agents.slice(0, 2).join(", ")}${run.agents.length > 2 ? ` +${run.agents.length - 2}` : ""}`;
	return run.id;
}

function nestedActivity(node: Pick<NestedRunSummary, "currentTool" | "currentPath" | "activityState" | "currentToolStartedAt" | "lastActivityAt" | "endedAt" | "nativeProgress"> & { state?: string; status?: string }): string | undefined {
	const clock = compactActivity(node, isActiveState(node.status ?? node.state ?? "running"));
	if (clock) return clock;
	if (node.currentPath) return node.currentPath.split(/[\\/]/).at(-1);
	if (node.activityState === "active_long_running") return "long-running";
	return undefined;
}

/** The liveness cell facts for a nested run, from the same source and clock as its activity label. */
function nestedLiveness(node: Pick<NestedRunSummary, "currentTool" | "endedAt" | "nativeProgress"> & { state?: string; status?: string }): ProgressLiveness | undefined {
	return compactLiveness(node, isActiveState(node.status ?? node.state ?? "running"));
}

function meaningfulSessionName(sessionName: string | undefined, agent: string): string | undefined {
	const value = sessionName?.trim();
	return value && value !== agent ? value : undefined;
}

function matchingWorkflowStep(steps: AsyncJobStep[] | undefined, identities: readonly string[]): AsyncJobStep | undefined {
	if (!steps?.length || !identities.length) return undefined;
	return steps.find((step) => workflowIdentityCandidates(step).some((identity) => identities.includes(identity)));
}

function compactActivity(input: NativeProgressFields & { currentTool?: string; currentToolStartedAt?: number; lastActivityAt?: number; endedAt?: number }, live = true): string | undefined {
	return progressClockLabel(input, displayNow(), live, input.endedAt, activeFrameNow === undefined ? 0 : FLEET_CLOCK_MS);
}

/** The roster cell's one liveness fact, from the same source and clock as the label above. */
function compactLiveness(input: NativeProgressFields & { currentTool?: string; endedAt?: number }, live = true): ProgressLiveness | undefined {
	return progressLiveness(input, displayNow(), live, input.endedAt, activeFrameNow === undefined ? 0 : FLEET_CLOCK_MS);
}

function visibleWorkflowRows(rows: AsyncStatusWorkflowRow[] | undefined, visibleLimit: number): AsyncStatusWorkflowRow[] {
	if (!rows?.length) return [];
	if (rows.length <= visibleLimit) return rows;
	const selected = new Set<number>();
	for (const [index, row] of rows.entries()) {
		if (!isWorkflowRowTerminal(row)) selected.add(index);
		if (selected.size >= visibleLimit) break;
	}
	for (let index = rows.length - 1; index >= 0 && selected.size < visibleLimit; index--) selected.add(index);
	const visible = [...selected].sort((left, right) => left - right).map((index) => rows[index]!);
	return [{ name: `… +${rows.length - visible.length} hidden workflow steps`, state: "complete", overflow: rows.length - visible.length }, ...visible];
}

function visibleWorkflowPhases(checklist: WorkflowChecklistProjection | undefined, visibleLimit: number): WorkflowChecklistPhase[] {
	const phases = checklist?.phases ?? [];
	if (phases.length <= visibleLimit) return phases;
	const selected = new Set<number>();
	for (const [index, phase] of phases.entries()) {
		if (phase.state !== "complete") selected.add(index);
		if (selected.size >= visibleLimit) break;
	}
	for (let index = phases.length - 1; index >= 0 && selected.size < visibleLimit; index--) selected.add(index);
	return [...selected].sort((left, right) => left - right).map((index) => phases[index]!);
}

function isWorkflowRowTerminal(row: AsyncStatusWorkflowRow): boolean {
	if (row.kind) return row.state === "done" || row.state === "cancelled" || row.state === "error";
	return row.state === "complete" || row.state === "completed";
}

function isSuccessfulWorkflowHistory(row: AsyncStatusWorkflowRow): boolean {
	if (row.needsAttention) return false;
	if (row.kind) return row.state === "done" && row.verdict === "pass" && row.freshness?.stale !== true;
	return row.state === "complete" || row.state === "completed";
}

function nestedStatusGlyph(state: FleetNestedRow["state"] | "planned", theme: Theme, thinking?: ThinkingLevel): string {
	if (state === "running") return runningTone(theme, thinking)("●");
	if (state === "queued" || state === "pending" || state === "planned") return theme.fg("muted", "◦");
	if (state === "complete" || state === "completed") return theme.fg("success", "✓");
	if (state === "failed" || state === "rejected") return theme.fg("error", "✗");
	return theme.fg("warning", "■");
}

function nestedStateIsCurrent(state: string): boolean {
	return !["complete", "completed", "failed", "partial", "stopped", "rejected"].includes(state);
}

function currentNestedRunIds(children: NestedRunSummary[] | undefined): ReadonlySet<string> {
	const current = new Set<string>(), visited = new Set<NestedRunSummary>();
	const parents = new Map<string, Set<string>>();
	const visit = (runs: NestedRunSummary[] | undefined, parentId?: string): void => {
		for (const run of runs ?? []) {
			const ids = parents.get(run.id) ?? new Set<string>();
			if (parentId) ids.add(parentId);
			if (run.parentRunId) ids.add(run.parentRunId);
			parents.set(run.id, ids);
			if (visited.has(run)) continue;
			visited.add(run);
			if (nestedStateIsCurrent(run.state) || run.activityState === "needs_attention"
				|| run.steps?.some((step) => nestedStateIsCurrent(step.status) || step.activityState === "needs_attention")) current.add(run.id);
			for (const step of run.steps ?? []) visit(step.children, run.id);
			visit(run.children, run.id);
		}
	};
	visit(children);
	// Alias subtrees and recorded-ID cycles share one bounded ancestor closure.
	for (const id of current) for (const parent of parents.get(id) ?? []) current.add(parent);
	return current;
}

function nestedFleetRows(children: NestedRunSummary[] | undefined, materializedIds?: ReadonlySet<string>): FleetNestedRow[] {
	const rows: FleetNestedRow[] = [];
	const visited = new Set<NestedRunSummary>(), emitted = new Set<string>();
	const current = currentNestedRunIds(children);
	const appendRuns = (runs: NestedRunSummary[] | undefined, depth: number): void => {
		for (const child of runs ?? []) {
			if (visited.has(child)) continue;
			visited.add(child);
			const steps = child.steps ?? [];
			const grouped = steps.length > 1 || child.mode === "parallel" || child.mode === "chain" || child.mode === "workflow";
			if (!materializedIds?.has(child.id)) {
				if (grouped) {
					if (!emitted.has(child.id)) {
						emitted.add(child.id);
						rows.push({ key: child.id, runId: child.id, controllerContext: true, currentContext: current.has(child.id),
							name: `${child.mode ?? "grouped"} run`, agentIdentity: child.id, state: child.state, depth,
							assignment: meaningfulSessionName(child.sessionName, child.id), activity: nestedActivity(child), live: nestedLiveness(child),
							attention: child.activityState === "needs_attention", ownerAttention: child.activityState === "needs_attention", ...withAttentionCause(child) });
					}
					for (const [index, step] of steps.entries()) {
						const key = `${child.id}:step:${index}`;
						if (emitted.has(key)) continue;
						emitted.add(key);
						// A grouped run is the parent row above its steps: its steps sit one level in.
						rows.push({ key, runId: child.id, name: step.agent, agentIdentity: step.agent, state: step.status, depth: depth + 1,
							ownerState: child.state !== step.status ? child.state : undefined,
							modelThinking: formatModelThinking(step.requestedModel ?? step.model, step.thinking) || undefined, thinking: childThinkingLevel(step),
							assignment: meaningfulSessionName(step.sessionName, step.agent), activity: nestedActivity(step), live: nestedLiveness(step),
							attention: step.activityState === "needs_attention", ...withAttentionCause(step), counters: fleetKnownCounters(step), startedAt: step.startedAt, endedAt: step.endedAt });
					}
				} else if (!emitted.has(child.id)) {
					emitted.add(child.id);
					const step = steps[0];
					const name = nestedRunLabel(child);
					rows.push({ key: child.id, runId: child.id, name, agentIdentity: child.agent ?? step?.agent ?? child.agents?.join("\0") ?? child.id,
						state: child.state, depth, modelThinking: formatModelThinking(step?.requestedModel ?? child.model ?? step?.model, child.thinking ?? step?.thinking) || undefined,
						thinking: childThinkingLevel(child), assignment: meaningfulSessionName(child.sessionName, name),
						activity: nestedActivity(step?.currentTool ? step : child), live: nestedLiveness(step?.currentTool ? step : child),
						attention: child.activityState === "needs_attention" || step?.activityState === "needs_attention",
						...withAttentionCause(step?.activityState === "needs_attention" && step.attentionCause ? step : child), counters: fleetKnownCounters(child), startedAt: child.startedAt, endedAt: child.endedAt });
				}
			}
			// Traverse every alias/event shape even when its identity was already emitted or materialized.
			for (const step of steps) appendRuns(step.children, grouped ? depth + 2 : depth + 1);
			appendRuns(child.children, depth + 1);
		}
	};
	appendRuns(children, 0);
	return rows;
}

function nestedFleetRenderFacts(children: NestedRunSummary[] | undefined) {
	return nestedFleetRows(children).map((row) => [row.key, row.runId, row.name, row.agentIdentity, row.assignment, row.state, row.ownerState,
		row.modelThinking, row.thinking, row.activity, row.live, row.attention, row.ownerAttention, row.counters, row.startedAt, row.endedAt,
		detailElapsed(row), row.depth, row.overflow, row.controllerContext, row.currentContext]);
}

function nestedWorkIsCurrent(children: NestedRunSummary[] | undefined): boolean {
	return nestedFleetRows(children).some((row) => nestedStateIsCurrent(row.state) || row.attention || row.ownerAttention);
}

function stepNestedChildren(job: AsyncJobState, step: AsyncJobStep, index: number, total: number): NestedRunSummary[] {
	return [...(step.children ?? []), ...(job.nestedChildren ?? []).filter((child) => child.parentStepIndex === index || (total === 1 && child.parentStepIndex === undefined))];
}

function fleetTreeRows(entries: FleetStatusEntry[]): FleetTreeRow[] {
	const rows: FleetTreeRow[] = [];
	const entryKeys = new Set(entries.map((entry) => entry.key));
	const materializedIds = new Set(entries.flatMap((entry) => entry.runId || entry.ownerRunId ? [entry.runId ?? entry.ownerRunId!] : []));
	const childrenByParent = new Map<string, FleetStatusEntry[]>();
	const visited = new Set<string>(), nestedKeys = new Set<string>();
	for (const entry of entries) {
		if (!entry.parentKey || !entryKeys.has(entry.parentKey)) continue;
		const children = childrenByParent.get(entry.parentKey) ?? [];
		children.push(entry);
		childrenByParent.set(entry.parentKey, children);
	}
	const unverifiedOwners = new Set(entries.filter((entry) => entry.unverified).map((entry) => entry.key));
	const appendNested = (children: NestedRunSummary[] | undefined, ownerKey: string, last = true): void => {
		// Rows under an unverified owner keep their recorded facts but no live clock.
		const nested = nestedFleetRows(children, materializedIds).map((row) => unverifiedOwners.has(ownerKey) && isActiveState(row.state)
			? { ...row, startedAt: undefined, activity: undefined, live: undefined } : row);
		for (const [index, row] of nested.entries()) {
			if (row.key && nestedKeys.has(row.key)) continue;
			if (row.key) nestedKeys.add(row.key);
			rows.push({ kind: "nested", ownerKey, row, last: last && index === nested.length - 1 });
		}
	};
	const append = (entry: FleetStatusEntry, child: boolean, last = true): void => {
		if (visited.has(entry.key)) return;
		visited.add(entry.key);
		if (child) rows.push({ kind: "child", entry, last });
		else rows.push({ kind: "owner", entry });
		const attached = childrenByParent.get(entry.key) ?? [];
		for (const [index, childEntry] of attached.entries()) append(childEntry, true, index === attached.length - 1 && !entry.workflowChecklist?.total && !entry.workflowRows?.length && !entry.nestedChildren?.length);
		for (const phase of visibleWorkflowPhases(entry.workflowChecklist, Infinity)) rows.push({ kind: "workflow-phase", ownerKey: entry.key, phase, last: false });
		const workflowKeys = new Set<string>();
		for (const recorded of visibleWorkflowRows(entry.workflowRows, Infinity)) {
			const row = entry.unverified && isActiveState(recorded.state) ? { ...recorded, startedAt: undefined, activity: undefined } : recorded;
			const key = row.identity ?? row.name;
			if (!workflowKeys.has(key)) {
				workflowKeys.add(key);
				rows.push({ kind: "workflow", ownerKey: entry.key, row, last: false });
			}
			appendNested(row.children, entry.key);
		}
		appendNested(entry.nestedChildren, entry.key, last);
	};
	for (const entry of entries) if (!entry.parentKey || !entryKeys.has(entry.parentKey)) append(entry, false);
	// A persisted parent-ID cycle has no root. Visit the remaining identities once, rather than hiding them.
	for (const entry of entries) append(entry, false);
	return rows;
}

function jobHasCurrentDescendants(job: AsyncJobState): boolean {
	if (nestedWorkIsCurrent(job.nestedChildren)) return true;
	if ((job.steps ?? []).some((step) => step.activityState === "needs_attention" || nestedWorkIsCurrent(step.children))) return true;
	return job.mode === "workflow" && projectAsyncWorkflowRows(job.steps, job.workflowGraph ?? job.hostSteps, job.preflight)
		.some((row) => isActiveState(row.state) || row.needsAttention === true);
}

function fleetTreeNeedsAttention(row: FleetTreeRow): boolean {
	if (row.kind === "owner" || row.kind === "child") return Boolean(row.entry.attention || (row.entry.projectPane && projectPaneNeedsAttention(row.entry.projectPane)));
	if (row.kind === "workflow") return row.row.needsAttention === true;
	return row.kind === "nested" && row.row.attention === true;
}

/** Reason words live with the roster cells so the upper async widget can share them. */
export { fleetAttentionReason, type FleetAttentionReason } from "./fleet-roster.ts";

/** The recorded cause, only while the same record still says needs_attention. */
function withAttentionCause(source: { activityState?: string; attentionCause?: AttentionCause } | undefined): { attentionCause?: AttentionCause } {
	const cause = recordedAttentionCause(source);
	return cause ? { attentionCause: cause } : {};
}

/** A live foreground record's cause, only while it still says needs_attention. */
function foregroundAttentionCause(source: { currentActivityState?: string; attentionCause?: AttentionCause }): AttentionCause | undefined {
	return recordedAttentionCause({ activityState: source.currentActivityState, attentionCause: source.attentionCause });
}

function fleetTreeRowReason(row: FleetTreeRow): FleetAttentionReason {
	if (row.kind === "owner" || row.kind === "child") {
		const entry = row.entry;
		return fleetAttentionReason(entry.projectPane ? entry.projectPane.agentStatus : entry.state, entry.activity, { unverified: entry.unverified && !entry.stale, stale: entry.stale, cause: entry.attentionCause });
	}
	if (row.kind === "workflow") return fleetAttentionReason(row.row.state, row.row.activity, { stale: row.row.freshness?.stale === true });
	if (row.kind === "nested") return fleetAttentionReason(row.row.state, row.row.activity, { cause: row.row.attentionCause });
	return fleetAttentionReason(row.phase.state);
}

/** Cell-sized reason words for one-line overviews; the full roster header spells them out. */
const FLEET_SHORT_REASON: Partial<Record<string, string>> = FLEET_REASON_CELL;

/** "3 failed · 1 needs reply": the same rows fleetTreeAttentionCount counts, grouped by reason. */
function fleetTreeAttentionSummary(tree: FleetTreeRow[], short = false): string {
	const counts = new Map<FleetAttentionReason, number>();
	const add = (reason: FleetAttentionReason) => counts.set(reason, (counts.get(reason) ?? 0) + 1);
	const owners = new Map<string, FleetAttentionReason>(), disclosedOwners = new Set<string>();
	for (const row of tree) {
		if (fleetTreeNeedsAttention(row)) {
			add(fleetTreeRowReason(row));
			if ((row.kind === "owner" || row.kind === "child") && (row.entry.aggregate || row.entry.workflowWrapper) && row.entry.runId) disclosedOwners.add(row.entry.runId);
			if (row.kind === "nested" && row.row.controllerContext && row.row.runId) disclosedOwners.add(row.row.runId);
		}
		if ((row.kind === "owner" || row.kind === "child") && row.entry.ownerAttention && (row.entry.ownerRunId ?? row.entry.runId)) owners.set((row.entry.ownerRunId ?? row.entry.runId)!, fleetAttentionReason(row.entry.ownerState ?? row.entry.state, undefined, { cause: row.entry.ownerAttentionCause }));
		if (row.kind === "nested" && row.row.ownerAttention && row.row.runId) owners.set(row.row.runId, fleetAttentionReason(row.row.ownerState ?? row.row.state, undefined, { cause: row.row.attentionCause }));
	}
	for (const [id, reason] of owners) if (!disclosedOwners.has(id)) add(reason);
	return FLEET_ATTENTION_REASON_ORDER.filter((reason) => counts.has(reason)).map((reason) => `${counts.get(reason)} ${short ? FLEET_SHORT_REASON[reason] ?? reason : reason}`).join(" · ");
}

/**
 * Job signals with the bare "attention" count replaced by its reasons, in severity order.
 * A signal a reason already names ("failed") is counted once, by the reasons.
 */
function fleetSignalsWithReasons(signals: string, reasons: string): string {
	const reasonParts = reasons ? reasons.split(" · ") : [];
	const named = new Set(reasonParts.map((part) => part.replace(/^\d+ /, "")));
	const out: string[] = [];
	let placed = false;
	for (const part of signals ? signals.split(" · ") : []) {
		const label = part.replace(/^\d+ /, "");
		if (label === "attention" || named.has(label) || label === "failed") {
			if (label === "failed" && !named.has(label)) out.push(part);
			if (!placed) { out.push(...reasonParts); placed = true; }
			continue;
		}
		out.push(part);
	}
	return (placed ? out : [...reasonParts, ...out]).filter(Boolean).join(" · ");
}

function fleetTreeAttentionCount(tree: FleetTreeRow[]): number {
	const owners = new Set<string>(), disclosedOwners = new Set<string>();
	let count = 0;
	for (const row of tree) {
		if (fleetTreeNeedsAttention(row)) {
			count++;
			if ((row.kind === "owner" || row.kind === "child") && (row.entry.aggregate || row.entry.workflowWrapper) && row.entry.runId) disclosedOwners.add(row.entry.runId);
			if (row.kind === "nested" && row.row.controllerContext && row.row.runId) disclosedOwners.add(row.row.runId);
		}
		if ((row.kind === "owner" || row.kind === "child") && row.entry.ownerAttention && (row.entry.ownerRunId ?? row.entry.runId)) owners.add((row.entry.ownerRunId ?? row.entry.runId)!);
		if (row.kind === "nested" && row.row.ownerAttention && row.row.runId) owners.add(row.row.runId);
	}
	return count + [...owners].filter((id) => !disclosedOwners.has(id)).length;
}

/** Display group: 0 running/active, 1 needs attention, 2 finished, failed or stale. */
function fleetEntryGroup(entry: FleetStatusEntry): number {
	if (entry.attention || entry.ownerAttention || (entry.projectPane && projectPaneNeedsAttention(entry.projectPane))) return 1;
	if (entry.surface === "project-pane") return 2;
	const active = isActiveState(entry.state)
		|| nestedFleetRows(entry.nestedChildren).some((row) => isActiveState(row.state))
		|| (entry.workflowRows ?? []).some((row) => isActiveState(row.state));
	return active ? 0 : 2;
}

function normalizeFleetDisplayText(value: string): string {
 return sanitizeDisplayText(value);
}

function compactFleetLabel(label: string | undefined, fallback: string): string {
	const normalized = normalizeFleetDisplayText(label ?? fallback)
		.replace(/^workflow child:\s*[^·]+\s*·\s*/i, "");
	return normalized || fallback;
}

/** The role with its chosen model beside it (`worker · Wonder 1.0`); the role alone when no model was recorded. */
function roleWithModelAlias(role: string, modelThinking: string | undefined): string {
	const alias = resolveModelDisplayName(modelThinking);
	return alias ? `${role} · ${alias}` : role;
}

function compactFleetRow(
	width: number,
	lead: string,
	role: string,
	assignment: string | undefined,
	state: string,
	disclosure: string,
	duration: string,
	activity: string | undefined,
): string {
	const safeActivity = activity ? normalizeFleetDisplayText(activity) : "";
	const suffix = ` · ${state}${duration}${disclosure}`;
	const fixed = `${lead}${role}${suffix}`;
	if (!Number.isFinite(width)) {
		return `${lead}${assignment ? `${assignment}${role ? " · " : ""}` : ""}${role}${suffix}${safeActivity ? ` · ${safeActivity}` : ""}`;
	}
	if (!assignment) return truncateToWidth(`${fixed}${safeActivity ? ` · ${safeActivity}` : ""}`, width);
	const roleSeparator = role ? " · " : "";
	// The reason's alignment padding only matters when activity follows it; a clipped assignment
	// means no activity is shown, so the padding must not cost assignment columns.
	const bareSuffix = suffix.replace(/ +$/, "");
	const assignmentWidth = Math.max(0, width - visibleWidth(`${lead}${role}${bareSuffix}`) - visibleWidth(roleSeparator));
	if (assignmentWidth <= 0) return truncateToWidth(fixed, width);
	const shownAssignment = truncateToWidth(assignment, assignmentWidth);
	const hasFullAssignment = visibleWidth(shownAssignment) >= visibleWidth(assignment);
	const withAssignment = `${lead}${shownAssignment}${roleSeparator}${role}${hasFullAssignment ? suffix : bareSuffix}`;
	const activityWidth = width - visibleWidth(withAssignment) - 3;
	if (!safeActivity || !hasFullAssignment || activityWidth <= 0) return truncateToWidth(withAssignment, width);
	return truncateToWidth(`${withAssignment} · ${truncateToWidth(safeActivity, activityWidth)}`, width);
}

function fleetSeveritySlot(attention: boolean, theme: Theme): string {
	return attention ? theme.fg("warning", "⚠ ") : "  ";
}

/** Pads to one width whether or not a reason shows, so neighboring text does not jump. */
const FLEET_ATTENTION_TEXT_WIDTH = Math.max(...FLEET_ATTENTION_REASON_ORDER.map((reason) => visibleWidth(` ⚠ ${FLEET_SHORT_REASON[reason] ?? reason}`)));
const FLEET_EXPANDED_ATTENTION_TEXT_WIDTH = Math.max(...FLEET_ATTENTION_REASON_ORDER.map((reason) => visibleWidth(` · ⚠ ${reason}`)));
function fleetAttentionText(reason: FleetAttentionReason | undefined, expanded = false): string {
	// Compact rows use the cell words the roster uses; expanded rows spell the reason out.
	const text = reason ? expanded ? ` · ⚠ ${reason}` : ` ⚠ ${FLEET_SHORT_REASON[reason] ?? reason}` : "";
	return text + " ".repeat(Math.max(0, (expanded ? FLEET_EXPANDED_ATTENTION_TEXT_WIDTH : FLEET_ATTENTION_TEXT_WIDTH) - visibleWidth(text)));
}

function compactFleetState(state: string): string {
	return state === "pending" ? "queued" : state;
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

function linkedWorkflowParentKey(parentWorkflowRunId: string | undefined, activeWorkflowKeys: ReadonlySet<string>): string | undefined {
	if (!parentWorkflowRunId) return undefined;
	const parentKey = `async:${parentWorkflowRunId}`;
	return activeWorkflowKeys.has(parentKey) ? parentKey : undefined;
}

function workflowStepsWithoutMaterializedChildren(steps: AsyncJobStep[] | undefined, materializedChildIds: ReadonlySet<string> | undefined): AsyncJobStep[] | undefined {
	if (!steps?.length || !materializedChildIds?.size) return steps;
	return steps.filter((step) => !workflowIdentityCandidates(step).some((identity) => materializedChildIds.has(identity)));
}

function activeLeafAgentCount(entries: FleetStatusEntry[]): number {
	return entries.filter((entry) => !entry.workflowWrapper && !entry.aggregate && !entry.surface && isActiveState(entry.state)).length;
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
	const now = displayNow();
	const entries: FleetStatusEntry[] = [];
	const activeWorkflowKeys = new Set([...state.asyncJobs.values()]
		.filter((job) => job.mode === "workflow")
		.map((job) => `async:${job.asyncId}`));
	const currentJobIds = new Set<string>();
	for (const job of state.asyncJobs.values()) {
		try {
			if (!["complete", "failed", "stopped", "rejected", "partial"].includes(job.status) || job.activityState === "needs_attention" || jobHasCurrentDescendants(job)) currentJobIds.add(job.asyncId);
		} catch {
			currentJobIds.add(job.asyncId); // Unreadable records must reach the existing incomplete/raw-status disclosure.
		}
	}
	const jobsById = new Map([...state.asyncJobs.values()].map((job) => [job.asyncId, job]));
	for (const control of state.foregroundControls.values()) {
		if (control.parentWorkflowRunId && jobsById.get(control.parentWorkflowRunId)?.mode === "workflow") currentJobIds.add(control.parentWorkflowRunId);
	}
	// Set iteration visits added ancestors once, including cycles, without rewalking each descendant's chain.
	for (const id of currentJobIds) {
		const parentId = jobsById.get(id)?.parentWorkflowRunId;
		if (parentId && jobsById.get(parentId)?.mode === "workflow") currentJobIds.add(parentId);
	}
	const materializedChildrenByWorkflow = new Map<string, Set<string>>();
	for (const job of state.asyncJobs.values()) {
		if (!currentJobIds.has(job.asyncId) || !job.parentWorkflowRunId) continue;
		const parentKey = linkedWorkflowParentKey(job.parentWorkflowRunId, activeWorkflowKeys);
		if (!parentKey) continue;
		const childIds = materializedChildrenByWorkflow.get(parentKey) ?? new Set<string>();
		for (const identity of asyncJobIdentityCandidates(job)) childIds.add(identity);
		materializedChildrenByWorkflow.set(parentKey, childIds);
	}
	for (const control of state.foregroundControls.values()) {
		if (!control.parentWorkflowRunId) continue;
		const parentKey = linkedWorkflowParentKey(control.parentWorkflowRunId, activeWorkflowKeys);
		if (!parentKey) continue;
		const childIds = materializedChildrenByWorkflow.get(parentKey) ?? new Set<string>();
		for (const identity of [control.workflowKey, control.runId]) if (identity) childIds.add(identity);
		materializedChildrenByWorkflow.set(parentKey, childIds);
	}
	const parentWorkflowStep = (parentRunId: string | undefined, identities: readonly string[]): AsyncJobStep | undefined => {
		if (!parentRunId) return undefined;
		const parent = state.asyncJobs.get(parentRunId);
		return parent?.mode === "workflow" ? matchingWorkflowStep(parent.steps, identities) : undefined;
	};
	const parentWorkflowLabel = (parentRunId: string | undefined, identities: readonly string[]): string | undefined => parentWorkflowStep(parentRunId, identities)?.label;
	for (const control of state.foregroundControls.values()) {
		const linkedParentKey = linkedWorkflowParentKey(control.parentWorkflowRunId, activeWorkflowKeys);
		const linkedStep = parentWorkflowStep(control.parentWorkflowRunId, [control.workflowKey ?? "", control.runId]);
		const inheritedLabel = linkedStep?.label;
		const linkedAttention = linkedStep?.activityState === "needs_attention";
		const linkedCause = withAttentionCause(linkedStep).attentionCause;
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
				const assignment = inheritedLabel ?? child.description ?? meaningfulSessionName(child.sessionName, child.agent);
				const activity = compactActivity(child);
				const live = compactLiveness(child);
				const attention = child.currentActivityState === "needs_attention"
					|| (control.activeChildren.size === 1 && control.currentActivityState === "needs_attention")
					|| linkedAttention;
				const attentionCause = foregroundAttentionCause(child)
					?? (control.activeChildren.size === 1 ? foregroundAttentionCause(control) : undefined)
					?? linkedCause;
				entries.push({
					key: `foreground-active:${control.runId}:${child.index}`,
					ownerRunId: control.runId,
					ownerAttention: control.activeChildren.size > 1 && control.currentActivityState === "needs_attention",
					...(linkedParentKey ? { parentKey: linkedParentKey } : {}),
					agent: child.agent,
					...(assignment ? { assignment } : {}),
					...(activity ? { activity } : {}),
					...(live ? { live } : {}),
					...(modelThinking ? { modelThinking } : {}),
					description: foregroundDescription(control, child.description),
					startedAt: child.startedAt,
					tokens: child.tokens ?? 0,
					counters: fleetKnownCounters(child),
					...(child.window !== undefined ? { window: child.window } : {}),
					state: "running",
					...(attention ? { attention: true } : {}),
					...(attention && attentionCause ? { attentionCause } : {}),
					...(childNestedChildren?.length ? { nestedChildren: childNestedChildren } : {}),
				});
			}
			continue;
		}
		const modelThinking = formatModelThinking(control.model, control.thinking) || undefined;
		const activity = compactActivity(control);
		const live = compactLiveness(control);
		const agent = control.currentAgent ?? control.mode;
		const assignment = inheritedLabel ?? control.description ?? meaningfulSessionName(control.sessionName, agent);
		entries.push({
			key: `foreground-active:${control.runId}:${control.currentIndex ?? 0}`,
			ownerRunId: control.runId,
			...(linkedParentKey ? { parentKey: linkedParentKey } : {}),
			agent,
			...(assignment ? { assignment } : {}),
			...(activity ? { activity } : {}),
			...(live ? { live } : {}),
			...(modelThinking ? { modelThinking } : {}),
			description: foregroundDescription(control, control.description),
			startedAt: control.startedAt,
			tokens: control.tokens ?? 0,
			counters: fleetKnownCounters(control),
			...(control.window !== undefined ? { window: control.window } : {}),
			state: "running",
			...((control.currentActivityState === "needs_attention" || linkedAttention) ? { attention: true } : {}),
			...((control.currentActivityState === "needs_attention" || linkedAttention) && (foregroundAttentionCause(control) ?? linkedCause) ? { attentionCause: foregroundAttentionCause(control) ?? linkedCause } : {}),
			...(control.nestedChildren?.length ? { nestedChildren: control.nestedChildren } : {}),
		});
	}

	for (const job of state.asyncJobs.values()) {
		try {
			if (!currentJobIds.has(job.asyncId)) continue;
			const startedAt = job.startedAt ?? Number.NaN;
			const linkedParentKey = linkedWorkflowParentKey(job.parentWorkflowRunId, activeWorkflowKeys);
			if (job.mode === "workflow") {
				const workflowSteps = workflowStepsWithoutMaterializedChildren(job.steps, materializedChildrenByWorkflow.get(`async:${job.asyncId}`));
				const workflowRows = projectAsyncWorkflowRows(workflowSteps, job.workflowGraph ?? job.hostSteps, job.preflight);
				if (fullInventory) {
					const hostRecords = job.workflowGraph ? job.workflowGraph.nodes.filter((node) => node.kind === "host-step").length : job.hostSteps?.length ?? 0;
					const omitted = Math.max(0, hostRecords - workflowRows.filter((row) => row.kind).length);
					if (omitted) workflowRows.push({ identity: "unrepresented", name: `${omitted} known records unrepresented · inspect status.json/raw logs`, state: "partial", needsAttention: true });
				}
				const workflowChecklist = projectWorkflowChecklist({
					graph: job.workflowGraph,
					steps: job.steps,
					hostSteps: job.hostSteps,
					preflight: job.preflight,
					trace: job.workflow?.trace,
					now,
				});
				const workflowLive = compactLiveness(job, isActiveState(job.status));
				entries.push({
					key: `async:${job.asyncId}`,
					runId: job.asyncId,
					...(linkedParentKey ? { parentKey: linkedParentKey } : {}),
					workflowWrapper: true,
					agent: "workflow",
					displayLabel: job.description,
					...(job.description ? { assignment: job.description } : {}),
					...(compactActivity(job, isActiveState(job.status)) ? { activity: compactActivity(job, isActiveState(job.status)) } : {}),
					...(workflowLive ? { live: workflowLive } : {}),
					description: job.description,
					startedAt,
					tokens: job.totalTokens?.total ?? 0,
					counters: fleetKnownCounters({ ...job, tokens: job.totalTokens?.total, window: job.totalTokens?.window }),
					...(job.totalTokens?.window !== undefined ? { window: job.totalTokens.window } : {}),
					state: job.status,
					...(job.activityState === "needs_attention" ? { attention: true } : {}),
					...(workflowRows.length ? { workflowRows } : {}),
					...(workflowChecklist.total ? { workflowChecklist } : {}),
					...(job.nestedChildren?.length ? { nestedChildren: job.nestedChildren } : {}),
				});
				continue;
			}
			const steps: AsyncJobStep[] | undefined = job.steps?.length
				? job.steps
				: job.agents?.map((agent, index) => {
					const pending = job.status === "queued"
						|| (job.mode === "chain" && !job.activeParallelGroup && index !== (job.currentStep ?? 0));
					return { agent, index, status: pending ? "pending" : "running" };
				});
			const parentLabel = parentWorkflowLabel(job.parentWorkflowRunId, asyncJobIdentityCandidates(job));
			if (!steps?.length) {
				const live = compactLiveness(job, isActiveState(job.status));
				entries.push({
					key: `async:${job.asyncId}`,
					runId: job.asyncId,
					...(linkedParentKey ? { parentKey: linkedParentKey } : {}),
					agent: job.mode ?? "subagent",
					...(parentLabel ?? job.description ? { assignment: parentLabel ?? job.description } : {}),
					...(compactActivity(job, isActiveState(job.status)) ? { activity: compactActivity(job, isActiveState(job.status)) } : {}),
					...(live ? { live } : {}),
					description: job.description,
					startedAt,
					tokens: job.totalTokens?.total ?? 0,
					counters: fleetKnownCounters({ ...job, tokens: job.totalTokens?.total, window: job.totalTokens?.window }),
					...(job.totalTokens?.window !== undefined ? { window: job.totalTokens.window } : {}),
					state: job.status,
					...(job.activityState === "needs_attention" ? { attention: true } : {}),
					...(job.nestedChildren?.length ? { nestedChildren: job.nestedChildren } : {}),
				});
				continue;
			}
			const assignedNested = new Set<NestedRunSummary>();
			for (const [offset, step] of steps.entries()) {
				const index = step.index ?? offset;
				const nestedChildren = stepNestedChildren(job, step, index, steps.length);
				for (const child of nestedChildren) assignedNested.add(child);
				if (!nestedWorkIsCurrent(nestedChildren) && !isActiveState(step.status) && (!fullInventory || (["complete", "completed", "stopped"].includes(step.status) && step.activityState !== "needs_attention" && !(steps.length === 1 && job.activityState === "needs_attention")))) continue;
				if (!fullInventory && step.status === "pending" && job.mode === "chain" && !job.activeParallelGroup && index !== (job.currentStep ?? 0)) continue;
				const modelThinking = formatModelThinking(step.requestedModel ?? step.model, step.thinking) || undefined;
				const assignment = step.label ?? parentLabel ?? step.description ?? job.description;
				const live = compactLiveness(step, isActiveState(step.status));
				entries.push({
					key: `async:${job.asyncId}:${index}`,
					runId: job.asyncId,
					ownerState: job.status !== step.status ? job.status : undefined,
					ownerAttention: steps.length > 1 && job.activityState === "needs_attention",
					...(linkedParentKey ? { parentKey: linkedParentKey } : {}),
					agent: step.agent,
					...(step.label ? { displayLabel: `${step.label} (${step.agent})` } : parentLabel ? { displayLabel: `${parentLabel} (${step.agent})` } : {}),
					...(assignment ? { assignment } : {}),
					...(compactActivity(step, isActiveState(step.status)) ? { activity: compactActivity(step, isActiveState(step.status)) } : {}),
					...(live ? { live } : {}),
					...(modelThinking ? { modelThinking } : {}),
					description: step.description ?? job.description,
					startedAt: step.startedAt ?? startedAt,
					tokens: step.tokens?.total ?? (steps.length === 1 ? job.totalTokens?.total ?? 0 : 0),
					counters: fleetKnownCounters({ ...step, tokens: step.tokens?.total ?? (steps.length === 1 ? job.totalTokens?.total : undefined), window: step.tokens?.window ?? (steps.length === 1 ? job.totalTokens?.window : undefined) }),
					...((step.tokens?.window ?? (steps.length === 1 ? job.totalTokens?.window : undefined)) !== undefined
						? { window: step.tokens?.window ?? job.totalTokens?.window }
						: {}),
					state: step.status,
					attention: step.activityState === "needs_attention" || (steps.length === 1 && job.activityState === "needs_attention"),
					nestedChildren: nestedChildren.length ? nestedChildren : undefined,
				});
			}
			const unassigned = (job.nestedChildren ?? []).filter((child) => !assignedNested.has(child));
			if (unassigned.length || (steps.length > 1 && job.activityState === "needs_attention")) entries.push({ key: `async:${job.asyncId}`, runId: job.asyncId, aggregate: steps.length > 1, agent: `${job.mode ?? "subagent"} run`, state: job.status,
				assignment: job.description, activity: nestedActivity(job), live: nestedLiveness(job), startedAt, tokens: 0, attention: job.activityState === "needs_attention", nestedChildren: unassigned });
		} catch {
			entries.push({ key: `async:${job.asyncId}`,
					runId: job.asyncId, agent: "status unavailable", assignment: job.asyncId, description: "incomplete status · inspect status.json/raw logs", state: "unknown", startedAt: Number.NaN, tokens: 0, attention: true });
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
		const ownStep = stepIndex !== undefined ? job.steps?.find((candidate, offset) => (candidate.index ?? offset) === Number(stepIndex)) : undefined;
		const cause = withAttentionCause(ownStep).attentionCause ?? withAttentionCause(job).attentionCause;
		if (entry.attention && cause) entry.attentionCause = cause;
		const ownerCause = withAttentionCause(job).attentionCause;
		if (entry.ownerAttention && ownerCause) entry.ownerAttentionCause = ownerCause;
	}
	for (const entry of entries) {
		const job = entry.runId ? state.asyncJobs.get(entry.runId) : undefined;
		const stepIndex = job ? /:(\d+)$/.exec(entry.key)?.[1] : undefined;
		const step = stepIndex !== undefined ? job!.steps?.find((candidate, offset) => (candidate.index ?? offset) === Number(stepIndex)) : undefined;
		const liveness = job ? fleetJobLiveness(job, now, fleetProgressAt(job, step)) : "live";
		if (!job || liveness === "live" || !isActiveState(entry.state)) continue;
		// A retained or silent running/queued status is not proof of live work: nothing may tick.
		entry.unverified = true;
		// One staleness verdict, shared with the liveness cell's tone: no real progress for the bound.
		if (liveness === "stale") entry.stale = true;
		entry.attention = true;
		const proofAt = fleetJobProofAt(job);
		const source = step ?? job;
		const activity = compactActivity({ ...source, endedAt: proofAt }, false);
		if (activity) entry.activity = activity; else delete entry.activity;
		// A stale row keeps its one live age (it is still the one that grows); an unproven row keeps its
		// recorded facts and gets no live clock — not even a frozen age.
		const live = entry.stale ? { ...entry.live, stale: true } : compactLiveness(source, false);
		if (live) entry.live = live; else delete entry.live;
		const recorded = proofAt !== undefined && Number.isFinite(entry.startedAt) ? proofAt - entry.startedAt : undefined;
		if (recorded !== undefined && recorded >= 0) entry.recordedElapsedMs = recorded;
	}
	return entries.sort((left, right) => left.startedAt - right.startedAt || left.key.localeCompare(right.key));
}

export class SubagentFleetStatus {
	private ctx: ExtensionContext | undefined;
	private ui: ExtensionContext["ui"] | undefined;
	private tui: FleetStatusTui | undefined;
	private inputUnsubscribe: (() => void) | undefined;
	private semanticActionUnsubscribe: (() => void) | undefined;
	private stopPulse: (() => void) | undefined;
	private widgetRegistered = false;
	private fallbackRegistered = false;
	private fallbackTui: FleetStatusTui | undefined;
	private lastFallbackKey = "";
	private active = false;
	private selectedKey = "main";
	private inspectorOpen = false;
	private lastRenderKey = "";
	private renderRevision = 1;
	private lastPaint: { width: number; theme: Theme } | undefined;
	private prepaint: { key: string; width: number; theme: Theme; lines: string[] } | undefined;
	private unregisterProjection: (() => void) | undefined;
	private entries: FleetStatusEntry[] = [];
	private renderedKeys: string[] = [];
	private compactSignals = "";
	private workflowSnapshots = new Map<string, { snapshot: string; childRows: Set<string> }>();
	private readonly onWorkflowCoverageChange: FleetStatusOptions["onWorkflowCoverageChange"];
	private readonly state: SubagentState;
	private readonly openInspector: (itemKey: string) => Promise<void> | void;
	private readonly refreshMs: number;
	private readonly maxRows: number;
	private readonly placement: FleetViewPlacement;
	private readonly detailMode: "roster" | "compact" | "detailed";
	private readonly widgetEnabled: boolean;

	constructor(
		state: SubagentState,
		openInspector: (itemKey: string) => Promise<void> | void,
		options: FleetStatusOptions = {},
	) {
		this.state = state;
		this.openInspector = openInspector;
		this.refreshMs = options.refreshMs ?? REFRESH_MS;
		this.maxRows = options.maxRows === null ? Infinity : options.maxRows ?? DEFAULT_MAX_ROWS;
		this.placement = options.placement ?? "belowEditor";
		this.detailMode = options.detailMode ?? "roster";
		this.widgetEnabled = options.widgetEnabled !== false;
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
				available: () => Boolean(this.getActiveUiContext()) && this.entries.length > 0 && !this.state.widgetsSuspended && !this.inspectorOpen && !this.state.fleetInspectorOpen && this.editorHasFocus() && ui.getEditorText() === "",
				active: () => this.active,
				activate: () => { this.active = true; this.selectedKey = "main"; this.refresh(); },
				deactivate: () => this.deactivate(),
				handleKey: (data) => {
					if (this.selectedKey === "main" && (matchesKey(data, "up") || matchesKey(data, "k"))) return "previous";
					const roster = this.rosterKeys();
					if (
						roster.length > 0 &&
						this.selectedKey === roster[roster.length - 1] &&
						(matchesKey(data, "down") || matchesKey(data, "j")) &&
						hasNextLowerPanel(ui, 20)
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

	/** Every row of one frame reads the same snapped time, so clocks never advance in a cascade. */
	private withFrame<T>(render: () => T): T {
		if (activeFrameNow !== undefined) return render();
		activeFrameNow = fleetFrameNow();
		try {
			return render();
		} finally {
			activeFrameNow = undefined;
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
		this.fallbackRegistered = false;
		this.fallbackTui = undefined;
		this.lastFallbackKey = "";
	}

	refresh(): void {
		this.withFrame(() => this.refreshFrame());
	}

	private refreshFrame(): void {
		this.prepaint = undefined;
		const ctx = this.getActiveUiContext();
		if (!ctx) return;
		if (this.state.widgetsSuspended) {
			this.updateClockTimer(false);
			this.clearWidget();
			this.clearFallbackWidget();
			this.lastFallbackKey = "";
			return;
		}
		this.updateEntries();
		this.updateClockTimer(!this.inspectorOpen && !this.state.fleetInspectorOpen && this.entries.some((entry) => isActiveState(entry.state) || nestedWorkIsCurrent(entry.nestedChildren)));
		this.compactSignals = compactJobSignals([...this.state.asyncJobs.values()], [...this.state.foregroundControls.values()].flatMap((control) => control.nestedChildren ?? []), this.entries.filter((entry) => entry.projectPane && projectPaneNeedsAttention(entry.projectPane)).map((entry) => entry.key));
		this.workflowSnapshots.clear();
		if (this.detailMode !== "roster" && this.showsDetails() && !this.inspectorOpen && !this.state.fleetInspectorOpen && this.onWorkflowCoverageChange) {
			const childrenByParent = new Map<string, AsyncJobState[]>();
			for (const child of this.state.asyncJobs.values()) {
				if (!child.parentWorkflowRunId) continue;
				const children = childrenByParent.get(child.parentWorkflowRunId) ?? [];
				children.push(child);
				childrenByParent.set(child.parentWorkflowRunId, children);
			}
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
				const compactRows = visibleWorkflowRows(this.entries.find((entry) => entry.key === key)?.workflowRows, 4);
				if (compactRows.some((row) => row.overflow !== undefined)) continue;
				if (children.length && job.status !== "running") continue;
				// Even without workflow rows, these children plus their owner cannot fit.
				if (attached.length >= this.maxRows) continue;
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
		this.clampSelection();
		if (this.inspectorOpen || this.state.fleetInspectorOpen) {
			this.lastRenderKey = "";
			this.clearWidget();
			this.clearFallbackWidget();
			this.lastFallbackKey = "";
			return;
		}
		if (!this.hasInlineSurface()) {
			this.active = false;
			this.selectedKey = "main";
			this.lastRenderKey = "";
			this.clearWidget();
			this.clearFallbackWidget();
			this.lastFallbackKey = "";
			return;
		}

		const renderKey = this.getRenderKey();
		if (!this.showsDetails()) this.clearWorkflowCoverage();
		// Prepaint the current lower snapshot before the next composed frame.
		// Coverage remains separate from inventory/windowing and never controls a second automatic surface.
		else if (renderKey !== this.lastRenderKey && this.lastPaint) {
			const { width, theme } = this.lastPaint;
			this.prepaint = { key: renderKey, width, theme, lines: this.render(width, theme) };
		}
		if (!this.widgetEnabled) {
			// fleetView:false removes the below-editor Fleet roster widget; the fallback
			// panel below still carries running/recent rows.
			this.clearWidget();
			if (renderKey !== this.lastRenderKey) {
				this.lastRenderKey = renderKey;
				this.renderRevision += 1;
			}
			this.updateFallbackWidget(renderKey);
			return;
		}
		if (this.hasSemanticSurface(ctx.ui)) {
			if (!this.semanticActionUnsubscribe && typeof ctx.ui.onSemanticAction === "function") {
				this.semanticActionUnsubscribe = ctx.ui.onSemanticAction((event) => {
					if (event.surfaceKey !== FLEET_STATUS_WIDGET_KEY) return;
					if (event.actionId === "refresh") {
						this.refresh();
						return;
					}
					if ((event.actionId === "inspect" || event.actionId === "select") && event.targetId) {
						const activeCtx = this.getActiveUiContext();
						if (!activeCtx) return;
						this.selectedKey = event.targetId;
						this.openSelection(activeCtx);
					}
				});
			}
			if (!this.widgetRegistered || renderKey !== this.lastRenderKey) {
				this.lastRenderKey = renderKey;
				this.renderRevision += 1;
				this.widgetRegistered = true;
				ctx.ui.setSemanticSurface(FLEET_STATUS_WIDGET_KEY, this.semanticSlot(), this.buildSemanticTreeNode());
			}
			this.updateFallbackWidget(renderKey);
			return;
		}
		if (!this.widgetRegistered) {
			ctx.ui.setWidget(FLEET_STATUS_WIDGET_KEY, (tui, theme) => {
				this.tui = tui;
				const unregister = registerInlineFleetProjection(ctx.ui, (width, rows, projectionTheme) => this.project(width, rows, projectionTheme));
				this.unregisterProjection = unregister;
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
					handleMouse: (event: { type: string; button: string; y: number; shift: boolean; alt: boolean; ctrl: boolean }) => {
						if (this.inspectorOpen || event.type !== "click" || event.button !== "left" || event.shift || event.alt || event.ctrl) return undefined;
						const key = this.renderedKeys[event.y];
						if (!key || key === "main") return undefined;
						this.active = true;
						this.selectedKey = key === "overflow" ? (this.selectedKey === "main" ? this.rosterKeys()[1] ?? "main" : this.selectedKey) : key;
						this.openSelection(ctx);
						return { handled: true };
					},
					dispose: () => {
						unregister();
						if (this.unregisterProjection !== unregister) return;
						this.prepaint = undefined;
						this.lastPaint = undefined;
						this.unregisterProjection = undefined;
						this.clearWorkflowCoverage();
						this.widgetRegistered = false;
						this.tui = undefined;
					},
				};
			}, { placement: this.placement, ...{ priority: 20 } });
			this.widgetRegistered = true;
			if (renderKey !== this.lastRenderKey) {
				this.lastRenderKey = renderKey;
				this.renderRevision += 1;
			}
			this.updateFallbackWidget(renderKey);
			return;
		}
		if (renderKey === this.lastRenderKey) {
			// Use the same current graph as inventory/navigation, including children of terminal owners.
			if (this.rosterTree().some((row) => (row.kind === "owner" || row.kind === "child" ? row.entry.state
				: row.kind === "workflow-phase" ? row.phase.state : row.row.state) === "running")) this.tui?.requestRender();
			this.updateFallbackWidget(renderKey);
			return;
		}
		this.lastRenderKey = renderKey;
		this.renderRevision += 1;
		this.tui?.requestRender();
		this.updateFallbackWidget(renderKey);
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
			this.openSelection(ctx);
			return { consume: true };
		}

		this.deactivate();
		return undefined;
	}

	private openSelection(ctx: ExtensionContext): void {
		this.inspectorOpen = true;
		this.refresh();
		const selectedRow = this.rosterTree().find((row) => this.treeKey(row) === this.selectedKey);
		const selectedKey = selectedRow && selectedRow.kind !== "owner" && selectedRow.kind !== "child" ? selectedRow.ownerKey : this.selectedKey;
		void Promise.resolve()
			.then(() => this.openInspector(selectedKey))
			.catch((error) => ctx.ui.notify(error instanceof Error ? error.message : String(error), "error"))
			.finally(() => {
				this.inspectorOpen = false;
				this.refresh();
			});
	}

	render(width: number, theme: Theme): string[] {
		return this.project(width, this.tui?.terminal?.rows ?? (process.stdout.rows || 30), theme).lines;
	}

	/** Fallback rows minus the workflow wrapper prefix its children already stand in for. */
	private fallbackTree(): FleetTreeRow[] {
		return this.rosterTree()
			.filter((row) => !((row.kind === "owner" || row.kind === "child") && row.entry.workflowWrapper));
	}

	/**
	 * The below-prompt fallback: content-only lines, repainted at paint width. Shown only
	 * while the roster widget is not presenting rows, so the same rows never render on two
	 * surfaces or in two formats at once.
	 */
	private updateFallbackWidget(renderKey: string): void {
		const ui = this.ui;
		const rows = ui && !this.widgetRegistered ? this.fallbackTree() : [];
		if (rows.length === 0) {
			this.clearFallbackWidget();
			this.lastFallbackKey = renderKey;
			return;
		}
		const previousKey = this.lastFallbackKey;
		this.lastFallbackKey = renderKey;
		if (!this.fallbackRegistered) {
			ui!.setWidget(FLEET_FALLBACK_WIDGET_KEY, (tui, theme) => {
				this.fallbackTui = tui;
				return {
					render: (width: number) => this.fallbackLines(width, theme),
					renderVersion: () => this.renderRevision,
					invalidate: () => {
						this.lastRenderKey = "";
						this.lastFallbackKey = "";
						this.renderRevision += 1;
					},
					dispose: () => {
						if (this.fallbackTui !== tui) return;
						this.fallbackTui = undefined;
						this.fallbackRegistered = false;
					},
				};
			}, { placement: "belowEditor" });
			this.fallbackRegistered = true;
			return;
		}
		if (renderKey !== previousKey) this.fallbackTui?.requestRender();
	}

	private fallbackLines(width: number, theme: Theme): string[] {
		return this.withFrame(() => {
			return this.fallbackTree().map((row) => this.renderFallbackLine(row, width, theme));
		});
	}

	private clearFallbackWidget(): void {
		if (!this.fallbackRegistered) return;
		try {
			this.ui?.setWidget(FLEET_FALLBACK_WIDGET_KEY, undefined);
		} catch (error) {
			if (!isStaleExtensionContextError(error)) throw error;
			this.clearUiRegistration();
			return;
		}
		this.fallbackRegistered = false;
		this.fallbackTui = undefined;
	}

	/** One content-only line for the fallback panel: no severity slot, bullet, marker or indent. */
	private renderFallbackLine(row: FleetTreeRow, width: number, theme: Theme): string {
		if (row.kind === "owner" || row.kind === "child") return this.renderEntry(0, -1, row.entry, width, theme, undefined, false, true, true);
		return row.kind === "workflow" ? this.renderWorkflowRow(row.row, row.last, width, theme, true, true)
			: row.kind === "workflow-phase" ? this.renderWorkflowPhaseRow(row.phase, row.last, width, theme, true)
				: this.renderNestedRow(row.row, row.last, width, theme, true, true);
	}

	private project(width: number, rows: number, theme: Theme): InlineFleetProjection {
		return this.withFrame(() => this.projectFrame(width, rows, theme));
	}

	private projectFrame(width: number, rows: number, theme: Theme): InlineFleetProjection {
		const coverage = new Map<string, string>();
		this.renderedKeys = [];
		this.updateEntries();
		if (!this.hasInlineSurface() || this.state.widgetsSuspended || this.inspectorOpen || this.state.fleetInspectorOpen) {
			return { lines: [], coverage };
		}
		const tree = this.rosterTree();
		const inventoryAttention = fleetTreeAttentionCount(tree);
		const attentionNotice = inventoryAttention ? fleetTreeAttentionSummary(tree) : "";
		const shortSignals = fleetSignalsWithReasons(this.compactSignals, inventoryAttention ? fleetTreeAttentionSummary(tree, true) : "");
		if (this.detailMode === "roster" && !(this.ui?.getToolsExpanded?.() ?? false)) return this.projectRoster(width, rows, theme);
		if (!this.showsDetails()) {
			const workEntries = this.entries.filter((entry) => !entry.surface);
			const projectEntries = this.entries.filter((entry) => entry.surface === "project-pane");
			// Workflow totals can overlap child usage and omit live lanes. Do not
			// present either wrapper totals or an active-only sum as workflow spend.
			const hasWorkflow = workEntries.some((entry) => entry.workflowWrapper);
			const nativeEntries = workEntries.filter((entry) => !entry.external && !entry.workflowWrapper && !entry.parentKey);
			const capacity = this.state.activeAsyncCapacity;
			const hasNativeRows = nativeEntries.length > 0 || hasWorkflow;
			const showNativeSummary = hasNativeRows || Boolean(capacity?.used);
			const staleSlots = capacity?.stale?.length ?? 0;
			const unprovableSlots = capacity?.unprovable?.length ?? 0;
			const asyncRuns = capacity && showNativeSummary && (capacity.used > 0 || capacity.limit > 0) ? `Async runs ${capacity.used}/${capacity.limit || "∞"}${capacity.queued ? ` · ${capacity.queued} queued` : ""}${staleSlots ? ` · ${staleSlots} stale` : ""}${unprovableSlots ? ` · ${unprovableSlots} unprovable` : ""}` : "";
			const activeEntries = activeLeafAgentCount(workEntries);
			const noun = workEntries.some((entry) => entry.external) ? "job" : "agent";
			const agents = activeEntries > 0 ? `${activeEntries} active ${noun}${activeEntries === 1 ? "" : "s"}` : "";
			const paneAttention = projectEntries.filter((entry) => entry.projectPane && projectPaneNeedsAttention(entry.projectPane)).length;
			const panes = projectEntries.length > 0 ? `${projectEntries.length} pane${projectEntries.length === 1 ? "" : "s"}${paneAttention ? ` (${paneAttention} ⚠)` : ""}` : "";
			const label = [shortSignals, agents, asyncRuns, panes].filter(Boolean).join(" · ");
			return { lines: [width <= 2 ? fleetRosterCell(inventoryAttention ? "!" : "", width) : truncateToWidth(`${fleetSeveritySlot(inventoryAttention > 0, theme)}${theme.fg("muted", label)}`, width)], coverage };
		}
		const fullDetails = this.ui?.getToolsExpanded?.() ?? false;
		const roster = this.rosterKeys();
		const selectedIndex = this.active ? Math.max(0, roster.indexOf(this.selectedKey)) : -1;
		const rosterIndexByKey = new Map<string, number>();
		for (const [index, key] of roster.entries()) rosterIndexByKey.set(key, index);
		// Existing terminal/editor APIs permit only a conservative estimate, not a Core allocation.
		// Other widgets and custom-editor viewport behavior remain unknown.
		const physicalRows = fleetPhysicalRows(rows, width, this.ui?.getEditorText?.() ?? "");
		const budget = Math.min(this.maxRows + 1, physicalRows);
		if (physicalRows === 0) return { lines: [], coverage };
		if (physicalRows <= 3) {
			const selected = Math.max(0, tree.findIndex((row) => this.treeKey(row) === this.selectedKey));
			const visible = physicalRows > 1 && this.maxRows > 1 && tree.length > 0;
			const above = visible ? selected : 0, below = tree.length - (visible ? selected + 1 : 0);
			const overview = [shortSignals, "Background work",
				above ? `↑ ${above} more` : "", below ? `↓ ${below} more` : ""].filter(Boolean).join(" · ");
			const lines = [width <= 2 ? fleetRosterCell(inventoryAttention ? "!" : "", width) : truncateToWidth(`${fleetSeveritySlot(inventoryAttention > 0, theme)}${theme.fg("muted", overview)}`, width)];
			this.renderedKeys.push("main");
			if (visible) {
				const row = tree[selected]!;
				lines.push(this.renderTreeRow(row, width, theme, !fullDetails, true));
				this.renderedKeys.push(this.treeKey(row));
			}
			return { lines, coverage };
		}
		const projectEntries = this.entries.filter((entry) => entry.surface === "project-pane");
		const attention = projectEntries.filter((entry) => entry.projectPane && projectPaneNeedsAttention(entry.projectPane)).length;
		const paneReasons = fleetTreeAttentionSummary(projectEntries.map((entry) => ({ kind: "owner" as const, entry })));
		const paneNotice = projectEntries.length ? `${projectEntries.length} project panes${paneReasons ? ` · ${paneReasons}` : ""}` : "";
		const lines: string[] = [];
		if (paneNotice && this.maxRows > 1 && budget > 2) { this.renderedKeys.push("main"); lines.push(truncateToWidth(theme.fg(attention ? "warning" : "dim", paneNotice), width)); }
		this.renderedKeys.push("main");
		lines.push(width <= 2 ? fleetRosterCell(inventoryAttention ? "!" : this.active && this.selectedKey === "main" ? ">" : "", width) : truncateToWidth(`${fleetSeveritySlot(inventoryAttention > 0, theme)}${this.bullet(0, selectedIndex, theme)} Background work${attentionNotice ? ` · ${attentionNotice}` : ""}`, width));

		const selectedTreeIndex = Math.max(0, tree.findIndex((row) => this.treeKey(row) === this.selectedKey));
		const visibleCount = Math.min(Math.max(0, this.maxRows - lines.length), Math.max(0, budget - lines.length - 1), tree.length);
		const start = visibleCount === 0 || selectedTreeIndex < visibleCount ? 0 : selectedTreeIndex - visibleCount + 1;
		const hiddenBelow = tree.length - (start + visibleCount);

		for (let index = start; index < start + visibleCount; index++) {
			const row = tree[index]!;
			this.renderedKeys.push(this.treeKey(row));
			lines.push(this.renderTreeRow(row, width, theme, !fullDetails));
		}
		if (tree.length > visibleCount) {
			this.renderedKeys.push("overflow");
			const overflow = [start > 0 ? `↑ ${start} more` : "", hiddenBelow > 0 ? `↓ ${hiddenBelow} more` : ""].filter(Boolean).join(" · ");
			lines.push(rightAlign("", theme.fg("dim", overflow), width));
		}
		if (this.ui && this.widgetRegistered && this.onWorkflowCoverageChange) {
			for (const [key, { snapshot, childRows }] of this.workflowSnapshots) {
				// The old proof covers flat direct children only; recursively attached work is not full visual coverage.
				if (tree.some((row) => row.kind === "owner" || row.kind === "child" ? Boolean(row.entry.parentKey && childRows.has(row.entry.parentKey)) : childRows.has(row.ownerKey))) continue;
				const ownerIndex = tree.findIndex((row) => row.kind === "owner" && row.entry.key === key);
				const owner = tree[ownerIndex];
				if (owner?.kind !== "owner" || ownerIndex < start) continue;
				const workflowRows = visibleWorkflowRows(owner.entry.workflowRows, 4);
				if (!fullDetails && workflowRows.some((row) => row.overflow !== undefined)) continue;
				const workflowRowCount = workflowRows.filter((row) => fullDetails || !isSuccessfulWorkflowHistory(row)).length;
				const phaseCount = fullDetails ? visibleWorkflowPhases(owner.entry.workflowChecklist, 4).length : 0;
				const count = childRows.size + workflowRowCount + phaseCount;
				if (!count || ownerIndex + count >= start + visibleCount) continue;
				const descendants = tree.slice(ownerIndex + 1, ownerIndex + count + 1);
				if (!descendants.every((row) => (row.kind === "workflow" && row.ownerKey === key && !row.row.overflow
					&& (fullDetails || !isSuccessfulWorkflowHistory(row.row)) && visibleWidth(this.renderWorkflowRow(row.row, row.last, Infinity, theme, !fullDetails)) <= width)
					|| (fullDetails && row.kind === "workflow-phase" && row.ownerKey === key
						&& visibleWidth(this.renderWorkflowPhaseRow(row.phase, row.last, Infinity, theme)) <= width)
					|| (row.kind === "child" && childRows.has(row.entry.key)
						&& visibleWidth(this.renderEntry(rosterIndexByKey.get(row.entry.key) ?? 0, selectedIndex, row.entry, 0, theme, row.last ? "└─" : "├─", true, !fullDetails)) <= width))) continue;
				if (visibleWidth(this.renderEntry(rosterIndexByKey.get(key) ?? 0, selectedIndex, owner.entry, 0, theme, undefined, true, !fullDetails)) > width) continue;
				coverage.set(key.slice("async:".length), snapshot);
			}
		}
		return { lines, coverage };
	}

	private updateEntries(): void {
		const observed = this.ui ? getInlineAsyncInventory(this.ui) : [];
		// Source state wins for already-known identities; the current async mount contributes new ones.
		const ownedObserved = observed.filter((job) => !job.sessionId || !this.state.currentSessionId || job.sessionId === this.state.currentSessionId);
		const asyncJobs = new Map([...ownedObserved.map((job) => [job.asyncId, job] as const), ...this.state.asyncJobs]);
		this.entries = collectFleetStatusEntries({ ...this.state, asyncJobs }, true);
	}

	private rosterTree(): FleetTreeRow[] {
		const recency = this.detailMode === "roster" ? [...this.entries].sort((a, b) => (Number.isFinite(b.startedAt) ? b.startedAt : 0) - (Number.isFinite(a.startedAt) ? a.startedAt : 0) || a.key.localeCompare(b.key)) : this.entries;
		// Stable sort: the recency order above survives inside each group.
		const entries = [...recency].sort((a, b) => fleetEntryGroup(a) - fleetEntryGroup(b));
		const tree = fleetTreeRows(entries);
		if (this.ui?.getToolsExpanded?.() ?? false) return tree;
		return tree.filter((row) => {
			if (row.kind === "workflow-phase") return false;
			if (row.kind === "workflow") return !isSuccessfulWorkflowHistory(row.row);
			if (row.kind === "nested") return row.row.controllerContext ? row.row.currentContext === true : !["complete", "completed"].includes(row.row.state) || row.row.attention;
			return true;
		});
	}

	private treeKey(row: FleetTreeRow): string {
		if (row.kind === "owner" || row.kind === "child") return row.entry.key;
		if (row.kind === "workflow") return `${row.ownerKey}:workflow:${row.row.identity ?? row.row.name}`;
		if (row.kind === "workflow-phase") return `${row.ownerKey}:phase:${row.phase.key}`;
		return `${row.ownerKey}:nested:${row.row.key ?? row.row.name}`;
	}

	private projectRoster(width: number, rows: number, theme: Theme): InlineFleetProjection {
		const coverage = new Map<string, string>(); // Windowing/ellipsis is not proof of full visual coverage.
		const tree = this.rosterTree();
		const physical = fleetPhysicalRows(rows, width, this.ui?.getEditorText?.() ?? "");
		const count = Math.min(this.maxRows, Math.max(0, physical - 1), tree.length + 1);
		const visible = Math.max(0, count - 1);
		const selected = tree.findIndex((row) => this.treeKey(row) === this.selectedKey);
		const start = visible === 0 || selected < visible ? 0 : Math.max(0, selected - visible + 1);
		const hiddenBelow = Math.max(0, tree.length - start - visible);
		const attention = fleetTreeAttentionCount(tree);
		const reasons = attention ? fleetTreeAttentionSummary(tree, width < 70) : "";
		const signals = fleetSignalsWithReasons(this.compactSignals, reasons);
		this.renderedKeys = count > 0 ? ["main", ...tree.slice(start, start + visible).map((row) => this.treeKey(row))] : [];
		const capacity = this.state.activeAsyncCapacity;
		const capacityLabel = capacity && (capacity.used > 0 || capacity.limit > 0)
			? ` · Async runs ${capacity.used}/${capacity.limit || "∞"}${capacity.queued ? ` · ${capacity.queued} queued` : ""}${capacity.stale?.length ? ` · ${capacity.stale.length} stale` : ""}${capacity.unprovable?.length ? ` · ${capacity.unprovable.length} unprovable` : ""}`
			: "";
		const lines = count > 0 ? [width <= 2 ? fleetRosterCell(attention ? "!" : this.active && this.selectedKey === "main" ? ">" : "", width) : fleetRosterCell(`${attention ? "!" : this.active && this.selectedKey === "main" ? ">" : " "} Background work${capacityLabel}${signals ? ` · ${reasons ? "⚠ " : ""}${signals}` : ""}`, width)] : [];
		for (const row of tree.slice(start, start + visible)) {
			const marker = this.active && this.treeKey(row) === this.selectedKey ? ">" : " ";
			if (row.kind === "owner" || row.kind === "child") {
				const e = row.entry;
				const elapsed = e.unverified ? e.recordedElapsedMs : e.state === "running" ? liveElapsedMs(e.startedAt) : undefined;
				lines.push(fleetRosterLine({ marker, assignment: compactTaskText(e.assignment) ?? compactTaskText(e.description) ?? compactTaskText(e.displayLabel), role: e.agent, state: `${e.state}${e.ownerState ? ` (run ${e.ownerState})` : ""}`, elapsed: elapsed !== undefined ? formatFleetElapsed(elapsed) : undefined, live: e.live, model: e.modelThinking, counters: e.workflowWrapper || e.aggregate ? undefined : e.counters, attention: e.attention || Boolean(e.projectPane && projectPaneNeedsAttention(e.projectPane)), reason: fleetTreeNeedsAttention(row) ? fleetTreeRowReason(row) : undefined }, width, (text) => theme.fg(fleetAgentIdentityColor(e.agent), text), (text, color) => theme.fg(color, text)));
			} else if (row.kind === "workflow") {
				const r = row.row;
				// A projected workflow row records no native timing of its own, so it names its tool and
				// omits the age rather than borrowing its owner run's.
				const name = projectedActivityName(r.activity);
				lines.push(fleetRosterLine({ marker, assignment: compactTaskText(r.assignment) ?? compactTaskText(r.name), role: r.agent ?? r.role ?? r.kind, state: `${r.state}${r.freshness?.stale ? " stale" : ""}`, elapsed: detailElapsed(r), live: name ? { name } : undefined, model: r.modelThinking, counters: fleetKnownCounters(r), attention: r.needsAttention, reason: r.needsAttention ? fleetTreeRowReason(row) : undefined }, width, (text) => theme.fg(fleetAgentIdentityColor(r.agent ?? r.role ?? r.kind ?? "workflow"), text), (text, color) => theme.fg(color, text)));
			} else if (row.kind === "nested") {
				const r = row.row;
				lines.push(fleetRosterLine({ marker, assignment: compactTaskText(r.assignment) ?? compactTaskText(r.key), role: r.name, state: `${r.state}${r.ownerState ? ` (run ${r.ownerState})` : ""}`, elapsed: detailElapsed(r), live: r.live, model: r.modelThinking, counters: r.counters, attention: r.attention, reason: r.attention ? fleetTreeRowReason(row) : undefined }, width, (text) => theme.fg(fleetAgentIdentityColor(r.agentIdentity ?? r.name), text), (text, color) => theme.fg(color, text)));
			}
		}
		// A fixed navigation line is reserved even with zero overflow; counters/attention never change height.
		if (physical > 0) { this.renderedKeys.push("overflow"); lines.push(fleetRosterCell(`${start ? `↑ ${start} more · ` : ""}${hiddenBelow ? `↓ ${hiddenBelow} more · ` : ""}↓/← select · Enter inspect · /subagents-fleet (full/raw logs)`, width)); }
		return { lines, coverage };
	}

	private renderTreeRow(row: FleetTreeRow, width: number, theme: Theme, compact: boolean, overview = false): string {
		const selected = this.active && this.treeKey(row) === this.selectedKey;
		const attention = fleetTreeNeedsAttention(row);
		if (width <= 2) return fleetRosterCell(attention ? "!" : selected ? ">" : "", width);
		if (overview) {
			const state = row.kind === "owner" || row.kind === "child" ? row.entry.state : row.kind === "workflow-phase" ? row.phase.state : row.kind === "workflow" ? this.workflowRowStateLabel(row.row, theme) : row.row.state;
			const label = row.kind === "owner" || row.kind === "child" ? row.entry.displayLabel ?? row.entry.agent : row.kind === "workflow-phase" ? row.phase.key : row.row.name;
			return truncateToWidth(`${fleetSeveritySlot(attention, theme)}${selected ? theme.fg("accent", ">") : " "} ${state} · ${theme.fg("muted", normalizeFleetDisplayText(label))}`, width);
		}
		if (row.kind === "owner" || row.kind === "child") return this.renderEntry(selected ? 1 : 0, this.active ? 1 : -1, row.entry, width, theme, row.kind === "child" ? (row.last ? "└─" : "├─") : undefined, false, compact);
		const line = row.kind === "workflow" ? this.renderWorkflowRow(row.row, row.last, width, theme, compact)
			: row.kind === "workflow-phase" ? this.renderWorkflowPhaseRow(row.phase, row.last, width, theme)
				: this.renderNestedRow(row.row, row.last, width, theme, compact);
		return selected ? truncateToWidth(`> ${line}`, width) : line;
	}

	private renderEntry(rosterIndex: number, selectedIndex: number, entry: FleetStatusEntry, width: number, theme: Theme, branch?: string, unclipped = false, compact = false, contentOnly = false): string {
		const attention = Boolean(entry.attention || (entry.projectPane && projectPaneNeedsAttention(entry.projectPane)));
		const prefix = `${fleetSeveritySlot(attention, theme)}${branch ? `  ${branch} ` : ""}`;
		const elapsed = entry.unverified ? entry.recordedElapsedMs : liveElapsedMs(entry.startedAt);
		if (compact) {
			const role = roleWithModelAlias(entry.workflowWrapper ? "workflow" : compactFleetLabel(entry.agent, "subagent"), entry.modelThinking);
			// The row, not a fixed character cap, decides how much assignment fits: a wide terminal
			// shows the whole label, a narrow one clips it after the safety state is reserved.
			const assignmentBudget = unclipped ? Number.POSITIVE_INFINITY : Math.max(COMPACT_TASK_MAX_CHARS, width);
			const assignmentText = compactTaskText(entry.assignment, undefined, assignmentBudget) ?? (entry.workflowWrapper ? compactTaskText(entry.displayLabel, undefined, assignmentBudget) : undefined);
			const assignment = assignmentText ? compactFleetLabel(assignmentText, "") : undefined;
			const visibleAssignment = assignment && assignment !== role ? theme.fg("muted", assignment) : undefined;
			const state = compactFleetState(entry.state);
			const disclosure = fleetAttentionText(attention ? fleetTreeRowReason({ kind: "owner", entry }) : undefined);
			// The time slot is always filled, so the reason and activity after it never shift.
			const duration = ` ${state === "running" && elapsed !== undefined ? formatFleetElapsed(elapsed) : FLEET_ROSTER_NO_TIME}`;
			const paneSummary = entry.projectPane?.summary && (rosterIndex === selectedIndex || projectPaneNeedsAttention(entry.projectPane))
				? compactFleetLabel(entry.projectPane.summary, "")
				: undefined;
			const lead = contentOnly ? "" : `${prefix}${this.bullet(rosterIndex, selectedIndex, theme)} `;
			return compactFleetRow(unclipped ? Infinity : width, lead, theme.fg(fleetAgentIdentityColor(entry.agent), role), visibleAssignment, state, disclosure, duration, entry.activity ?? paneSummary);
		}
		const label = compactTaskText(entry.displayLabel) ?? entry.agent;
		const agent = entry.modelThinking ? `${label} (${entry.modelThinking})` : label;
		const checklist = entry.workflowWrapper && entry.workflowChecklist
			? ` · checklist ${formatWorkflowChecklistSummary(entry.workflowChecklist)}${entry.workflowChecklist.bottleneck ? ` · bottleneck ${formatWorkflowChecklistBottleneck(entry.workflowChecklist.bottleneck)}` : ""}`
			: "";
		const left = `${prefix}${this.bullet(rosterIndex, selectedIndex, theme)} ${theme.fg(fleetAgentIdentityColor(entry.agent), normalizeFleetDisplayText(agent))} · ${entry.state}${fleetAttentionText(attention ? fleetTreeRowReason({ kind: "owner", entry }) : undefined)}${entry.ownerState ? ` · run ${entry.ownerState}` : ""}${entry.activity ? ` · ${normalizeFleetDisplayText(entry.activity)}` : ""}${checklist}`;
		const rightText = entry.projectPane
			? `${entry.projectPane.summary ?? "—"} · ${fleetAgeAgo(displayNow() - entry.projectPane.refreshedAt)}`
			: entry.external ? (entry.state === "running" && elapsed !== undefined ? formatFleetElapsed(elapsed) : FLEET_ROSTER_NO_TIME) : `${entry.state === "running" && elapsed !== undefined ? formatFleetElapsed(elapsed) : FLEET_ROSTER_NO_TIME} · ${entry.workflowWrapper ? "usage on child rows" : formatFleetTokens(entry.tokens, entry.window)}`;
		const right = theme.fg("dim", rightText);
		if (unclipped) return `${left} ${right}`;
		return rightAlign(left, right, width);
	}

	private renderNestedRow(row: FleetNestedRow, last: boolean, width: number, theme: Theme, compact = false, contentOnly = false): string {
		const marker = last ? "└─" : "├─";
		const indent = `${fleetSeveritySlot(row.attention === true, theme)}  ${"    ".repeat(row.depth)}`;
		const branch = contentOnly ? "" : `${indent}${marker} `;
		if (row.overflow !== undefined) return truncateToWidth(`${branch}${theme.fg("dim", `+${row.overflow} nested leaves`)}`, width);
		const safeActivity = normalizeFleetDisplayText(row.activity ?? "");
		if (compact) {
			const duration = ` ${detailElapsed(row) ?? FLEET_ROSTER_NO_TIME}`;
			const disclosure = fleetAttentionText(row.attention ? fleetAttentionReason(row.state, row.activity, { cause: row.attentionCause }) : undefined);
			const lead = `${branch}${nestedStatusGlyph(row.state, theme, row.thinking)} `;
			const activity = safeActivity.startsWith("tool ") ? safeActivity : undefined;
			const role = theme.fg(fleetAgentIdentityColor(row.agentIdentity ?? row.name), compactFleetLabel(roleWithModelAlias(row.name, row.modelThinking), "subagent"));
			const assignmentWidth = width >= 100 ? 28 : width >= 80 ? 16 : 0;
			const assignment = assignmentWidth ? `${theme.fg("muted", fleetRosterCell(row.assignment, assignmentWidth))} · ` : "";
			return truncateToWidth(`${lead}${assignment}${role} · ${row.state}${duration}${disclosure}${activity ? ` · ${activity}` : ""}`, width);
		}
		const modelThinking = row.modelThinking ? ` (${row.modelThinking})` : "";
		const attention = fleetAttentionText(row.attention ? fleetAttentionReason(row.state, row.activity, { cause: row.attentionCause }) : undefined, true);
		const activity = safeActivity ? ` · ${safeActivity}` : "";
		const left = `${branch}${nestedStatusGlyph(row.state, theme, row.thinking)} ${theme.fg(fleetAgentIdentityColor(row.agentIdentity ?? row.name), normalizeFleetDisplayText(`${row.name}${modelThinking}`))} · ${row.state}${attention}${row.ownerState ? ` · run ${row.ownerState}` : ""}${activity}`;
		return truncateToWidth(`${left}${theme.fg("dim", ` · ${detailElapsed(row) ?? FLEET_ROSTER_NO_TIME}`)}`, width);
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

	private renderWorkflowPhaseRow(phase: WorkflowChecklistPhase, last: boolean, width: number, theme: Theme, contentOnly = false): string {
		const marker = last ? "└─" : "├─";
		const branch = contentOnly ? "" : `    ${marker} `;
		const glyph = phase.state === "complete"
			? theme.fg("success", "✓")
			: phase.state === "running"
				? runningTone(theme)("●")
				: phase.state === "blocked" || phase.state === "failed"
					? theme.fg("error", phase.state === "blocked" ? "!" : "✗")
					: phase.state === "queued"
						? theme.fg("muted", "◦")
						: theme.fg("warning", "■");
		return truncateToWidth(`${branch}${glyph} ${theme.fg("muted", formatWorkflowChecklistPhase(phase))}`, width);
	}

	private renderWorkflowRow(row: AsyncStatusWorkflowRow, last: boolean, width: number, theme: Theme, compact = false, contentOnly = false): string {
		const marker = last ? "└─" : "├─";
		const indent = `${fleetSeveritySlot(row.needsAttention === true, theme)}  `;
		const branch = contentOnly ? "" : `${indent}${marker} `;
		if (row.overflow !== undefined) return truncateToWidth(`${branch}${theme.fg("dim", `+${row.overflow} hidden workflow steps`)}`, width);
		const safeActivity = normalizeFleetDisplayText(row.activity ?? "");
		if (compact) {
			const status = row.state === "pending" || row.state === "planned" ? "queued" : this.workflowRowStateLabel(row, theme);
			const elapsed = row.state === "running" ? detailElapsed(row) : undefined;
			const duration = ` ${elapsed ?? FLEET_ROSTER_NO_TIME}`;
			const reason = row.needsAttention ? fleetAttentionReason(row.state, row.activity, { stale: row.freshness?.stale === true }) : undefined;
			const disclosure = `${row.kind ? "" : fleetAttentionText(reason)}${row.freshness?.stale && (row.kind || reason !== "stale") ? " stale" : ""}`;
			const lead = `${branch}${this.workflowRowGlyph(row, theme)} `;
			const activity = safeActivity.startsWith("tool ") ? safeActivity : undefined;
			const modelRole = resolveModelDisplayName(row.modelThinking) ?? "";
			return compactFleetRow(width, lead, modelRole, theme.fg("muted", compactFleetLabel(row.name, "subagent")), status, disclosure, duration, activity);
		}
		const context = contextModeLabel(row.context);
		const modelThinking = row.modelThinking ? ` (${row.modelThinking})` : "";
		const activity = safeActivity ? ` · ${safeActivity}` : "";
		const kind = row.kind ? `${row.kind}: ` : "";
		const hints = row.preflight ? [
			row.preflight.mode ? `mode:${row.preflight.mode}` : undefined,
			row.preflight.decision ? `decision:${row.preflight.decision}` : undefined,
			row.preflight.claims?.length ? `claims:${row.preflight.claims.join(",")}` : undefined,
			row.preflight.expectedOutput ? `expected:${row.preflight.expectedOutput}` : undefined,
			row.preflight.independence ? `independence:${row.preflight.independence}` : undefined,
		].filter((value): value is string => Boolean(value)).join(" · ") : "";
		const left = `${branch}${this.workflowRowGlyph(row, theme)} ${theme.fg("muted", normalizeFleetDisplayText(`${kind}${row.name}${context ? ` ${context}` : ""}${modelThinking}`))} · ${this.workflowRowStateLabel(row, theme)}${activity}${hints ? ` · ${normalizeFleetDisplayText(hints)}` : ""}`;
		const details = [
			detailElapsed(row) ?? FLEET_ROSTER_NO_TIME,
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

	private rosterKeys(): string[] {
		return ["main", ...this.rosterTree().map((row) => this.treeKey(row))];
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
		// pi-tui exposes focus mutation but no focus getter, so inspect the focused
		// component structurally. instanceof is unreliable across jiti module boundaries.
		const focused = (this.tui as unknown as { focusedComponent?: unknown } | undefined)?.focusedComponent;
		if (!focused || typeof focused !== "object") return false;
		const candidate = focused as Partial<EditorComponent>;
		return typeof candidate.render === "function"
			&& typeof candidate.invalidate === "function"
			&& typeof candidate.handleInput === "function"
			&& typeof candidate.getText === "function"
			&& typeof candidate.setText === "function";
	}

	private showsDetails(): boolean {
		return this.detailMode === "roster" || this.active || this.detailMode === "detailed" || (this.ui?.getToolsExpanded?.() ?? false);
	}

	private getRenderKey(): string {
		const now = displayNow();
		return JSON.stringify({
			active: this.active,
			fullDetails: this.ui?.getToolsExpanded?.() ?? false,
			selected: this.selectedKey,
			inspectorOpen: this.inspectorOpen,
			entries: this.entries.map((entry) => this.showsDetails()
				? [
					entry.key,
					entry.surface,
					entry.parentKey,
					entry.agent,
					entry.displayLabel,
					entry.assignment, entry.activity, entry.live, entry.attention, entry.ownerAttention, entry.ownerState, entry.counters,
					entry.state,
					entry.modelThinking,
					entry.description,
					entry.external,
					Math.round((now - entry.startedAt) / 1000),
					entry.tokens,
					entry.workflowChecklist ? [
						entry.workflowChecklist.total,
						entry.workflowChecklist.done,
						entry.workflowChecklist.running,
						entry.workflowChecklist.queued,
						entry.workflowChecklist.blocked,
						entry.workflowChecklist.failed,
						entry.workflowChecklist.phases.map((phase) => [phase.key, phase.state, phase.done, phase.total, phase.running, phase.queued, phase.blocked, phase.failed, phase.items.map((item) => [item.key, item.state, item.currentTool, item.currentPath, item.durationMs, item.toolCount, item.error])]),
					] : undefined,
					visibleWorkflowRows(entry.workflowRows, Infinity).map((row) => [
						row.identity,
						row.kind,
						row.name,
						row.state,
						row.context,
						row.modelThinking,
						row.activity, row.needsAttention, row.toolCount, row.turnCount, nestedFleetRenderFacts(row.children),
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
					nestedFleetRenderFacts(entry.nestedChildren),
				]
				: [entry.key, entry.state, entry.attention, entry.ownerAttention, entry.nestedChildren ? nestedFleetRenderFacts(entry.nestedChildren) : undefined, entry.workflowRows?.map((row) => [row.identity, row.state, row.needsAttention, nestedFleetRenderFacts(row.children)]), entry.external, entry.surface, entry.tokens, entry.projectPane?.refreshedAt, entry.projectPane?.summary]),
		});
	}

	private hasInlineSurface(): boolean {
		return this.entries.length > 0 || Boolean(this.state.activeAsyncCapacity?.used);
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
		this.unregisterProjection?.();
		this.unregisterProjection = undefined;
		this.clearWorkflowCoverage();
		if (!this.widgetRegistered) return;
		try {
			if (this.hasSemanticSurface(this.ui)) {
				this.ui.setSemanticSurface(FLEET_STATUS_WIDGET_KEY, this.semanticSlot(), undefined);
			} else {
				this.ui?.setWidget(FLEET_STATUS_WIDGET_KEY, undefined);
			}
		} catch (error) {
			if (!isStaleExtensionContextError(error)) throw error;
			this.clearUiRegistration();
			return;
		}
		this.widgetRegistered = false;
		this.tui = undefined;
	}

	private clearUiRegistration(): void {
		this.prepaint = undefined;
		this.unregisterProjection?.();
		this.unregisterProjection = undefined;
		this.clearWorkflowCoverage();
		this.stopPulse?.();
		this.stopPulse = undefined;

		const inputUnsubscribe = this.inputUnsubscribe;
		const semanticActionUnsubscribe = this.semanticActionUnsubscribe;
		const ui = this.ui;
		const widgetRegistered = this.widgetRegistered;
		const fallbackRegistered = this.fallbackRegistered;
		this.inputUnsubscribe = undefined;
		this.semanticActionUnsubscribe = undefined;
		this.ctx = undefined;
		this.ui = undefined;
		this.widgetRegistered = false;
		this.tui = undefined;
		this.fallbackRegistered = false;
		this.fallbackTui = undefined;
		this.lastFallbackKey = "";

		const cleanupErrors: unknown[] = [];
		try {
			inputUnsubscribe?.();
			semanticActionUnsubscribe?.();
		} catch (error) {
			if (!isStaleExtensionContextError(error)) cleanupErrors.push(error);
		}
		if (ui && widgetRegistered) {
			try {
				if (this.hasSemanticSurface(ui)) {
					ui.setSemanticSurface(FLEET_STATUS_WIDGET_KEY, this.semanticSlot(), undefined);
				} else {
					ui.setWidget(FLEET_STATUS_WIDGET_KEY, undefined);
				}
			} catch (error) {
				if (!isStaleExtensionContextError(error)) cleanupErrors.push(error);
			}
		}
		if (ui && fallbackRegistered) {
			try {
				ui.setWidget(FLEET_FALLBACK_WIDGET_KEY, undefined);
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

	private hasSemanticSurface(ui: ExtensionContext["ui"] | undefined): ui is SemanticExtensionUIContext & {
		uiCapabilities: { components?: boolean; overlays?: boolean; semantic: true };
		setSemanticSurface: NonNullable<SemanticExtensionUIContext["setSemanticSurface"]>;
	} {
		const semUi = ui as SemanticExtensionUIContext | undefined;
		return Boolean(semUi?.uiCapabilities?.semantic && typeof semUi.setSemanticSurface === "function");
	}

	private semanticSlot(): SemanticSurfaceSlot {
		return this.placement === "belowEditor" ? "belowEditor" : "aboveEditor";
	}

	private buildSemanticTreeNode(): SemanticNode {
		const rows = this.rosterTree();
		const owners = new Map<string, SemanticTreeNode>();
		const topNodes: SemanticTreeNode[] = [];
		const inspectAction = { id: "inspect", label: "Inspect", shortcut: "enter" };

		for (const row of rows) {
			if (row.kind === "owner") {
				const node: SemanticTreeNode = {
					id: row.entry.key,
					label: row.entry.displayLabel ?? row.entry.agent,
					detail: row.entry.assignment || row.entry.activity,
					status: row.entry.state,
					expanded: true,
					children: [],
					actions: [inspectAction],
				};
				owners.set(row.entry.key, node);
				topNodes.push(node);
				continue;
			}
			let childNode: SemanticTreeNode;
			if (row.kind === "child") {
				childNode = {
					id: row.entry.key,
					label: row.entry.displayLabel ?? row.entry.agent,
					detail: row.entry.assignment || row.entry.activity,
					status: row.entry.state,
					actions: [inspectAction],
				};
			} else if (row.kind === "nested") {
				childNode = {
					id: row.row.key ?? `${row.ownerKey}:${row.row.name}`,
					label: row.row.name,
					detail: row.row.assignment || row.row.activity,
					status: row.row.state,
					actions: [inspectAction],
				};
			} else if (row.kind === "workflow-phase") {
				childNode = {
					id: `${row.ownerKey}:phase:${row.phase.label}`,
					label: row.phase.label,
					status: row.phase.state,
				};
			} else {
				childNode = {
					id: `${row.ownerKey}:wf:${row.row.name}`,
					label: row.row.name,
					detail: row.row.detail,
					status: row.row.state,
				};
			}
			const ownerKey = row.kind === "child" ? row.entry.parentKey : row.ownerKey;
			const parent = ownerKey ? owners.get(ownerKey) : undefined;
			if (parent) {
				parent.children = parent.children ?? [];
				parent.children.push(childNode);
			} else {
				topNodes.push(childNode);
			}
		}

		return {
			kind: "tree",
			nodes: topNodes,
			actions: [{ id: "refresh", label: "Refresh", shortcut: "r" }],
		};
	}
}
