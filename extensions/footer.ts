/**
 * The repo-owned footer extension derived from the MIT-licensed pi-archimedes footer;
 * see THIRD_PARTY_NOTICES.md for the retained attribution.
 * package, ported verbatim from the fork's `packages/footer/src/` with the
 * other-VCS support deleted, the three upstream helpers inlined, and
 * `config.ts` rewritten as a read-only settings reader. Settings live in the
 * `footer` namespace of `settings.json`.
 *
 * dir | branch [+status] | worktree | model | ◕thinking · ⚠ext-status
 * ━ context% ↻compactions · request clock/rate · the `metrics` cells (↑↓ by default)
 *
 * Adaptive layout — wraps to additional lines instead of truncating:
 * - fits width → single line (system info · stats · context bar)
 * - doesn't fit → two lines (system info above, stats + bar below)
 * - left sections alone overflow → three or more lines
 * - oversized extension statuses are word-wrapped into multiple chunks so no
 *   content is ever truncated by truncateToWidth
 *
 * Ours vs pi's data (docs/features/footer.md):
 * - pi's own data, read straight from the host: model (`ctx.model`), thinking
 *   (`pi.getThinkingLevel()`), tokens/cost and context (pi's running session
 *   totals — see docs/reference/session-usage-accounting.md — or session
 *   entries on older hosts, and `ctx.getContextUsage()`),
 *   branch (`footerData.getGitBranch()`) and the `ctx.ui.setStatus()` texts
 *   (`footerData.getExtensionStatuses()`). pi's own FooterComponent renders
 *   the same numbers from the same sources.
 * - ours: the linked-worktree marker, the git status counts, the context bar,
 *   and the packing that wraps instead of truncating.
 */

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { execFile } from "node:child_process";
import { basename, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { sliceByColumn, stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { ExtensionAPI, ExtensionContext, SemanticMetricItem, SemanticNode } from "@earendil-works/pi-coding-agent";

// ── Inlined upstream footer helpers (from `packages/core/src/log.ts`
//    and `packages/core/src/text.ts`) ────────────────────────────────────────
// The suite does not write to the console. Two independent reasons:
//
// 1. On fullscreen screen a stray write lands inside the differential frame
//    and smears the viewport until the next full redraw. On regular screen it
//    scrolled away unseen, which is why the habit was cheap to keep.
// 2. In a subagent child every write is discarded anyway:
//    `subagent/src/stream.ts` drops any non-JSON stdout line (a guard for pi's
//    own startup messages), so a warning vanishes exactly when someone is
//    debugging a child run.
//
// So developer diagnostics go here, and a message the user must see goes to the
// notification surface (`ctx.ui.notify`) — never to stdout/stderr.
//
// Logging is opt-in and dumb on purpose: one env var naming a file, one
// appended line per call, and a `try/catch` that swallows every failure. A
// diagnostic that can throw, block, or fill a disk is a new bug class, and the
// whole point of the sink is to be trustworthy while another bug is in flight.
// Nothing else in this module touches the filesystem — it does not create
// directories, rotate, buffer, or truncate.

/**
 * Append one diagnostic line to `$PI_ARCHIMEDES_LOG` (legacy env name kept for compatibility).
 *
 * No-op when the variable is unset or empty, so a default install never
 * touches disk. When set, appends `[ISO-8601] [scope] message`. Never throws:
 * an unwritable path (missing directory, EISDIR, EACCES, a full volume) is
 * silently ignored, because losing a log line is always cheaper than failing a
 * render, an event handler, or a session.
 *
 * One *append* per call; the message is kept verbatim, so an entry built by
 * `describeError` spans the lines of its stack — which is the point of it.
 *
 * @param scope the package the line came from (e.g. `"session-name"`)
 * @param message the diagnostic text; multi-line text is kept verbatim
 */
export function diag(scope: string, message: string): void {
	const file = process.env.PI_ARCHIMEDES_LOG;
	if (!file) return;
	try {
		appendFileSync(file, `[${new Date().toISOString()}] [${scope}] ${message}\n`);
	} catch {
		// Logging must never be the reason something failed.
	}
}

/**
 * An error, formatted for `diag` — stack included.
 *
 * Task 6 moved errors off the console, and handing an error object to the
 * console used to print its stack on the way out. Formatting them down to
 * `err.message` would trade a visible stack for an invisible one, and at the sites this exists for —
 * a bus listener that threw, a footer frame that failed, a package whose
 * `import()` was refused — the error is **swallowed**, so this log is the only
 * place it is ever recorded and the stack is the only part naming its origin.
 *
 * Use the message alone (`err.message`) where someone on screen is about to
 * read the text — `ctx.ui.notify`, a tool result, a widget. A stack belongs in a
 * log file, never in a notification.
 *
 * @param err whatever a `catch` caught
 */
export function describeError(err: unknown): string {
	if (err instanceof Error) return err.stack ?? err.message;
	return String(err);
}

/**
 * Strip ALL ANSI escape sequences and trim. Covers:
 * - CSI: ESC [ ... letter (SGR, cursor movement, etc.)
 * - OSC: ESC ] ... ST (operating system commands, OSC 8 hyperlinks)
 * - DCS: ESC P ... ST (device control strings)
 * - APC: ESC _ ... ST (application program commands — pi's CURSOR_MARKER)
 * - SOS: ESC ^ ... ST (start of string)
 * - PM:  ESC \x5c ... ST (privacy message)
 * - Character set: ESC ( or ESC ) (DECSET/DECRST)
 *
 * This is a wrapper, not a delegation, and the **local pattern set is the
 * load-bearing half**. pi-tui's `stripTerminalSequences` leaves DCS, SOS, PM and
 * the charset designators in place and never trims, so delegating to it alone
 * would feed control bytes — and stray padding — to the startup section parser
 * (`ui/src/startup/sections.ts`) and the footer, both of which parse this
 * output. The `stripTerminalSequences` pass that follows is the backstop for the
 * sequences our patterns do *not* describe, chiefly the colon sub-parameter
 * form of SGR (`\x1b[38:2:R:G:Bm`) and other private CSI shapes, which would
 * otherwise survive into the parsed text.
 *
 * Trims whitespace. Use for text extraction.
 */
export function stripAnsi(s: string): string {
	const ours = s
		.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "")            // CSI
		.replace(/\x1b\].*?(?:\x07|\x1b\\)/g, "")           // OSC
		.replace(/\x1b[P^_\x5c].*?(?:\x07|\x1b\\)/g, "")    // DCS, SOS, APC, PM
		.replace(/\x1b[()]/g, "");                          // character set
	return stripTerminalSequences(ours).trim();
}

// ── utils/icons.ts ───────────────────────────────────────────────────────────

// Nerd Font icons
export const footerIcons = {
	model: "\udb81\udea9 ",
	directory: "\uf4d3 ",
	branch: "\uf126",
	worktree: "\u{f0405}",
	contextWindow: "\uee9c",
} as const;

// Git status display icons
export const gitDisplayIcons = {
	staged: "●",
	unstaged: "~",
	untracked: "U",
	ahead: "↑",
	behind: "↓",
} as const;

export const gitStatusColors: Record<keyof typeof gitDisplayIcons, "success" | "warning" | "dim" | "accent"> = {
	staged: "success",
	unstaged: "warning",
	untracked: "dim",
	ahead: "accent",
	behind: "warning",
};

export const thinkingLevelColors: Record<string, string> = {
	off: "dim",
	minimal: "thinkingMinimal",
	low: "thinkingLow",
	medium: "thinkingMedium",
	high: "thinkingHigh",
	xhigh: "thinkingXhigh",
	max: "thinkingMax",
};

// Thinking level glyphs — fill ramp: off/minimal open ○, low 25% ◔,
// medium 50% ◑, high 75% ◕, xhigh/max fully filled ● (level labeled by text)
export const thinkingLevelIcons: Record<string, string> = {
	off: "○",
	minimal: "○",
	low: "◔",
	medium: "◑",
	high: "◕",
	xhigh: "●",
	max: "●",
};

// Color function type used by formatting functions
export type ColorFn = (token: string, s: string) => string;

// ── utils/format.ts ──────────────────────────────────────────────────────────

// Token counts use binary units (1K = 1024)
const TOKEN_K = 1_024;
const TOKEN_M = 1_048_576;

export function formatTokenCount(count: number): string {
	// Token counts are integers; round here so a derived value (e.g. a count
	// reconstructed from a percentage) can never leak a fractional tail.
	if (count < TOKEN_K) return Math.round(count).toString();
	if (count < TOKEN_K * 10) return (count / TOKEN_K).toFixed(1) + "k";
	if (count < TOKEN_M) return Math.round(count / TOKEN_K) + "k";
	if (count < TOKEN_M * 10) return (count / TOKEN_M).toFixed(1) + "M";
	return Math.round(count / TOKEN_M) + "M";
}

/**
 * Context progress bar, capped at 30 visible columns so spare terminal width
 * does not turn the bar into a full-line ruler. Returns "" when there isn't
 * room for the icon, label and at least one bar segment.
 */
export function formatContextBar(colorize: ColorFn, percentValue: number, totalSpace: number): string {
	const pct = Math.min(1, Math.max(0, percentValue / 100));
	const pctLabel = Math.round(Math.max(0, percentValue)) + "%";
	// Fixed overhead: icon (1) + "  " (2) + " " (1) + percentage label
	const barLength = Math.min(totalSpace, 30) - 4 - pctLabel.length;
	if (barLength < 1) return "";

	const filledLength = percentValue > 0 ? Math.max(1, Math.round(pct * barLength)) : 0;
	const emptyLength = barLength - filledLength;

	const barToken = pct >= 0.9 ? "error" : pct >= 0.7 ? "warning" : "syntaxString";

	const filledBar = filledLength > 0 ? colorize(barToken, "━".repeat(filledLength)) : "";
	const emptyBar = emptyLength > 0 ? colorize("dim", "━".repeat(emptyLength)) : "";
	const bar = filledBar + emptyBar;

	return colorize(barToken, footerIcons.contextWindow) + "  " + bar + " " + colorize(barToken, pctLabel);
}

