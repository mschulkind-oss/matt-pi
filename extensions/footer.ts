/**
 * Purpose-built matt-pi status bar extension.
 *
 * Architecture and invariants: docs/reference/status-bar.md
 *
 * Pure semantic layout planner (`planStatusBar`) + debounced async git poller.
 */

import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type {
	ExtensionAPI,
	ExtensionContext,
	SemanticMetricItem,
	SemanticNode,
	SemanticTone,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";

export type NarrowMode = "collapse" | "wrap";
export type StatusTone = SemanticTone;

export interface GitSnapshot {
	branch: string | null;
	detachedSha?: string | null;
	linkedWorktree?: boolean;
	staged: number;
	unstaged: number;
	untracked: number;
	ahead: number;
	behind: number;
}

export interface StatusPill {
	key: string;
	text: string;
	priority?: "alert" | "high" | "normal";
	tone?: StatusTone;
}

export interface StatusSnapshot {
	cwd: string;
	git: GitSnapshot | null;
	sessionName?: string;
	model: string;
	thinkingLevel: string;
	context: {
		tokens: number | null;
		windowSize: number | null;
		percent: number | null;
	} | null;
	totals: {
		input: number;
		output: number;
		cost: number;
		compactions: number;
	};
	statuses: StatusPill[];
	transientHint?: string;
}

export interface StatusBarSegmentsConfig {
	dir: boolean;
	git: boolean;
	model: boolean;
	thinking: boolean;
	context: boolean;
	totals: boolean;
	statuses: boolean;
}

export interface StatusBarConfig {
	narrowMode: NarrowMode;
	compact: boolean;
	branchMaxLength: number;
	segments: StatusBarSegmentsConfig;
}

export interface StatusSpan {
	text: string;
	tone: StatusTone;
}

export interface StatusSegment {
	id: string;
	text: string;
	tone: StatusTone;
	priority: number;
	zone: "left" | "right";
	spans?: StatusSpan[];
}

export interface StatusBarPlan {
	semanticNodes: SemanticNode[];
}

export interface StatusBarStoryFixture {
	name: string;
	description: string;
	snapshot: StatusSnapshot;
}

export const DEFAULT_STATUS_BAR_CONFIG: StatusBarConfig = Object.freeze({
	narrowMode: "collapse",
	compact: false,
	branchMaxLength: 0,
	segments: Object.freeze({
		dir: true,
		git: true,
		model: true,
		thinking: true,
		context: true,
		totals: true,
		statuses: true,
	}),
});

const WIDE_THRESHOLD_COLS = 140;
const GIT_DEBOUNCE_MS = 1_500;
const GIT_TIMEOUT_MS = 2_000;
const GIT_STATUS_ARGS = ["--no-optional-locks", "status", "--porcelain=v2", "--branch", "-uall"];
const GIT_WORKTREE_ARGS = ["--no-optional-locks", "rev-parse", "--git-dir", "--git-common-dir"];

const THINKING_GLYPHS: Record<string, string> = {
	off: "○",
	minimal: "◔",
	low: "◔",
	medium: "◑",
	high: "◕",
	xhigh: "●",
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

export function parseStatusBarConfig(raw: unknown): StatusBarConfig {
	const root = asRecord(raw);
	const sb = asRecord(root?.statusBar);
	if (!sb) {
		return {
			...DEFAULT_STATUS_BAR_CONFIG,
			segments: { ...DEFAULT_STATUS_BAR_CONFIG.segments },
		};
	}

	const narrowMode: NarrowMode = sb.narrowMode === "wrap" || sb.narrowMode === "collapse"
		? sb.narrowMode
		: DEFAULT_STATUS_BAR_CONFIG.narrowMode;

	const compact = typeof sb.compact === "boolean" ? sb.compact : DEFAULT_STATUS_BAR_CONFIG.compact;

	const branchMaxLength =
		typeof sb.branchMaxLength === "number" && Number.isFinite(sb.branchMaxLength) && sb.branchMaxLength >= 0
			? Math.floor(sb.branchMaxLength)
			: DEFAULT_STATUS_BAR_CONFIG.branchMaxLength;

	const rawSeg = asRecord(sb.segments);
	const segments: StatusBarSegmentsConfig = {
		dir: typeof rawSeg?.dir === "boolean" ? rawSeg.dir : DEFAULT_STATUS_BAR_CONFIG.segments.dir,
		git: typeof rawSeg?.git === "boolean" ? rawSeg.git : DEFAULT_STATUS_BAR_CONFIG.segments.git,
		model: typeof rawSeg?.model === "boolean" ? rawSeg.model : DEFAULT_STATUS_BAR_CONFIG.segments.model,
		thinking: typeof rawSeg?.thinking === "boolean" ? rawSeg.thinking : DEFAULT_STATUS_BAR_CONFIG.segments.thinking,
		context: typeof rawSeg?.context === "boolean" ? rawSeg.context : DEFAULT_STATUS_BAR_CONFIG.segments.context,
		totals: typeof rawSeg?.totals === "boolean" ? rawSeg.totals : DEFAULT_STATUS_BAR_CONFIG.segments.totals,
		statuses: typeof rawSeg?.statuses === "boolean" ? rawSeg.statuses : DEFAULT_STATUS_BAR_CONFIG.segments.statuses,
	};

	return { narrowMode, compact, branchMaxLength, segments };
}

export function loadStatusBarConfig(): StatusBarConfig {
	try {
		const raw = readFileSync(join(getAgentDir(), "settings.json"), "utf8");
		return parseStatusBarConfig(JSON.parse(raw));
	} catch {
		return parseStatusBarConfig(undefined);
	}
}

function formatTokenCount(n: number): string {
	if (!Number.isFinite(n) || n <= 0) return "0";
	if (n < 1_000) return String(Math.round(n));
	if (n < 10_000) return `${(n / 1_000).toFixed(1)}k`;
	if (n < 1_000_000) return `${Math.round(n / 1_000)}k`;
	return `${(n / 1_000_000).toFixed(1)}m`;
}

function formatCost(cost: number): string {
	if (!Number.isFinite(cost) || cost <= 0) return "$0.00";
	return `$${cost.toFixed(2)}`;
}

function truncateBranchName(branch: string, maxLength: number): string {
	if (maxLength <= 0 || branch.length <= maxLength) return branch;
	if (maxLength <= 1) return branch.slice(0, maxLength);
	return `${branch.slice(0, maxLength - 1)}…`;
}

function normalizePillText(text: string): string {
	const clean = stripTerminalSequences(text).replace(/\s+/g, " ").trim();
	const mcp = clean.match(/^(?:🔌\s*)?MCP:\s*(\d+)\s+servers?\s+enabled$/u);
	return mcp ? `MCP ${mcp[1]}` : clean;
}

function normalizeHintText(text: string | undefined): string | undefined {
	if (!text) return undefined;
	const clean = stripTerminalSequences(text).replace(/\s+/g, " ").trim();
	return clean || undefined;
}

/** Keep generated or manually supplied session names on one safe footer line. */
export function formatSessionLabel(name: string | undefined): string | undefined {
	if (typeof name !== "string") return undefined;
	const cleaned = stripTerminalSequences(name)
		.replace(/[\x00-\x1f\x7f]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return cleaned || undefined;
}

function contextToneForPercent(percent: number | null): "muted" | "success" | "warning" | "error" {
	if (percent === null || !Number.isFinite(percent)) return "muted";
	if (percent >= 90) return "error";
	if (percent >= 70) return "warning";
	return "success";
}

function buildContextSegment(
	context: StatusSnapshot["context"],
	compactions: number,
	barWidth: number,
): StatusSegment {
	const compSuffix = Number.isFinite(compactions) && compactions > 0 ? ` ↻${Math.floor(compactions)}` : "";
	if (!context || context.percent === null || !Number.isFinite(context.percent)) {
		const text = `—%${compSuffix}`;
		return { id: "context", text, tone: "dim", priority: 1, zone: "right" };
	}

	const pct = Math.max(0, Math.min(100, Math.round(context.percent)));
	const tone = contextToneForPercent(pct);
	const filled = barWidth > 0 ? Math.max(0, Math.min(barWidth, Math.round((pct / 100) * barWidth))) : 0;
	const empty = Math.max(0, barWidth - filled);
	const barStr = barWidth > 0 ? `${"━".repeat(filled)}${"━".repeat(empty)} ` : "";
	const hasCounts =
		context.tokens !== null &&
		Number.isFinite(context.tokens) &&
		context.windowSize !== null &&
		Number.isFinite(context.windowSize) &&
		context.windowSize > 0;
	const label = hasCounts
		? `${formatTokenCount(context.tokens!)}/${formatTokenCount(context.windowSize!)} (${pct}%)`
		: `${pct}%`;
	const text = `${barStr}${label}${compSuffix}`;

	const spans: StatusSpan[] = [];
	if (filled > 0) spans.push({ text: "━".repeat(filled), tone });
	if (empty > 0) spans.push({ text: "━".repeat(empty), tone: "dim" });
	spans.push({ text: `${barWidth > 0 ? " " : ""}${label}${compSuffix}`, tone });

	return { id: "context", text, tone, priority: 1, zone: "right", spans };
}

function buildGitSegments(git: GitSnapshot | null, branchMaxLength: number): StatusSegment[] {
	if (!git) return [];
	const segments: StatusSegment[] = [];

	let refLabel = "";
	if (git.branch && git.branch.trim().length > 0) {
		refLabel = truncateBranchName(git.branch.trim(), branchMaxLength);
	} else if (git.detachedSha && git.detachedSha.trim().length > 0) {
		refLabel = `@${git.detachedSha.trim().slice(0, 7)}`;
	}

	if (refLabel) {
		const wtBadge = git.linkedWorktree ? " [wt]" : "";
		segments.push({
			id: "branch",
			text: `⎇ ${refLabel}${wtBadge}`,
			tone: "accent",
			priority: 1,
			zone: "left",
		});
	}

	const counters: StatusSpan[] = [];
	if (git.staged > 0) counters.push({ text: `●${git.staged}`, tone: "success" });
	if (git.unstaged > 0) counters.push({ text: `~${git.unstaged}`, tone: "warning" });
	if (git.untracked > 0) counters.push({ text: `U${git.untracked}`, tone: "muted" });
	if (git.ahead > 0) counters.push({ text: `↑${git.ahead}`, tone: "cyan" });
	if (git.behind > 0) counters.push({ text: `↓${git.behind}`, tone: "error" });

	if (counters.length > 0) {
		const spans: StatusSpan[] = [];
		counters.forEach((span, idx) => {
			if (idx > 0) spans.push({ text: " ", tone: "dim" });
			spans.push(span);
		});
		segments.push({
			id: "git-dirty",
			text: spans.map((s) => s.text).join(""),
			tone: "muted",
			priority: 3,
			zone: "left",
			spans,
		});
	}

	return segments;
}

export function planStatusBar(
	snapshot: StatusSnapshot,
	_rawWidth?: number,
	config: StatusBarConfig = DEFAULT_STATUS_BAR_CONFIG,
): StatusBarPlan {
	const cfg = config ?? DEFAULT_STATUS_BAR_CONFIG;
	const segCfg = cfg.segments ?? DEFAULT_STATUS_BAR_CONFIG.segments;

	const dirName = snapshot.cwd ? (basename(snapshot.cwd) || snapshot.cwd) : "";
	const sessionLabel = formatSessionLabel(snapshot.sessionName);
	const transientHint = normalizeHintText(snapshot.transientHint);
	const leftIdentity: StatusSegment[] = [];
	if (transientHint) {
		leftIdentity.push({ id: "transient-hint", text: transientHint, tone: "muted", priority: 1, zone: "left" });
	} else {
		if (segCfg.dir && dirName) {
			leftIdentity.push({ id: "dir", text: dirName, tone: "cyan", priority: 3, zone: "left" });
		}
		if (segCfg.git) {
			leftIdentity.push(...buildGitSegments(snapshot.git, cfg.branchMaxLength));
		}
		if (sessionLabel) {
			leftIdentity.push({ id: "session", text: sessionLabel, tone: "muted", priority: 4, zone: "left" });
		}
	}

	if (segCfg.statuses && Array.isArray(snapshot.statuses)) {
		const rank = (priority: StatusPill["priority"]): number =>
			priority === "alert" ? 0 : priority === "high" ? 1 : 2;
		const sorted = [...snapshot.statuses].sort((a, b) => rank(a.priority) - rank(b.priority));
		for (const pill of sorted) {
			const clean = normalizePillText(pill.text);
			if (!clean) continue;
			const isAlert = pill.priority === "alert";
			const isHigh = pill.priority === "high";
			const tone: StatusTone = pill.tone ?? (isAlert ? "error" : isHigh ? "accent" : "muted");
			leftIdentity.push({
				id: `status-${pill.key}`,
				text: clean,
				tone,
				priority: isAlert || isHigh ? 1 : 3,
				zone: "left",
			});
		}
	}

	const modelZone: StatusSegment[] = [];
	if (segCfg.model && snapshot.model) {
		modelZone.push({ id: "model", text: snapshot.model, tone: "text", priority: 1, zone: "right" });
	}
	if (segCfg.thinking && snapshot.thinkingLevel) {
		const glyph = THINKING_GLYPHS[snapshot.thinkingLevel] ?? "◑";
		modelZone.push({
			id: "thinking",
			text: `${glyph} ${snapshot.thinkingLevel}`,
			tone: "cyan",
			priority: 2,
			zone: "right",
		});
	}

	const barWidth = cfg.compact ? 5 : 10;
	const telemetryZone: StatusSegment[] = [];
	const ctxBuilt = segCfg.context
		? buildContextSegment(snapshot.context, snapshot.totals?.compactions ?? 0, barWidth)
		: undefined;
	if (ctxBuilt) {
		telemetryZone.push(ctxBuilt);
	}
	if (segCfg.totals && snapshot.totals) {
		const inOut = `↑${formatTokenCount(snapshot.totals.input)} ↓${formatTokenCount(snapshot.totals.output)}`;
		const cost = formatCost(snapshot.totals.cost);
		telemetryZone.push({ id: "tokens", text: inOut, tone: "muted", priority: 4, zone: "right" });
		telemetryZone.push({ id: "cost", text: cost, tone: "muted", priority: 3, zone: "right" });
	}

	const toMetric = (seg: StatusSegment): SemanticMetricItem => ({
		id: seg.id,
		label: "",
		value: seg.text,
		tone: seg.tone,
		priority: seg.priority,
		spans: (seg.spans ?? [{ text: seg.text, tone: seg.tone }]).map((span) => ({ ...span })),
	});

	const semanticNode: SemanticNode = {
		kind: "metricsBar",
		wideThresholdCols: WIDE_THRESHOLD_COLS,
		narrowMode: cfg.narrowMode,
		items: leftIdentity.map(toMetric),
		right: [...modelZone, ...telemetryZone].map(toMetric),
	};

	return { semanticNodes: [semanticNode] };
}

export const STATUS_BAR_STORY_FIXTURES: Record<string, StatusBarStoryFixture> = Object.freeze({
	idle: {
		name: "idle",
		description: "Clean repository, idle session, low context usage",
		snapshot: {
			cwd: "/workspace/matt-pi",
			git: { branch: "main", linkedWorktree: false, staged: 0, unstaged: 0, untracked: 0, ahead: 0, behind: 0 },
			model: "claude-sonnet-4-6",
			thinkingLevel: "medium",
			context: { tokens: 24_000, windowSize: 200_000, percent: 12 },
			totals: { input: 12_400, output: 1_800, cost: 0.08, compactions: 0 },
			statuses: [],
		},
	},
	"streaming-pills": {
		name: "streaming-pills",
		description: "Active streaming with alert and normal extension status pills",
		snapshot: {
			cwd: "/workspace/matt-pi",
			git: { branch: "feat/status-bar", linkedWorktree: true, staged: 1, unstaged: 2, untracked: 0, ahead: 1, behind: 0 },
			model: "claude-opus-4-6",
			thinkingLevel: "high",
			context: { tokens: 156_000, windowSize: 200_000, percent: 78 },
			totals: { input: 42_000, output: 9_100, cost: 0.88, compactions: 0 },
			statuses: [
				{ key: "quota", text: "⚠ rate-limit 12s", priority: "alert" },
				{ key: "subagents", text: "subagents: 2 active", priority: "normal" },
				{ key: "todos", text: "todos: 3/5", priority: "normal" },
			],
		},
	},
	"context-warning-92": {
		name: "context-warning-92",
		description: "High context warning (92%) with compaction count",
		snapshot: {
			cwd: "/workspace/matt-pi",
			git: { branch: "main", linkedWorktree: false, staged: 0, unstaged: 4, untracked: 0, ahead: 0, behind: 0 },
			model: "claude-sonnet-4-6",
			thinkingLevel: "high",
			context: { tokens: 184_000, windowSize: 200_000, percent: 92 },
			totals: { input: 64_200, output: 14_800, cost: 1.24, compactions: 1 },
			statuses: [{ key: "quota", text: "⚠ rate-limit 12s", priority: "alert" }],
		},
	},
	"dirty-worktree": {
		name: "dirty-worktree",
		description: "Linked worktree with staged, unstaged, untracked, ahead, and behind counts",
		snapshot: {
			cwd: "/workspace/matt-pi",
			git: { branch: "lane/item-s1", linkedWorktree: true, staged: 3, unstaged: 5, untracked: 2, ahead: 2, behind: 1 },
			model: "gpt-5",
			thinkingLevel: "xhigh",
			context: { tokens: 90_000, windowSize: 200_000, percent: 45 },
			totals: { input: 28_000, output: 6_400, cost: 0.42, compactions: 0 },
			statuses: [{ key: "mcp", text: "MCP: 2 servers enabled", priority: "normal" }],
		},
	},
});

// ── Effectful Git Poller & Session Accounting ─────────────────────────────────

const STAGED_INDEX_STATES = new Set(["A", "M", "D", "R", "C", "U", "T"]);
const UNSTAGED_WORKTREE_STATES = new Set(["M", "D", "U", "A", "T"]);

export function parseGitPorcelainV2(output: string, linkedWorktree = false): GitSnapshot {
	const snap: GitSnapshot = {
		branch: null,
		detachedSha: null,
		linkedWorktree,
		staged: 0,
		unstaged: 0,
		untracked: 0,
		ahead: 0,
		behind: 0,
	};

	for (const line of output.split("\n")) {
		if (!line) continue;
		if (line.startsWith("# branch.oid ")) {
			const oid = line.slice("# branch.oid ".length).trim();
			if (oid && oid !== "(initial)") snap.detachedSha = oid;
			continue;
		}
		if (line.startsWith("# branch.head ")) {
			const head = line.slice("# branch.head ".length).trim();
			snap.branch = head && head !== "(detached)" ? head : null;
			continue;
		}
		if (line.startsWith("# branch.ab ")) {
			const ab = line.match(/^# branch\.ab \+(\d+) -(\d+)/);
			if (ab) {
				snap.ahead = Number(ab[1]);
				snap.behind = Number(ab[2]);
			}
			continue;
		}
		if (line.startsWith("#")) continue;

		if (line.startsWith("? ")) {
			snap.untracked++;
			continue;
		}
		const scored = line.match(/^(?:\d+|u) (..) /);
		const unscored = scored ?? line.match(/^(..) /);
		if (unscored) {
			const idx = unscored[1]![0]!;
			const wt = unscored[1]![1]!;
			if (STAGED_INDEX_STATES.has(idx)) snap.staged++;
			if (UNSTAGED_WORKTREE_STATES.has(wt)) snap.unstaged++;
		}
	}

	return snap;
}

interface RunningTotalsSessionManager {
	getRevision?: () => number;
	getSessionId?: () => string;
	getSessionName?: () => string | undefined;
	getLeafId?: () => string | null;
	getUsageTotals?: () => { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number };
	getCompactionCount?: () => number;
	getEntries?: () => readonly any[];
	getBranch?: () => readonly any[];
}

interface UsageShape {
	input?: number;
	output?: number;
	cost?: { total?: number };
}

function extractUsage(entry: any): UsageShape | undefined {
	if (!entry || typeof entry !== "object") return undefined;
	if (entry.type === "message" && entry.message?.usage) return entry.message.usage;
	if (entry.type === "custom" && entry.data?.usage) return entry.data.usage;
	if (entry.usage) return entry.usage;
	return undefined;
}

interface SessionAccountCache {
	entryCount: number;
	firstId: string | undefined;
	anchorId: string | undefined;
	totals: { input: number; output: number; cost: number };
	sessionName: string | undefined;
	contextKey: string;
	contextValue: ReturnType<ExtensionContext["getContextUsage"]>;
}

function readSessionTotals(
	ctx: ExtensionContext,
	cache: SessionAccountCache,
): { input: number; output: number; cost: number; compactions: number } {
	const sm = ctx.sessionManager as unknown as RunningTotalsSessionManager;
	const hasTotals = typeof sm.getUsageTotals === "function";
	const hasCompactions = typeof sm.getCompactionCount === "function";

	let input = 0;
	let output = 0;
	let cost = 0;

	if (hasTotals) {
		const t = sm.getUsageTotals!();
		input = t.input ?? 0;
		output = t.output ?? 0;
		cost = t.cost ?? 0;
	} else if (typeof sm.getEntries === "function") {
		const entries = sm.getEntries();
		if (entries.length === 0) {
			cache.entryCount = 0;
			cache.firstId = undefined;
			cache.anchorId = undefined;
			cache.totals = { input: 0, output: 0, cost: 0 };
			cache.sessionName = undefined;
		} else {
			const anchorMatch =
				cache.entryCount > 0 &&
				entries.length >= cache.entryCount &&
				entries[0]?.id === cache.firstId &&
				entries[cache.entryCount - 1]?.id === cache.anchorId;

			if (anchorMatch && entries.length === cache.entryCount) {
				input = cache.totals.input;
				output = cache.totals.output;
				cost = cache.totals.cost;
			} else if (anchorMatch && entries.length > cache.entryCount) {
				input = cache.totals.input;
				output = cache.totals.output;
				cost = cache.totals.cost;
				for (let i = cache.entryCount; i < entries.length; i++) {
					const e = entries[i];
					if (e?.type === "session_info" && typeof e.name === "string") {
						cache.sessionName = e.name;
					}
					const u = extractUsage(e);
					if (u) {
						input += u.input ?? 0;
						output += u.output ?? 0;
						cost += u.cost?.total ?? 0;
					}
				}
				cache.entryCount = entries.length;
				cache.anchorId = entries[entries.length - 1]?.id;
				cache.totals = { input, output, cost };
			} else {
				let latestName: string | undefined;
				for (const e of entries) {
					if (e?.type === "session_info" && typeof e.name === "string") {
						latestName = e.name;
					}
					const u = extractUsage(e);
					if (u) {
						input += u.input ?? 0;
						output += u.output ?? 0;
						cost += u.cost?.total ?? 0;
					}
				}
				cache.entryCount = entries.length;
				cache.firstId = entries[0]?.id;
				cache.anchorId = entries[entries.length - 1]?.id;
				cache.totals = { input, output, cost };
				cache.sessionName = latestName;
			}
		}
	}

	let compactions = 0;
	if (hasCompactions) {
		compactions = sm.getCompactionCount!() ?? 0;
	} else if (typeof sm.getBranch === "function") {
		const branch = sm.getBranch();
		if (Array.isArray(branch)) {
			compactions = branch.filter((e) => e?.type === "compaction").length;
		}
	}

	return { input, output, cost, compactions };
}

function readSessionName(ctx: ExtensionContext, cache: SessionAccountCache): string | undefined {
	const sm = ctx.sessionManager as unknown as RunningTotalsSessionManager | undefined;
	if (typeof sm?.getSessionName === "function") {
		return formatSessionLabel(sm.getSessionName());
	}
	return formatSessionLabel(cache.sessionName);
}

const PINNED_STATUS_KEYS = ["coordinator", "pi-automode"] as const;
const ALERT_STATUS_KEYS = new Set(["quota", "rate-limit"]);
const ALERT_TEXT_PATTERN = /⚠|error|limit|blocked/i;

function collectStatusPills(statusesMap: ReadonlyMap<string, string>): StatusPill[] {
	const pills: StatusPill[] = [];
	const pinnedSet = new Set<string>(PINNED_STATUS_KEYS);
	// Preserve ef81832e28 ordering: coordinator first, pi-automode second, then remaining keys in insertion order.
	const orderedEntries: Array<[string, string]> = [];
	for (const key of PINNED_STATUS_KEYS) {
		const text = statusesMap.get(key);
		if (text) orderedEntries.push([key, text]);
	}
	for (const [key, text] of statusesMap) {
		if (!text || pinnedSet.has(key)) continue;
		orderedEntries.push([key, text]);
	}

	for (const [key, text] of orderedEntries) {
		const clean = normalizePillText(text);
		if (!clean) continue;
		if (pinnedSet.has(key)) {
			const isManualOff = key === "pi-automode" && /\bmanual\b|○/u.test(clean);
			pills.push({
				key,
				text,
				priority: "high",
				tone: isManualOff ? "dim" : "accent",
			});
			continue;
		}
		const isAlert = ALERT_STATUS_KEYS.has(key) || ALERT_TEXT_PATTERN.test(clean);
		pills.push({
			key,
			text,
			priority: isAlert ? "alert" : "normal",
			tone: isAlert ? "error" : "muted",
		});
	}
	return pills;
}

function readContextSnapshot(
	ctx: ExtensionContext,
	cache: SessionAccountCache,
): StatusSnapshot["context"] {
	const sm = ctx.sessionManager as unknown as RunningTotalsSessionManager;
	let raw: ReturnType<ExtensionContext["getContextUsage"]>;
	if (typeof sm.getRevision === "function") {
		raw = ctx.getContextUsage?.();
	} else {
		const sessionId = sm.getSessionId?.() ?? "";
		const leafId = sm.getLeafId?.() ?? "";
		const modelId = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "";
		const key = `${sessionId}:${leafId}:${cache.entryCount}:${modelId}`;
		if (cache.contextKey !== key) {
			cache.contextKey = key;
			cache.contextValue = ctx.getContextUsage?.();
		}
		raw = cache.contextValue;
	}
	if (!raw || raw.tokens === null || raw.tokens === undefined || !raw.contextWindow || raw.contextWindow <= 0) {
		return null;
	}
	const percent = raw.percent ?? (raw.tokens / raw.contextWindow) * 100;
	return { tokens: raw.tokens, windowSize: raw.contextWindow, percent };
}

type FooterDataProviderLike = {
	getGitBranch?: () => string | null;
	getExtensionStatuses?: () => ReadonlyMap<string, string>;
	getTransientHint?: () => string | undefined;
	setTransientHint?: (text: string, durationMs?: number) => void;
	onBranchChange?: (callback: () => void) => () => void;
};

export function registerFooter(pi: ExtensionAPI): void {
	const config = loadStatusBarConfig();
	let disposed = false;
	let activeCtx: ExtensionContext | undefined;

	let statusPills = new Map<string, string>();
	let clearedStatusKeys = new Set<string>();
	let wrappedUI: ExtensionContext["ui"] | undefined;
	let originalSetStatus: ExtensionContext["ui"]["setStatus"] | undefined;

	let activeFooterData: FooterDataProviderLike | undefined;
	let footerDataUI: ExtensionContext["ui"] | undefined;
	let branchUnsub: (() => void) | undefined;
	let wrappedFooterData: FooterDataProviderLike | undefined;
	let originalSetTransientHint: FooterDataProviderLike["setTransientHint"] | undefined;
	let attachingFooterData = false;
	let primedFooterBranch = false;
	let lastEmittedHint: string | undefined;

	let gitSnapshot: GitSnapshot | null | undefined; // undefined = cold (not yet polled)
	let linkedWorktreeCache: boolean | undefined;
	let gitInFlight = false;
	let gitPending = false;
	let gitPendingImmediate = false;
	let gitPollGen = 0;
	let gitDebounceTimer: ReturnType<typeof setTimeout> | undefined;
	let gitImmediatePending = false;
	let lastGitCwd: string | undefined;

	const accountCache: SessionAccountCache = {
		entryCount: 0,
		firstId: undefined,
		anchorId: undefined,
		totals: { input: 0, output: 0, cost: 0 },
		sessionName: undefined,
		contextKey: "",
		contextValue: undefined,
	};

	function drainPendingGitPoll(): void {
		if (disposed || !gitPending) return;
		const immediate = gitPendingImmediate;
		gitPending = false;
		gitPendingImmediate = false;
		const cwd = activeCtx?.cwd || process.cwd();
		if (immediate) runGitPoll(cwd);
		else scheduleDebouncedGitPoll(cwd);
	}

	function runGitPoll(cwd: string): void {
		if (disposed || gitInFlight) {
			if (!disposed) gitPending = true;
			return;
		}
		const gen = gitPollGen;
		gitInFlight = true;
		gitPending = false;
		gitPendingImmediate = false;
		lastGitCwd = cwd;

		execFile("git", GIT_STATUS_ARGS, { cwd, timeout: GIT_TIMEOUT_MS, encoding: "utf8" }, (err, stdout) => {
			if (disposed || gen !== gitPollGen) {
				gitInFlight = false;
				if (!disposed && gitPending) drainPendingGitPoll();
				return;
			}
			if (err) {
				gitSnapshot = null;
				gitInFlight = false;
				onGitUpdated();
				return;
			}
			const statusOut = typeof stdout === "string" ? stdout : "";
			if (linkedWorktreeCache !== undefined) {
				gitSnapshot = parseGitPorcelainV2(statusOut, linkedWorktreeCache);
				gitInFlight = false;
				onGitUpdated();
				return;
			}
			execFile("git", GIT_WORKTREE_ARGS, { cwd, timeout: GIT_TIMEOUT_MS, encoding: "utf8" }, (wtErr, wtOut) => {
				gitInFlight = false;
				if (disposed) return;
				if (gen !== gitPollGen) {
					if (gitPending) drainPendingGitPoll();
					return;
				}
				let isWt = false;
				if (!wtErr && typeof wtOut === "string") {
					const lines = wtOut.trim().split("\n");
					if (lines.length >= 2) {
						isWt = resolve(cwd, lines[0]!.trim()) !== resolve(cwd, lines[1]!.trim());
					}
				}
				linkedWorktreeCache = isWt;
				gitSnapshot = parseGitPorcelainV2(statusOut, isWt);
				onGitUpdated();
			});
		});
	}

	function onGitUpdated(): void {
		if (disposed) return;
		// Prime FooterDataProvider's branch baseline off the cold render frame so the
		// very first external `git checkout` fires `onBranchChange()`.
		if (!primedFooterBranch && activeFooterData && typeof activeFooterData.getGitBranch === "function") {
			primedFooterBranch = true;
			try {
				activeFooterData.getGitBranch();
			} catch {
				// Ignore provider errors when priming branch watcher baseline.
			}
		}
		drainPendingGitPoll();
		if (activeCtx && isSemanticActive(activeCtx)) emitSemantic(activeCtx);
	}

	function scheduleColdGitPoll(cwd: string): void {
		if (disposed) return;
		if (gitInFlight) {
			gitPending = true;
			gitPendingImmediate = true;
			return;
		}
		if (gitImmediatePending) return;
		gitImmediatePending = true;
		setImmediate(() => {
			if (!gitImmediatePending) return;
			gitImmediatePending = false;
			if (!disposed) runGitPoll(cwd);
		});
	}

	function triggerImmediateGitPoll(cwd: string): void {
		if (disposed) return;
		gitImmediatePending = false;
		if (gitDebounceTimer !== undefined) {
			clearTimeout(gitDebounceTimer);
			gitDebounceTimer = undefined;
		}
		if (gitInFlight) {
			gitPending = true;
			gitPendingImmediate = true;
			return;
		}
		runGitPoll(cwd);
	}

	function scheduleDebouncedGitPoll(cwd: string): void {
		if (disposed) return;
		if (gitInFlight) {
			gitPending = true;
			return;
		}
		if (gitDebounceTimer !== undefined) {
			clearTimeout(gitDebounceTimer);
		}
		gitDebounceTimer = setTimeout(() => {
			gitDebounceTimer = undefined;
			if (!disposed) runGitPoll(cwd);
		}, GIT_DEBOUNCE_MS);
	}

	function isSemanticActive(ctx: ExtensionContext): boolean {
		return Boolean(ctx.hasUI && typeof ctx.ui?.setSemanticSurface === "function");
	}

	function readTransientHint(): string | undefined {
		return normalizeHintText(activeFooterData?.getTransientHint?.());
	}

	function readMergedStatuses(): ReadonlyMap<string, string> {
		const merged = new Map<string, string>();
		const fromHost = activeFooterData?.getExtensionStatuses?.();
		if (fromHost) {
			for (const [key, text] of fromHost) {
				if (text && !clearedStatusKeys.has(key)) {
					merged.set(key, text);
				}
			}
		}
		for (const [key, text] of statusPills) {
			if (text) merged.set(key, text);
		}
		return merged;
	}

	function observeStatuses(ctx: ExtensionContext): void {
		if (wrappedUI === ctx.ui) return;
		if (wrappedUI && originalSetStatus) wrappedUI.setStatus = originalSetStatus;
		wrappedUI = ctx.ui;
		originalSetStatus = typeof ctx.ui.setStatus === "function" ? ctx.ui.setStatus : undefined;
		if (!originalSetStatus) return;
		const setStatus = originalSetStatus;
		ctx.ui.setStatus = (key, text) => {
			setStatus.call(ctx.ui, key, text);
			if (text) {
				clearedStatusKeys.delete(key);
				statusPills.set(key, text);
			} else {
				statusPills.delete(key);
				if (activeFooterData?.getExtensionStatuses?.().has(key)) {
					clearedStatusKeys.add(key);
				} else {
					clearedStatusKeys.delete(key);
				}
			}
			const currentCtx = activeCtx;
			if (currentCtx?.ui === ctx.ui && !disposed && isSemanticActive(currentCtx)) emitSemantic(currentCtx);
		};
	}

	function unbindFooterData(): void {
		branchUnsub?.();
		branchUnsub = undefined;
		if (wrappedFooterData && originalSetTransientHint) {
			try {
				wrappedFooterData.setTransientHint = originalSetTransientHint;
			} catch {
				// Ignore read-only/frozen footerData providers.
			}
		}
		wrappedFooterData = undefined;
		originalSetTransientHint = undefined;
		activeFooterData = undefined;
		primedFooterBranch = false;
	}

	function bindFooterData(footerData: FooterDataProviderLike): void {
		if (activeFooterData === footerData) return;
		unbindFooterData();
		activeFooterData = footerData;

		if (typeof footerData.setTransientHint === "function") {
			const origSetHint = footerData.setTransientHint;
			try {
				footerData.setTransientHint = (text: string, durationMs?: number) => {
					origSetHint.call(footerData, text, durationMs);
					const currentCtx = activeCtx;
					if (currentCtx && !disposed && isSemanticActive(currentCtx)) {
						emitSemantic(currentCtx);
					}
				};
				wrappedFooterData = footerData;
				originalSetTransientHint = origSetHint;
			} catch {
				// Read-only/frozen provider; hint will still be read on branch/lifecycle updates.
			}
		}

		if (typeof footerData.onBranchChange === "function") {
			branchUnsub = footerData.onBranchChange(() => {
				if (disposed) return;
				const currentCtx = activeCtx;
				if (!currentCtx) return;
				const cwd = currentCtx.cwd || process.cwd();
				const nextHint = readTransientHint();
				const hintChanged = nextHint !== lastEmittedHint;
				const providerBranch = typeof footerData.getGitBranch === "function" ? footerData.getGitBranch() : undefined;
				const currentBranch = gitSnapshot
					? (gitSnapshot.branch ?? (gitSnapshot.detachedSha ? "detached" : null))
					: undefined;
				const branchChanged = providerBranch !== undefined && providerBranch !== currentBranch;

				if (branchChanged) {
					linkedWorktreeCache = undefined;
					if (providerBranch === null) {
						gitSnapshot = null;
					} else if (providerBranch !== "detached") {
						gitSnapshot = gitSnapshot
							? { ...gitSnapshot, branch: providerBranch, detachedSha: null }
							: {
								branch: providerBranch,
								detachedSha: null,
								linkedWorktree: false,
								staged: 0,
								unstaged: 0,
								untracked: 0,
								ahead: 0,
								behind: 0,
							};
					}
				}

				if (isSemanticActive(currentCtx)) emitSemantic(currentCtx);
				if (!hintChanged || branchChanged) {
					linkedWorktreeCache = undefined;
					triggerImmediateGitPoll(cwd);
				}
			});
		}

		if (!attachingFooterData && !disposed && activeCtx && isSemanticActive(activeCtx)) {
			emitSemantic(activeCtx);
		}
	}

	function attachFooterData(ctx: ExtensionContext): void {
		if (footerDataUI === ctx.ui) return;
		if (typeof ctx.ui.setFooter !== "function") return;
		footerDataUI = ctx.ui;
		attachingFooterData = true;
		try {
			ctx.ui.setFooter((_tui, _theme, footerData) => {
				bindFooterData(footerData as FooterDataProviderLike);
				return {
					render(): string[] {
						return [];
					},
					invalidate() {},
					dispose() {},
				};
			});
		} finally {
			attachingFooterData = false;
		}
	}

	function buildSnapshot(ctx: ExtensionContext): StatusSnapshot {
		const transientHint = readTransientHint();
		const totals = readSessionTotals(ctx, accountCache);
		const sessionName = readSessionName(ctx, accountCache);
		return {
			cwd: ctx.cwd || process.cwd(),
			git: gitSnapshot ?? null,
			...(sessionName ? { sessionName } : {}),
			model: ctx.model?.id ?? "no-model",
			thinkingLevel: pi.getThinkingLevel?.() ?? "off",
			context: readContextSnapshot(ctx, accountCache),
			totals,
			statuses: collectStatusPills(readMergedStatuses()),
			...(transientHint ? { transientHint } : {}),
		};
	}

	function emitSemantic(ctx: ExtensionContext): void {
		if (disposed || !isSemanticActive(ctx)) return;
		const snapshot = buildSnapshot(ctx);
		lastEmittedHint = snapshot.transientHint;
		const plan = planStatusBar(snapshot, undefined, config);
		ctx.ui.setSemanticSurface!("status-bar", "footer", plan.semanticNodes[0]);
	}

	function cleanup(): void {
		disposed = true;
		gitPollGen++;
		activeCtx = undefined;
		if (wrappedUI && originalSetStatus) {
			wrappedUI.setStatus = originalSetStatus;
			wrappedUI = undefined;
			originalSetStatus = undefined;
		}
		unbindFooterData();
		footerDataUI = undefined;
		statusPills = new Map();
		clearedStatusKeys = new Set();
		lastEmittedHint = undefined;
		lastGitCwd = undefined;
		gitSnapshot = undefined;
		linkedWorktreeCache = undefined;
		gitPending = false;
		gitPendingImmediate = false;
		gitImmediatePending = false;
		if (gitDebounceTimer !== undefined) {
			clearTimeout(gitDebounceTimer);
			gitDebounceTimer = undefined;
		}
		accountCache.sessionId = undefined;
		accountCache.leafId = undefined;
		accountCache.entryCount = 0;
		accountCache.firstId = undefined;
		accountCache.anchorId = undefined;
		accountCache.totals = { input: 0, output: 0, cost: 0 };
		accountCache.sessionName = undefined;
		accountCache.contextKey = "";
		accountCache.contextValue = undefined;
	}

	pi.on("session_start", (_event, ctx) => {
		disposed = false;
		activeCtx = ctx;
		gitPollGen++;
		gitPending = false;
		gitPendingImmediate = false;
		gitImmediatePending = false;
		if (gitDebounceTimer !== undefined) {
			clearTimeout(gitDebounceTimer);
			gitDebounceTimer = undefined;
		}
		gitSnapshot = undefined;
		linkedWorktreeCache = undefined;
		if (!isSemanticActive(ctx)) return;
		observeStatuses(ctx);
		attachFooterData(ctx);
		emitSemantic(ctx);
		scheduleColdGitPoll(ctx.cwd || process.cwd());
	});

	for (const ev of ["turn_end", "agent_end", "model_select", "session_compact", "session_tree", "thinking_level_select", "session_info_changed"] as const) {
		pi.on(ev, (_event, ctx) => {
			activeCtx = ctx;
			if (!isSemanticActive(ctx)) return;
			observeStatuses(ctx);
			attachFooterData(ctx);
			const cwd = ctx.cwd || process.cwd();
			if (ev === "turn_end" || ev === "agent_end") {
				scheduleDebouncedGitPoll(cwd);
			}
			emitSemantic(ctx);
		});
	}

	pi.on("session_shutdown", (_event, ctx) => {
		if (footerDataUI === ctx.ui && typeof ctx.ui?.setFooter === "function") {
			ctx.ui.setFooter(undefined);
		}
		if (isSemanticActive(ctx)) {
			ctx.ui.setSemanticSurface!("status-bar", "footer", undefined);
		}
		cleanup();
	});
}

export default registerFooter;
