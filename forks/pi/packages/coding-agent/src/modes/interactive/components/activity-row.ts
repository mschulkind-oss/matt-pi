import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { sanitizeTranscriptText } from "../../../core/transcript-presentation.ts";
import { theme } from "../theme/theme.ts";
export interface ActivityRowData {
	/** Legacy response label; not used to choose a row-specific column schema. */
	metricClock?: string | undefined;
	/**
	 * Output tokens of the request that emitted this row, shared by every sibling
	 * row of one response. Omitted when the row has no owning model request; the
	 * cell is then empty. Tool stdout is never token usage.
	 */
	outputTokens?: number;
	/** True for an SDK-estimated count, which the formatter prints with a "~" prefix. */
	outputEstimated?: boolean;
	/**
	 * True when `outputTokens` is the request's reported reasoning count rather
	 * than its total output. The formatter then prints a reasoning marker in
	 * place of the output arrow, so the two totals cannot be read alike.
	 */
	outputReasoning?: boolean;
	origin?: string;
	type: string;
	description: string;
	metadata: string;
	elapsedMs?: number;
	startedAt?: number;
	endedAt?: number;
	reserveEnd?: boolean;
	/** Optional live spinner glyph when `metadata` starts with `"running"`. */
	spinner?: string;
}
export const CLOCK_WIDTH = 11;
const pad2 = (n: number) => String(n).padStart(2, "0");
export function formatActivityClock(ms: number): string {
	if (!Number.isFinite(ms)) return "";
	const date = new Date(ms);
	if (Number.isNaN(date.getTime())) return "";
	const hours = date.getHours();
	return `${pad2(hours % 12 || 12)}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())} ${hours < 12 ? "AM" : "PM"}`;
}
export function formatActivityElapsed(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) return "";
	if (ms < 1000) return `${Math.floor(ms)}ms`;
	if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
	const seconds = Math.floor(ms / 1000);
	return `${Math.floor(seconds / 60)}m${seconds % 60}s`;
}
const STATUS_GLYPH: Record<string, string> = {
	preparing: "…",
	running: "~",
	completed: "✓",
	done: "✓",
	ok: "✓",
	unfinished: "?",
	error: "!",
	failed: "✗",
	warning: "?",
	cancelled: "×",
	info: "·",
};

/**
 * A row's cells with the elapsed column split out of them. A live row is re-rendered on every
 * frame while only `elapsedMs` changes, but the framework's layout cache lasts one frame, so the
 * row would otherwise re-clean and re-truncate its columns, origin tag and description -- a
 * grapheme-aware pass over each of them -- once per tick. `staticWidth` is the measured width of
 * `before` + `after`, so composing the clock cell needs no measurement of the static text.
 */
interface ActivityRowLayout {
	/** Colored cells before the elapsed cell, with the separators the joined row uses. */
	before: string;
	/** Width the elapsed cell occupies; 0 when the width-selected schema has no elapsed column. */
	elapsedWidth: number;
	/** Colored cells after the elapsed cell, then the origin tag, description and end clock. */
	after: string;
	/** Measured visible width of `before` + `after`. */
	staticWidth: number;
	/** The composed line, for a row whose elapsed cell is blank and cannot change. */
	fixed?: string;
}

/**
 * Memo for the layouts a session re-renders every frame. Bounded as the width memo in `pi-tui`
 * is: entries, the code units their keys and values hold (a description is whole-tool text), and
 * no entry whose key alone would evict every other one. A row over the key cap is composed every
 * tick instead.
 */
const LAYOUT_CACHE_LIMIT = 2048;
const LAYOUT_CACHE_CHARACTERS = 1024 * 1024;
const LAYOUT_CACHE_MAX_KEY = 64 * 1024;
const layoutCache = new Map<string, ActivityRowLayout>();
let layoutCacheCharacters = 0;
let layoutCacheHits = 0;
let layoutCacheMisses = 0;
let layoutCacheTheme: unknown;

/** Memo counters, for tests and micro-benchmarks. Painting never reads them. */
export interface ActivityRowCacheStats {
	/** Rows composed from a stored layout without re-measuring their static text. */
	hits: number;
	/** Rows whose layout was rebuilt. */
	misses: number;
	/** Live entries. */
	entries: number;
	/** Entry bound. */
	entryLimit: number;
	/** Live UTF-16 code units held by keys and values. */
	characters: number;
	/** Code-unit budget. */
	characterBudget: number;
	/** Longest key the memo stores; longer keys are never stored. */
	keyLimit: number;
}

