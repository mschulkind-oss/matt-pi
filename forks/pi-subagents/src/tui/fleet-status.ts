import { parseNativeProgress, type NativeProgressFields } from "../runs/shared/native-progress-clock.ts";
import { progressClockLabel, progressLiveness, projectedActivityName, type ProgressLiveness } from "./progress-clocks.ts";
import { formatRelativeAge } from "../shared/clock-format.ts";
import { FLEET_CLOCK_MS, fleetFrameNow, subscribeFleetPulse } from "./fleet-clock.ts";
import { STATUS_HEARTBEAT_STALE_MS } from "../runs/shared/status-heartbeat.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

type SemanticSurfaceSlot = "header" | "aboveEditor" | "belowEditor" | "footer";
type SemanticTone = "default" | "accent" | "success" | "warning" | "error" | "muted" | "dim";
type SemanticAction = { id: string; label: string; shortcut?: string };
type SemanticTreeNode = {
	id: string;
	label: string;
	detail?: string;
	status?: string;
	tone?: SemanticTone;
	meta?: string;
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
	setSemanticSurface?: (
		key: string,
		slot: SemanticSurfaceSlot,
		node: SemanticNode | undefined,
		options?: { priority?: number },
	) => void;
	onSemanticAction?: (handler: (event: SemanticActionEvent) => void) => () => void;
};
import { isKeyRelease, Key, matchesKey } from "@earendil-works/pi-tui";
import { snapshotExternalRuns } from "../api/external-runs.ts";
import { formatModelThinking } from "../shared/formatters.ts";
import type { AsyncJobState, AsyncJobStep, AttentionCause, ExtensionConfig, FleetViewPlacement, HerdrProjectPaneSnapshot, HostStepState, HostStepVerdict, NestedRunSummary, NestedStepSummary, SubagentState } from "../shared/types.ts";
import { projectAsyncWorkflowRows, type AsyncStatusWorkflowRow } from "../runs/shared/async-status-projection.ts";
import { isStaleExtensionContextError, withCachedUiContext } from "../shared/extension-context.ts";
import { reportSessionWarning } from "../shared/session-warnings.ts";
import { getInlineAsyncInventory, registerInlineFleetProjection } from "./render.ts";
import { childThinkingLevel, type ThinkingLevel } from "../shared/model-info.ts";
import { projectWorkflowChecklist, type WorkflowChecklistPhase, type WorkflowChecklistProjection } from "../workflows/workflow-checklist.ts";

import { hasNextLowerPanel, registerLowerPanel } from "./lower-panel-navigation.ts";
import { fleetKnownCounters, fleetRosterElapsed, fleetAttentionReason, recordedAttentionCause, type FleetAttentionReason } from "./fleet-roster.ts";

export const FLEET_STATUS_WIDGET_KEY = "subagent-fleet-status";
/**
 * Below-prompt fallback surface. When `fleetView:false` + `asyncWidget:false` are set,
 * this surface carries active/recent subagent rows so they are never left invisible.
 */
export const FLEET_FALLBACK_WIDGET_KEY = "subagent-fleet-fallback";
export const FLEET_STATUS_BAR_KEY = "subagents";

const DEFAULT_MAX_ROWS = 20;
const REFRESH_MS = FLEET_CLOCK_MS;

/** The frame being rendered reads one snapped time; outside a frame, wall time. */
let activeFrameNow: number | undefined;
function displayNow(): number {
	return activeFrameNow ?? Date.now();
}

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

