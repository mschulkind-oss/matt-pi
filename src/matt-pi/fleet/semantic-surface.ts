import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { formatFixedElapsed } from "../progress-clocks/clock-format.ts";
import {
	FLEET_ATTENTION_REASON_ORDER,
	fleetAttentionReason,
	fleetKnownCounters,
	recordedAttentionCause,
	type AttentionCause,
	type FleetAttentionReason,
} from "./fleet-roster.ts";
import { resolveModelDisplayName } from "./model-names.ts";

export type SemanticTone = "text" | "muted" | "dim" | "accent" | "cyan" | "success" | "warning" | "error";

export interface SemanticTreeNode {
	id: string;
	label: string;
	detail?: string;
	status?: string;
	tone?: SemanticTone;
	meta?: string;
	expanded?: boolean;
	children?: SemanticTreeNode[];
}

export interface SemanticNode {
	kind: "tree";
	nodes: SemanticTreeNode[];
}

export const FLEET_FALLBACK_WIDGET_KEY = "subagent-fleet-fallback";
export const FLEET_STATUS_BAR_KEY = "subagents";

export interface SemanticFleetEntryLike {
	key: string;
	parentKey?: string;
	agent: string;
	displayLabel?: string;
	modelThinking?: string;
	task?: string;
	description?: string;
	state: string;
	startedAt?: number;
	recordedElapsedMs?: number;
	tokens?: number;
	window?: number;
	toolCount?: number;
	turnCount?: number;
	currentTool?: string;
	activityState?: string;
	attentionCause?: AttentionCause;
	stale?: boolean;
	attention?: boolean;
	ownerAttention?: boolean;
	activity?: string;
	assignment?: string;
	counters?: string;
	unverified?: boolean;
	workflowWrapper?: boolean;
	aggregate?: boolean;
}

export type SemanticSurfaceUi = ExtensionContext["ui"] & {
	setSemanticSurface?: (key: string, slot: "aboveEditor" | "belowEditor", node: SemanticNode | undefined, options?: { priority?: number }) => void;
};

export function hasSemanticSurface(ui: ExtensionContext["ui"] | undefined): ui is SemanticSurfaceUi & {
	setSemanticSurface: NonNullable<SemanticSurfaceUi["setSemanticSurface"]>;
} {
	return typeof (ui as SemanticSurfaceUi | undefined)?.setSemanticSurface === "function";
}

function isAttentionState(state: string): boolean {
	return /fail|error|reject|timed.?out|partial|stop|cancel|interrupt|^unknown$/.test(state);
}

function isActiveSemanticState(state: string): boolean {
	return state === "running" || state === "queued" || state === "pending";
}

function isTerminalSemanticState(state: string): boolean {
	return ["complete", "completed", "failed", "stopped", "rejected", "partial"].includes(state);
}

function hasExplicitSemanticAttention(entry: SemanticFleetEntryLike): boolean {
	return Boolean(
		entry.attention
		|| entry.ownerAttention
		|| entry.activityState === "needs_attention"
		|| resolveSemanticStale(entry),
	);
}

function cleanDisplayText(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed && trimmed !== "[prompt redacted]" ? trimmed : undefined;
}

function resolveSemanticActivity(entry: SemanticFleetEntryLike): string | undefined {
	return entry.activity?.trim() || (entry.currentTool ? `tool ${entry.currentTool}` : undefined);
}

function resolveSemanticStale(entry: SemanticFleetEntryLike): boolean {
	return entry.stale === true || entry.activityState === "stalled";
}

function resolveSemanticAttentionReason(entry: SemanticFleetEntryLike): FleetAttentionReason | undefined {
	const stale = resolveSemanticStale(entry);
	const attention = Boolean(
		entry.attention
		|| entry.ownerAttention
		|| entry.activityState === "needs_attention"
		|| stale
		|| isAttentionState(entry.state),
	);
	if (!attention) return undefined;
	const cause = recordedAttentionCause(entry) ?? entry.attentionCause;
	return fleetAttentionReason(entry.state, resolveSemanticActivity(entry), {
		stale,
		unverified: entry.unverified && !stale,
		cause,
	});
}