export function formatGitStatusIndicators(
	gitStatus: { staged: number; unstaged: number; untracked: number; ahead: number; behind: number },
	colorize: ColorFn,
): string {
	const statusParts: string[] = [];
	if (gitStatus.staged > 0) statusParts.push(colorize(gitStatusColors.staged, gitDisplayIcons.staged + gitStatus.staged));
	if (gitStatus.unstaged > 0) statusParts.push(colorize(gitStatusColors.unstaged, gitDisplayIcons.unstaged + gitStatus.unstaged));
	if (gitStatus.untracked > 0) statusParts.push(colorize(gitStatusColors.untracked, gitDisplayIcons.untracked + gitStatus.untracked));
	if (gitStatus.ahead > 0) statusParts.push(colorize(gitStatusColors.ahead, gitDisplayIcons.ahead + gitStatus.ahead));
	if (gitStatus.behind > 0) statusParts.push(colorize(gitStatusColors.behind, gitDisplayIcons.behind + gitStatus.behind));
	return statusParts.join("");
}

export function truncateBranch(name: string, max: number): string {
	return max > 0 ? truncateToWidth(name, max, "…") : name;
}

export function formatThinkingIndicator(thinkingLevel: string, colorize: ColorFn): string {
	return colorize(thinkingLevelColors[thinkingLevel] || "dim", `${thinkingLevelIcons[thinkingLevel] || "◑"} ${thinkingLevel}`);
}

/**
 * Wrap an extension status into chunks that fit the terminal.
 * - fits (visibleWidth ≤ width) → [status] (unchanged, including ANSI)
 * - oversized → greedy word-wrap: whole words packed per chunk; a single word
 *   wider than `width` is split at character level on the raw string (ANSI
 *   sequences stay attached to the chars they prefix because we split on plain
 *   whitespace only — never mid-escape).
 * No content is ever dropped; every returned chunk has visibleWidth ≤ width.
 */
export function wrapStatusToChunks(status: string, width: number): string[] {
	// Edge cases: empty/whitespace or non-positive width → return as-is
	if (width <= 0 || !status.trim()) return [status];
	// Already fits → return unchanged (preserves ANSI)
	if (visibleWidth(status) <= width) return [status];

	// Split on whitespace boundaries only — never inside ANSI escapes
	// (ANSI escapes contain no plain whitespace, so splitting on /\s+/ is safe)
	const words = status.split(/(\s+)/);
	// words alternates: [word, sep, word, sep, ...]
	// We reassemble non-sep tokens and carry sep tokens to preserve spacing context
	// Simpler: collect [token, isSep] pairs
	const tokens: Array<{ text: string; isSep: boolean }> = [];
	for (const w of words) {
		if (w === "") continue;
		tokens.push({ text: w, isSep: /^\s+$/.test(w) });
	}

	const chunks: string[] = [];
	let current = "";
	let currentW = 0;

	/**
	 * Split a single word (no whitespace) that is wider than `width` into
	 * sub-chunks of at most `width` visible columns, character by character.
	 * ANSI escapes are kept intact (we only split printable characters;
	 * the regex /\x1b\[[^m]*m/ never contains whitespace, so they were
	 * never split by the outer word-split, and here we advance char by char
	 * through the raw string, which keeps escape bytes together with their
	 * surrounding characters as long as we don't split inside an escape).
	 *
	 * Implementation: iterate character-by-character through the raw string,
	 * accumulating into a sub-chunk until adding the next char would exceed width.
	 */
	function splitWideWord(word: string): string[] {
		const result: string[] = [];
		let sub = "";
		let subW = 0;
		let i = 0;
		while (i < word.length) {
			// Detect ANSI escape sequence starting at i (\x1b[...m)
			// An escape contributes 0 visible width, so we append it whole.
			if (word[i] === "\x1b") {
				const end = word.indexOf("m", i + 1);
				if (end !== -1) {
					sub += word.slice(i, end + 1);
					i = end + 1;
					continue;
				}
			}
			// Regular character (may be multi-byte Unicode)
			const char = word[i]!;
			const charW = visibleWidth(char);
			if (subW + charW > width && sub !== "") {
				result.push(sub);
				sub = char;
				subW = charW;
			} else {
				sub += char;
				subW += charW;
			}
			i++;
		}
		if (sub !== "") result.push(sub);
		return result.length > 0 ? result : [word];
	}

	function flushCurrent() {
		if (current !== "") {
			chunks.push(current);
			current = "";
			currentW = 0;
		}
	}

	for (const token of tokens) {
		if (token.isSep) {
			// Separator — skip (we rebuild spacing implicitly via chunks)
			continue;
		}
		const word = token.text;
		const wordW = visibleWidth(word);

		if (wordW > width) {
			// Word is wider than the entire terminal — flush then char-split it
			flushCurrent();
			const subChunks = splitWideWord(word);
			for (let j = 0; j < subChunks.length - 1; j++) {
				chunks.push(subChunks[j]!);
			}
			// Last sub-chunk becomes the start of the next current
			const last = subChunks[subChunks.length - 1]!;
			current = last;
			currentW = visibleWidth(last);
		} else if (currentW === 0) {
			// Starting a new chunk
			current = word;
			currentW = wordW;
		} else if (currentW + 1 + wordW <= width) {
			// Append with a single space
			current += " " + word;
			currentW += 1 + wordW;
		} else {
			// Doesn't fit — flush and start new chunk
			flushCurrent();
			current = word;
			currentW = wordW;
		}
	}
	flushCurrent();

	return chunks.length > 0 ? chunks : [status];
}

// ── utils/stats.ts ───────────────────────────────────────────────────────────

export interface MessageUsage {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	cost?: { total?: number };
}

export interface TokenUsageStats {
	totalInput: number;
	totalOutput: number;
	totalCacheRead: number;
	totalCacheWrite: number;
	totalCost: number;
}

export function extractEntryUsage(sessionEntry: any): MessageUsage | null {
	if (sessionEntry?.type === "usage") {
		return sessionEntry.usage ?? null;
	}
	if (sessionEntry?.type === "message" && sessionEntry.message?.role === "assistant") {
		return sessionEntry.message.usage ?? null;
	}
	if (sessionEntry?.type === "message" && sessionEntry.message?.role === "toolResult" && sessionEntry.message.usage) {
		return sessionEntry.message.usage;
	}
	if ((sessionEntry?.type === "compaction" || sessionEntry?.type === "branch_summary") && sessionEntry.usage) {
		return sessionEntry.usage;
	}
	return null;
}

function snapshotUsage(usage: MessageUsage | null | undefined): MessageUsage | undefined {
	if (!usage) return undefined;
	return {
		input: usage.input ?? 0,
		output: usage.output ?? 0,
		cacheRead: usage.cacheRead ?? 0,
		cacheWrite: usage.cacheWrite ?? 0,
		cost: { total: usage.cost?.total ?? 0 },
	};
}

function usageEquals(a: MessageUsage | undefined, b: MessageUsage | undefined): boolean {
	if (!a && !b) return true;
	if (!a || !b) return false;
	return (
		(a.input ?? 0) === (b.input ?? 0) &&
		(a.output ?? 0) === (b.output ?? 0) &&
		(a.cacheRead ?? 0) === (b.cacheRead ?? 0) &&
		(a.cacheWrite ?? 0) === (b.cacheWrite ?? 0) &&
		(a.cost?.total ?? 0) === (b.cost?.total ?? 0)
	);
}

// Optional O(1) running-totals readers exposed by SessionManager (patch/pi 54175817b6+).
// Older Pi builds omit these methods and fall back to the anchored getEntries() / getBranch() walk.
interface RunningTotalsSessionManager {
	getRevision?: () => number;
	getEntryCount?: () => number;
	getUsageTotals?: () => {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		cost: number;
	};
	getUsageCostBreakdown?: () => Iterable<{ key: string; cost: number; tokens: number }>;
	getLatestCacheHitRate?: () => number | undefined;
	getCompactionCount?: () => number;
}

// Running total from initial scan — avoids re-scanning old entries on builds without getUsageTotals()
let runningTotal: TokenUsageStats | undefined;
let runningTotalEntryCount = 0;
let statsFirstEntryId: string | undefined;
let statsAnchorEntryId: string | undefined;
let lastTailUsage: MessageUsage | undefined;
let statsCache: TokenUsageStats | undefined;