/** Display group: 0 running/active, 1 needs attention, 2 finished, failed or stale. */
function fleetEntryGroup(entry: FleetStatusEntry): number {
	if (entry.attention || entry.ownerAttention || (entry.projectPane && projectPaneNeedsAttention(entry.projectPane))) return 1;
	if (entry.surface === "project-pane") return 2;
	const active = isActiveState(entry.state)
		|| nestedFleetRows(entry.nestedChildren).some((row) => isActiveState(row.state))
		|| (entry.workflowRows ?? []).some((row) => isActiveState(row.state));
	return active ? 0 : 2;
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
	private inputUnsubscribe: (() => void) | undefined;
	private semanticActionUnsubscribe: (() => void) | undefined;
	private stopPulse: (() => void) | undefined;
	private widgetRegistered = false;
	private fallbackRegistered = false;
	private active = false;
	private selectedKey = "main";
	private inspectorOpen = false;
	private lastRenderKey = "";
	private lastStatusText: string | undefined;
	private unregisterProjection: (() => void) | undefined;
	private entries: FleetStatusEntry[] = [];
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
				available: () => Boolean(this.getActiveUiContext()) && this.entries.length > 0 && !this.state.widgetsSuspended && !this.inspectorOpen && !this.state.fleetInspectorOpen && ui.getEditorText() === "",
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
	}

	refresh(): void {
		this.withFrame(() => this.refreshFrame());
	}

	private refreshFrame(): void {
		const ctx = this.getActiveUiContext();
		if (!ctx) return;
		if (this.state.widgetsSuspended) {
			this.updateClockTimer(false);
			this.syncFooterStatus(ctx.ui, undefined);
			this.clearWidget();
			return;
		}
		this.updateEntries();
		this.updateClockTimer(!this.inspectorOpen && !this.state.fleetInspectorOpen && this.entries.some((entry) => isActiveState(entry.state) || nestedWorkIsCurrent(entry.nestedChildren)));
		this.clampSelection();
		this.syncFooterStatus(ctx.ui, this.buildFooterStatusText());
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
		if (!this.hasSemanticSurface(ctx.ui)) {
			this.lastRenderKey = "";
			this.clearWidget();
			return;
		}
		const renderKey = this.getRenderKey();
		if (!this.widgetEnabled) {
			if (this.widgetRegistered) {
				ctx.ui.setSemanticSurface(FLEET_STATUS_WIDGET_KEY, this.semanticSlot(), undefined);
				this.widgetRegistered = false;
			}
			this.clearWorkflowCoverage();
			if (!this.fallbackRegistered || renderKey !== this.lastRenderKey) {
				this.lastRenderKey = renderKey;
				this.fallbackRegistered = true;
				ctx.ui.setSemanticSurface(FLEET_FALLBACK_WIDGET_KEY, "belowEditor", this.buildSemanticTreeNode(), { priority: 20 });
			}
			return;
		}
		if (this.fallbackRegistered) {
			ctx.ui.setSemanticSurface(FLEET_FALLBACK_WIDGET_KEY, "belowEditor", undefined);
			this.fallbackRegistered = false;
		}
		if (!this.showsDetails()) this.clearWorkflowCoverage();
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
		if (!this.unregisterProjection) {
			this.unregisterProjection = registerInlineFleetProjection(ctx.ui, () => ({ lines: [], coverage: new Map() }));
		}
		if (!this.widgetRegistered || renderKey !== this.lastRenderKey) {
			this.lastRenderKey = renderKey;
			this.widgetRegistered = true;
			ctx.ui.setSemanticSurface(FLEET_STATUS_WIDGET_KEY, this.semanticSlot(), this.buildSemanticTreeNode(), { priority: 20 });
		}
	}

	handleKey(data: string): { consume?: boolean; data?: string } | undefined {
		if (this.state.widgetsSuspended) return undefined;
		const ctx = this.getActiveUiContext();
		if (!ctx || this.entries.length === 0 || isKeyRelease(data)) return undefined;
		if (this.inspectorOpen) return undefined;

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
		this.unregisterProjection?.();
		this.unregisterProjection = undefined;
		this.clearWorkflowCoverage();
		if (!this.widgetRegistered && !this.fallbackRegistered) return;
		try {
			if (this.hasSemanticSurface(this.ui)) {
				if (this.widgetRegistered) this.ui.setSemanticSurface(FLEET_STATUS_WIDGET_KEY, this.semanticSlot(), undefined);
				if (this.fallbackRegistered) this.ui.setSemanticSurface(FLEET_FALLBACK_WIDGET_KEY, "belowEditor", undefined);
			}
		} catch (error) {
			if (!isStaleExtensionContextError(error)) throw error;
			this.clearUiRegistration();
			return;
		}
		this.widgetRegistered = false;
		this.fallbackRegistered = false;
	}

	private clearUiRegistration(): void {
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
		const hadStatus = this.lastStatusText !== undefined;
		this.inputUnsubscribe = undefined;
		this.semanticActionUnsubscribe = undefined;
		this.ctx = undefined;
		this.ui = undefined;
		this.widgetRegistered = false;
		this.fallbackRegistered = false;
		this.lastStatusText = undefined;

		const cleanupErrors: unknown[] = [];
		try {
			inputUnsubscribe?.();
			semanticActionUnsubscribe?.();
		} catch (error) {
			if (!isStaleExtensionContextError(error)) cleanupErrors.push(error);
		}
		if (ui && hadStatus) {
			try {
				ui.setStatus?.(FLEET_STATUS_BAR_KEY, undefined);
			} catch (error) {
				if (!isStaleExtensionContextError(error)) cleanupErrors.push(error);
			}
		}
		if (ui && (widgetRegistered || fallbackRegistered)) {
			try {
				if (this.hasSemanticSurface(ui)) {
					if (widgetRegistered) ui.setSemanticSurface(FLEET_STATUS_WIDGET_KEY, this.semanticSlot(), undefined);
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

	private buildFooterStatusText(): string | undefined {
		const activeEntries = this.entries.filter((entry) => isActiveState(entry.state) || nestedWorkIsCurrent(entry.nestedChildren)).length;
		const active = Math.max(activeEntries, this.state.activeAsyncCapacity?.used ?? 0);
		const attention = this.entries.filter((entry) => entry.attention || entry.ownerAttention || Boolean(entry.projectPane && projectPaneNeedsAttention(entry.projectPane))).length;
		const parts: string[] = [];
		if (active > 0) parts.push(`${active} active`);
		if (attention > 0) parts.push(`${attention} attention`);
		return parts.length > 0 ? `subagents: ${parts.join(" · ")}` : undefined;
	}

	private syncFooterStatus(ui: ExtensionContext["ui"] | undefined, text: string | undefined): void {
		if (text === this.lastStatusText) return;
		this.lastStatusText = text;
		if (typeof ui?.setStatus !== "function") return;
		try {
			ui.setStatus(FLEET_STATUS_BAR_KEY, text);
		} catch (error) {
			if (!isStaleExtensionContextError(error)) throw error;
			this.clearUiRegistration();
		}
	}

	private clearWorkflowCoverage(): void {
		if (this.ui) this.onWorkflowCoverageChange?.(this.ui, new Map());
	}

	private hasSemanticSurface(ui: ExtensionContext["ui"] | undefined): ui is SemanticExtensionUIContext & {
		setSemanticSurface: NonNullable<SemanticExtensionUIContext["setSemanticSurface"]>;
	} {
		const semUi = ui as SemanticExtensionUIContext | undefined;
		return typeof semUi?.setSemanticSurface === "function";
	}

	private semanticSlot(): SemanticSurfaceSlot {
		return this.placement === "belowEditor" ? "belowEditor" : "aboveEditor";
	}

	private semanticTone(state: string, attention?: boolean): SemanticTone {
		if (/fail|error|reject|timed.?out/.test(state)) return "error";
		if (attention || /attention|blocked|stale|partial/.test(state)) return "warning";
		if (/complet|done|success|pass/.test(state)) return "success";
		if (isActiveState(state)) return "accent";
		return "muted";
	}

	private buildSemanticTreeNode(): SemanticNode {
		const rows = this.rosterTree();
		const owners = new Map<string, SemanticTreeNode>();
		const topNodes: SemanticTreeNode[] = [];

		for (const row of rows) {
			if (row.kind === "owner") {
				const attention = fleetTreeNeedsAttention(row);
				const elapsed = row.entry.recordedElapsedMs ?? (row.entry.state === "running" && !row.entry.unverified ? liveElapsedMs(row.entry.startedAt) : undefined);
				const metaParts = [
					elapsed !== undefined ? formatFleetElapsed(elapsed) : undefined,
					row.entry.workflowWrapper || row.entry.aggregate ? undefined : row.entry.counters,
				].filter(Boolean);
				const node: SemanticTreeNode = {
					id: row.entry.key,
					label: row.entry.displayLabel ?? row.entry.agent,
					detail: row.entry.assignment || row.entry.activity,
					status: attention ? `${row.entry.state} · ${fleetTreeRowReason(row)}` : row.entry.state,
					tone: this.semanticTone(row.entry.state, attention),
					...(metaParts.length > 0 ? { meta: metaParts.join(" · ") } : {}),
					expanded: true,
					children: [],
				};
				owners.set(row.entry.key, node);
				topNodes.push(node);
				continue;
			}
			let childNode: SemanticTreeNode;
			if (row.kind === "child") {
				const attention = fleetTreeNeedsAttention(row);
				const elapsed = row.entry.recordedElapsedMs ?? (row.entry.state === "running" && !row.entry.unverified ? liveElapsedMs(row.entry.startedAt) : undefined);
				const metaParts = [
					elapsed !== undefined ? formatFleetElapsed(elapsed) : undefined,
					row.entry.workflowWrapper || row.entry.aggregate ? undefined : row.entry.counters,
				].filter(Boolean);
				childNode = {
					id: row.entry.key,
					label: row.entry.displayLabel ?? row.entry.agent,
					detail: row.entry.assignment || row.entry.activity,
					status: attention ? `${row.entry.state} · ${fleetTreeRowReason(row)}` : row.entry.state,
					tone: this.semanticTone(row.entry.state, attention),
					...(metaParts.length > 0 ? { meta: metaParts.join(" · ") } : {}),
				};
			} else if (row.kind === "nested") {
				const attention = fleetTreeNeedsAttention(row);
				const metaParts = [detailElapsed(row.row), row.row.counters].filter(Boolean);
				childNode = {
					id: row.row.key ?? `${row.ownerKey}:${row.row.name}`,
					label: row.row.name,
					detail: row.row.assignment || row.row.activity,
					status: attention ? `${row.row.state} · ${fleetTreeRowReason(row)}` : row.row.state,
					tone: this.semanticTone(row.row.state, attention),
					...(metaParts.length > 0 ? { meta: metaParts.join(" · ") } : {}),
				};
			} else if (row.kind === "workflow-phase") {
				childNode = {
					id: `${row.ownerKey}:phase:${row.phase.label}`,
					label: row.phase.label,
					status: row.phase.state,
					tone: this.semanticTone(row.phase.state),
				};
			} else {
				const attention = fleetTreeNeedsAttention(row);
				const metaParts = [detailElapsed(row.row), fleetKnownCounters(row.row)].filter(Boolean);
				childNode = {
					id: `${row.ownerKey}:wf:${row.row.name}`,
					label: row.row.name,
					detail: row.row.detail,
					status: attention ? `${row.row.state} · ${fleetTreeRowReason(row)}` : row.row.state,
					tone: this.semanticTone(row.row.state, attention),
					...(metaParts.length > 0 ? { meta: metaParts.join(" · ") } : {}),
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
		};
	}
}