function semanticToneForEntry(state: string, reason: FleetAttentionReason | undefined): SemanticTone {
	if (reason) return reason === "failed" || reason === "partial" ? "error" : "warning";
	if (state === "running") return "accent";
	if (state === "complete" || state === "completed") return "success";
	if (state === "failed") return "error";
	return "muted";
}

function elapsedMeta(entry: SemanticFleetEntryLike, now: number): string | undefined {
	const ms = entry.recordedElapsedMs ?? (entry.state === "running" && !entry.unverified && entry.startedAt !== undefined ? Math.max(0, now - entry.startedAt) : undefined);
	const counters = entry.workflowWrapper || entry.aggregate
		? undefined
		: entry.counters ?? fleetKnownCounters({
			...(entry.tokens !== undefined && entry.tokens > 0 ? { tokens: Math.max(0, Math.round(entry.tokens)) } : {}),
			...(entry.window !== undefined && entry.window > 0 ? { window: Math.max(0, Math.round(entry.window)) } : {}),
			...(entry.toolCount !== undefined ? { toolCount: entry.toolCount } : {}),
			...(entry.turnCount !== undefined ? { turnCount: entry.turnCount } : {}),
		});
	const parts = [
		ms !== undefined ? formatFixedElapsed(ms) : undefined,
		counters,
	].filter(Boolean);
	return parts.length > 0 ? parts.join(" · ") : undefined;
}

function formatSemanticDetail(entry: SemanticFleetEntryLike): string | undefined {
	const assignment = cleanDisplayText(entry.assignment)
		?? cleanDisplayText(entry.task)
		?? cleanDisplayText(entry.description);
	const activity = resolveSemanticActivity(entry);
	const parts = [
		assignment,
		activity && activity !== assignment ? activity : undefined,
	].filter((part): part is string => Boolean(part));
	return parts.length > 0 ? parts.join(" · ") : undefined;
}

function wouldCreateCycle(childKey: string, parentKey: string, parentByKey: ReadonlyMap<string, string>): boolean {
	let cursor: string | undefined = parentKey;
	const visited = new Set<string>([childKey]);
	while (cursor !== undefined) {
		if (visited.has(cursor)) return true;
		visited.add(cursor);
		cursor = parentByKey.get(cursor);
	}
	return false;
}

/**
 * Passive below-editor SemanticTree for active/flagged subagent runs.
 * Suppresses redundant `workflowWrapper` rows (promoting active children to top-level peers),
 * hides terminal runs immediately unless explicitly flagged for attention, and deliberately omits
 * node/root `actions` so renderers never emit fake `[enter Inspect]` / `[r Refresh]` rows.
 */
