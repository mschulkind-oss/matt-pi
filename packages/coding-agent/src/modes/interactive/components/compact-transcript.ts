import { type Component, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { CompactTranscriptHints, CompactTranscriptStatus } from "../../../core/transcript-presentation.ts";
import { sanitizeTranscriptText } from "../../../core/transcript-presentation.ts";
import { theme } from "../theme/theme.ts";
import { formatActivityElapsed } from "./activity-row.ts";
import { keyText } from "./keybinding-hints.ts";

export interface CompactTranscriptData {
	identity: string;
	status: CompactTranscriptStatus | "preparing";
	/**
	 * Live elapsed time of this row's own work, shown beside the state while it is in flight.
	 * Only a caller with a running item sets it; a settled row omits it so the state and the
	 * recorded clocks are the whole story.
	 */
	elapsedMs?: number;
	/** Notices retain delivery severity regardless of producer lifecycle hints. */
	statusAuthoritative?: boolean;
	/** Routine tool diagnostics stay semantically accurate without taking alert-level visual emphasis. */
	quietActivity?: boolean;
	/** Validated, copied data from CompactHintsCache or validateCompactHints. */
	hints?: CompactTranscriptHints;
}

/** Display severity can include nested alerts without changing the authoritative execution state. */
export function getDisplayStatus(data: CompactTranscriptData): CompactTranscriptData["status"] {
	if (data.statusAuthoritative) return data.status;
	const hintedStatus = data.hints?.error
		? data.hints.status === "warning"
			? "warning"
			: "error"
		: data.hints?.status;
	if (data.status === "error" || hintedStatus === "error") return "error";
	if (data.status === "warning" || hintedStatus === "warning") return "warning";
	return data.status === "info" ? (hintedStatus ?? "info") : data.status;
}

/** Format plain display data, not rendered components. The budget includes every returned row. */
export function formatCompactTranscript(
	data: CompactTranscriptData,
	width: number,
	maxLines = 2,
	expandHint = "",
): string[] {
	if (!Number.isFinite(width) || width < 1) return [];
	width = Math.floor(width);
	const budget = Number.isInteger(maxLines) && maxLines >= 1 && maxLines <= 4 ? maxLines : 2;
	const hints = data.hints;
	// Reserve the leading marker/word for the highest disclosed severity, even at one cell/line.
	const status = getDisplayStatus(data);
	const marker = { preparing: "…", running: "~", error: "!", warning: "?", completed: "+", cancelled: "-", info: "·" }[
		status
	];
	if (width === 1) return [marker];
	const identity = sanitizeTranscriptText(hints?.label || data.identity);
	// Successful rows need an action, not a repeated "completed" on every line.
	// Other lifecycle words stay explicit, especially failures and running work.
	// An in-flight row carries its own clock immediately after the state word, so the time and the
	// state read as one fact; the shared formatter is the only clock vocabulary in the transcript.
	const elapsed = data.elapsedMs === undefined ? "" : ` ${formatActivityElapsed(data.elapsedMs)}`;
	const heading = status === "completed" ? identity || "done" : `${status}${elapsed}${identity ? ` ${identity}` : ""}`;
	const rows = [truncateToWidth(`${marker} ${heading}`, width, "…")];
	const append = (value: string, clip = false): void => {
		if (!value) return;
		const last = rows.length - 1;
		const joined = `${rows[last]} · ${value}`;
		if (visibleWidth(joined) <= width) {
			rows[last] = joined;
		} else if (rows.length < budget) {
			if (visibleWidth(value) <= width) rows.push(value);
			else if (clip) rows.push(truncateToWidth(value, width, "…"));
		} else if (clip) {
			const remaining = width - visibleWidth(rows[last]) - 3;
			if (remaining > 1) rows[last] += ` · ${truncateToWidth(value, remaining, "…")}`;
		}
	};
	// Error/warning disclosure outranks identity and optional metrics. Do not reinterpret success.
	if (hints?.error) append(hints.error.replace(/^(?:error:\s*)+/i, ""), true);
	else if (
		!data.statusAuthoritative &&
		hints?.status &&
		hints.status !== status &&
		hints.status !== "completed" &&
		hints.status !== "info"
	)
		append(hints.status);
	// Keep execution completion/running state separate from nested display severity when space permits.
	if (status !== data.status && data.status !== "info") append(data.status);
	if (hints?.progress) append(`${hints.progress.completed}/${hints.progress.total}`);
	for (const count of hints?.counts ?? []) {
		if (count.value > 0) append(`${count.label} ${count.value}`);
	}
	for (const path of hints?.outputPaths ?? []) {
		const display = `output: ${path}`;
		append(visibleWidth(display) <= width ? display : "output available");
	}
	if (hints?.costUsd !== undefined) {
		const cost = hints.costUsd;
		// Significant digits preserve fractional-cent charges; the entire amount is atomic in layout.
		append(`$${cost === 0 || cost >= 0.01 ? cost.toFixed(2) : cost.toPrecision(2)}`);
	}
	if (hints?.summary && hints.summary !== data.status && hints.summary !== status) append(hints.summary, true);
	append(sanitizeTranscriptText(expandHint));
	// Only core adds styling later. Width truncation may emit an SGR reset, never producer ANSI.
	return rows;
}

/** Theme-aware shell shared by adapters. Producers never supply terminal components to this view. */
export class CompactTranscriptComponent implements Component {
	private data: CompactTranscriptData;
	private maxLines: number;
	private expandAction: "app.tools.expand" | "app.tools.inspect";

	constructor(
		data: CompactTranscriptData,
		maxLines = 2,
		expandAction: "app.tools.expand" | "app.tools.inspect" = "app.tools.expand",
	) {
		this.expandAction = expandAction;
		this.data = data;
		this.maxLines = maxLines;
	}

	setData(data: CompactTranscriptData, maxLines = this.maxLines): void {
		this.data = data;
		this.maxLines = maxLines;
	}

	invalidate(): void {}

	render(width: number): string[] {
		const status = getDisplayStatus(this.data);
		const color = status === "error" ? "error" : status === "warning" ? "warning" : "muted";
		const expandKey = keyText(this.expandAction);
		return formatCompactTranscript(this.data, width, this.maxLines, expandKey ? `(${expandKey})` : "").map(
			(line, index) => {
				if (this.data.quietActivity) return theme.fg("muted", line);
				if (width === 1) return theme.fg(color, line);
				// Make the action readable; color the severity marker, not every path
				// and metric in a failed tool's heading bright red.
				return index === 0
					? theme.fg(color, line.slice(0, 1)) + theme.fg("text", line.slice(1))
					: theme.fg(status === "error" || status === "warning" ? color : "muted", line);
			},
		);
	}
}
