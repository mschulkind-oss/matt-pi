import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { formatFixedElapsed } from "../progress-clocks/clock-format.ts";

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
	state: string;
	startedAt?: number;
	recordedElapsedMs?: number;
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

function semanticToneForEntry(state: string, attention: boolean): SemanticTone {
	if (attention) return state === "failed" ? "error" : "warning";
	if (state === "running") return "accent";
	if (state === "complete") return "success";
	if (state === "failed") return "error";
	return "muted";
}

function elapsedMeta(entry: SemanticFleetEntryLike, now: number): string | undefined {
	const ms = entry.recordedElapsedMs ?? (entry.state === "running" && !entry.unverified && entry.startedAt !== undefined ? Math.max(0, now - entry.startedAt) : undefined);
	const parts = [
		ms !== undefined ? formatFixedElapsed(ms) : undefined,
		entry.workflowWrapper || entry.aggregate ? undefined : entry.counters,
	].filter(Boolean);
	return parts.length > 0 ? parts.join(" · ") : undefined;
}

/**
 * Passive below-editor SemanticTree for active/recent subagent runs.
 * Deliberately omits node/root `actions` so renderers never emit fake `[enter Inspect]` / `[r Refresh]` rows.
 */
export function buildFleetSemanticTreeNode(entries: readonly SemanticFleetEntryLike[], now = Date.now()): SemanticNode {
	const owners = new Map<string, SemanticTreeNode>();
	const topNodes: SemanticTreeNode[] = [];

	for (const entry of entries) {
		const attention = Boolean(entry.attention || entry.ownerAttention);
		const meta = elapsedMeta(entry, now);
		const node: SemanticTreeNode = {
			id: entry.key,
			label: entry.agent,
			...(entry.assignment || entry.activity ? { detail: entry.assignment || entry.activity } : {}),
			status: entry.state,
			tone: semanticToneForEntry(entry.state, attention),
			...(meta ? { meta } : {}),
		};
		if (!entry.parentKey || !owners.has(entry.parentKey)) {
			node.expanded = true;
			node.children = [];
			owners.set(entry.key, node);
			topNodes.push(node);
		} else {
			const parent = owners.get(entry.parentKey)!;
			parent.children = parent.children ?? [];
			parent.children.push(node);
		}
	}

	for (const node of topNodes) {
		if (node.children && node.children.length === 0) {
			delete node.children;
			delete node.expanded;
		}
	}
	return { kind: "tree", nodes: topNodes };
}

export function buildFleetFooterStatusText(entries: readonly SemanticFleetEntryLike[], activeCapacityUsed = 0): string | undefined {
	const activeEntries = entries.filter((e) => e.state === "running" || e.state === "queued").length;
	const active = Math.max(activeEntries, activeCapacityUsed);
	const attention = entries.filter((e) => Boolean(e.attention || e.ownerAttention)).length;
	const parts: string[] = [];
	if (active > 0) parts.push(`${active} active`);
	if (attention > 0) parts.push(`${attention} attention`);
	return parts.length > 0 ? `subagents: ${parts.join(" · ")}` : undefined;
}

export function buildAsyncJobsFooterStatusText(
	jobs: Iterable<{ status?: string; attention?: unknown; ownerAttention?: unknown }>,
	activeCapacityUsed = 0,
): string | undefined {
	let activeJobs = 0;
	let attention = 0;
	for (const job of jobs) {
		if (job.status === "running" || job.status === "queued") activeJobs++;
		if (job.attention || job.ownerAttention) attention++;
	}
	const active = Math.max(activeJobs, activeCapacityUsed);
	const parts: string[] = [];
	if (active > 0) parts.push(`${active} active`);
	if (attention > 0) parts.push(`${attention} attention`);
	return parts.length > 0 ? `subagents: ${parts.join(" · ")}` : undefined;
}