export function buildFleetSemanticTreeNode(entries: readonly SemanticFleetEntryLike[], now = Date.now()): SemanticNode {
	const rawParentByKey = new Map<string, string | undefined>();
	for (const entry of entries) {
		if (!rawParentByKey.has(entry.key)) rawParentByKey.set(entry.key, entry.parentKey);
	}

	const nodesByKey = new Map<string, SemanticTreeNode>();
	const parentByKey = new Map<string, string>();
	const orderedEntries: SemanticFleetEntryLike[] = [];

	for (const entry of entries) {
		if (nodesByKey.has(entry.key)) continue;
		if (entry.workflowWrapper) continue;
		if (isTerminalSemanticState(entry.state) && !hasExplicitSemanticAttention(entry)) continue;
		const reason = resolveSemanticAttentionReason(entry);
		const meta = elapsedMeta(entry, now);
		const detail = formatSemanticDetail(entry);
		const baseLabel = entry.displayLabel ?? entry.agent;
		const modelDisplay = entry.modelThinking ? (resolveModelDisplayName(entry.modelThinking) ?? entry.modelThinking) : undefined;
		const label = modelDisplay ? `${baseLabel} (${modelDisplay})` : baseLabel;
		const status = reason && isActiveSemanticState(entry.state)
			? `${entry.state} (${reason})`
			: entry.state;
		const node: SemanticTreeNode = {
			id: entry.key,
			label,
			...(detail ? { detail } : {}),
			status,
			tone: semanticToneForEntry(entry.state, reason),
			...(meta ? { meta } : {}),
		};
		nodesByKey.set(entry.key, node);
		orderedEntries.push(entry);
	}

	const resolveVisibleParentKey = (entry: SemanticFleetEntryLike): string | undefined => {
		let cursor = entry.parentKey;
		const seen = new Set<string>([entry.key]);
		while (cursor !== undefined) {
			if (seen.has(cursor)) return undefined;
			seen.add(cursor);
			if (nodesByKey.has(cursor)) return cursor;
			cursor = rawParentByKey.get(cursor);
		}
		return undefined;
	};

	const topNodes: SemanticTreeNode[] = [];
	for (const entry of orderedEntries) {
		const node = nodesByKey.get(entry.key)!;
		const parentKey = resolveVisibleParentKey(entry);
		if (parentKey && nodesByKey.has(parentKey) && !wouldCreateCycle(entry.key, parentKey, parentByKey)) {
			const parent = nodesByKey.get(parentKey)!;
			parent.expanded = true;
			parent.children = parent.children ?? [];
			parent.children.push(node);
			parentByKey.set(entry.key, parentKey);
		} else {
			topNodes.push(node);
		}
	}

	return { kind: "tree", nodes: topNodes };
}

export function buildFleetFooterStatusText(entries: readonly SemanticFleetEntryLike[], activeCapacityUsed = 0): string | undefined {
	const activeLeafEntries = entries.filter((entry) => !entry.workflowWrapper && isActiveSemanticState(entry.state)).length;
	const activeEntries = activeLeafEntries > 0 ? activeLeafEntries : entries.filter((entry) => isActiveSemanticState(entry.state)).length;
	const active = Math.max(activeEntries, activeCapacityUsed);
	const reasonCounts = new Map<FleetAttentionReason, number>();
	for (const entry of entries) {
		const reason = resolveSemanticAttentionReason(entry);
		if (!reason) continue;
		reasonCounts.set(reason, (reasonCounts.get(reason) ?? 0) + 1);
	}
	const parts: string[] = [];
	if (active > 0) parts.push(`${active} active`);
	for (const reason of FLEET_ATTENTION_REASON_ORDER) {
		const count = reasonCounts.get(reason);
		if (count) parts.push(`${count} ${reason}`);
	}
	return parts.length > 0 ? `subagents: ${parts.join(" · ")}` : undefined;
}

export function buildAsyncJobsFooterStatusText(
	jobs: Iterable<{ status?: string; activityState?: string; attentionCause?: AttentionCause; currentTool?: string; attention?: unknown; ownerAttention?: unknown }>,
	activeCapacityUsed = 0,
): string | undefined {
	let activeJobs = 0;
	const reasonCounts = new Map<FleetAttentionReason, number>();
	for (const job of jobs) {
		const state = job.status ?? "";
		if (isActiveSemanticState(state)) activeJobs++;
		const stale = job.activityState === "stalled";
		const needsAttention = Boolean(job.attention || job.ownerAttention || job.activityState === "needs_attention" || stale || isAttentionState(state));
		if (needsAttention) {
			const activity = job.currentTool ? `tool ${job.currentTool}` : undefined;
			const reason = fleetAttentionReason(state, activity, {
				stale,
				cause: recordedAttentionCause(job) ?? job.attentionCause,
			});
			reasonCounts.set(reason, (reasonCounts.get(reason) ?? 0) + 1);
		}
	}
	const active = Math.max(activeJobs, activeCapacityUsed);
	const parts: string[] = [];
	if (active > 0) parts.push(`${active} active`);
	for (const reason of FLEET_ATTENTION_REASON_ORDER) {
		const count = reasonCounts.get(reason);
		if (count) parts.push(`${count} ${reason}`);
	}
	return parts.length > 0 ? `subagents: ${parts.join(" · ")}` : undefined;
}
