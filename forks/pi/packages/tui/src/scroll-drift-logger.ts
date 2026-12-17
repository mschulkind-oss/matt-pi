import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface ScrollDriftRecord {
	ts: string;
	reason: "scroll_top_changed" | "top_line_shifted";
	prevScrollTop: number;
	nextScrollTop: number;
	anchorDelta: number;
	prevContentHeight: number;
	nextContentHeight: number;
	prevViewportHeight: number;
	nextViewportHeight: number;
	viewportWidth: number;
	topLineFoundAt: number | null;
	topLineOffset: number | null;
}

export interface ScrollDriftSnapshot {
	userScrollSeq: number;
	scrollTop: number;
	contentHeight: number;
	viewportHeight: number;
	viewportWidth: number;
	topLineHash: number;
}

const MAX_LOG_BYTES = 2 * 1024 * 1024;
const SEARCH_WINDOW_LINES = 60;

// Fast non-cryptographic FNV-1a 32-bit hash so drift logs never record transcript text.
export function hashScrollLine(line: string): number {
	let hash = 0x811c9dc5;
	for (let i = 0; i < line.length; i++) {
		hash ^= line.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return hash >>> 0;
}

function defaultLogPath(): string | undefined {
	const override = process.env.PI_SCROLL_DRIFT_LOG?.trim();
	if (override === "0" || override === "off" || override === "false") return undefined;
	if (override) return override;
	const agentDir = process.env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), ".pi", "agent");
	return path.join(agentDir, "logs", "scroll-drift.jsonl");
}

function appendBoundedJsonl(logPath: string, line: string): void {
	try {
		fs.mkdirSync(path.dirname(logPath), { recursive: true });
		try {
			const stat = fs.statSync(logPath);
			if (stat.size >= MAX_LOG_BYTES) {
				const backup = `${logPath}.1`;
				try {
					fs.rmSync(backup, { force: true });
				} catch {
					// Best effort rotation.
				}
				fs.renameSync(logPath, backup);
			}
		} catch {
			// File does not exist yet.
		}
		fs.appendFileSync(logPath, `${line}\n`, "utf8");
	} catch {
		// Diagnostic logging must never disrupt rendering.
	}
}

export function writeScrollDriftRecord(record: ScrollDriftRecord): void {
	const logPath = defaultLogPath();
	if (!logPath) return;
	appendBoundedJsonl(logPath, JSON.stringify(record));
}

export function detectScrollDrift(
	prev: ScrollDriftSnapshot | undefined,
	next: ScrollDriftSnapshot,
	anchorDelta: number,
	getLineAt: (index: number) => string | undefined,
	totalLines: number,
): ScrollDriftRecord | undefined {
	if (!prev) return undefined;
	// Ignore intentional user scrolls and terminal width reflows.
	if (prev.userScrollSeq !== next.userScrollSeq) return undefined;
	if (prev.viewportWidth !== next.viewportWidth) return undefined;

	const topLineChanged = prev.topLineHash !== next.topLineHash;
	const scrollTopChanged = prev.scrollTop !== next.scrollTop;
	if (!topLineChanged && !scrollTopChanged) return undefined;

	// If anchor compensation adjusted scrollTop and preserved the exact top line, that is not drift.
	if (!topLineChanged && anchorDelta !== 0 && next.scrollTop === prev.scrollTop + anchorDelta) {
		return undefined;
	}

	let topLineFoundAt: number | null = null;
	if (topLineChanged && totalLines > 0) {
		const start = Math.max(0, next.scrollTop - SEARCH_WINDOW_LINES);
		const end = Math.min(totalLines - 1, next.scrollTop + SEARCH_WINDOW_LINES);
		for (let dist = 1; dist <= SEARCH_WINDOW_LINES; dist++) {
			const down = next.scrollTop + dist;
			if (down <= end) {
				const line = getLineAt(down);
				if (line !== undefined && hashScrollLine(line) === prev.topLineHash) {
					topLineFoundAt = down;
					break;
				}
			}
			const up = next.scrollTop - dist;
			if (up >= start) {
				const line = getLineAt(up);
				if (line !== undefined && hashScrollLine(line) === prev.topLineHash) {
					topLineFoundAt = up;
					break;
				}
			}
		}
	}

	return {
		ts: new Date().toISOString(),
		reason: topLineChanged ? "top_line_shifted" : "scroll_top_changed",
		prevScrollTop: prev.scrollTop,
		nextScrollTop: next.scrollTop,
		anchorDelta,
		prevContentHeight: prev.contentHeight,
		nextContentHeight: next.contentHeight,
		prevViewportHeight: prev.viewportHeight,
		nextViewportHeight: next.viewportHeight,
		viewportWidth: next.viewportWidth,
		topLineFoundAt,
		topLineOffset: topLineFoundAt === null ? null : topLineFoundAt - next.scrollTop,
	};
}