export function getTokenUsageStats(ctx: ExtensionContext, entries?: readonly any[]): TokenUsageStats {
	if (entries === undefined) {
		const sm = ctx.sessionManager as RunningTotalsSessionManager;
		if (typeof sm.getUsageTotals === "function") {
			const totals = sm.getUsageTotals();
			return {
				totalInput: totals.input,
				totalOutput: totals.output,
				totalCacheRead: totals.cacheRead,
				totalCacheWrite: totals.cacheWrite,
				totalCost: totals.cost,
			};
		}
		entries = ctx.sessionManager.getEntries();
	}

	if (entries.length === 0) {
		resetStatsState();
		return {
			totalInput: 0,
			totalOutput: 0,
			totalCacheRead: 0,
			totalCacheWrite: 0,
			totalCost: 0,
		};
	}

	const anchorMatch =
		runningTotal !== undefined &&
		runningTotalEntryCount > 0 &&
		entries[0]?.id === statsFirstEntryId &&
		entries[runningTotalEntryCount - 1]?.id === statsAnchorEntryId;

	if (anchorMatch && runningTotal) {
		if (entries.length === runningTotalEntryCount) {
			// Invariant: for unchanged entry count, only the tail entry's usage mutates during streaming.
			const currentTailUsage = extractEntryUsage(entries[entries.length - 1]);
			if (!usageEquals(currentTailUsage ?? undefined, lastTailUsage)) {
				const pIn = lastTailUsage?.input ?? 0;
				const pOut = lastTailUsage?.output ?? 0;
				const pCr = lastTailUsage?.cacheRead ?? 0;
				const pCw = lastTailUsage?.cacheWrite ?? 0;
				const pCost = lastTailUsage?.cost?.total ?? 0;

				const cIn = currentTailUsage?.input ?? 0;
				const cOut = currentTailUsage?.output ?? 0;
				const cCr = currentTailUsage?.cacheRead ?? 0;
				const cCw = currentTailUsage?.cacheWrite ?? 0;
				const cCost = currentTailUsage?.cost?.total ?? 0;

				runningTotal = {
					totalInput: runningTotal.totalInput + (cIn - pIn),
					totalOutput: runningTotal.totalOutput + (cOut - pOut),
					totalCacheRead: runningTotal.totalCacheRead + (cCr - pCr),
					totalCacheWrite: runningTotal.totalCacheWrite + (cCw - pCw),
					totalCost: runningTotal.totalCost + (cCost - pCost),
				};
				lastTailUsage = snapshotUsage(currentTailUsage);
				statsCache = runningTotal;
				return runningTotal;
			}

			if (statsCache !== undefined) {
				return statsCache;
			}
			statsCache = { ...runningTotal };
			return statsCache;
		}

		if (entries.length > runningTotalEntryCount) {
			let totalInput = runningTotal.totalInput;
			let totalOutput = runningTotal.totalOutput;
			let totalCacheRead = runningTotal.totalCacheRead;
			let totalCacheWrite = runningTotal.totalCacheWrite;
			let totalCost = runningTotal.totalCost;

			const prevTailUsage = extractEntryUsage(entries[runningTotalEntryCount - 1]);
			if (!usageEquals(prevTailUsage ?? undefined, lastTailUsage)) {
				const pIn = lastTailUsage?.input ?? 0;
				const pOut = lastTailUsage?.output ?? 0;
				const pCr = lastTailUsage?.cacheRead ?? 0;
				const pCw = lastTailUsage?.cacheWrite ?? 0;
				const pCost = lastTailUsage?.cost?.total ?? 0;

				const cIn = prevTailUsage?.input ?? 0;
				const cOut = prevTailUsage?.output ?? 0;
				const cCr = prevTailUsage?.cacheRead ?? 0;
				const cCw = prevTailUsage?.cacheWrite ?? 0;
				const cCost = prevTailUsage?.cost?.total ?? 0;

				totalInput += cIn - pIn;
				totalOutput += cOut - pOut;
				totalCacheRead += cCr - pCr;
				totalCacheWrite += cCw - pCw;
				totalCost += cCost - pCost;
			}

			for (let i = runningTotalEntryCount; i < entries.length; i++) {
				const u = extractEntryUsage(entries[i]);
				if (u) {
					totalInput += u.input ?? 0;
					totalOutput += u.output ?? 0;
					totalCacheRead += u.cacheRead ?? 0;
					totalCacheWrite += u.cacheWrite ?? 0;
					totalCost += u.cost?.total ?? 0;
				}
			}

			runningTotal = { totalInput, totalOutput, totalCacheRead, totalCacheWrite, totalCost };
			runningTotalEntryCount = entries.length;
			statsFirstEntryId = entries[0]?.id;
			statsAnchorEntryId = entries[entries.length - 1]?.id;
			lastTailUsage = snapshotUsage(extractEntryUsage(entries[entries.length - 1]));
			statsCache = runningTotal;
			return runningTotal;
		}
	}

	// Else (first run, entries truncated, or branch switch where anchor id mismatched):
	let totalInput = 0,
		totalOutput = 0,
		totalCacheRead = 0,
		totalCacheWrite = 0,
		totalCost = 0;

	for (const sessionEntry of entries) {
		const u = extractEntryUsage(sessionEntry);
		if (u) {
			totalInput += u.input ?? 0;
			totalOutput += u.output ?? 0;
			totalCacheRead += u.cacheRead ?? 0;
			totalCacheWrite += u.cacheWrite ?? 0;
			totalCost += u.cost?.total ?? 0;
		}
	}

	runningTotal = { totalInput, totalOutput, totalCacheRead, totalCacheWrite, totalCost };
	runningTotalEntryCount = entries.length;
	statsFirstEntryId = entries[0]?.id;
	statsAnchorEntryId = entries[entries.length - 1]?.id;
	lastTailUsage = snapshotUsage(extractEntryUsage(entries[entries.length - 1]));
	statsCache = runningTotal;
	return runningTotal;
}

// On older Pi builds without running totals, getContextUsage() rebuilds the session
// projection, so recompute only when the session moves. On builds with running totals
// (`getRevision`), core serves getContextUsage() directly from O(1) active-branch totals.
let contextUsageCache:
	| { sessionId: string; leafId: string | null; entryCount: number; model: unknown; value: ReturnType<ExtensionContext["getContextUsage"]> }
	| undefined;

function getCachedContextUsage(
	ctx: ExtensionContext,
	entryCount: number,
): ReturnType<ExtensionContext["getContextUsage"]> {
	const sessionId = typeof ctx.sessionManager.getSessionId === "function" ? ctx.sessionManager.getSessionId() : undefined;
	const leafId = typeof ctx.sessionManager.getLeafId === "function" ? ctx.sessionManager.getLeafId() : null;
	if (sessionId === undefined) return ctx.getContextUsage();
	const model = ctx.model;
	const cached = contextUsageCache;
	if (cached && cached.sessionId === sessionId && cached.leafId === leafId && cached.entryCount === entryCount && cached.model === model) {
		return cached.value;
	}
	const value = ctx.getContextUsage();
	contextUsageCache = { sessionId, leafId, entryCount, model, value };
	return value;
}
/** Cache hit rate of the latest assistant prompt, not cumulative session usage. */
export function latestCacheHitRate(entries: readonly unknown[]): number | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i] as { type?: unknown; message?: { role?: unknown; usage?: Partial<MessageUsage> } } | undefined;
		if (entry?.type !== "message" || entry.message?.role !== "assistant") continue;
		const usage = entry.message.usage;
		if (!usage) return undefined;
		const input = usage.input;
		const read = usage.cacheRead;
		const write = usage.cacheWrite;
		if (![input, read, write].every((value) => typeof value === "number" && Number.isFinite(value) && value >= 0)) {
			return undefined;
		}
		const total = input! + read! + write!;
		return total > 0 ? (read! / total) * 100 : undefined;
	}
	return undefined;
}

/** Clear the stats cache — call when a new message arrives. */
export function invalidateStatsCache(): void {
	statsCache = undefined;
}

/** Reset all module-level stats state for clean isolation. */
export function resetStatsState(): void {
	runningTotal = undefined;
	runningTotalEntryCount = 0;
	statsFirstEntryId = undefined;
	statsAnchorEntryId = undefined;
	lastTailUsage = undefined;
	statsCache = undefined;
	contextUsageCache = undefined;
}

export interface ContextWindowInfo {
	percent: string;
	percentValue: number;
	tokens: number;
	windowSize: number;
}

export function getContextWindowInfo(
	ctx: ExtensionContext,
	entries?: readonly any[],
	precomputedStats?: TokenUsageStats,
): ContextWindowInfo {
	const sm = ctx.sessionManager as RunningTotalsSessionManager;
	let contextUsage: ReturnType<ExtensionContext["getContextUsage"]>;
	if (typeof sm.getRevision === "function") {
		contextUsage = ctx.getContextUsage();
	} else {
		if (entries === undefined && typeof sm.getEntryCount !== "function") {
			entries = ctx.sessionManager.getEntries();
		}
		const entryCount = entries !== undefined ? entries.length : sm.getEntryCount!();
		contextUsage = getCachedContextUsage(ctx, entryCount);
	}
	const modelContextWindow = contextUsage?.contextWindow ?? ctx.model?.contextWindow ?? 0;
	const tokenStats = precomputedStats ?? getTokenUsageStats(ctx, entries);
	const percentValue =
		contextUsage?.percent ??
		(modelContextWindow > 0 ? ((tokenStats.totalInput + tokenStats.totalOutput) / modelContextWindow) * 100 : 0);
	// The integer count core reports, so the footer never rebuilds it from the percentage.
	const tokens =
		contextUsage?.tokens ??
		(modelContextWindow > 0 ? tokenStats.totalInput + tokenStats.totalOutput : 0);

	return {
		percent: contextUsage?.percent != null ? percentValue.toFixed(1) : "?",
		percentValue,
		tokens,
		windowSize: modelContextWindow,
	};
}

// ── utils/git.ts ─────────────────────────────────────────────────────────────

export interface GitStatus {
	staged: number;
	unstaged: number;
	untracked: number;
	ahead: number;
	behind: number;
}

const STAGED_INDEX_STATES = ["A", "M", "D", "R", "C", "U", "T"] as const;
// "A" = intent-to-add (`git add -N`)
const UNSTAGED_WORKTREE_STATES = ["M", "D", "U", "A"] as const;

