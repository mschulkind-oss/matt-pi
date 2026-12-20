import type { Component, TuiMouseEvent } from "@earendil-works/pi-tui";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type {
	SemanticAction,
	SemanticActionEvent,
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
	return action.shortcut ? `[${action.shortcut}] ${action.label}` : action.label;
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
		const label = `[${actionLabel(action)}]`;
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
): SemanticRenderResult {
	const items = node.items ?? [];
	if (items.length === 0) return { lines: [], hitTargets: [] };
	const lines: string[] = [];
	const hitTargets: SemanticHitTarget[] = [];
	if (node.title) lines.push(clampLine(theme.bold(node.title), width));
	for (const item of items) {
		lines.push(renderListItem(item, width, theme, "• "));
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
	for (const child of children) {
		const rendered = renderNode(child, width, theme, state);
		hitTargets.push(...offsetTargets(rendered.hitTargets, lines.length));
		lines.push(...rendered.lines);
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
): SemanticRenderResult {
	const items = node.items ?? [];
	const lines: string[] = [clampLine(theme.bold(node.title), width)];
	if (node.placeholder) lines.push(clampLine(theme.fg("dim", node.placeholder), width));
	const hitTargets: SemanticHitTarget[] = [];
	items.forEach((item, index) => {
		lines.push(renderListItem(item, width, theme, index === 0 ? "› " : "  "));
		const row = actionRow(item.actions, width, theme, lines.length, item.id);
		if (row.row !== undefined) lines.push(row.row);
		for (const target of row.hitTargets) hitTargets.push({ ...target, line: lines.length - 1 });
	});
	if (items.length === 0) return { lines: [], hitTargets: [] };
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
	const start =
		state.logOffset === undefined ? (followEnd ? maxStart : 0) : Math.min(Math.max(0, state.logOffset), maxStart);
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

function renderNode(node: SemanticNode, width: number, theme: SemanticTheme, state: SemanticRenderState): SemanticRenderResult {
	switch (node.kind) {
		case "metricsBar":
			return renderMetricsBar(node, width, theme);
		case "tree":
			return renderTree(node, width, theme);
		case "list":
			return renderList(node, width, theme);
		case "table":
			return renderTable(node, width, theme);
		case "diff":
			return renderDiff(node, width, theme);
		case "panel":
			return renderPanel(node, width, theme, state);
		case "picker":
			return renderPicker(node, width, theme);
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
			return { lines: [clampLine(theme.fg("dim", `[unsupported surface: ${String(unknown)}]`), width)], hitTargets: [] };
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
	const summary = clampLine(toneText(theme, item.tone, String(item.summary ?? "")).replace(/[\r\n]+/g, " "), safeWidth);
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
	/** Dialog actions settle the dialog with the action event (id, target, payload), so action-only dialogs can return a value. */
	onActionSettle?: (event: { actionId: string; targetId?: string; payload?: unknown }) => void;
	/** Dialog title rendered as the first line. */
	title?: string;
	/** Dialog body width cap in columns. */
	width?: number;
	/** Dialog body height cap in lines. */
	maxHeight?: number;
}

export class SemanticSurfaceComponent implements Component {
	private node: SemanticNode;
	private readonly theme: SemanticTheme;
	private readonly surfaceKey: string;
	private readonly dialog: boolean;
	private readonly onAction?: SemanticSurfaceOptions["onAction"];
	private readonly onSubmit?: SemanticSurfaceOptions["onSubmit"];
	private readonly onCancel?: SemanticSurfaceOptions["onCancel"];
	private readonly onActionSettle?: SemanticSurfaceOptions["onActionSettle"];
	private readonly title?: string;
	private readonly maxWidth?: number;
	private readonly maxHeight?: number;
	private logOffset: number | undefined;
	private inputValues: Record<string, string> = {};
	private focusIndex = 0;
	private lastRender: SemanticRenderResult = { lines: [], hitTargets: [] };
	private lastWidth = -1;
	private settled = false;

	constructor(options: SemanticSurfaceOptions) {
		this.node = options.node;
		this.theme = options.theme;
		this.surfaceKey = options.surfaceKey;
		this.dialog = options.dialog ?? false;
		this.onAction = options.onAction;
		this.onSubmit = options.onSubmit;
		this.onCancel = options.onCancel;
		this.onActionSettle = options.onActionSettle;
		this.title = options.title;
		this.maxWidth = options.width;
		this.maxHeight = options.maxHeight;
		this.seedInputs(options.node);
	}

	/** Replace the snapshot. Keeps log scroll position and unsaved edits for fields that still exist. */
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

	private seedInputs(node: SemanticNode): void {
		const fields = node.kind === "form" ? node.fields : node.kind === "input" ? [node] : [];
		const next: Record<string, string> = {};
		for (const field of fields) {
			next[field.id] = this.inputValues[field.id] ?? field.value ?? "";
		}
		this.inputValues = next;
		if (this.focusIndex >= fields.length) this.focusIndex = Math.max(0, fields.length - 1);
	}

	private fields(): Array<Extract<SemanticNode, { kind: "input" }>> {
		if (this.node.kind === "form") return this.node.fields ?? [];
		if (this.node.kind === "input") return [this.node];
		return [];
	}

	invalidate(): void {
		this.lastWidth = -1;
	}

	render(width: number): string[] {
		const bodyWidth = this.maxWidth === undefined ? width : Math.max(1, Math.min(width, this.maxWidth));
		this.lastRender = this.renderResult(bodyWidth);
		this.lastWidth = width;
		let lines = this.lastRender.lines;
		if (this.title !== undefined) lines = [clampLine(this.title, bodyWidth), ...lines];
		if (this.maxHeight !== undefined && lines.length > this.maxHeight) lines = lines.slice(0, Math.max(0, this.maxHeight));
		return lines;
	}

	private renderResult(width: number): SemanticRenderResult {
		const focused = this.fields()[this.focusIndex];
		return renderSemanticNode(this.node, width, this.theme, {
			logOffset: this.logOffset,
			inputValues: this.inputValues,
			focusedInputId: focused?.id,
		});
	}

	/** Dialogs settle exactly once (submit or cancel); later submit/Escape are ignored. */
	private settle(callback: () => void): void {
		if (this.dialog) {
			if (this.settled) return;
			this.settled = true;
		}
		callback();
	}

	private dispatch(actionId: string, targetId?: string, payload?: unknown): void {
		if (actionId === "submit" && (this.node.kind === "form" || this.node.kind === "input")) {
			this.settle(() => this.onSubmit?.({ ...this.inputValues }));
			return;
		}
		if (actionId === "cancel" && (this.node.kind === "form" || this.dialog)) {
			this.settle(() => this.onCancel?.());
			return;
		}
		this.onAction?.({ surfaceKey: this.surfaceKey, actionId, targetId, payload });
		if (this.dialog) this.settle(() => this.onActionSettle?.({ actionId, targetId, payload }));
	}

	handleMouse(event: TuiMouseEvent): { handled: boolean } | undefined {
		if (event.type !== "click" || event.button !== "left") return undefined;
		const bodyWidth = this.maxWidth === undefined ? event.width : Math.max(1, Math.min(event.width, this.maxWidth));
		if (this.lastWidth !== event.width) this.lastRender = this.renderResult(bodyWidth);
		const offset = this.title !== undefined ? 1 : 0;
		const hit = this.lastRender.hitTargets.find(
			(target) => target.line + offset === event.y && event.x >= target.startCol && event.x < target.endCol,
		);
		if (!hit) return undefined;
		this.dispatch(hit.actionId, hit.targetId);
		return { handled: true };
	}

	handleInput(data: string): void {
		if (data === "\x1b" && this.dialog) {
			this.settle(() => this.onCancel?.());
			return;
		}
		const fields = this.fields();
		if (this.node.kind === "log") {
			const total = this.node.lines?.length ?? 0;
			// Same page size and start offset as renderLog, so the first key press moves from the rendered position.
			const page = this.node.maxHeight && this.node.maxHeight > 0 ? this.node.maxHeight : Math.max(1, total);
			const maxStart = Math.max(0, total - page);
			const start = this.node.followEnd === false ? 0 : maxStart;
			const current = Math.min(this.logOffset ?? start, maxStart);
			if (data === "\x1b[A") this.logOffset = Math.max(0, current - 1);
			else if (data === "\x1b[B") this.logOffset = Math.min(maxStart, current + 1);
			else if (data === "\x1b[5~") this.logOffset = Math.max(0, current - page);
			else if (data === "\x1b[6~") this.logOffset = Math.min(maxStart, current + page);
			else {
				this.handleShortcut(data);
				return;
			}
			this.invalidate();
			return;
		}
		if (fields.length === 0) {
			this.handleShortcut(data);
			return;
		}
		const focused = fields[this.focusIndex];
		if (data === "\t" || data === "\x1b[B") {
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
		} else if (data.length === 1 && data >= " " && data !== "\x7f") {
			this.inputValues[focused.id] = (this.inputValues[focused.id] ?? "") + data;
		}
		this.invalidate();
	}

	private handleShortcut(data: string): void {
		const rootItems = this.node.kind === "actions" ? this.node.items : [];
		const match = [...rootItems, ...collectNestedActions(this.node)].find((action) => action.shortcut === data);
		if (match) this.dispatch(match.id);
	}
}

/** Collects every nested `actions` array (list/picker items, tree nodes, table rows, panel children) in document order. */
function collectNestedActions(value: unknown, out: SemanticAction[] = []): SemanticAction[] {
	if (Array.isArray(value)) {
		for (const entry of value) collectNestedActions(entry, out);
		return out;
	}
	if (!value || typeof value !== "object") return out;
	const record = value as Record<string, unknown>;
	if (Array.isArray(record.actions)) {
		for (const action of record.actions) {
			if (action && typeof action === "object" && "id" in action) out.push(action as SemanticAction);
		}
	}
	for (const key of ["items", "nodes", "children", "rows"]) {
		if (key in record) collectNestedActions(record[key], out);
	}
	return out;
}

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
