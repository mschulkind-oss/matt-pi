import { sliceByColumn, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { sanitizeDisplayText } from "../../shared/display-text.ts";
import { THINKING_LEVELS, splitKnownThinkingSuffix } from "../../shared/model-info.ts";
import { formatFixedElapsed, formatProgressAge } from "../progress-clocks/clock-format.ts";
import { resolveModelDisplayName } from "./model-names.ts";

export type AttentionCause = "no_progress" | "tool_open" | "tool_failures" | "steer_failed" | "supervisor_request";

/** The roster row's one liveness fact: the age since real progress, then the name of what is happening. */
export interface FleetRosterLive {
	ageMs?: number;
	name?: string;
	/** The row's one staleness verdict; it tones the cell. */
	stale?: boolean;
}

/** Slot widths depend only on terminal width, never on the facts filling them. */
export interface FleetRosterFacts {
	marker?: string;
	assignment?: string;
	role?: string;
	state?: string;
	elapsed?: string;
	live?: FleetRosterLive;
	model?: string;
	thinking?: string;
	counters?: string;
	attention?: boolean;
	/** Why the row needs attention ("failed", "needs reply"); it leads the flexible detail column. */
	reason?: string;
}

/** Theme colors the roster may ask its tone callbacks for. */
export type FleetRosterTone = "dim" | "muted" | "accent" | "warning" | "error" | "success";

export function fleetRosterCell(text: string | undefined, width: number): string {
	if (width <= 0) return "";
	const safe = sanitizeDisplayText(text ?? "");
	const clipped = width === 1 ? truncateToWidth(safe, 1, "") : truncateToWidth(safe, width - 1, "…");
	return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
}

/** Elapsed time in five columns: "06:20" under an hour, "1h05m" under ten, "  50h" beyond. */
export const fleetRosterElapsed = formatFixedElapsed;

/** The liveness cell's two slots: the age right-aligned in five columns, the name in nine, plus a 1-column right gutter. */
export const FLEET_ROSTER_AGE_SLOT = 5;
export const FLEET_ROSTER_NAME_SLOT = 9;
export const FLEET_ROSTER_LIVE_SLOT = FLEET_ROSTER_AGE_SLOT + 1 + FLEET_ROSTER_NAME_SLOT + 1;
/** Columns the detail column keeps for itself: a row that cannot spare them drops a cell instead. */
export const FLEET_ROSTER_MIN_DETAIL = 10;
/** Columns of a task label that survive before the word explaining the row clips. */
const FLEET_ROSTER_TASK_FLOOR = 4;

/**
 * `<age> <name>` in fixed slots. Each part is sanitized before the slots are padded, because padding
 * applied first is collapsed away — and then the age would move the name and every column after it
 * each second. A name wider than its slot keeps eight columns plus "…".
 */
export function fleetRosterLiveCell(live: FleetRosterLive | undefined): string {
	const age = sanitizeDisplayText(live?.ageMs !== undefined ? formatProgressAge(live.ageMs) : "");
	const rawName = sanitizeDisplayText(live?.name ?? "");
	// Sliced rather than truncated by width alone: a name that fits keeps its columns untouched.
	const name = visibleWidth(rawName) > FLEET_ROSTER_NAME_SLOT
		? `${sliceByColumn(rawName, 0, FLEET_ROSTER_NAME_SLOT - 1, true)}…`
		: rawName;
	const cell = `${" ".repeat(Math.max(0, FLEET_ROSTER_AGE_SLOT - visibleWidth(age)))}${age} ${name}`;
	return cell + " ".repeat(Math.max(0, FLEET_ROSTER_LIVE_SLOT - visibleWidth(cell)));
}

/** The cell's tone: staleness warns, and the phases keep the tones the roster already used. */
function liveTone(live: FleetRosterLive | undefined): FleetRosterTone {
	if (live?.stale) return "warning";
	if (live?.name === "streaming") return "success";
	if (live?.name === "waiting") return "muted";
	if (live?.name === "quiet") return "dim";
	return live?.name ? "accent" : "dim";
}

/** Shown in a slot whose fact is absent, so a blank never reads as a missing column. */
export const FLEET_ROSTER_PLACEHOLDER = "·";
export const FLEET_ROSTER_NO_TIME = "--:--";

function modelCell(text: string, width: number): string {
	if (width <= 0) return "";
	const safe = sanitizeDisplayText(text) || FLEET_ROSTER_PLACEHOLDER;
	const budget = Math.max(0, width - 1);
	const clipped = visibleWidth(safe) > budget
		? `…${sliceByColumn(safe, Math.max(0, visibleWidth(safe) - budget + 1), Math.max(0, budget - 1), true)}`
		: safe;
	return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
}

/** Relative effort reads at a glance by tone: cheap levels recede, expensive ones warn. */
const THINKING_TONE: Readonly<Record<string, FleetRosterTone>> = {
	off: "dim",
	minimal: "dim",
	low: "accent",
	medium: "accent",
	high: "warning",
	xhigh: "warning",
	max: "warning",
};

function counterCell(text: string | undefined, width: number): string {
	const units = sanitizeDisplayText(text ?? "").split(" ").filter(Boolean);
	let value = "";
	for (const unit of units) {
		const next = value ? `${value} ${unit}` : unit;
		if (visibleWidth(next) > Math.max(0, width - 1)) break;
		value = next;
	}
	if (!value && width > 1) value = FLEET_ROSTER_PLACEHOLDER;
	return value + " ".repeat(Math.max(0, width - visibleWidth(value)));
}

/**
 * Why a row needs a human, from facts the row already carries. A recorded attentionCause names the
 * watchdog, tool-failure or steering trigger; "needs review" is the honest remainder for a flag
 * whose cause the status does not record (older status files).
 */
export type FleetAttentionReason = "failed" | "needs reply" | "liveness unknown" | "status unknown" | "stale"
	| "watchdog: no progress" | "watchdog: tool open" | "tool failed" | "steer failed" | "needs review" | "partial" | "stopped";
export const FLEET_ATTENTION_REASON_ORDER: readonly FleetAttentionReason[] = [
	"failed",
	"partial",
	"stopped",
	"needs reply",
	"stale",
	"liveness unknown",
	"status unknown",
	"watchdog: no progress",
	"watchdog: tool open",
	"tool failed",
	"steer failed",
	"needs review",
];
const FLEET_CAUSE_REASON: Record<AttentionCause, FleetAttentionReason> = {
	no_progress: "watchdog: no progress",
	tool_open: "watchdog: tool open",
	tool_failures: "tool failed",
	steer_failed: "steer failed",
	supervisor_request: "needs reply",
};

/** The recorded cause, only while the same record still says needs_attention. */
export function recordedAttentionCause(source: { activityState?: string; attentionCause?: AttentionCause } | undefined): AttentionCause | undefined {
	return source?.activityState === "needs_attention" ? source.attentionCause : undefined;
}

export function fleetAttentionReason(
	state: string | undefined,
	activity?: string,
	facts: { stale?: boolean; unverified?: boolean; cause?: AttentionCause } = {},
): FleetAttentionReason {
	const value = state ?? "";
	if (facts.unverified) return "liveness unknown";
	if (/fail|error|reject|timed.?out/.test(value)) return "failed";
	if (/partial/.test(value)) return "partial";
	if (/stop|cancel|interrupt/.test(value)) return "stopped";
	if (/^tool contact_supervisor\b/.test(activity ?? "") || facts.cause === "supervisor_request") return "needs reply";
	if (facts.stale) return "stale";
	if (value === "unknown") return "status unknown";
	if (facts.cause) return FLEET_CAUSE_REASON[facts.cause];
	return "needs review";
}

/** Cell-sized reason words (at most nine columns); headers and expanded rows spell each one out in full. */
export const FLEET_REASON_CELL: Readonly<Record<string, string>> = {
	"needs reply": "reply",
	"needs review": "review",
	"liveness unknown": "unknown",
	"status unknown": "unknown",
	"watchdog: no progress": "stalled",
	"watchdog: tool open": "tool open",
	"tool failed": "tool err",
	"steer failed": "steer err",
};

/** One glyph per settlement kind, so the state column stays one narrow cell wide. */
function stateGlyph(state: string): string {
	if (/^running\b/.test(state)) return "~";
	if (/fail|error|reject/.test(state)) return "!";
	if (/attention|blocked|stale/.test(state)) return "?";
	if (/stop|cancel|interrupt/.test(state)) return "×";
	if (/complet|done|success/.test(state)) return "✓";
	if (/prepar|queued|pending/.test(state)) return "…";
	return "·";
}

/** The state minus its glyph; running carries only an owner-run note, if any. */
function stateWord(state: string): string {
	return /^running\b/.test(state) ? state.slice(7).replace(" (run running)", "") : state;
}

function attentionGlyph(reason: string): string {
	return /^(failed|partial)$/.test(reason) ? "!" : /^stopped$/.test(reason) ? "×" : "?";
}

/** The pre-column fallback for widths too narrow to lay out slots. */
function stateLabel(state: string): string {
	return /^running\b/.test(state) ? `~${stateWord(state)}` : `${stateGlyph(state)} ${state}`;
}

/** The reason for a row's attention, or the state word once it settles out of running. */
function fleetStateWord(facts: FleetRosterFacts): string {
	const ownState = sanitizeDisplayText(facts.state ?? "");
	const reason = facts.reason && !/^(complet|done|success|pass)/.test(ownState) ? sanitizeDisplayText(facts.reason) : undefined;
	if (reason) return FLEET_REASON_CELL[reason] ?? reason;
	if (facts.attention) return ownState;
	return stateWord(ownState);
}

/**
 * The flexible final column: the assignment first (a fixed start keeps every row's task aligned), then
 * the reason or state word that explains the row. Liveness sits in its own cell before them.
 */
function freeZone(
	facts: FleetRosterFacts,
	word: string,
	wordTone: FleetRosterTone,
	slotWidth: number,
	tone: (text: string, color: FleetRosterTone) => string,
): string {
	const inner = Math.max(0, slotWidth - 2);
	const assignmentText = sanitizeDisplayText(facts.assignment ?? "");
	const assignmentWidth = visibleWidth(assignmentText);
	const wordText = sanitizeDisplayText(word);
	const wordWidth = visibleWidth(wordText);
	// The task names the row's work and the word explains it; the word clips first, and keeps the task
	// its start even in a narrow row where the whole explanation does not fit.
	const taskFloor = Math.min(assignmentWidth, FLEET_ROSTER_TASK_FLOOR);
	const wordBudget = Math.max(0, inner - (taskFloor > 0 ? taskFloor + 3 : 0));
	const shownWord = wordWidth > wordBudget ? truncateToWidth(wordText, wordBudget, "…") : wordText;
	const wordBudgetUsed = visibleWidth(shownWord);
	const assignmentBudget = Math.min(assignmentWidth, Math.max(0, inner - (wordBudgetUsed > 0 ? wordBudgetUsed + 3 : 0)));
	const segments: string[] = [];
	// The assignment takes only the columns it needs; the word then sits next to the task it explains.
	if (assignmentText && assignmentBudget > 0) segments.push(tone(truncateToWidth(assignmentText, assignmentBudget, "…"), "muted"));
	if (wordBudgetUsed > 0) segments.push(tone(shownWord, wordTone));
	const body = segments.length ? segments.join(tone(" · ", "dim")) : tone(FLEET_ROSTER_PLACEHOLDER, "dim");
	const cell = tone("│ ", "dim") + body;
	return cell + " ".repeat(Math.max(0, slotWidth - visibleWidth(cell)));
}

export function fleetRosterLine(
	facts: FleetRosterFacts,
	width: number,
	roleTone: (text: string) => string = (text) => text,
	metadataTone: (text: string, color: FleetRosterTone) => string = (text) => text,
): string {
	width = Math.max(0, Math.floor(width));
	// Marker, role, state glyph, the liveness cell, elapsed, model, counters, then the flexible detail
	// column. Only the detail column flexes.
	const slots = width >= 100
		? [2, 14, 2, FLEET_ROSTER_LIVE_SLOT, 6, 20, 17, 0]
		: width >= 70
			? [2, 12, 2, FLEET_ROSTER_LIVE_SLOT, 6, 16, 12, 0]
			: [2, 8, 2, FLEET_ROSTER_LIVE_SLOT, 6, 0, 0, 0];
	// Narrow widths prioritize severity/selection and state; all omitted facts remain inspectable.
	if (width <= 2) return fleetRosterCell(facts.attention ? "!" : facts.marker === ">" ? ">" : "", width);
	if (width < 40) {
		return fleetRosterCell(
			`${facts.attention ? "!" : facts.marker ?? " "} ${stateLabel(sanitizeDisplayText(facts.state ?? ""))} ${facts.role ?? ""} ${facts.assignment ?? ""}`,
			width,
		);
	}
	// A row too narrow for its cells drops whole columns in priority order — counters, then the model,
	// then the total elapsed — rather than truncating the ones that remain.
	let fixed = slots.reduce((sum, slot) => sum + slot, 0);
	for (const index of [6, 5, 4]) {
		if (fixed <= width - FLEET_ROSTER_MIN_DETAIL) break;
		fixed -= slots[index]!;
		slots[index] = 0;
	}
	slots[7] = width - fixed;
	// The reason replaces the state word only while that word says nothing settled (running, queued)
	// or is the reason itself; a completed row keeps saying it completed.
	const ownState = sanitizeDisplayText(facts.state ?? "");
	const reason = facts.reason && !/^(complet|done|success|pass)/.test(ownState) ? sanitizeDisplayText(facts.reason) : undefined;
	const label = reason ?? ownState;
	const stateColor: FleetRosterTone = reason && !/^(failed|partial)$/.test(label)
		? "warning"
		: /fail|error|reject/.test(label)
			? "error"
			: facts.attention || /attention|blocked|stale/.test(label)
				? "warning"
				: "accent";
	const glyph = reason ? attentionGlyph(label) : facts.attention ? "?" : stateGlyph(label);
	const word = fleetStateWord(facts);
	const rawModel = sanitizeDisplayText(facts.model ?? "");
	const seam = rawModel.lastIndexOf(" · thinking ");
	const suffix = seam < 0 ? "" : rawModel.slice(seam + 12);
	const hasSuffix = THINKING_LEVELS.some((level) => level === suffix);
	const colonParsed = !hasSuffix && rawModel ? splitKnownThinkingSuffix(rawModel) : undefined;
	const colonSuffix = colonParsed?.thinkingSuffix ? colonParsed.thinkingSuffix.slice(1) : "";
	// The shared display-name formatter, as the fallback rows use it; a name the registry and the id
	// both leave empty falls to the cell's placeholder, never to the raw id.
	const modelInput = hasSuffix ? rawModel.slice(0, seam) : (colonParsed?.baseModel ?? rawModel);
	const model = resolveModelDisplayName(modelInput) ?? "";
	const thinking = THINKING_LEVELS.find(
		(level) => level === sanitizeDisplayText(facts.thinking ?? (hasSuffix ? suffix : colonSuffix)),
	) ?? "";
	const thinkingWidth = thinking && slots[5]! >= 12 ? Math.min(8, visibleWidth(thinking) + 1) : 0;
	const thinkingTone = THINKING_TONE[thinking] ?? "dim";
	const elapsed = /^\d+s$/.test(facts.elapsed ?? "")
		? fleetRosterElapsed(Number(facts.elapsed!.slice(0, -1)) * 1000)
		: facts.elapsed || FLEET_ROSTER_NO_TIME;
	const fields = [
		facts.marker === ">" ? ">" : facts.attention ? "!" : "",
		facts.role || FLEET_ROSTER_PLACEHOLDER,
		glyph,
		fleetRosterLiveCell(facts.live),
		elapsed,
		model,
		facts.counters,
	];
	const cells = fields.map((field, index) => {
		if (index === 1) return roleTone(fleetRosterCell(field, slots[1]!));
		if (index === 2) return metadataTone(fleetRosterCell(field, slots[2]!), stateColor);
		if (index === 3) return metadataTone(field ?? "", liveTone(facts.live));
		if (index === 4) return metadataTone(fleetRosterCell(field, slots[4]!), "dim");
		if (index === 5) {
			return metadataTone(modelCell(model, slots[5]! - thinkingWidth), "dim")
				+ (thinkingWidth ? metadataTone(fleetRosterCell(thinking, thinkingWidth), thinkingTone) : "");
		}
		if (index === 6) return metadataTone(counterCell(field, slots[6]!), "dim");
		return fleetRosterCell(field, slots[index]!);
	});
	cells.push(freeZone(facts, word, stateColor, slots[7]!, metadataTone));
	return cells.join("");
}

/** Conservative estimate, not a Core allocation: other widgets/custom editor viewports are unknown. */
export function fleetPhysicalRows(rows: number, width: number, editorText: string): number {
	const columns = Math.max(1, Math.floor(width) - 2);
	const editorLines = editorText
		.split("\n")
		.reduce((sum, line) => sum + Math.max(1, Math.ceil(visibleWidth(sanitizeDisplayText(line)) / columns)), 0);
	const editor = Math.max(3, editorLines + 2);
	return Math.max(0, Math.floor(Number.isFinite(rows) ? rows : 30) - editor - 4);
}

export function fleetKnownCounters(source: { tokens?: number; window?: number; toolCount?: number; turnCount?: number }): string | undefined {
	const count = (n: number | undefined): n is number => n !== undefined && Number.isSafeInteger(n) && n >= 0;
	const compact = (n: number) => n < 1000
		? String(n)
		: n < 100000
			? `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k`
			: n < 1000000
				? `${Math.round(n / 1000)}k`
				: `${(n / 1000000).toFixed(1).replace(/\.0$/, "")}M`;
	const parts = [
		count(source.tokens) ? `↓${compact(source.tokens)}` : undefined,
		count(source.window) ? `\uee9c${compact(source.window)}` : undefined,
		count(source.toolCount) ? `tools${compact(source.toolCount)}` : undefined,
		count(source.turnCount) ? `turns${compact(source.turnCount)}` : undefined,
	].filter(Boolean);
	return parts.length ? parts.join(" ") : undefined;
}