// `--no-optional-locks` is the whole promise this extension's reads make: it observes the
// repository and writes nothing to it. Without it, `git status` refreshes the index as a side
// effect, and that refresh takes `.git/index.lock` in whatever checkout the session is in — the
// one a lander, a lane, or the owner is staging into at that moment. Measured 2026-09-24 in a busy
// repository checkout: a `git status --short --branch` died `fatal: Unable to create
// '/workspace/.git/index.lock': File exists` while this poller's `git status --porcelain=v2
// -uall` was the only git child alive. The footer asks every 2 seconds, forever, in every
// session; a read that costs another process its lock is not a read.
const GIT_STATUS_ARGS = ["--no-optional-locks", "status", "--porcelain=v2", "--branch", "-uall"];
const EMPTY_GIT_STATUS: GitStatus = { staged: 0, unstaged: 0, untracked: 0, ahead: 0, behind: 0 };

// Cache TTL: 2 seconds — git status doesn't change on every render
const GIT_CACHE_TTL_MS = 2_000;

interface GitCacheEntry {
	value: GitStatus;
	timestamp: number;
}

interface WorktreeCacheEntry {
	value: boolean;
	timestamp: number;
}

let gitStatusCache: GitCacheEntry | undefined;
let worktreeCache: WorktreeCacheEntry | undefined;
let gitRefreshInFlight = false;
let worktreeRefreshInFlight = false;

interface FileStates {
	indexField: string;
	workTreeField: string;
}

function parseGitStatusLine(line: string): FileStates | null {
	// Scored format: "<score> XY..."
	const scoredMatch = line.match(/^\d+ (..) /);
	if (scoredMatch) return { indexField: scoredMatch[1]![0]!, workTreeField: scoredMatch[1]![1]! };

	// Unscored format: "XY..."
	const noScoreMatch = line.match(/^(..) /);
	if (noScoreMatch) return { indexField: noScoreMatch[1]![0]!, workTreeField: noScoreMatch[1]![1]! };

	// Untracked format: "? ..."
	const untrackedMatch = line.match(/^(.) (.)/);
	if (!untrackedMatch) return null;
	return { indexField: untrackedMatch[1]!, workTreeField: untrackedMatch[2]! };
}