export function getActivityRowCacheStats(): ActivityRowCacheStats {
	return {
		hits: layoutCacheHits,
		misses: layoutCacheMisses,
		entries: layoutCache.size,
		entryLimit: LAYOUT_CACHE_LIMIT,
		characters: layoutCacheCharacters,
		characterBudget: LAYOUT_CACHE_CHARACTERS,
		keyLimit: LAYOUT_CACHE_MAX_KEY,
	};
}

/** Drop every entry and counter, for a reproducible cold measurement. */
export function resetActivityRowCache(): void {
	layoutCache.clear();
	layoutCacheCharacters = 0;
	layoutCacheHits = 0;
	layoutCacheMisses = 0;
	layoutCacheTheme = undefined;
}

/**
 * A key no two different field lists can share: every part carries its own length, so no part can
 * run into its neighbour. `undefined` is the empty part, which is what absent fields mean here.
 */
function layoutKey(parts: readonly (string | number | undefined)[]): string {
	let key = "";
	for (const part of parts) {
		const text = part === undefined ? "" : String(part);
		key += `${text.length}\u0000${text}\u0000`;
	}
	return key;
}

/**
 * Every column is padded to its width, and the body is truncated to the room the columns leave,
 * so a cell of `size` cells is exactly `size` wide whatever it holds.
 */
function cell(value: string, size: number): string {
	const clipped = truncateToWidth(value, size, "…");
	return clipped + " ".repeat(Math.max(0, size - visibleWidth(clipped)));
}

/** The elapsed column: the one cell a tick changes. */
function elapsedCell(elapsedMs: number | undefined, size: number): string {
	return theme.fg("dim", cell(elapsedMs === undefined ? "" : formatActivityElapsed(elapsedMs), size));
}

export const RUNNING_SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export function runningSpinnerFrame(now = Date.now()): string {
	return RUNNING_SPINNER_FRAMES[Math.floor(now / 120) % RUNNING_SPINNER_FRAMES.length]!;
}

function buildActivityRowLayout(data: ActivityRowData, width: number): ActivityRowLayout {
	const clean = sanitizeTranscriptText;
	const [status = "", ...rest] = clean(data.metadata).split(/\s+/).filter(Boolean);
	const isRunning = status === "running";
	const glyph =
		isRunning && data.spinner && data.endedAt === undefined
			? data.spinner
			: (STATUS_GLYPH[status] ?? (status ? truncateToWidth(status, 1) : "?"));
	const tone = status === "error" || status === "failed" ? "error" : status === "warning" || isRunning ? "warning" : "accent";
	const columns: string[] = [];
	// The elapsed cell's index in `columns`; the schema has no such column below 24 cells.
	let elapsedIndex = -1;
	let elapsedWidth = 0;
	if (width >= 48) {
		// Unknown clocks stay empty rather than claiming a "?"; the cell reserves its width.
		const startClock =
			data.startedAt !== undefined
				? formatActivityClock(data.startedAt)
				: width < 96 && data.endedAt !== undefined
					? formatActivityClock(data.endedAt)
					: "";
		columns.push(theme.fg("dim", cell(startClock, 11)));
	}
	if (width >= 24) {
		columns.push(theme.fg(tone, cell(glyph, 1)));
		const size = (width >= 40 && width < 48) || width >= 64 ? 10 : 7;
		if (data.elapsedMs === undefined) {
			// Nothing to compose at paint time: the blank cell belongs to the static row.
			columns.push(elapsedCell(undefined, size));
		} else {
			elapsedIndex = columns.length;
			elapsedWidth = size;
			columns.push("");
		}
	}
	if (width >= 40) {
		const known = Number.isSafeInteger(data.outputTokens) && data.outputTokens! >= 0;
		// A row with no owning request shows an empty cell, never a "?" placeholder.
		// A reasoning count is provider-reported, so it never carries the estimate marker.
		const count = data.outputReasoning
			? `✻ ${data.outputTokens}`
			: `↓ ${data.outputEstimated ? "~" : ""}${data.outputTokens}`;
		columns.push(theme.fg("dim", cell(known ? count : "", width >= 48 && width < 64 ? 6 : 9)));
	}
	if (width >= 10)
		columns.push(theme.fg("accent", cell(clean(data.type), (width >= 40 && width < 48) || width >= 64 ? 10 : 6)));
	// `columns.join(" ") + " "` split around the elapsed cell: the cells before it, its own width,
	// and the cells after it with the separators the joined row needs.
	const beforeColumns = elapsedIndex >= 0 ? columns.slice(0, elapsedIndex) : columns;
	const afterColumns = elapsedIndex >= 0 ? columns.slice(elapsedIndex + 1) : [];
	const before = beforeColumns.length ? `${beforeColumns.join(" ")} ` : "";
	const elapsed = elapsedIndex >= 0 ? columns[elapsedIndex]! : "";
	// Without an elapsed column `before` already holds the prefix's trailing separator; with one,
	// that separator follows the elapsed cell.
	const after = elapsedIndex < 0 ? "" : `${afterColumns.length ? ` ${afterColumns.join(" ")}` : ""} `;
	const tag = data.origin ? `${truncateToWidth(clean(data.origin), 8, "…")} ` : "";
	const description = clean(data.description) + (rest.length ? ` · ${rest.join(" ")}` : "");
	// Preserve recorded end clocks, with the same reservation on every wide row.
	const reserve = width >= 96 ? 12 : 0;
	const room = Math.max(0, width - visibleWidth(before) - elapsedWidth - visibleWidth(after) - reserve);
	const body = theme.fg("text", truncateToWidth(tag + description, room, "…"));
	const end = reserve && data.endedAt !== undefined ? ` ${theme.fg("dim", formatActivityClock(data.endedAt))}` : "";
	const staticBefore = `${before}${elapsed}`;
	const staticAfter = `${after}${body}${end}`;
	const layout: ActivityRowLayout = {
		before: staticBefore,
		elapsedWidth,
		after: staticAfter,
		staticWidth: visibleWidth(staticBefore) + visibleWidth(staticAfter),
	};
	if (elapsedWidth === 0) layout.fixed = `${staticBefore}${staticAfter}`;
	return layout;
}

