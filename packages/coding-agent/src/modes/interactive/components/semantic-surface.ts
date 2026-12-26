import type { Component, TuiMouseEvent } from "@earendil-works/pi-tui";
import { type KeyId, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type {
	SemanticAction,
	SemanticActionEvent,
	SemanticInputNode,
	SemanticListItem,
	SemanticMetricItem,
	SemanticNode,
	SemanticTone,
	SemanticTranscriptItem,
	SemanticTreeNode,
} from "../../../core/extensions/types.ts";

/** Theme surface needed by the pure renderer. `Theme` satisfies this structurally. */
export interface SemanticTheme {
	fg(token: string, text: string): string;
	bold(text: string): string;
}

/** A clickable region on a rendered line, in local (zero-based) cell coordinates. */
export interface SemanticHitTarget {
	actionId: string;
	targetId?: string;
	line: number;
	startCol: number;
	endCol: number;
}

export interface SemanticRenderResult {
	lines: string[];
	hitTargets: SemanticHitTarget[];
}

/** Optional live state that the effectful wrapper feeds into the pure renderer. */
export interface SemanticRenderState {
	/** First visible line index for `log` nodes; undefined means follow the tail (or head when followEnd is false). */
	logOffset?: number;
	/** Current values for `input`/`form` fields keyed by field id, overriding node values. */
	inputValues?: Record<string, string>;
	/** Field id that currently has keyboard focus. */
	focusedInputId?: string;
	/** Interactive picker filter query (frontend-local). */
	pickerFilter?: string;
	/** Active selection id for picker and list/tree rows (frontend-local). */
	selectedId?: string;
	/** The single log pane that receives `logOffset`; undefined applies it to every log. */
	logNode?: SemanticNode;
}

const SEPARATOR = "  ";
const DEFAULT_WIDE_THRESHOLD = 140;

/** Settled status-bar cyan (matches extensions/footer.ts); not a theme token. */
const CYAN_FG = "\x1b[38;2;125;207;255m";
const CYAN_RESET = "\x1b[39m";

const TONE_TOKEN: Record<Exclude<SemanticTone, "cyan">, string> = {
	muted: "muted",
	accent: "accent",
	warning: "warning",
	error: "error",
	success: "success",
	text: "text",
	dim: "dim",
};

function clampWidth(width: number): number {
	return Number.isFinite(width) && width >= 1 ? Math.floor(width) : 1;
}

function toneText(theme: SemanticTheme, tone: SemanticTone | undefined, text: string): string {
	if (tone === "cyan") return `${CYAN_FG}${text}${CYAN_RESET}`;
	return theme.fg(TONE_TOKEN[tone ?? "text"] ?? "text", text);
}

function clampLine(line: string, width: number): string {
	return visibleWidth(line) > width ? truncateToWidth(line, width, "") : line;
}

/** Case-insensitive fuzzy subsequence match: every query code point appears in order in the haystack. */
export function fuzzyMatch(query: string, haystack: string): boolean {
	const needle = [...query.toLowerCase()];
	let i = 0;
	for (const ch of haystack.toLowerCase()) {
		if (i < needle.length && ch === needle[i]) i++;
	}
	return i === needle.length;
}

/** Picker items that survive the filter; an empty query keeps every item. */
export function visiblePickerItems(items: SemanticListItem[], query: string): SemanticListItem[] {
	if (query.length === 0) return items;
	return items.filter((item) => fuzzyMatch(query, `${item.label} ${item.detail ?? ""} ${item.id}`));
}

/** Matches a normalized lowercase shortcut such as "enter", "escape", "ctrl+o", or "r" against raw terminal input. */
function matchSingleShortcut(rawPart: string, data: string): boolean {
	const trimmed = rawPart.trim();
	if (!trimmed) return false;
	if (trimmed.length === 1) {
		if (data === trimmed) return true;
		// Uppercase single-letter shortcuts (e.g. "X" in "x/X/ctrl+o") must stay case-sensitive.
		if (trimmed >= "A" && trimmed <= "Z") return matchesKey(data, `shift+${trimmed.toLowerCase()}` as KeyId);
		return matchesKey(data, trimmed as KeyId);
	}
	const normalized = trimmed.toLowerCase().replace(/^esc$/, "escape");
	return matchesKey(data, normalized as KeyId);
}

export function shortcutMatches(shortcut: string | undefined, data: string): boolean {
	if (!shortcut) return false;
	return shortcut.split("/").some((part) => matchSingleShortcut(part, data));
}

function metricText(theme: SemanticTheme, item: SemanticMetricItem): string {
	if (item.spans && item.spans.length > 0) {
		return item.spans.map((span) => toneText(theme, span.tone, span.text)).join("");
	}
	return `${theme.fg("muted", `${item.label} `)}${toneText(theme, item.tone, item.value)}`;
}

function metricPlain(item: SemanticMetricItem): string {
	if (item.spans && item.spans.length > 0) return item.spans.map((span) => span.text).join("");
	return `${item.label} ${item.value}`;
}

/** Drops the highest-priority-number items first until the plain-text row fits `width`. */
function fitMetrics(items: SemanticMetricItem[], width: number): SemanticMetricItem[] {
	const kept = [...items];
	const plainWidth = (list: SemanticMetricItem[]) =>
		list.reduce((sum, item, i) => sum + visibleWidth(metricPlain(item)) + (i > 0 ? SEPARATOR.length : 0), 0);
	while (kept.length > 1 && plainWidth(kept) > width) {
		let dropIndex = 0;
		for (let i = 1; i < kept.length; i++) {
			if ((kept[i].priority ?? 1) >= (kept[dropIndex].priority ?? 1)) dropIndex = i;
		}
		kept.splice(dropIndex, 1);
	}
	return kept;
}

/**
 * Lays out a metricsBar per docs/reference/status-bar.md. At or above the wide
 * threshold both sides share one row with priority collapse. Below it, with both
 * sides present, items go on row 1 and right on row 2; narrowMode "collapse" drops
 * the lowest-priority items per row, while "wrap" greedily wraps every item across
 * rows so none is dropped or repeated.
 */
function renderMetricsBar(
	node: Extract<SemanticNode, { kind: "metricsBar" }>,
	width: number,
	theme: SemanticTheme,
): SemanticRenderResult {
	const left = node.items ?? [];
	const right = node.right ?? [];
	if (left.length === 0 && right.length === 0) return { lines: [], hitTargets: [] };
	const wide = width >= (node.wideThresholdCols ?? DEFAULT_WIDE_THRESHOLD);
	const wrap = (node.narrowMode ?? "collapse") === "wrap";
	let lines: string[];
	if (!wide && wrap) {
		lines = [...wrapMetrics(left, width, theme), ...wrapMetrics(right, width, theme)];
	} else if (wide || left.length === 0 || right.length === 0) {
		lines = [singleMetricsRow(left, right, width, theme)];
	} else {
		lines = [
			clampLine(metricsText(theme, fitMetrics(left, width)), width),
			clampLine(metricsText(theme, fitMetrics(right, width)), width),
		];
	}
	return { lines, hitTargets: [] };
}

function metricsText(theme: SemanticTheme, items: SemanticMetricItem[]): string {
	return items.map((item) => metricText(theme, item)).join(SEPARATOR);
}

function dropLowestPriorityMetric(items: SemanticMetricItem[]): SemanticMetricItem[] {
	if (items.length <= 1) return items;
	let drop = 0;
	for (let i = 1; i < items.length; i++) {
		if ((items[i].priority ?? 5) >= (items[drop].priority ?? 5)) drop = i;
	}
	return [...items.slice(0, drop), ...items.slice(drop + 1)];
}

/** Left items and right items on one padded row, collapsing overflowing items by priority. */
function singleMetricsRow(
	left: SemanticMetricItem[],
	right: SemanticMetricItem[],
	width: number,
	theme: SemanticTheme,
): string {
	if (right.length === 0) return clampLine(metricsText(theme, fitMetrics(left, width)), width);
	if (left.length === 0) return clampLine(metricsText(theme, fitMetrics(right, width)), width);
	let keptLeft = [...left];
	let keptRight = [...right];
	for (;;) {
		const lw = visibleWidth(keptLeft.map(metricPlain).join(SEPARATOR));
		const rw = visibleWidth(keptRight.map(metricPlain).join(SEPARATOR));
		if (lw + 1 + rw <= width || (keptLeft.length <= 1 && keptRight.length <= 1)) break;
		if (keptRight.length > 1 && (keptLeft.length <= 1 || rw >= lw)) {
			keptRight = dropLowestPriorityMetric(keptRight);
		} else {
			keptLeft = dropLowestPriorityMetric(keptLeft);
		}
	}
	const leftText = metricsText(theme, keptLeft);
	const rightText = metricsText(theme, keptRight);
	const gap = " ".repeat(Math.max(1, width - visibleWidth(leftText) - visibleWidth(rightText)));
	return clampLine(`${leftText}${gap}${rightText}`, width);
}

/** Greedily packs items into rows no wider than width; never drops or repeats an item. */
function wrapMetrics(items: SemanticMetricItem[], width: number, theme: SemanticTheme): string[] {
	const rows: string[] = [];
	let cur: SemanticMetricItem[] = [];
	let curWidth = 0;
	for (const item of items) {
		const itemWidth = visibleWidth(metricPlain(item));
		let need = cur.length > 0 ? curWidth + SEPARATOR.length + itemWidth : itemWidth;
		if (cur.length > 0 && need > width) {
			rows.push(clampLine(metricsText(theme, cur), width));
			cur = [];
			need = itemWidth;
		}
		cur.push(item);
		curWidth = need;
	}
	if (cur.length > 0) rows.push(clampLine(metricsText(theme, cur), width));
	return rows;
}

function actionLabel(action: SemanticAction): string {
	return action.shortcut ? `[${action.shortcut} ${action.label}]` : `[${action.label}]`;
}

/** Appends a row of action buttons, recording a hit target per action. */
function actionRow(
	actions: SemanticAction[] | undefined,
	width: number,
	theme: SemanticTheme,
	line: number,
	targetId?: string,
): { row?: string; hitTargets: SemanticHitTarget[] } {
	if (!actions || actions.length === 0) return { hitTargets: [] };
	const hitTargets: SemanticHitTarget[] = [];
	let col = 0;
	const parts: string[] = [];
	for (const action of actions) {
		const label = actionLabel(action);
		const start = col;
		const end = Math.min(width, col + visibleWidth(label));
		hitTargets.push({ actionId: action.id, targetId, line, startCol: start, endCol: end });
		parts.push(theme.fg(action.destructive ? "error" : "accent", label));
		col += visibleWidth(label) + 1;
		parts.push(" ");
	}
	return { row: clampLine(parts.join("").trimEnd(), width), hitTargets };
}

function flattenTree(nodes: SemanticTreeNode[], depth: number, out: Array<{ node: SemanticTreeNode; depth: number }>) {
	for (const node of nodes) {
		out.push({ node, depth });
		if (node.children && node.expanded !== false) flattenTree(node.children, depth + 1, out);
	}
}

function renderTree(
	node: Extract<SemanticNode, { kind: "tree" }>,
	width: number,
	theme: SemanticTheme,
): SemanticRenderResult {
	const flat: Array<{ node: SemanticTreeNode; depth: number }> = [];
	flattenTree(node.nodes ?? [], 0, flat);
	const lines: string[] = [];
	const hitTargets: SemanticHitTarget[] = [];
	for (const { node: item, depth } of flat) {
		const marker = item.children && item.children.length > 0 ? (item.expanded === false ? "▸" : "▾") : "•";
		const indent = "  ".repeat(depth);
		const detail = item.detail ? ` ${theme.fg("muted", item.detail)}` : "";
		const status = item.status ? ` ${theme.fg("dim", item.status)}` : "";
		const left = `${indent}${toneText(theme, item.tone, `${marker} ${item.label}`)}${detail}${status}`;
		const meta = item.meta ? theme.fg("dim", item.meta) : "";
		const gap = meta ? " ".repeat(Math.max(1, width - visibleWidth(left) - visibleWidth(meta))) : "";
		lines.push(clampLine(`${left}${gap}${meta}`, width));
		const row = actionRow(item.actions, width, theme, lines.length - 1, item.id);
		if (row.row !== undefined) lines.push(row.row);
		for (const target of row.hitTargets) hitTargets.push({ ...target, line: lines.length - 1 });
	}
	const nodeActions = actionRow(node.actions, width, theme, lines.length);
	if (nodeActions.row !== undefined) {
		lines.push(nodeActions.row);
		hitTargets.push(...nodeActions.hitTargets);
	}
	return { lines, hitTargets };
}

function renderListItem(item: SemanticListItem, width: number, theme: SemanticTheme, marker: string): string {
	const prefix = item.icon
		? `  ${item.icon} `
		: item.checked !== undefined
			? `  ${item.checked ? "[x] " : "[ ] "}`
			: marker;
	const badge = item.badge ? ` ${theme.fg("accent", `(${item.badge})`)}` : "";
	const detail = item.detail ? ` ${theme.fg("muted", item.detail)}` : "";
	return clampLine(`${prefix}${toneText(theme, item.tone, item.label)}${badge}${detail}`, width);
}

function renderList(
	node: Extract<SemanticNode, { kind: "list" }>,
	width: number,
	theme: SemanticTheme,
	state: SemanticRenderState = {},
): SemanticRenderResult {
	const items = node.items ?? [];
	if (items.length === 0) return { lines: [], hitTargets: [] };
	const lines: string[] = [];
	const hitTargets: SemanticHitTarget[] = [];
	if (node.title) lines.push(clampLine(theme.bold(node.title), width));
	for (const item of items) {
		const selected = state.selectedId !== undefined && item.id === state.selectedId;
		lines.push(renderListItem(item, width, theme, selected ? "› " : "• "));
		const row = actionRow(item.actions, width, theme, lines.length, item.id);
		if (row.row !== undefined) lines.push(row.row);
		for (const target of row.hitTargets) hitTargets.push({ ...target, line: lines.length - 1 });
	}
	const nodeActions = actionRow(node.actions, width, theme, lines.length);
	if (nodeActions.row !== undefined) {
		lines.push(nodeActions.row);
		hitTargets.push(...nodeActions.hitTargets);
	}
	return { lines, hitTargets };
}

function renderTable(
	node: Extract<SemanticNode, { kind: "table" }>,
	width: number,
	theme: SemanticTheme,
): SemanticRenderResult {
	const columns = node.columns ?? [];
	const rows = node.rows ?? [];
	if (columns.length === 0 && rows.length === 0) return { lines: [], hitTargets: [] };
	const lines: string[] = [];
	const hitTargets: SemanticHitTarget[] = [];
	if (columns.length > 0) lines.push(clampLine(theme.bold(columns.join(" │ ")), width));
	for (const row of rows) {
		lines.push(clampLine(row.cells.join(" │ "), width));
		const actions = actionRow(row.actions, width, theme, lines.length, row.id);
		if (actions.row !== undefined) lines.push(actions.row);
		for (const target of actions.hitTargets) hitTargets.push({ ...target, line: lines.length - 1 });
	}
	const nodeActions = actionRow(node.actions, width, theme, lines.length);
	if (nodeActions.row !== undefined) {
		lines.push(nodeActions.row);
		hitTargets.push(...nodeActions.hitTargets);
	}
	return { lines, hitTargets };
}

function renderDiff(
	node: Extract<SemanticNode, { kind: "diff" }>,
	width: number,
	theme: SemanticTheme,
): SemanticRenderResult {
	const hunks = node.hunks ?? [];
	if (hunks.length === 0) return { lines: [], hitTargets: [] };
	const lines: string[] = [];
	if (node.title) lines.push(clampLine(theme.bold(node.title), width));
	for (const hunk of hunks) {
		const tone = hunk.startsWith("+") ? "success" : hunk.startsWith("-") ? "error" : "text";
		lines.push(clampLine(toneText(theme, tone, hunk), width));
	}
	return { lines, hitTargets: [] };
}

function offsetTargets(targets: SemanticHitTarget[], lineOffset: number): SemanticHitTarget[] {
	return targets.map((target) => ({ ...target, line: target.line + lineOffset }));
}

function renderPanel(
	node: Extract<SemanticNode, { kind: "panel" }>,
	width: number,
	theme: SemanticTheme,
	state: SemanticRenderState,
): SemanticRenderResult {
	const children = node.children ?? [];
	if (children.length === 0) return { lines: [], hitTargets: [] };
	const lines: string[] = [];
	const hitTargets: SemanticHitTarget[] = [];
	if (node.title) lines.push(clampLine(theme.bold(node.title), width));
	const top = lines.length;
	if (node.layout === "split" && children.length === 2 && width >= 80) {
		const leftWidth = Math.floor(width * 0.38);
		const rightWidth = width - leftWidth - 1;
		const left = renderNode(children[0], leftWidth, theme, state);
		const right = renderNode(children[1], rightWidth, theme, state);
		const rows = Math.max(left.lines.length, right.lines.length);
		for (let i = 0; i < rows; i++) {
			const leftLine = left.lines[i] ?? "";
			const pad = " ".repeat(Math.max(0, leftWidth - visibleWidth(leftLine)));
			lines.push(`${leftLine}${pad}${theme.fg("muted", "│")}${right.lines[i] ?? ""}`);
		}
		hitTargets.push(...offsetTargets(left.hitTargets, top));
		for (const target of offsetTargets(right.hitTargets, top)) {
			hitTargets.push({
				...target,
				startCol: target.startCol + leftWidth + 1,
				endCol: target.endCol + leftWidth + 1,
			});
		}
	} else {
		for (const child of children) {
			const rendered = renderNode(child, width, theme, state);
			hitTargets.push(...offsetTargets(rendered.hitTargets, lines.length));
			lines.push(...rendered.lines);
		}
	}
	const nodeActions = actionRow(node.actions, width, theme, lines.length);
	if (nodeActions.row !== undefined) {
		lines.push(nodeActions.row);
		hitTargets.push(...nodeActions.hitTargets);
	}
	return { lines, hitTargets };
}

function renderPicker(
	node: Extract<SemanticNode, { kind: "picker" }>,
	width: number,
	theme: SemanticTheme,
	state: SemanticRenderState = {},
): SemanticRenderResult {
	const items = node.items ?? [];
	if (items.length === 0) return { lines: [], hitTargets: [] };
	const query = state.pickerFilter ?? "";
	const lines: string[] = [clampLine(theme.bold(node.title), width)];
	if (query.length > 0) lines.push(clampLine(theme.fg("accent", `> ${query}▏`), width));
	else if (node.placeholder) lines.push(clampLine(theme.fg("dim", node.placeholder), width));
	const filtered = visiblePickerItems(items, query);
	if (filtered.length === 0) lines.push(clampLine(theme.fg("dim", "(no matches)"), width));
	const activeId = filtered.some((item) => item.id === state.selectedId) ? state.selectedId : filtered[0]?.id;
	const hitTargets: SemanticHitTarget[] = [];
	for (const item of filtered) {
		lines.push(renderListItem(item, width, theme, item.id === activeId ? "› " : "  "));
		hitTargets.push({ actionId: "select", targetId: item.id, line: lines.length - 1, startCol: 0, endCol: width });
		const row = actionRow(item.actions, width, theme, lines.length, item.id);
		if (row.row !== undefined) lines.push(row.row);
		for (const target of row.hitTargets) hitTargets.push({ ...target, line: lines.length - 1 });
	}
	const nodeActions = actionRow(node.actions, width, theme, lines.length);
	if (nodeActions.row !== undefined) {
		lines.push(nodeActions.row);
		hitTargets.push(...nodeActions.hitTargets);
	}
	return { lines, hitTargets };
}

function renderActions(
	node: Extract<SemanticNode, { kind: "actions" }>,
	width: number,
	theme: SemanticTheme,
): SemanticRenderResult {
	const items = node.items ?? [];
	if (items.length === 0) return { lines: [], hitTargets: [] };
	const row = actionRow(items, width, theme, 0);
	return { lines: row.row === undefined ? [] : [row.row], hitTargets: row.hitTargets };
}

function renderText(
	node: Extract<SemanticNode, { kind: "text" }>,
	width: number,
	theme: SemanticTheme,
): SemanticRenderResult {
	const source = node.lines ?? [];
	if (source.length === 0) return { lines: [], hitTargets: [] };
	const lines: string[] = [];
	if (node.title) lines.push(clampLine(theme.bold(node.title), width));
	for (const entry of source) {
		const styled = toneText(theme, entry.tone, entry.text);
		if (node.wrap === false) lines.push(clampLine(styled, width));
		else lines.push(...wrapTextWithAnsi(styled, width).map((line) => clampLine(line, width)));
	}
	const row = actionRow(node.actions, width, theme, lines.length);
	if (row.row !== undefined) lines.push(row.row);
	return { lines, hitTargets: row.hitTargets };
}

function renderLog(
	node: Extract<SemanticNode, { kind: "log" }>,
	width: number,
	theme: SemanticTheme,
	state: SemanticRenderState,
): SemanticRenderResult {
	const source = node.lines ?? [];
	if (source.length === 0) return { lines: [], hitTargets: [] };
	const body: string[] = [];
	for (const entry of source) body.push(clampLine(toneText(theme, entry.tone, entry.text), width));
	const header: string[] = node.title ? [clampLine(theme.bold(node.title), width)] : [];
	const maxHeight = node.maxHeight && node.maxHeight > 0 ? node.maxHeight : body.length;
	const followEnd = node.followEnd !== false;
	const maxStart = Math.max(0, body.length - maxHeight);
	const logOffset = state.logNode === undefined || state.logNode === node ? state.logOffset : undefined;
	const start = logOffset === undefined ? (followEnd ? maxStart : 0) : Math.min(Math.max(0, logOffset), maxStart);
	const lines = [...header, ...body.slice(start, start + maxHeight)];
	const row = actionRow(node.actions, width, theme, lines.length);
	if (row.row !== undefined) lines.push(row.row);
	return { lines, hitTargets: row.hitTargets };
}

function renderInput(
	node: Extract<SemanticNode, { kind: "input" }>,
	width: number,
	theme: SemanticTheme,
	state: SemanticRenderState,
): SemanticRenderResult {
	const value = state.inputValues?.[node.id] ?? node.value ?? "";
	const focused = state.focusedInputId === node.id;
	const marker = focused ? theme.fg("accent", "›") : " ";
	const required = node.required ? theme.fg("warning", "*") : "";
	if (node.inputType === "select") {
		const options = node.options ?? [];
		const selected = options.find((option) => option.id === value);
		const label = selected ? selected.label : (node.placeholder ?? "(none)");
		return {
			lines: [clampLine(`${marker} ${node.label}${required}: ${theme.fg("accent", `< ${label} >`)}`, width)],
			hitTargets: [],
		};
	}
	const shown = node.inputType === "secret" ? "•".repeat(value.length) : value;
	const text = shown.length > 0 ? shown : theme.fg("dim", node.placeholder ?? "");
	const cursor = focused ? theme.fg("accent", "▏") : "";
	return {
		lines: [clampLine(`${marker} ${node.label}${required}: ${text}${cursor}`, width)],
		hitTargets: [],
	};
}

function renderForm(
	node: Extract<SemanticNode, { kind: "form" }>,
	width: number,
	theme: SemanticTheme,
	state: SemanticRenderState,
): SemanticRenderResult {
	const fields = node.fields ?? [];
	const lines: string[] = [];
	if (node.title) lines.push(clampLine(theme.bold(node.title), width));
	if (node.description) lines.push(clampLine(theme.fg("muted", node.description), width));
	for (const field of fields) lines.push(...renderInput(field, width, theme, state).lines);
	const buttons: SemanticAction[] = [
		...(node.actions ?? []),
		{ id: "submit", label: node.submitLabel ?? "Submit" },
		{ id: "cancel", label: node.cancelLabel ?? "Cancel" },
	];
	const row = actionRow(buttons, width, theme, lines.length);
	if (row.row !== undefined) lines.push(row.row);
	return { lines, hitTargets: row.hitTargets };
}

function renderNode(
	node: SemanticNode,
	width: number,
	theme: SemanticTheme,
	state: SemanticRenderState,
): SemanticRenderResult {
	switch (node.kind) {
		case "metricsBar":
			return renderMetricsBar(node, width, theme);
		case "tree":
			return renderTree(node, width, theme);
		case "list":
			return renderList(node, width, theme, state);
		case "table":
			return renderTable(node, width, theme);
		case "diff":
			return renderDiff(node, width, theme);
		case "panel":
			return renderPanel(node, width, theme, state);
		case "picker":
			return renderPicker(node, width, theme, state);
		case "actions":
			return renderActions(node, width, theme);
		case "text":
			return renderText(node, width, theme);
		case "log":
			return renderLog(node, width, theme, state);
		case "form":
			return renderForm(node, width, theme, state);
		case "input":
			return renderInput(node, width, theme, state);
		default: {
			const unknown = (node as { kind?: unknown } | undefined)?.kind;
			return {
				lines: [clampLine(theme.fg("dim", `[unsupported surface: ${String(unknown)}]`), width)],
				hitTargets: [],
			};
		}
	}
}

/**
 * Pure layout for one semantic node: zero I/O, zero mutable state.
 * Every returned line is bounded to `width` cells using ANSI-aware truncation.
 */
export function renderSemanticNode(
	node: SemanticNode,
	width: number,
	theme: SemanticTheme,
	state: SemanticRenderState = {},
): SemanticRenderResult {
	const safeWidth = clampWidth(width);
	if (!node || typeof node !== "object") {
		return { lines: [clampLine(theme.fg("dim", "[unsupported surface: undefined]"), safeWidth)], hitTargets: [] };
	}
	return renderNode(node, safeWidth, theme, state);
}

/**
 * Pure transcript row: exactly one line when collapsed; the summary plus the rendered detail when expanded.
 */
export function renderSemanticTranscriptItem(
	item: SemanticTranscriptItem,
	width: number,
	theme: SemanticTheme,
	expanded: boolean,
): SemanticRenderResult {
	const safeWidth = clampWidth(width);
	const summary = clampLine(
		toneText(theme, item.tone, String(item.summary ?? "")).replace(/[\r\n]+/g, " "),
		safeWidth,
	);
	if (!expanded || !item.detail) return { lines: [summary], hitTargets: [] };
	const detail = renderSemanticNode(item.detail, safeWidth, theme);
	return { lines: [summary, ...detail.lines], hitTargets: offsetTargets(detail.hitTargets, 1) };
}

export interface SemanticSurfaceOptions {
	surfaceKey: string;
	node: SemanticNode;
	theme: SemanticTheme;
	/** Dialog mode captures Escape as cancel and turns form submit/cancel into callbacks. */
	dialog?: boolean;
	onAction?: (event: SemanticActionEvent) => void;
	onSubmit?: (value: Record<string, string>) => void;
	onCancel?: () => void;
	/** Picker dialogs settle with the chosen item id on Enter or item-row click. */
	onSelect?: (selectedId: string) => void;
	/** Dialog actions settle the dialog with the action event (id, target, payload), so action-only dialogs can return a value. */
	onActionSettle?: (event: { actionId: string; targetId?: string; payload?: unknown }) => void;
	/** Dialog title rendered as the first line. */
	title?: string;
	/** Dialog body width cap in columns. */
	width?: number;
	/** Dialog body height cap in lines. */
	maxHeight?: number;
	/** Live dashboard: actions emit onAction without settling; Escape and close/cancel still resolve undefined. */
	stayOpen?: boolean;
}

interface ShortcutTarget {
	action: SemanticAction;
	targetId?: string;
}

interface SelectableRow {
	id: string;
	kind: "picker" | "list" | "tree";
}

/** First node of `kind` in document order, descending through panel children. */
function findFirst<K extends SemanticNode["kind"]>(
	node: SemanticNode | undefined,
	kind: K,
): Extract<SemanticNode, { kind: K }> | undefined {
	if (!node) return undefined;
	if (node.kind === kind) return node as Extract<SemanticNode, { kind: K }>;
	if (node.kind === "panel") {
		for (const child of node.children ?? []) {
			const found = findFirst(child, kind);
			if (found) return found;
		}
	}
	return undefined;
}

/** Input fields reachable from a form, a standalone input, or nested panel children. */
function collectFields(node: SemanticNode | undefined): SemanticInputNode[] {
	if (!node) return [];
	if (node.kind === "form") return node.fields ?? [];
	if (node.kind === "input") return [node];
	if (node.kind === "panel") return (node.children ?? []).flatMap((child) => collectFields(child));
	return [];
}

/** Collects every action with its owning target: the enclosing item's id, or the active selection for picker-level actions. */
function collectShortcutTargets(
	value: unknown,
	targetId: string | undefined,
	activeId: string | undefined,
	out: ShortcutTarget[] = [],
): ShortcutTarget[] {
	if (Array.isArray(value)) {
		for (const entry of value) collectShortcutTargets(entry, targetId, activeId, out);
		return out;
	}
	if (!value || typeof value !== "object") return out;
	const record = value as Record<string, unknown>;
	if (record.kind === "actions") {
		for (const action of (record.items as SemanticAction[] | undefined) ?? []) out.push({ action, targetId });
		return out;
	}
	const own = typeof record.id === "string" ? record.id : targetId;
	if (Array.isArray(record.actions)) {
		const actionTarget = record.kind === "picker" ? activeId : own;
		for (const action of record.actions as SemanticAction[]) out.push({ action, targetId: actionTarget });
	}
	for (const key of ["items", "nodes", "children", "rows"]) {
		if (key in record) collectShortcutTargets(record[key], own, activeId, out);
	}
	return out;
}

/** Flattens the selectable rows (picker filtered items, list items, tree nodes) in display order. */
function selectableRowsOf(node: SemanticNode, query: string): SelectableRow[] {
	const out: SelectableRow[] = [];
	const walk = (current: SemanticNode | undefined): void => {
		if (!current) return;
		if (current.kind === "picker") {
			for (const item of visiblePickerItems(current.items ?? [], query)) out.push({ id: item.id, kind: "picker" });
		} else if (current.kind === "list") {
			for (const item of current.items ?? []) out.push({ id: item.id, kind: "list" });
		} else if (current.kind === "tree") {
			const flat: Array<{ node: SemanticTreeNode; depth: number }> = [];
			flattenTree(current.nodes ?? [], 0, flat);
			for (const entry of flat) out.push({ id: entry.node.id, kind: "tree" });
		} else if (current.kind === "panel") {
			for (const child of current.children ?? []) walk(child);
		}
	};
	walk(node);
	return out;
}

export class SemanticSurfaceComponent implements Component {
	private node: SemanticNode;
	private readonly theme: SemanticTheme;
	private readonly surfaceKey: string;
	private readonly dialog: boolean;
	private readonly stayOpen: boolean;
	private readonly onAction?: SemanticSurfaceOptions["onAction"];
	private readonly onSubmit?: SemanticSurfaceOptions["onSubmit"];
	private readonly onCancel?: SemanticSurfaceOptions["onCancel"];
	private readonly onSelect?: SemanticSurfaceOptions["onSelect"];
	private readonly onActionSettle?: SemanticSurfaceOptions["onActionSettle"];
	private readonly title?: string;
	private readonly maxWidth?: number;
	private readonly maxHeight?: number;
	private logOffset: number | undefined;
	private inputValues: Record<string, string> = {};
	private pickerFilter = "";
	private selectedId: string | undefined;
	private focusIndex = 0;
	/** True when keyboard focus sits on the primary log pane (reached by Tab past the last field or row). */
	private logFocused = false;
	private lastRender: SemanticRenderResult = { lines: [], hitTargets: [] };
	private lastWidth = -1;
	private settled = false;

	constructor(options: SemanticSurfaceOptions) {
		this.node = options.node;
		this.theme = options.theme;
		this.surfaceKey = options.surfaceKey;
		this.dialog = options.dialog ?? false;
		this.stayOpen = options.stayOpen ?? false;
		this.onAction = options.onAction;
		this.onSubmit = options.onSubmit;
		this.onCancel = options.onCancel;
		this.onSelect = options.onSelect;
		this.onActionSettle = options.onActionSettle;
		this.title = options.title;
		this.maxWidth = options.width;
		this.maxHeight = options.maxHeight;
		this.seedInputs(options.node);
	}

	/** Replace the snapshot. Keeps log scroll position, picker filter, and unsaved edits for fields that still exist. */
	setNode(node: SemanticNode): void {
		this.node = node;
		this.seedInputs(node);
		this.invalidate();
	}

	getNode(): SemanticNode {
		return this.node;
	}

	getValues(): Record<string, string> {
		return { ...this.inputValues };
	}

	getSelectedId(): string | undefined {
		return this.selectedId;
	}

	private seedInputs(node: SemanticNode): void {
		const fields = collectFields(node);
		const next: Record<string, string> = {};
		for (const field of fields) {
			next[field.id] = this.inputValues[field.id] ?? field.value ?? "";
		}
		this.inputValues = next;
		if (this.focusIndex >= fields.length) this.focusIndex = Math.max(0, fields.length - 1);
	}

	private fields(): SemanticInputNode[] {
		return collectFields(this.node);
	}

	private primaryLog(): Extract<SemanticNode, { kind: "log" }> | undefined {
		return findFirst(this.node, "log");
	}

	private pickerNode(): Extract<SemanticNode, { kind: "picker" }> | undefined {
		return findFirst(this.node, "picker");
	}

	private selectableRows(): SelectableRow[] {
		return selectableRowsOf(this.node, this.pickerFilter);
	}

	/** Index of the active row; falls back to the first row when nothing (or a filtered-out item) is selected. */
	private activeRowIndex(rows: SelectableRow[]): number {
		const index = rows.findIndex((row) => row.id === this.selectedId);
		return index < 0 ? 0 : index;
	}

	invalidate(): void {
		this.lastWidth = -1;
	}

	private shouldRenderTitle(): boolean {
		if (this.title === undefined) return false;
		const nodeTitle = "title" in this.node && typeof this.node.title === "string" ? this.node.title : undefined;
		if (nodeTitle && nodeTitle.toLowerCase().startsWith(this.title.toLowerCase())) return false;
		return true;
	}

	render(width: number): string[] {
		const bodyWidth = this.maxWidth === undefined ? width : Math.max(1, Math.min(width, this.maxWidth));
		this.lastRender = this.renderResult(bodyWidth);
		this.lastWidth = width;
		let lines = this.lastRender.lines;
		if (this.shouldRenderTitle()) lines = [clampLine(this.title!, bodyWidth), ...lines];
		if (this.maxHeight !== undefined && lines.length > this.maxHeight)
			lines = lines.slice(0, Math.max(0, this.maxHeight));
		return lines;
	}

	private renderResult(width: number): SemanticRenderResult {
		const focused = this.logFocused ? undefined : this.fields()[this.focusIndex];
		return renderSemanticNode(this.node, width, this.theme, {
			logOffset: this.logOffset,
			inputValues: this.inputValues,
			focusedInputId: focused?.id,
			pickerFilter: this.pickerFilter,
			selectedId: this.selectedId,
			logNode: this.primaryLog(),
		});
	}

	/** Dialogs settle exactly once (submit, select, or cancel); later settlements are ignored. */
	private settle(callback: () => void): void {
		if (this.dialog) {
			if (this.settled) return;
			this.settled = true;
		}
		callback();
	}

	/** Refuses submit while a required field is empty, focusing the first such field. */
	private submitForm(): void {
		const fields = this.fields();
		const missing = fields.findIndex((field) => field.required && (this.inputValues[field.id] ?? "").trim() === "");
		if (missing >= 0) {
			this.focusIndex = missing;
			this.invalidate();
			return;
		}
		this.settle(() => this.onSubmit?.({ ...this.inputValues }));
	}

	private isPickerItem(id: string | undefined): boolean {
		if (id === undefined) return false;
		return selectableRowsOf(this.node, this.pickerFilter).some((row) => row.kind === "picker" && row.id === id);
	}

	private dispatch(actionId: string, targetId?: string, payload?: unknown): void {
		if (actionId === "submit" && this.fields().length > 0) {
			this.submitForm();
			return;
		}
		if (actionId === "cancel" && (this.node.kind === "form" || this.dialog)) {
			this.settle(() => this.onCancel?.());
			return;
		}
		if (this.dialog && this.stayOpen && actionId === "close") {
			this.settle(() => this.onCancel?.());
			return;
		}
		if (actionId === "select" && targetId !== undefined) {
			this.selectedId = targetId;
			this.invalidate();
			if (this.dialog && !this.stayOpen && this.isPickerItem(targetId)) {
				this.settle(() => this.onSelect?.(targetId));
				return;
			}
		}
		this.onAction?.({ surfaceKey: this.surfaceKey, actionId, targetId, payload });
		if (this.dialog && !this.stayOpen) this.settle(() => this.onActionSettle?.({ actionId, targetId, payload }));
	}

	handleMouse(event: TuiMouseEvent): { handled: boolean } | undefined {
		if (event.type !== "click" || event.button !== "left") return undefined;
		const bodyWidth = this.maxWidth === undefined ? event.width : Math.max(1, Math.min(event.width, this.maxWidth));
		if (this.lastWidth !== event.width) this.lastRender = this.renderResult(bodyWidth);
		const offset = this.shouldRenderTitle() ? 1 : 0;
		const hits = this.lastRender.hitTargets.filter(
			(target) => target.line + offset === event.y && event.x >= target.startCol && event.x < target.endCol,
		);
		if (hits.length === 0) return undefined;
		// Prefer the narrowest target so action chips win over full-row picker targets.
		const hit = hits.reduce((best, target) =>
			target.endCol - target.startCol < best.endCol - best.startCol ? target : best,
		);
		this.dispatch(hit.actionId, hit.targetId);
		return { handled: true };
	}

	handleInput(data: string): void {
		const fields = this.fields();
		const printable = data.length === 1 && data >= " " && data !== "\x7f";
		const shortcuts = collectShortcutTargets(this.node, undefined, this.selectedRowId());

		if (this.dialog && (data === "\x1b" || matchesKey(data, "escape"))) {
			// Escape always resolves a dialog as cancelled. A live dashboard still dispatches a bound escape action first.
			if (this.stayOpen) {
				const bound = shortcuts.find(
					(s) => s.action.id !== "close" && s.action.id !== "cancel" && shortcutMatches(s.action.shortcut, data),
				);
				if (bound)
					this.onAction?.({ surfaceKey: this.surfaceKey, actionId: bound.action.id, targetId: bound.targetId });
			}
			this.settle(() => this.onCancel?.());
			return;
		}
		if (!(fields.length > 0 && printable)) {
			const match = shortcuts.find((s) => shortcutMatches(s.action.shortcut, data));
			if (match) {
				this.dispatch(match.action.id, match.targetId);
				return;
			}
		}
		if (this.primaryLog() && (data === "\x1b[5~" || data === "\x1b[6~" || matchesKey(data, "pageUp") || matchesKey(data, "pageDown"))) {
			this.scrollLog(data);
			return;
		}
		if (this.handleLogFocus(data, fields)) return;
		if (fields.length > 0) {
			this.handleFieldInput(data, fields, printable);
			return;
		}
		if (this.pickerNode() && (printable || data === "\x7f" || data === "\b")) {
			if (printable) this.pickerFilter += data;
			else this.pickerFilter = this.pickerFilter.slice(0, -1);
			this.invalidate();
			return;
		}
		const rows = this.selectableRows();
		if (rows.length > 0) {
			this.handleRowInput(data, rows);
			return;
		}
		if (this.primaryLog() && (data === "\x1b[A" || data === "\x1b[B")) this.scrollLog(data);
	}

	/** Tab/Shift-Tab move focus across fields or rows and then onto the primary log; while the log is focused Up/Down scroll it. */
	private handleLogFocus(data: string, fields: SemanticInputNode[]): boolean {
		const log = this.primaryLog();
		if (!log) return false;
		const rows = this.selectableRows();
		const forward = data === "\t";
		const backward = data === "\x1b[Z";
		if ((forward || backward) && (fields.length > 0 || rows.length > 0)) {
			if (this.logFocused) {
				this.logFocused = false;
				if (fields.length > 0) this.focusIndex = forward ? 0 : fields.length - 1;
			} else if (fields.length > 0 && forward && this.focusIndex < fields.length - 1) {
				this.focusIndex++;
			} else if (fields.length > 0 && backward && this.focusIndex > 0) {
				this.focusIndex--;
			} else {
				this.logFocused = true;
			}
			this.invalidate();
			return true;
		}
		if (!this.logFocused) return false;
		if (data === "\x1b[A" || data === "\x1b[B") this.scrollLog(data);
		return true;
	}

	private selectedRowId(): string | undefined {
		const rows = this.selectableRows();
		return rows.length === 0 ? undefined : rows[this.activeRowIndex(rows)].id;
	}

	private handleRowInput(data: string, rows: SelectableRow[]): void {
		const up = data === "\x1b[A" || matchesKey(data, "up");
		const down = data === "\x1b[B" || matchesKey(data, "down");
		if (up || down) {
			const step = down ? 1 : -1;
			const next = Math.min(rows.length - 1, Math.max(0, this.activeRowIndex(rows) + step));
			this.selectedId = rows[next].id;
			this.invalidate();
			return;
		}
		if (data === "\r" || data === "\n" || matchesKey(data, "return")) {
			const row = rows[this.activeRowIndex(rows)];
			if (row.kind === "picker" && this.dialog && !this.stayOpen) {
				this.settle(() => this.onSelect?.(row.id));
				return;
			}
			this.dispatch("activate", row.id);
		}
	}

	private scrollLog(data: string): void {
		const node = this.primaryLog();
		if (!node) return;
		const total = node.lines?.length ?? 0;
		// Same page size and start offset as renderLog, so the first key press moves from the rendered position.
		const page = node.maxHeight && node.maxHeight > 0 ? node.maxHeight : Math.max(1, total);
		const maxStart = Math.max(0, total - page);
		const start = node.followEnd === false ? 0 : maxStart;
		const current = Math.min(this.logOffset ?? start, maxStart);
		if (data === "\x1b[A") this.logOffset = Math.max(0, current - 1);
		else if (data === "\x1b[B") this.logOffset = Math.min(maxStart, current + 1);
		else if (data === "\x1b[5~") this.logOffset = Math.max(0, current - page);
		else if (data === "\x1b[6~") this.logOffset = Math.min(maxStart, current + page);
		this.invalidate();
	}

	private handleFieldInput(data: string, fields: SemanticInputNode[], printable: boolean): void {
		const focused = fields[this.focusIndex] ?? fields[0];
		if (data === "	" || data === "\x1b[B") {
			this.focusIndex = (this.focusIndex + 1) % fields.length;
		} else if (data === "\x1b[Z" || data === "\x1b[A") {
			this.focusIndex = (this.focusIndex - 1 + fields.length) % fields.length;
		} else if (data === "\r" || data === "\n") {
			this.dispatch("submit");
			return;
		} else if (focused.inputType === "select") {
			const options = focused.options ?? [];
			if (options.length > 0 && (data === "\x1b[C" || data === "\x1b[D")) {
				const current = options.findIndex((option) => option.id === this.inputValues[focused.id]);
				const step = data === "\x1b[C" ? 1 : -1;
				const next = (Math.max(0, current) + step + options.length) % options.length;
				this.inputValues[focused.id] = options[next].id;
			}
		} else if (data === "\x7f" || data === "\b") {
			this.inputValues[focused.id] = (this.inputValues[focused.id] ?? "").slice(0, -1);
		} else if (printable) {
			this.inputValues[focused.id] = (this.inputValues[focused.id] ?? "") + data;
		}
		this.invalidate();
	}
}

/** Pure lookup used by tests and hosts: the active selection id for the current picker/list/tree node. */
/** Returns a semantic transcript item when `value` carries one (`{ summary: string, ... }`); otherwise undefined. */
export function semanticTranscriptFrom(value: unknown): SemanticTranscriptItem | undefined {
	if (!value || typeof value !== "object") return undefined;
	const candidate = (value as { semantic?: unknown }).semantic;
	if (!candidate || typeof candidate !== "object") return undefined;
	return typeof (candidate as { summary?: unknown }).summary === "string"
		? (candidate as SemanticTranscriptItem)
		: undefined;
}

/** Transcript row that renders a semantic item with the host theme. */
export class SemanticTranscriptView implements Component {
	private readonly item: SemanticTranscriptItem;
	private readonly expanded: boolean;
	private readonly theme: SemanticTheme;

	constructor(item: SemanticTranscriptItem, expanded: boolean, theme: SemanticTheme) {
		this.item = item;
		this.expanded = expanded;
		this.theme = theme;
	}

	render(width: number): readonly string[] {
		return renderSemanticTranscriptItem(this.item, width, this.theme, this.expanded).lines;
	}

	invalidate(): void {}
}