function parseGitOutput(output: string): GitStatus {
	const status: GitStatus = { staged: 0, unstaged: 0, untracked: 0, ahead: 0, behind: 0 };

	for (const line of output.trim().split("\n")) {
		// Branch headers: "# branch.ab +<ahead> -<behind>" (only when an upstream is set)
		if (line.startsWith("# ")) {
			const ab = line.match(/^# branch\.ab \+(\d+) -(\d+)/);
			if (ab) {
				status.ahead = Number(ab[1]);
				status.behind = Number(ab[2]);
			}
			continue;
		}

		const fileStates = parseGitStatusLine(line);
		if (!fileStates) continue;

		if (STAGED_INDEX_STATES.includes(fileStates.indexField as unknown as typeof STAGED_INDEX_STATES[number])) {
			status.staged++;
		}
		if (fileStates.indexField === "?") {
			status.untracked++;
		} else if (UNSTAGED_WORKTREE_STATES.includes(fileStates.workTreeField as unknown as typeof UNSTAGED_WORKTREE_STATES[number])) {
			status.unstaged++;
		}
	}
	return status;
}

function gitStatusEquals(a: GitStatus, b: GitStatus): boolean {
	return (
		a.staged === b.staged &&
		a.unstaged === b.unstaged &&
		a.untracked === b.untracked &&
		a.ahead === b.ahead &&
		a.behind === b.behind
	);
}

/** Refresh git status without blocking the render loop. */
function scheduleGitRefresh(): void {
	if (gitRefreshInFlight) return;
	gitRefreshInFlight = true;
	const staleValue = gitStatusCache?.value ?? EMPTY_GIT_STATUS;
	// Defer posix_spawn past the current render frame so render() never pays
	// subprocess spawn latency (visible on macOS profiles).
	setImmediate(() => {
		execFile(
			"git",
			GIT_STATUS_ARGS,
			{ cwd: process.cwd(), encoding: "utf8", timeout: 2_000 },
			(error, stdout) => {
				gitRefreshInFlight = false;
				const next = error ? staleValue : parseGitOutput(stdout);
				gitStatusCache = { value: next, timestamp: Date.now() };
				// Ask for a frame only when a displayed count actually moved: the footer
				// painted the stale (or empty pending) value, and pi draws no frame unless
				// one is requested. An unchanged reply must stay silent, or the TTL drives
				// a render forever.
				if (!gitStatusEquals(next, staleValue)) notifyVcsChange();
			},
		);
	});
}

export function getGitStatus(): GitStatus {
	// Return cached result if still fresh
	if (gitStatusCache && Date.now() - gitStatusCache.timestamp < GIT_CACHE_TTL_MS) {
		return gitStatusCache.value;
	}

	// Never block a render on git: return cached (or empty pending) status while
	// the asynchronous refresh runs in the background.
	scheduleGitRefresh();
	return gitStatusCache?.value ?? EMPTY_GIT_STATUS;
}

function parseWorktreeOutput(output: string, realCwd: string): boolean {
	const worktreeEntries = output.trim().split("\n\n").filter(Boolean);
	if (worktreeEntries.length <= 1) return false;

	// The first porcelain entry is always the main worktree: only linked ones
	// can match.
	for (let i = 1; i < worktreeEntries.length; i++) {
		const pathLine = worktreeEntries[i]!.split("\n").find((line) => line.startsWith("worktree "));
		const worktreePath = pathLine?.replace("worktree ", "");
		if (worktreePath && (realCwd === worktreePath || realCwd.startsWith(worktreePath + "/"))) return true;
	}
	return false;
}

function scheduleWorktreeRefresh(): void {
	if (worktreeRefreshInFlight) return;
	worktreeRefreshInFlight = true;
	const staleValue = worktreeCache?.value ?? false;
	const cwd = process.cwd();
	const realCwdPromise = realpath(cwd).catch(() => cwd);
	execFile(
		"git",
		["worktree", "list", "--porcelain"],
		{ cwd, encoding: "utf8", timeout: 2_000 },
		async (error, stdout) => {
			let value = staleValue;
			if (!error) {
				try {
					value = parseWorktreeOutput(stdout, await realCwdPromise);
				} catch {
					/* keep stale value */
				}
			}
			worktreeRefreshInFlight = false;
			worktreeCache = { value, timestamp: Date.now() };
			// Same rule as git status: repaint only when the answer changed.
			if (value !== staleValue) notifyVcsChange();
		},
	);
}

/**
 * Returns true when cwd is inside a linked worktree (not the main clone).
 * Returns false when cwd is the main clone, not a git repo, or not yet known.
 */
export function isInsideLinkedWorktree(): boolean {
	// Return cached result if still fresh
	if (worktreeCache && Date.now() - worktreeCache.timestamp < GIT_CACHE_TTL_MS) {
		return worktreeCache.value;
	}

	// Never block a render on git: return cached (or false pending) answer while
	// the asynchronous refresh runs in the background.
	scheduleWorktreeRefresh();
	return worktreeCache?.value ?? false;
}

// ── utils/model-share.ts ─────────────────────────────────────────────────────

/**
 * Each model's share of the session's recorded tokens.
 *
 * THE QUESTION. The ↑ ↓ R W totals are one figure for the whole session, and the
 * model label beside them names the route requests are going through now. Neither
 * answers "how much of this session went to each model", and a session can spend
 * its tokens on more than one: the seat switches mid-session, and a compaction
 * summary is written by whichever model is selected when it runs.
 *
 * THE RULE. A token is attributed to the model RECORDED on the entry that carries
 * it — `message.model` on an assistant message, `model` on a `usage` entry. The
 * live route (`ctx.model`) is not an input here at all: it changes without a token
 * moving, so a model that served the session and then lost the route would show as
 * nothing. This function therefore takes the entries and never the context.
 *
 * Usage an entry records WITHOUT naming a model — a compaction or branch summary,
 * a toolResult — cannot be attributed from the record. It is its own row,
 * `unattributed`, rather than a guess at whichever model was selected at the time.
 * So the rows sum to the session's recorded token total and their shares to 100%,
 * which is the property the test pins: the breakdown reconciles with the totals
 * beside it instead of quietly covering a subset of them.
 *
 * A model with no recorded tokens is not a row: it was not used, and a 0% line
 * would claim otherwise. Rows are ordered by tokens, largest first, with the label
 * breaking ties so the order never depends on insertion.
 */

/** The row label for usage the session record does not attribute to a model. */
export const UNATTRIBUTED_LABEL = "unattributed";

export interface ModelTokenShare {
	/** The provider recorded beside the model, when the record names one. */
	provider?: string;
	/** The model id recorded on the usage records; absent on the unattributed row. */
	model?: string;
	/** `provider/model` exactly as recorded, or {@link UNATTRIBUTED_LABEL}. */
	label: string;
	/** input + output + cacheRead + cacheWrite over this model's records. */
	tokens: number;
	/** Percent of the session's recorded tokens; the rows sum to 100. */
	share: number;
}

/** The record's own attribution; `key` is "" when the record names no model. */
interface Attribution {
	key: string;
	provider?: string;
	model?: string;
}

interface Bucket {
	provider?: string;
	model?: string;
	tokens: number;
}

/** The four fields the footer's ↑ ↓ R W totals count, so a share is of those tokens. */
function usageTokens(usage: MessageUsage | null | undefined): number {
	if (!usage) return 0;
	return (usage.input ?? 0) + (usage.output ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
}

function attributionOf(sessionEntry: unknown): Attribution {
	const entry = sessionEntry as {
		type?: unknown;
		provider?: unknown;
		model?: unknown;
		message?: { role?: unknown; provider?: unknown; model?: unknown };
	} | undefined;
	// Only the two record shapes that name a model attribute usage: an assistant
	// message and an explicit `usage` entry. Everything else carries usage with no
	// model, which is what the unattributed row is for.
	const provider = entry?.type === "usage"
		? entry.provider
		: entry?.type === "message" && entry.message?.role === "assistant"
			? entry.message.provider
			: undefined;
	const model = entry?.type === "usage"
		? entry.model
		: entry?.type === "message" && entry.message?.role === "assistant"
			? entry.message.model
			: undefined;
	if (typeof model !== "string" || model.length === 0) return { key: "" };
	return {
		// The provider is part of the identity: the same id on two providers is two
		// routes with two prices, and the label shows both.
		key: `${typeof provider === "string" ? provider : ""}\u0000${model}`,
		...(typeof provider === "string" && provider.length > 0 ? { provider } : {}),
		model,
	};
}

function addTokens(buckets: Map<string, Bucket>, attribution: Attribution, tokens: number): void {
	const bucket = buckets.get(attribution.key) ?? { ...attribution, tokens: 0 };
	bucket.tokens += tokens;
	if (bucket.tokens === 0) buckets.delete(attribution.key);
	else buckets.set(attribution.key, bucket);
}

/** The public rows for one set of buckets, ordered and with shares of their own total. */
function sharesOf(buckets: Map<string, Bucket>): ModelTokenShare[] {
	let total = 0;
	for (const bucket of buckets.values()) total += bucket.tokens;
	if (total <= 0) return [];
	const rows: ModelTokenShare[] = [];
	for (const bucket of buckets.values()) {
		if (bucket.tokens <= 0) continue;
		rows.push({
			...(bucket.provider !== undefined ? { provider: bucket.provider } : {}),
			...(bucket.model !== undefined ? { model: bucket.model } : {}),
			label: bucket.model === undefined ? UNATTRIBUTED_LABEL : `${bucket.provider ?? "?"}/${bucket.model}`,
			tokens: bucket.tokens,
			share: (bucket.tokens / total) * 100,
		});
	}
	rows.sort((a, b) => b.tokens - a.tokens || a.label.localeCompare(b.label));
	return rows;
}

const TOOLS_SUMMARIES_BUCKET_KEY = "Tools/summaries";

/** Convert SessionManager's running UsageCostBreakdown into footer model-share rows. */
export function modelTokenSharesFromBreakdown(
	breakdown: Iterable<{ key: string; tokens: number }>,
): ModelTokenShare[] {
	const buckets = new Map<string, Bucket>();
	for (const entry of breakdown) {
		if (entry.tokens <= 0) continue;
		if (entry.key === TOOLS_SUMMARIES_BUCKET_KEY) {
			addTokens(buckets, { key: "" }, entry.tokens);
			continue;
		}
		const slash = entry.key.indexOf("/");
		const provider = slash >= 0 ? entry.key.slice(0, slash) : "";
		const model = slash >= 0 ? entry.key.slice(slash + 1) : entry.key;
		if (model.length === 0) {
			addTokens(buckets, { key: "" }, entry.tokens);
			continue;
		}
		addTokens(
			buckets,
			{
				key: `${provider}\u0000${model}`,
				...(provider.length > 0 ? { provider } : {}),
				model,
			},
			entry.tokens,
		);
	}
	return sharesOf(buckets);
}

let breakdownSharesCache:
	| { sessionId: string; revision: number; shares: ModelTokenShare[] }
	| undefined;

function getSessionModelTokenShares(
	ctx: ExtensionContext,
	readEntries: () => readonly unknown[],
): ModelTokenShare[] {
	const sm = ctx.sessionManager as RunningTotalsSessionManager;
	if (typeof sm.getUsageCostBreakdown === "function") {
		const sessionId = typeof ctx.sessionManager.getSessionId === "function" ? ctx.sessionManager.getSessionId() : undefined;
		const revision = typeof sm.getRevision === "function" ? sm.getRevision() : undefined;
		if (
			sessionId !== undefined &&
			revision !== undefined &&
			breakdownSharesCache?.sessionId === sessionId &&
			breakdownSharesCache.revision === revision
		) {
			return breakdownSharesCache.shares;
		}
		const shares = modelTokenSharesFromBreakdown(sm.getUsageCostBreakdown());
		if (sessionId !== undefined && revision !== undefined) {
			breakdownSharesCache = { sessionId, revision, shares };
		}
		return shares;
	}
	return getModelTokenShares(readEntries());
}

/** Pure form: one row per model the entries record, plus unattributed usage. */
export function modelTokenShares(entries: readonly unknown[]): ModelTokenShare[] {
	const buckets = new Map<string, Bucket>();
	for (const sessionEntry of entries) {
		const usage = extractEntryUsage(sessionEntry);
		if (!usage) continue;
		addTokens(buckets, attributionOf(sessionEntry), usageTokens(usage));
	}
	return sharesOf(buckets);
}

// Running buckets from the previous frame — the footer renders on every frame, so a
// full rescan of a long session would repeat work the totals scan already avoids
// (docs/features/footer.md, "Adaptive packing"; the perf patches after it). The
// anchor is the same one getTokenUsageStats() uses, and so is its invariant: for an
// unchanged entry count only the tail entry's usage mutates while streaming.
let runningBuckets: Map<string, Bucket> | undefined;
let runningEntryCount = 0;
let lastFirstEntryId: string | undefined;
let lastAnchorEntryId: string | undefined;
let lastTail: { key: string; tokens: number } | undefined;
let sharesCache: ModelTokenShare[] | undefined;

/**
 * {@link modelTokenShares} behind that anchor cache. `entries` is the caller's
 * single copy of the session for this frame (`ctx.sessionManager.getEntries()`).
 */
export function getModelTokenShares(entries: readonly unknown[]): ModelTokenShare[] {
	if (entries.length === 0) {
		resetModelShareState();
		return [];
	}

	const anchorMatch =
		runningBuckets !== undefined &&
		runningEntryCount > 0 &&
		(entries[0] as { id?: string } | undefined)?.id === lastFirstEntryId &&
		(entries[runningEntryCount - 1] as { id?: string } | undefined)?.id === lastAnchorEntryId;

	if (anchorMatch && runningBuckets) {
		if (entries.length === runningEntryCount) {
			const tailEntry = entries[entries.length - 1];
			const attribution = attributionOf(tailEntry);
			const tokens = usageTokens(extractEntryUsage(tailEntry));
			if (lastTail && (attribution.key !== lastTail.key || tokens !== lastTail.tokens)) {
				addTokens(runningBuckets, { key: lastTail.key }, -lastTail.tokens);
				addTokens(runningBuckets, attribution, tokens);
				lastTail = { key: attribution.key, tokens };
				sharesCache = undefined;
			}
			sharesCache ??= sharesOf(runningBuckets);
			return sharesCache;
		}

		if (entries.length > runningEntryCount) {
			// The entry that was the tail may have finished streaming, then new entries
			// were appended: re-price that one, then add what is new.
			const previousTail = entries[runningEntryCount - 1];
			const previousAttribution = attributionOf(previousTail);
			const previousTokens = usageTokens(extractEntryUsage(previousTail));
			if (lastTail && (previousAttribution.key !== lastTail.key || previousTokens !== lastTail.tokens)) {
				addTokens(runningBuckets, { key: lastTail.key }, -lastTail.tokens);
				addTokens(runningBuckets, previousAttribution, previousTokens);
			}
			for (let i = runningEntryCount; i < entries.length; i++) {
				const usage = extractEntryUsage(entries[i]);
				if (!usage) continue;
				addTokens(runningBuckets, attributionOf(entries[i]), usageTokens(usage));
			}
			const tailEntry = entries[entries.length - 1];
			runningEntryCount = entries.length;
			lastFirstEntryId = (entries[0] as { id?: string } | undefined)?.id;
			lastAnchorEntryId = (tailEntry as { id?: string } | undefined)?.id;
			lastTail = { key: attributionOf(tailEntry).key, tokens: usageTokens(extractEntryUsage(tailEntry)) };
			sharesCache = sharesOf(runningBuckets);
			return sharesCache;
		}
	}

	// First run, a truncated session, or a branch switch whose anchor no longer matches.
	const buckets = new Map<string, Bucket>();
	for (const sessionEntry of entries) {
		const usage = extractEntryUsage(sessionEntry);
		if (!usage) continue;
		addTokens(buckets, attributionOf(sessionEntry), usageTokens(usage));
	}
	const tailEntry = entries[entries.length - 1];
	runningBuckets = buckets;
	runningEntryCount = entries.length;
	lastFirstEntryId = (entries[0] as { id?: string } | undefined)?.id;
	lastAnchorEntryId = (tailEntry as { id?: string } | undefined)?.id;
	lastTail = { key: attributionOf(tailEntry).key, tokens: usageTokens(extractEntryUsage(tailEntry)) };
	sharesCache = sharesOf(buckets);
	return sharesCache;
}

/** Reset the module-level state, so a test (or a replaced session) starts clean. */
export function resetModelShareState(): void {
	runningBuckets = undefined;
	runningEntryCount = 0;
	lastFirstEntryId = undefined;
	lastAnchorEntryId = undefined;
	lastTail = undefined;
	sharesCache = undefined;
	breakdownSharesCache = undefined;
}

// ── utils/vcs-change-events.ts ───────────────────────────────────────────────

/**
 * A tiny change bus for the VCS facts the footer displays (git status counts,
 * linked-worktree answer).
 *
 * Those facts are refreshed in the background (`execFile`) so a render never
 * blocks, but a background reply has no way to say "the value you painted is
 * now wrong": pi draws a frame only when the host requests one, so the footer
 * would keep showing the stale number until unrelated activity repaints it.
 * The utils that own a cache publish here when a refresh actually changed the
 * visible value, and the footer subscribes and requests a render.
 *
 * Listeners are notified only on a *change* — a refresh that returns the same
 * value stays silent, otherwise the 2s cache TTL would drive a render every
 * two seconds forever.
 */

export type VcsChangeListener = () => void;

const listeners = new Set<VcsChangeListener>();

/** Subscribe to visible VCS changes. Returns an unsubscribe function. */
export function onVcsChange(listener: VcsChangeListener): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

/** Tell subscribers the displayed VCS facts changed. Never throws. */
export function notifyVcsChange(): void {
	for (const listener of [...listeners]) {
		try {
			listener();
		} catch {
			/* a listener must not break the refresh callback that published */
		}
	}
}

// ── utils/layout.ts ──────────────────────────────────────────────────────────

/**
 * Footer line-packing.
 *
 * Chunks are the individual footer pieces (dir, branch, worktree, model,
 * thinking, stats, context bar). Packing decides how many lines the footer
 * needs so nothing gets silently truncated:
 *
 * - one line, if everything fits
 * - two lines, if the tail (e.g. stats) no longer fits
 * - three or more, if the left sections themselves overflow the terminal
 *
 * Every chunk is atomic — it is never cut in half. A single chunk wider
 * than the terminal occupies a line of its own; the caller is responsible
 * for clamping it (last-resort truncation of one irreducibly long item).
 */

/** Visible width of the " │ " footer section separator. */
export const SEP_W = 3;
/** The footer section separator string (without ANSI colouring — colour it at the call site). */
export const SEPARATOR = " │ ";

/**
 * Total visible columns of chunks joined by a separator of `sepWidth`
 * visible characters.
 */
function measureChunks(chunks: string[], sepWidth = 3): number {
	let w = 0;
	for (let i = 0; i < chunks.length; i++) {
		w += (i > 0 ? sepWidth : 0) + visibleWidth(chunks[i]!);
	}
	return w;
}

/**
 * Greedily pack chunks into groups of lines, each guaranteed to satisfy
 * `sum(chunkWidth) + sepWidth * (count - 1) <= width` when joined — with the
 * sole exception of a single chunk wider than `width` (own line).
 *
 * @param chunks atomic footer pieces, in desired display order
 * @param width  terminal width in visible columns
 * @param sepWidth visible width of the join separator (default 3, for " │ ")
 */
export function packFooterLines(chunks: string[], width: number, sepWidth = 3): string[][] {
	if (chunks.length === 0) return [];
	if (width <= 0) return chunks.map((c) => [c]);

	const groups: string[][] = [];
	let group: string[] = [];
	let groupW = 0;

	for (const chunk of chunks) {
		const w = visibleWidth(chunk);
		if (group.length === 0) {
			group = [chunk];
			groupW = w;
		} else if (groupW + sepWidth + w <= width) {
			group.push(chunk);
			groupW += sepWidth + w;
		} else {
			groups.push(group);
			group = [chunk];
			groupW = w;
		}
	}
	if (group.length > 0) groups.push(group);
	return groups;
}

/**
 * Render the footer's fixed two rows, with width-based slots that do not shift
 * when a metric's digits change. Names and statuses are clipped to their slots;
 * model text keeps its suffix, and incomplete metrics are omitted whole.
 *
 * `modelRows` appends one row per model below that grid — the session's token
 * shares (`utils/model-share.ts`) — because a breakdown cannot be packed into a
 * fixed slot without dropping a model. Absent or empty, the footer is the same
 * two rows it has always been.
 */
export function renderFixedFooter(
	facts: {
		responseSlots?: boolean;
		response?: { clock: string; rate: string } | undefined;
		path: string;
		model: string;
		thinking: string;
		status: string;
		hint?: string | undefined;
		context: string;
		metrics: string[];
		modelRows?: readonly ModelTokenShare[] | undefined;
	},
	width: number,
	tone: (kind: string, text: string) => string = (_kind, text) => text,
): string[] {
	width = Math.max(0, Math.floor(width));
	const safe = (text: string) => stripAnsi(text)
		.replace(/[\u202a-\u202e\u2066-\u2069]/g, "")
		.replace(/[\r\n\t\x00-\x1f\x7f]/g, " ");
	const cell = (input: string, budget: number, left = false, whole = false) => {
		const text = safe(input);
		if (budget <= 0) return "";
		if (whole && visibleWidth(text) > budget) return "";
		const clipped = left && visibleWidth(text) > budget
			? budget === 1
				? "…"
				: `…${sliceByColumn(text, Math.max(0, visibleWidth(text) - budget + 1), budget - 1, true)}`
			: truncateToWidth(text, budget, "…");
		return clipped + " ".repeat(Math.max(0, budget - visibleWidth(clipped)));
	};
	const modelWidth = width >= 160 ? 44 : width >= 120 ? 28 : width >= 80 ? 24 : 0;
	const thinkingWidth = width >= 80 ? 9 : 0;
	// Every column width is a pure function of `width` — never of the current status or path
	// text length — so updating tok-stats, transient hints, or request states never shifts
	// neighboring columns horizontally.
	const statusWidth = width >= 200
		? Math.min(165, Math.max(70, width - modelWidth - thinkingWidth - 68))
		: width >= 160
			? 70
			: width >= 120
				? 39
				: width >= 80
					? 26
					: Math.floor(width / 2);
	const pathWidth = Math.max(0, width - modelWidth - thinkingWidth - statusWidth);
	const pathText = facts.hint ?? facts.path;
	const pathCell = pathWidth > 1 && modelWidth > 0
		? `${cell(pathText, pathWidth - 1)} `
		: cell(pathText, pathWidth);
	const row1 = tone("path", pathCell)
		+ tone("model", cell(facts.model, modelWidth, true))
		+ tone("thinking", cell(facts.thinking, thinkingWidth, false, true))
		+ tone("status", cell(statusWidth > 2 ? `│ ${facts.status}` : facts.status, statusWidth));

	// Format `<elapsed> ↓ <output>` and `<num> tok/s` into fixed sub-columns so `↓` and
	// `tok/s` stay pinned to the exact same column across `0.4s -> 12.3s -> 1m05s` and
	// `? tok/s -> 48.2 tok/s -> 120.5 tok/s` transitions.
	const formatStableClock = (raw: string, budget: number): string => {
		const trimmed = safe(raw).trim();
		if (!trimmed) return cell("", budget);
		const match = trimmed.match(/^(\S+)\s+↓\s+(\S.*)$/u);
		if (!match || budget < 11) return cell(trimmed, budget);
		const [, elapsed, output] = match;
		const elapsedWidth = Math.min(6, Math.max(4, budget - 7));
		const elapsedText = visibleWidth(elapsed!) > elapsedWidth
			? truncateToWidth(elapsed!, elapsedWidth, "…")
			: " ".repeat(elapsedWidth - visibleWidth(elapsed!)) + elapsed!;
		const restBudget = Math.max(0, budget - elapsedWidth);
		const rest = truncateToWidth(` ↓ ${output}`, restBudget, "…");
		return elapsedText + rest + " ".repeat(Math.max(0, restBudget - visibleWidth(rest)));
	};
	const formatStableRate = (raw: string, budget: number): string => {
		const trimmed = safe(raw).trim();
		if (!trimmed) return cell("", budget);
		const match = trimmed.match(/^(\S+)\s+(tok\/s)$/u);
		if (!match || budget < 11) return cell(trimmed, budget);
		const [, num, unit] = match;
		const numWidth = Math.min(6, Math.max(3, budget - visibleWidth(unit!) - 2));
		const numText = visibleWidth(num!) > numWidth
			? truncateToWidth(num!, numWidth, "…")
			: " ".repeat(numWidth - visibleWidth(num!)) + num!;
		const restBudget = Math.max(0, budget - numWidth);
		const rest = truncateToWidth(` ${unit}`, restBudget, "…");
		return numText + rest + " ".repeat(Math.max(0, restBudget - visibleWidth(rest)));
	};

	// On >=80 cols, Row 2 aligns its column edges directly with Row 1:
	//   Col 1 (pathWidth):  context
	//   Col 2 (modelWidth): response clock + rate (aligned under `model`)
	//   Col 3 (rest):       metrics (aligned under `thinking` / `status`)
	const responseWidth = facts.responseSlots
		? (width >= 80 ? modelWidth : Math.min(36, Math.max(0, width - 1)))
		: 0;
	const contextWidth = width >= 80 ? pathWidth : Math.max(0, width - responseWidth);
	const metricWidth = width >= 120 ? 10 : 8;
	let row2 = tone("context", cell(contextWidth === 1 ? facts.context.slice(0, 1) : facts.context, contextWidth));
	if (responseWidth) {
		const clockWidth = Math.min(20, Math.floor(responseWidth * 0.55));
		const rateWidth = responseWidth - clockWidth;
		row2 += tone("metric", formatStableClock(facts.response?.clock ?? "", clockWidth));
		row2 += tone("metric", formatStableRate(facts.response?.rate ?? "", rateWidth));
	}
	for (const metric of facts.metrics) {
		if (visibleWidth(row2) + metricWidth > width) break;
		const item = cell(metric, metricWidth, false, true);
		if (!item) continue;
		row2 += tone("metric", item);
	}
	const lines = [row1, row2];
	const rows = facts.modelRows ?? [];
	if (rows.length > 0) {
		// The numbers are right-aligned across the rows by giving every label the same
		// budget, so a reader compares the shares down one column instead of hunting
		// for the decimal point in each row.
		const suffixes = rows.map((row) => `${formatTokenCount(row.tokens)} · ${row.share.toFixed(1)}%`);
		const suffixWidth = Math.max(...suffixes.map((suffix) => visibleWidth(suffix)));
		// Two columns between a label and its numbers; below that the label is dropped
		// and the numbers keep the row, because a share with no model named is still
		// more use than a row of ellipsis.
		const labelWidth = width - suffixWidth - 2;
		for (let i = 0; i < rows.length; i++) {
			const suffix = suffixes[i]!;
			if (labelWidth <= 0) {
				lines.push(width > 0 ? tone("metric", truncateToWidth(safe(suffix), width, "…")) : "");
				continue;
			}
			lines.push(
				tone("model", cell(rows[i]!.label, labelWidth, true))
				+ tone("metric", "  " + suffix + " ".repeat(Math.max(0, suffixWidth - visibleWidth(suffix)))),
			);
		}
	}
	return lines;
}

// ── metrics.ts ───────────────────────────────────────────────────────────────

/**
 * The numeric cells row 2 may show, in the order they are offered. The list is
 * the setting's whole vocabulary: `footer.metrics` names cells from
 * here, and anything else in it is skipped.
 *
 * The context cell (used/window and `↻` compaction count) and the live request
 * clock/rate slot are NOT metrics: they are the row's fixed structure, so a
 * setting can shrink the numbers beside them but never remove them.
 */
export const FOOTER_METRICS = ["input", "output", "cacheRead", "cacheWrite", "cost", "cacheHit"] as const;

export type FooterMetric = (typeof FOOTER_METRICS)[number];

/**
 * The shipped list: cumulative input and output tokens. Cache totals, dollar
 * cost and the prompt cache-hit rate stay available through the setting, but
 * are off by default — the row carries the two totals the owner asked for, not
 * everything the session scan can produce.
 */
export const DEFAULT_FOOTER_METRICS: readonly FooterMetric[] = ["input", "output"];

function isFooterMetric(value: unknown): value is FooterMetric {
	return typeof value === "string" && (FOOTER_METRICS as readonly string[]).includes(value);
}

/**
 * Read a `metrics` setting into the names the footer will render: known names
 * only, in the order the setting lists them, with duplicates dropped.
 *
 * A value that is not an array falls back to the shipped list, and an unknown
 * name costs only its own cell — a typo in one entry must not blank the row or
 * take the footer down. An empty array is honoured as "no metric cells": the
 * reader asked for the context and request slots alone.
 */
export function normalizeFooterMetrics(value: unknown): FooterMetric[] {
	if (!Array.isArray(value)) return [...DEFAULT_FOOTER_METRICS];
	const seen = new Set<FooterMetric>();
	for (const entry of value) {
		if (isFooterMetric(entry)) seen.add(entry);
	}
	return [...seen];
}

/**
 * Render the configured metric cells, in the setting's order.
 *
 * `cacheHit` is passed in rather than computed here because scanning the
 * session's entries for it is the expensive part of a frame; the caller only
 * pays for it when the setting actually names `cacheHit`.
 */
export function formatFooterMetrics(
	names: readonly FooterMetric[],
	stats: TokenUsageStats,
	cacheHit: number | undefined,
): string[] {
	const cells: string[] = [];
	for (const name of names) {
		switch (name) {
			case "input":
				cells.push(`↑${formatTokenCount(stats.totalInput)}`);
				break;
			case "output":
				cells.push(`↓${formatTokenCount(stats.totalOutput)}`);
				break;
			case "cacheRead":
				cells.push(`R${formatTokenCount(stats.totalCacheRead)}`);
				break;
			case "cacheWrite":
				cells.push(`W${formatTokenCount(stats.totalCacheWrite)}`);
				break;
			// A zero cost is not news, so the cell is omitted whole rather than
			// rendered as `$0.00` — the same rule the fixed layout uses for a cell
			// that cannot fit.
			case "cost":
				if (stats.totalCost) cells.push(`$${stats.totalCost.toFixed(2)}`);
				break;
			// `CH?` is the honest answer for a prompt with no reported token count,
			// and it is distinct from the cell being off.
			case "cacheHit":
				cells.push(cacheHit === undefined ? "CH?" : `CH${cacheHit.toFixed(1)}%`);
				break;
		}
	}
	return cells;
}

// ── model-label.ts ───────────────────────────────────────────────────────────

// Pi's active provider is the route Pi sends requests through, not a dynamically
// selected upstream behind a routing service such as OpenRouter.
export function formatModelLabel(model: { provider: string; id: string; name?: string } | undefined): string {
	// The human alias (`name`, spelled out per catalog row) wins over the raw selection id;
	// the provider stays beside it, distinguishing one id served on several providers.
	return model ? `${model.provider}/${model.name || model.id}` : "no-model";
}

/** Keep generated or manually supplied names on one safe footer line. */
export function formatSessionLabel(name: string | undefined): string | undefined {
	const cleaned = name
		?.replace(/\x1b\[[0-9;]*m/g, "")
		.replace(/[\x00-\x1f\x7f]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return cleaned || undefined;
}

// ── config.ts (rewritten: a read-only settings reader) ───────────────────────
//
// The footer only ever reads settings, so there is no write path here, and the
// dead knobs (`splitThreshold`, `gitEnabled`) are gone. The four settings-io
// functions below are copied from `packages/core/src/settings-io.ts`
// (`readRawSettings`, `parseSettings`, `readSettings`, `loadConfig`) and read
// `settings.json` straight from the function that names it.

const SETTINGS_PATH = join(getAgentDir(), "settings.json");

/**
 * Read settings.json as a raw string. Returns null when the file is absent or
 * unreadable (EISDIR, EACCES, etc.) — callers treat null the same as an empty
 * file (i.e. no prior settings).
 */
function readRawSettings(): string | null {
	if (!existsSync(SETTINGS_PATH)) return null;
	try {
		return readFileSync(SETTINGS_PATH, "utf-8");
	} catch {
		return null;
	}
}

/** Parse a raw settings string, returning empty object on null/corrupt input. */
function parseSettings(raw: string | null): Record<string, unknown> {
	if (raw === null) return {};
	const sanitized = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
	try {
		return JSON.parse(sanitized) as Record<string, unknown>;
	} catch {
		return {};
	}
}

/** Read the full settings.json, returning empty object if missing/corrupt. */
function readSettings(): Record<string, unknown> {
	return parseSettings(readRawSettings());
}

/**
 * Load a config section from settings.json, merged with defaults.
 */
function loadConfig<T>(
	namespace: string,
	defaults: T,
): T {
	const full = readSettings();
	return { ...defaults, ...(full[namespace] ?? {}) } as T;
}

export interface FooterConfig {
	branchMaxLength: number;
	metrics: FooterMetric[];
}

export const DEFAULT_FOOTER_CONFIG: FooterConfig = {
	branchMaxLength: 0,
	metrics: [...DEFAULT_FOOTER_METRICS],
};

const NAMESPACE = "footer";

export function loadFooterConfig(): FooterConfig {
	const config = loadConfig(NAMESPACE, DEFAULT_FOOTER_CONFIG);
	// `loadConfig` merges one level deep, so a saved `metrics` replaces the
	// default list whole — which is what a list setting should do. It still has
	// to be read defensively: settings.json is hand-edited JSON, and an unknown
	// name or a non-array value must cost at most that one cell.
	return { ...config, metrics: normalizeFooterMetrics(config.metrics) };
}

// ── index.ts (edited: other-VCS support deleted, core helpers inlined above) ──

/** Two deliberate rows: fixed name/status slots, then context/recorded compactions and numeric slots. */

export function registerFooter(pi: ExtensionAPI): void {
	// Subscription for the footer's lifetime; module-level so a footer rebuilt
	// without an explicit dispose cannot leave a second listener behind.
	let unsubscribeVcsChange: (() => void) | undefined;

	// session_shutdown handler (top-level to prevent accumulation on /reload)
	pi.on("session_shutdown", (_event, _ctx) => {
		unsubscribeVcsChange?.();
		unsubscribeVcsChange = undefined;
		resetStatsState();
		resetModelShareState();
	});
	pi.on("session_start", (_event, ctx: ExtensionContext) => {
		const { branchMaxLength, metrics: metricNames } = loadFooterConfig();
		// A render failure is reported once per session, not once per frame: the
		// footer paints on every frame, so an unguarded notice would spam.
		let renderFailureReported = false;

		ctx.ui.setFooter((tui, theme, footerData) => {
			const unsubscribe = footerData.onBranchChange(() => tui.requestRender());

			// Git facts are refreshed in the background so a render never blocks;
			// when a reply changes what this footer shows, ask for a frame — pi draws
			// one only on request, so otherwise the stale value stays on screen.
			let cachedRenderKey: string | undefined;
			let cachedRenderLines: string[] | undefined;
			const invalidateCache = () => {
				cachedRenderKey = undefined;
				cachedRenderLines = undefined;
			};

			unsubscribeVcsChange?.();
			const stopVcsChange = onVcsChange(() => {
				invalidateCache();
				tui.requestRender();
			});
			unsubscribeVcsChange = stopVcsChange;

			return {
				dispose: () => {
					unsubscribe();
					stopVcsChange();
					if (unsubscribeVcsChange === stopVcsChange) unsubscribeVcsChange = undefined;
					const uiWithSemantic = ctx.ui as typeof ctx.ui & {
						uiCapabilities?: { semantic?: boolean };
						setSemanticSurface?: (surfaceKey: string, slot: "footer", node: SemanticNode | undefined) => void;
					};
					if (uiWithSemantic?.uiCapabilities?.semantic && typeof uiWithSemantic.setSemanticSurface === "function") {
						uiWithSemantic.setSemanticSurface("custom-footer", "footer", undefined);
					}
				},
				invalidate() {
					invalidateCache();
				},
				render(width: number): string[] {
					try {
						const uiWithSemantic = ctx.ui as typeof ctx.ui & {
							uiCapabilities?: { semantic?: boolean };
							setSemanticSurface?: (surfaceKey: string, slot: "footer", node: SemanticNode | undefined) => void;
						};
						const useSemantic = Boolean(uiWithSemantic?.uiCapabilities?.semantic && typeof uiWithSemantic.setSemanticSurface === "function");
						const branch = footerData.getGitBranch();
						const gitStatus = getGitStatus();
						const sessionName = typeof ctx.sessionManager.getSessionName === "function" ? ctx.sessionManager.getSessionName() : undefined;
						const extensionStatuses = footerData.getExtensionStatuses();
						const hint = (footerData as typeof footerData & { getTransientHint?: () => string | undefined })
							.getTransientHint?.();
						const responseData = footerData as typeof footerData & { getResponseMetrics?: () => { clock: string; rate: string } | undefined };
						const response = responseData.getResponseMetrics?.();
						const sm = ctx.sessionManager as RunningTotalsSessionManager & { getRevision?: () => number };
						const sessionRevision = typeof sm.getRevision === "function" ? sm.getRevision() : undefined;
						if (sessionRevision !== undefined) {
							const liveContext = typeof ctx.getContextUsage === "function" ? ctx.getContextUsage() : undefined;
							let statusSig = "";
							for (const [k, v] of extensionStatuses) statusSig += `\u0001${k}=${v}`;
							const renderKey = [
								useSemantic ? "sem" : "ansi",
								width,
								process.cwd(),
								branch ?? "",
								gitStatus ? `${gitStatus.staged},${gitStatus.unstaged},${gitStatus.untracked},${gitStatus.ahead},${gitStatus.behind}` : "",
								sessionName ?? "",
								statusSig,
								hint ?? "",
								response ? `${response.clock}|${response.rate}` : "",
								sessionRevision,
								ctx.model?.provider ?? "",
								ctx.model?.id ?? "",
								pi.getThinkingLevel(),
								liveContext ? `${liveContext.tokens ?? ""}/${liveContext.contextWindow ?? ""}` : "",
							].join("\u0000");
							if (cachedRenderLines !== undefined && cachedRenderKey === renderKey) {
								return cachedRenderLines;
							}
							cachedRenderKey = renderKey;
						}
						const colorize = (token: string, s: string) => theme.fg(token as any, s);
						const directory = basename(process.cwd()) || process.cwd();
						const git = formatGitStatusIndicators(gitStatus, colorize);
						const icon = isInsideLinkedWorktree() ? footerIcons.worktree : footerIcons.branch;
						const path = [
							footerIcons.directory + directory,
							branch ? `${icon} ${truncateBranch(branch, branchMaxLength)}${git ? ` ${git}` : ""}` : "",
							formatSessionLabel(sessionName),
						].filter(Boolean).join(" │ ");
						// These producers' statuses must survive clipping in the status slot, so
						// they are pulled to the front by KEY — never by inferring enabled state
						// from text — in this order: the coordinator badge first, then approval
						// mode. Every other producer keeps its insertion order after them. The
						// coordinator key's producer (`work-control.ts`) was deleted on 2026-11-11,
						// so nothing sets it today; the key stays because the ordering contract is
						// the key, not the file that happened to publish it.
						const priorityKeys = ["coordinator", "pi-automode"];
						const statuses = [
							...priorityKeys.map((key) => extensionStatuses.get(key)),
							...[...extensionStatuses]
								.filter(([key]) => !priorityKeys.includes(key))
								.map(([, text]) => text),
						]
							.filter((text): text is string => Boolean(text))
							.map((text) => {
								const match = stripAnsi(text).trim().match(/^(?:🔌\s*)?MCP:\s*(\d+)\s+servers?\s+enabled$/u);
								return match ? `MCP ${match[1]}` : text;
							})
							.join(" · ");
						const compactionCount = typeof sm.getCompactionCount === "function"
							? sm.getCompactionCount()
							: (() => {
								const branchEntries = ctx.sessionManager.getBranch?.();
								return Array.isArray(branchEntries)
									? new Set(branchEntries.filter((entry) => entry.type === "compaction").map((entry) => entry.id ?? entry)).size
									: undefined;
							})();
						// On Pi builds with running totals, none of the consumers below touch
						// `getEntries()`. On older builds without them, read the session once per
						// frame and hand the same array to every fallback consumer.
						let frameEntries: ReturnType<typeof ctx.sessionManager.getEntries> | undefined;
						const readEntries = () => (frameEntries ??= ctx.sessionManager.getEntries());
						const stats = typeof sm.getUsageTotals === "function"
							? getTokenUsageStats(ctx)
							: getTokenUsageStats(ctx, readEntries());
						// One row per model the session's records name, below the fixed grid. A
						// session that spent its tokens on a single model has nothing to break
						// down — its share is the whole line — so the grid keeps its two rows and
						// the extra rows appear only once a second model (or unattributed usage
						// beside one) actually splits the total. `utils/model-share.ts` owns the
						// attribution: recorded usage, never the provider route in `ctx.model`.
						const modelShares = getSessionModelTokenShares(ctx, readEntries);
						const modelRows = modelShares.filter((row) => row.model !== undefined).length > 1
							? modelShares
							: undefined;
						const context = getContextWindowInfo(ctx, frameEntries, stats);
						const used = context.percent === "?"
							? "?"
							: `${formatTokenCount(context.tokens)}/${formatTokenCount(context.windowSize)}`;
						// Row 2's numeric cells are the `footer.metrics` setting, not
						// this file's opinion: the shipped list is `["input", "output"]`, and the
						// cache totals, cost and hit rate appear only when the setting names them.
						const cacheHit = metricNames.includes("cacheHit")
							? typeof sm.getLatestCacheHitRate === "function"
								? sm.getLatestCacheHitRate()
								: latestCacheHitRate(readEntries())
							: undefined;
						const metrics = formatFooterMetrics(
							metricNames,
							stats,
							cacheHit,
						);
						if (useSemantic) {
							const items: SemanticMetricItem[] = [
								{ id: "dir", label: "", value: directory, tone: "accent" },
							];
							if (branch) {
								const branchText = `${icon} ${truncateBranch(branch, branchMaxLength)}${git ? ` ${stripAnsi(git)}` : ""}`;
								items.push({ id: "branch", label: "", value: branchText, tone: "muted" });
							}
							const sessLabel = formatSessionLabel(sessionName);
							if (sessLabel) {
								items.push({ id: "session", label: "", value: sessLabel, tone: "muted" });
							}
							items.push({ id: "model", label: "", value: formatModelLabel(ctx.model), tone: "accent" });
							const thinking = pi.getThinkingLevel();
							items.push({ id: "thinking", label: "", value: `${thinkingLevelIcons[thinking] || "◑"} ${thinking}`, tone: "muted" });
							if (statuses) {
								items.push({ id: "status", label: "", value: stripAnsi(statuses), tone: "warning" });
							}
							const right: SemanticMetricItem[] = [
								{
									id: "context",
									label: "",
									value: `${footerIcons.contextWindow}${used} ↻${compactionCount ?? "?"}`,
									tone: context.percentValue > 95 ? "error" : context.percentValue > 80 ? "warning" : "success",
								},
							];
							if (metrics.length > 0) {
								const metricsText = metrics.map((m) => stripAnsi(m)).filter(Boolean).join(" ");
								if (metricsText) {
									right.push({ id: "metrics", label: "", value: metricsText, tone: "muted" });
								}
							}
							uiWithSemantic.setSemanticSurface!("custom-footer", "footer", {
								kind: "metricsBar",
								items,
								right,
							});
							if (sessionRevision !== undefined) {
								cachedRenderLines = [];
							}
							return [];
						}
						const lines = renderFixedFooter({
							responseSlots: typeof responseData.getResponseMetrics === "function",
							response,
							path,
							model: formatModelLabel(ctx.model),
							thinking: pi.getThinkingLevel(),
							status: statuses,
							hint,
							context: `${footerIcons.contextWindow}${used} ↻${compactionCount ?? "?"}`,
							metrics,
							modelRows,
						}, width, (kind, text) => colorize(
							kind === "model" ? "syntaxType"
								: kind === "path" ? "syntaxFunction"
									: kind === "context" && context.percentValue > 95 ? "error"
										: kind === "context" && context.percentValue > 80 ? "warning"
											: "dim",
							text,
						));
						if (sessionRevision !== undefined) {
							cachedRenderLines = lines;
						}
						return lines;
					} catch (e) {
						// The user has to learn the status bar went blank, but never from a
						// console write: detail to the log on every frame, one line to the
						// user, and only if there is a UI that can take it.
						diag("footer", `[footer] Render error: ${describeError(e)}`);
						if (!renderFailureReported) {
							renderFailureReported = true;
							try {
								if (ctx.hasUI) {
									ctx.ui.notify("Footer failed to render, so the status bar is empty.", "warning");
								}
							} catch {
								// A context too stale to notify must not fail the render twice.
							}
						}
						return [];
					}
				},
			};
		});
	});
}

export default registerFooter;
