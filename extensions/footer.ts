/**
 * Purpose-built matt-pi status bar extension.
 *
 * Architecture and invariants: docs/reference/status-bar.md
 *
 * Pure layout planner (`planStatusBar`) + debounced async git poller +
 * dual-target emitter (`setSemanticSurface` for pi-native-tui, calm 24-bit
 * ANSI `setFooter` fallback for classic Pi).
 */

import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext, SemanticMetricItem, SemanticNode } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

export type NarrowMode = "collapse" | "wrap";
export type StatusTone = "text" | "muted" | "dim" | "accent" | "cyan" | "success" | "warning" | "error";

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
	priority?: "alert" | "normal";
}

export interface StatusSnapshot {
	cwd: string;
	git: GitSnapshot | null;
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

export interface StatusRow {
	left: StatusSegment[];
	right: StatusSegment[];
}

export interface StatusBarPlan {
	rows: StatusRow[];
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

const PALETTE: Record<StatusTone, readonly [number, number, number]> = {
	text: [216, 222, 233],
	muted: [127, 136, 158],
	dim: [86, 95, 137],
	accent: [122, 162, 247],
	cyan: [125, 207, 255],
	success: [158, 206, 106],
	warning: [224, 175, 104],
	error: [247, 118, 142],
};

function defaultColorize(tone: StatusTone, text: string): string {
	if (!text) return "";
	const [r, g, b] = PALETTE[tone] ?? PALETTE.text;
	return `\x1b[38;2;${r};${g};${b}m${text}\x1b[39m`;
}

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
): { segment: StatusSegment; semanticValue: string; tone: "muted" | "success" | "warning" | "error" } {
	const compSuffix = Number.isFinite(compactions) && compactions > 0 ? ` ↻${Math.floor(compactions)}` : "";
	if (!context || context.percent === null || !Number.isFinite(context.percent)) {
		const text = `—%${compSuffix}`;
		return {
			segment: { id: "context", text, tone: "dim", priority: 1, zone: "right" },
			semanticValue: text,
			tone: "muted",
		};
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

	return {
		segment: { id: "context", text, tone, priority: 1, zone: "right", spans },
		semanticValue: text,
		tone,
	};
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

function segmentsWidth(segs: StatusSegment[]): number {
	if (segs.length === 0) return 0;
	let w = 0;
	for (let i = 0; i < segs.length; i++) {
		if (i > 0) w += 3; // " · "
		w += visibleWidth(segs[i]!.text);
	}
	return w;
}

function rowFitsWidth(row: StatusRow, width: number): boolean {
	const lw = segmentsWidth(row.left);
	const rw = segmentsWidth(row.right);
	if (lw > 0 && rw > 0) return lw + 2 + rw <= width;
	return Math.max(lw, rw) <= width;
}

function dropLowestPriority(segments: StatusSegment[]): boolean {
	let maxPriority = -1;
	let dropIdx = -1;
	for (let i = segments.length - 1; i >= 0; i--) {
		const p = segments[i]!.priority;
		if (p > 1 && p > maxPriority) {
			maxPriority = p;
			dropIdx = i;
		}
	}
	if (dropIdx >= 0) {
		segments.splice(dropIdx, 1);
		return true;
	}
	return false;
}

function collapseRowToWidth(row: StatusRow, width: number, context: StatusSnapshot["context"], compactions: number): StatusRow {
	const left = [...row.left];
	const right = [...row.right];
	const current: StatusRow = { left, right };

	if (rowFitsWidth(current, width)) return current;

	// Shrink context bar from 10 -> 5 -> 0 before dropping priority-1/2 items
	for (const barWidth of [5, 0]) {
		const ctxIdx = right.findIndex((s) => s.id === "context");
		if (ctxIdx >= 0) {
			right[ctxIdx] = buildContextSegment(context, compactions, barWidth).segment;
			if (rowFitsWidth(current, width)) return current;
		}
	}

	while (!rowFitsWidth(current, width)) {
		const lw = segmentsWidth(left);
		const rw = segmentsWidth(right);
		// Prefer dropping from the wider zone first, or whichever has droppable items
		const dropped = lw >= rw
			? dropLowestPriority(left) || dropLowestPriority(right)
			: dropLowestPriority(right) || dropLowestPriority(left);
		if (!dropped) break;
	}

	return current;
}

function wrapSegmentsIntoRows(segments: StatusSegment[], width: number): StatusRow[] {
	if (segments.length === 0) return [];
	const rows: StatusRow[] = [];
	let current: StatusSegment[] = [];

	for (const seg of segments) {
		const candidate = [...current, seg];
		if (current.length > 0 && segmentsWidth(candidate) > width) {
			rows.push({ left: current, right: [] });
			current = [seg];
		} else {
			current = candidate;
		}
	}
	if (current.length > 0) {
		rows.push({ left: current, right: [] });
	}
	return rows;
}

export function planStatusBar(
	snapshot: StatusSnapshot,
	rawWidth: number,
	config: StatusBarConfig = DEFAULT_STATUS_BAR_CONFIG,
): StatusBarPlan {
	const width = Math.max(1, Math.floor(Number.isFinite(rawWidth) ? rawWidth : 80));
	const cfg = config ?? DEFAULT_STATUS_BAR_CONFIG;
	const segCfg = cfg.segments ?? DEFAULT_STATUS_BAR_CONFIG.segments;

	const dirName = snapshot.cwd ? (basename(snapshot.cwd) || snapshot.cwd) : "";
	const leftIdentity: StatusSegment[] = [];
	if (segCfg.dir && dirName) {
		leftIdentity.push({ id: "dir", text: dirName, tone: "cyan", priority: 3, zone: "left" });
	}
	if (segCfg.git) {
		leftIdentity.push(...buildGitSegments(snapshot.git, cfg.branchMaxLength));
	}

	if (segCfg.statuses && Array.isArray(snapshot.statuses)) {
		const sorted = [...snapshot.statuses].sort((a, b) => {
			const pa = a.priority === "alert" ? 0 : 1;
			const pb = b.priority === "alert" ? 0 : 1;
			return pa - pb;
		});
		for (const pill of sorted) {
			const clean = normalizePillText(pill.text);
			if (!clean) continue;
			const isAlert = pill.priority === "alert";
			leftIdentity.push({
				id: `status-${pill.key}`,
				text: clean,
				tone: isAlert ? "error" : "muted",
				priority: isAlert ? 1 : 3,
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
		telemetryZone.push(ctxBuilt.segment);
	}
	if (segCfg.totals && snapshot.totals) {
		const inOut = `↑${formatTokenCount(snapshot.totals.input)} ↓${formatTokenCount(snapshot.totals.output)}`;
		const cost = formatCost(snapshot.totals.cost);
		telemetryZone.push({ id: "tokens", text: inOut, tone: "muted", priority: 4, zone: "right" });
		telemetryZone.push({ id: "cost", text: cost, tone: "muted", priority: 3, zone: "right" });
	}

	// Build semantic metricsBar node from full logical zones
	const semanticItems: SemanticMetricItem[] = [
		...leftIdentity,
		...modelZone,
	].map((seg) => ({
		id: seg.id,
		label: "",
		value: seg.text,
		tone: seg.tone === "error" ? "error" : seg.tone === "warning" ? "warning" : seg.tone === "success" ? "success" : seg.tone === "accent" || seg.tone === "cyan" ? "accent" : "muted",
	}));

	const semanticRight: SemanticMetricItem[] = [];
	if (ctxBuilt) {
		semanticRight.push({
			id: "context",
			label: "",
			value: ctxBuilt.semanticValue,
			tone: ctxBuilt.tone,
		});
	}
	if (segCfg.totals && snapshot.totals) {
		semanticRight.push({
			id: "totals",
			label: "",
			value: `↑${formatTokenCount(snapshot.totals.input)} ↓${formatTokenCount(snapshot.totals.output)} ${formatCost(snapshot.totals.cost)}`,
			tone: "muted",
		});
	}

	const semanticNodes: SemanticNode[] = [
		{ kind: "metricsBar", items: semanticItems, right: semanticRight },
	];

	// Adaptive 1-to-2 row layout
	let rows: StatusRow[];
	if (width >= WIDE_THRESHOLD_COLS) {
		const singleRow: StatusRow = {
			left: leftIdentity,
			right: [...modelZone, ...telemetryZone],
		};
		rows = [collapseRowToWidth(singleRow, width, snapshot.context, snapshot.totals?.compactions ?? 0)];
	} else {
		const row1: StatusRow = { left: leftIdentity, right: [] };
		const row2: StatusRow = { left: modelZone, right: telemetryZone };
		if (cfg.narrowMode === "wrap") {
			rows = [
				...wrapSegmentsIntoRows(row1.left, width),
				...wrapSegmentsIntoRows([...row2.left, ...row2.right], width),
			];
			if (rows.length === 0) rows = [{ left: [], right: [] }];
		} else {
			rows = [
				collapseRowToWidth(row1, width, snapshot.context, snapshot.totals?.compactions ?? 0),
				collapseRowToWidth(row2, width, snapshot.context, snapshot.totals?.compactions ?? 0),
			];
		}
	}

	return { rows, semanticNodes };
}

function renderSegment(seg: StatusSegment, colorize: (tone: StatusTone, text: string) => string): string {
	if (seg.spans && seg.spans.length > 0) {
		return seg.spans.map((sp) => colorize(sp.tone, sp.text)).join("");
	}
	return colorize(seg.tone, seg.text);
}

function joinSegments(segs: StatusSegment[], colorize: (tone: StatusTone, text: string) => string): string {
	if (segs.length === 0) return "";
	const sep = colorize("dim", " · ");
	return segs.map((s) => renderSegment(s, colorize)).join(sep);
}

export function renderStatusBarAnsi(
	rows: StatusRow[],
	rawWidth: number,
	colorize: (tone: StatusTone, text: string) => string = defaultColorize,
): string[] {
	const width = Math.max(1, Math.floor(Number.isFinite(rawWidth) ? rawWidth : 80));
	return rows.map((row) => {
		const leftStr = joinSegments(row.left, colorize);
		const rightStr = joinSegments(row.right, colorize);
		if (!leftStr && !rightStr) return "";
		if (!rightStr) return truncateToWidth(leftStr, width);
		if (!leftStr) {
			const rw = visibleWidth(rightStr);
			if (rw >= width) return truncateToWidth(rightStr, width);
			return `${" ".repeat(width - rw)}${rightStr}`;
		}
		const lw = visibleWidth(leftStr);
		const rw = visibleWidth(rightStr);
		if (lw + 2 + rw <= width) {
			return `${leftStr}${" ".repeat(width - lw - rw)}${rightStr}`;
		}
		return truncateToWidth(`${leftStr}  ${rightStr}`, width);
	});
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
const UNSTAGED_WORKTREE_STATES = new Set(["M", "D", "U", "A"]);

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
		const scored = line.match(/^\d+ (..) /);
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
					const u = extractUsage(entries[i]);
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
				for (const e of entries) {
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

function collectStatusPills(statusesMap: ReadonlyMap<string, string> | undefined): StatusPill[] {
	if (!statusesMap) return [];
	const pills: StatusPill[] = [];
	const priorityKeys = new Set(["coordinator", "pi-automode", "quota", "rate-limit"]);
	for (const [key, text] of statusesMap.entries()) {
		if (!text) continue;
		const isAlert = priorityKeys.has(key) || /⚠|error|limit|blocked/i.test(text);
		pills.push({ key, text, priority: isAlert ? "alert" : "normal" });
	}
	return pills;
}

export function registerFooter(pi: ExtensionAPI): void {
	const config = loadStatusBarConfig();
	let disposed = false;
	let activeCtx: ExtensionContext | undefined;
	let activeTui: { requestRender: () => void } | undefined;
	let activeFooterData: {
		onBranchChange: (cb: () => void) => () => void;
		getGitBranch: () => string | null;
		getExtensionStatuses: () => ReadonlyMap<string, string>;
	} | undefined;

	let gitSnapshot: GitSnapshot | null | undefined; // undefined = cold (not yet polled)
	let linkedWorktreeCache: boolean | undefined;
	let gitInFlight = false;
	let gitPending = false;
	let gitDebounceTimer: ReturnType<typeof setTimeout> | undefined;
	let gitImmediatePending = false;
	let branchUnsub: (() => void) | undefined;

	const accountCache: SessionAccountCache = {
		entryCount: 0,
		firstId: undefined,
		anchorId: undefined,
		totals: { input: 0, output: 0, cost: 0 },
		contextKey: "",
		contextValue: undefined,
	};

	function runGitPoll(cwd: string): void {
		if (disposed || gitInFlight) {
			if (!disposed) gitPending = true;
			return;
		}
		gitInFlight = true;
		gitPending = false;

		execFile("git", GIT_STATUS_ARGS, { cwd, timeout: GIT_TIMEOUT_MS, encoding: "utf8" }, (err, stdout) => {
			if (disposed) {
				gitInFlight = false;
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
		if (gitPending) {
			gitPending = false;
			scheduleDebouncedGitPoll(activeCtx?.cwd ?? process.cwd());
		}
		if (activeCtx && isSemanticActive(activeCtx)) {
			emitSemantic(activeCtx);
		} else {
			activeTui?.requestRender();
		}
	}

	function scheduleColdGitPoll(cwd: string): void {
		if (disposed || gitImmediatePending || gitInFlight) return;
		gitImmediatePending = true;
		setImmediate(() => {
			gitImmediatePending = false;
			if (!disposed) runGitPoll(cwd);
		});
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
		return Boolean(ctx.ui?.uiCapabilities?.semantic && typeof ctx.ui?.setSemanticSurface === "function");
	}

	function buildSnapshot(ctx: ExtensionContext): StatusSnapshot {
		const totals = readSessionTotals(ctx, accountCache);
		const context = readContextSnapshot(ctx, accountCache);
		const fallbackBranch = activeFooterData?.getGitBranch() ?? null;
		const git: GitSnapshot | null =
			gitSnapshot !== undefined
				? gitSnapshot
				: fallbackBranch
					? { branch: fallbackBranch, linkedWorktree: false, staged: 0, unstaged: 0, untracked: 0, ahead: 0, behind: 0 }
					: null;

		return {
			cwd: ctx.cwd || process.cwd(),
			git,
			model: ctx.model?.id ?? "no-model",
			thinkingLevel: pi.getThinkingLevel?.() ?? "off",
			context,
			totals,
			statuses: collectStatusPills(activeFooterData?.getExtensionStatuses()),
		};
	}

	function emitSemantic(ctx: ExtensionContext): void {
		if (disposed || !ctx.hasUI || !isSemanticActive(ctx)) return;
		const plan = planStatusBar(buildSnapshot(ctx), 120, config);
		ctx.ui.setSemanticSurface!("status-bar", "footer", plan.semanticNodes[0]);
	}

	function cleanup(): void {
		disposed = true;
		if (gitDebounceTimer !== undefined) {
			clearTimeout(gitDebounceTimer);
			gitDebounceTimer = undefined;
		}
		branchUnsub?.();
		branchUnsub = undefined;
	}

	pi.on("session_start", (_event, ctx) => {
		disposed = false;
		activeCtx = ctx;
		gitSnapshot = undefined;
		linkedWorktreeCache = undefined;
		if (!ctx.hasUI) return;

		if (isSemanticActive(ctx)) {
			emitSemantic(ctx);
			scheduleColdGitPoll(ctx.cwd || process.cwd());
			return;
		}

		ctx.ui.setFooter((tui, _theme, footerData) => {
			activeTui = tui;
			activeFooterData = footerData;
			branchUnsub?.();
			branchUnsub = footerData.onBranchChange(() => {
				scheduleDebouncedGitPoll(ctx.cwd || process.cwd());
				tui.requestRender();
			});

			return {
				render(width: number): string[] {
					try {
						if (gitSnapshot === undefined) {
							scheduleColdGitPoll(ctx.cwd || process.cwd());
						}
						const plan = planStatusBar(buildSnapshot(ctx), width, config);
						return renderStatusBarAnsi(plan.rows, width);
					} catch {
						return [];
					}
				},
				invalidate() {},
				dispose() {
					branchUnsub?.();
					branchUnsub = undefined;
					activeTui = undefined;
					activeFooterData = undefined;
				},
			};
		});
	});

	for (const ev of ["turn_end", "agent_end", "model_select", "session_compact", "session_tree", "session_switch"] as const) {
		pi.on(ev, (_event, ctx) => {
			activeCtx = ctx;
			if (!ctx.hasUI) return;
			if (ev === "turn_end" || ev === "agent_end") {
				scheduleDebouncedGitPoll(ctx.cwd || process.cwd());
			}
			if (isSemanticActive(ctx)) {
				emitSemantic(ctx);
			} else {
				activeTui?.requestRender();
			}
		});
	}

	pi.on("session_shutdown", (_event, ctx) => {
		if (ctx.hasUI && isSemanticActive(ctx)) {
			ctx.ui.setSemanticSurface!("status-bar", "footer", undefined);
		}
		cleanup();
	});
}

export default registerFooter;