/** The cached layout for a row's static inputs; only `elapsedMs` is left to the caller. */
function activityRowLayout(data: ActivityRowData, width: number): ActivityRowLayout {
	if (layoutCacheTheme !== theme.colors) {
		// A stored layout holds resolved colors, so a new theme drops every entry rather than
		// letting a row paint the previous theme's colors.
		layoutCache.clear();
		layoutCacheCharacters = 0;
		layoutCacheTheme = theme.colors;
	}
	const key = layoutKey([
		width,
		// Presence, not value: a row with a clock and a row without one have different schemas,
		// while every value of the clock composes into the same layout.
		data.elapsedMs === undefined ? 0 : 1,
		data.type,
		data.description,
		data.metadata,
		data.spinner,
		data.origin,
		data.outputTokens,
		data.outputEstimated ? 1 : 0,
		data.outputReasoning ? 1 : 0,
		data.startedAt,
		data.endedAt,
	]);
	const stored = key.length <= LAYOUT_CACHE_MAX_KEY ? layoutCache.get(key) : undefined;
	if (stored !== undefined) {
		layoutCacheHits++;
		return stored;
	}
	layoutCacheMisses++;
	const layout = buildActivityRowLayout(data, width);
	if (key.length > LAYOUT_CACHE_MAX_KEY) return layout;
	layoutCache.set(key, layout);
	layoutCacheCharacters += key.length;
	while (layoutCache.size > LAYOUT_CACHE_LIMIT || layoutCacheCharacters > LAYOUT_CACHE_CHARACTERS) {
		const oldest = layoutCache.keys().next().value;
		if (oldest === undefined) break;
		layoutCache.delete(oldest);
		layoutCacheCharacters -= oldest.length;
	}
	return layout;
}

/** One width-selected schema for every row; absent observations occupy unknown slots. */
export function formatActivityRow(data: ActivityRowData, width: number, _expanded = false, hovered = false): string {
	if (!Number.isFinite(width) || width < 1) return "";
	width = Math.floor(width);
	const layout = activityRowLayout(data, width);
	let line = layout.fixed;
	if (line === undefined) {
		line = `${layout.before}${elapsedCell(data.elapsedMs, layout.elapsedWidth)}${layout.after}`;
		// Every cell is padded to its column and the body was truncated to the room the columns
		// left, so the row fits by construction; a row that somehow does not is clipped as before.
		if (layout.staticWidth + layout.elapsedWidth > width) line = truncateToWidth(line, width, "…");
	}
	return hovered ? theme.bg("selectedBg", line + " ".repeat(Math.max(0, width - visibleWidth(line)))) : line;
}
