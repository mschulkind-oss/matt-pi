import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { ActivityReason, CompactTranscriptStatus } from "../../../core/transcript-presentation.ts";
import { CLOCK_WIDTH, formatActivityClock, formatActivityElapsed } from "./activity-row.ts";

export interface RoutineActivity {
	kind:
		| "shell"
		| "read"
		| "write"
		| "edit"
		| "code"
		| "todo"
		| "background"
		| "memory"
		| "agent"
		| "tool"
		| "taskResult"
		| "backgroundWake"
		| "compaction"
		| "retry"
		| "skill"
		| "thinking"
		| "source"
		| ActivityReason;
	count?: number;
	status: "preparing" | CompactTranscriptStatus;
}
/** Block clocks: the first member's accounted start, and the last member's end once every member settled. */
export interface ActivityTiming {
	startedAt?: number;
	endedAt?: number;
	/**
	 * Live elapsed time of the block, measured from `startedAt`, while a member is still running.
	 * The owner starts it and drops it at settlement, so a stopped block never claims to be running.
	 */
	elapsedMs?: number;
}

export interface ActivitySummaryGeometry {
	widths: Map<string, number>;
}
const categoryOrder = ["file", "code", "todo", "shell", "background", "memory", "agent", "other"] as const;
const totals = [
	["call", "calls"],
	["thought", "thoughts"],
	["task result", "task results"],
	["wake-up", "wake-ups"],
	["observation", "observations"],
	["receipt", "receipts"],
	["event", "events"],
	["compaction", "compactions"],
	["retry", "retries"],
	["skill", "skills"],
	["source", "sources"],
] as const;

const totalNames: Partial<Record<RoutineActivity["kind"], (typeof totals)[number][0]>> = {
	thinking: "thought",
	taskResult: "task result",
	backgroundWake: "wake-up",
	observation: "observation",
	receipt: "receipt",
	event: "event",
	compaction: "compaction",
	retry: "retry",
	skill: "skill",
	source: "source",
};
const categoryNames: Partial<Record<RoutineActivity["kind"], (typeof categoryOrder)[number]>> = {
	read: "file",
	write: "file",
	edit: "file",
	shell: "shell",
	code: "code",
	todo: "todo",
	background: "background",
	memory: "memory",
	agent: "agent",
	tool: "other",
};

/** Fixed left anchor, deterministic categories, and right-aligned lifecycle slots. Never frequency-ranked. */
export function formatActivitySummary(
	activity: RoutineActivity[],
	width: number,
	geometry: ActivitySummaryGeometry,
	collapse = false,
	incomplete = false,
	timing?: ActivityTiming,
): string {
	if (!Number.isFinite(width) || width < 1) return "";
	width = Math.floor(width);
	const counts = new Map<string, number>();
	const calls: RoutineActivity[] = [];
	for (const item of activity) {
		const total = totalNames[item.kind];
		if (total) counts.set(total, (counts.get(total) ?? 0) + (item.count ?? 1));
		else {
			calls.push(item);
			const category = categoryNames[item.kind] ?? "other";
			counts.set(category, (counts.get(category) ?? 0) + 1);
		}
	}
	counts.set("call", calls.length);
	const cell = (key: string, value: string, minimum: number): string => {
		const reserved = Math.max(minimum, geometry.widths.get(key) ?? 0, visibleWidth(value));
		geometry.widths.set(key, reserved);
		return value + " ".repeat(reserved - visibleWidth(value));
	};
	const countCell = (name: string, plural: string, count: number): string =>
		`${cell(`${name}:number`, String(count), 3)
			.trimEnd()
			.padStart(
				geometry.widths.get(`${name}:number`)!,
			)} ${cell(`${name}:label`, count === 1 ? name : plural, visibleWidth(plural))}`;
	const parts = totals.flatMap(([name, plural]) =>
		counts.get(name) ? [countCell(name, plural, counts.get(name)!)] : [],
	);
	const categories = categoryOrder.filter((name) => counts.has(name));
	for (const name of categories.slice(0, 3))
		parts.push(countCell(name, name === "file" || name === "todo" ? `${name}s` : name, counts.get(name)!));
	const remaining = categories.slice(3).reduce((sum, name) => sum + counts.get(name)!, 0);
	if (remaining) parts.push(countCell("more", "more", remaining));
	if (incomplete) parts.push("nested record incomplete");
	const left = `${collapse ? "[collapse] · " : "· activity · "}${parts.join(" · ")}`;
	const pending = calls.filter((call) => call.status === "preparing" || call.status === "running").length;
	const status = calls.length
		? calls.some((call) => call.status === "running")
			? "running"
			: pending
				? "preparing"
				: "completed"
		: "";
	// A running block shows its elapsed time in the state field it already has, so the line names
	// both what is running and for how long; the shared formatter is the only clock vocabulary here.
	const elapsed = status ? timing?.elapsedMs : undefined;
	const state = elapsed === undefined ? status : `${status} ${formatActivityElapsed(elapsed)}`;
	// Progress is exclusively top-level calls. Generic records do not invent completions or pending work.
	const numberWidth = Math.max(3, geometry.widths.get("progress:number") ?? 0, String(calls.length).length);
	geometry.widths.set("progress:number", numberWidth);
	const progress = pending
		? `${String(calls.length - pending).padStart(numberWidth)}/${String(calls.length).padStart(numberWidth)}`
		: "";
	const suffix = `${cell("state", state, 9)} ${cell("progress", progress, numberWidth * 2 + 1)}`;
	const suffixWidth = visibleWidth(suffix);
	// At very narrow widths keep the left identity rather than dropping it for a status fragment.
	if (width < 32) return truncateToWidth(left, width, "…");
	// Clock columns reserve their width up front, so an end clock never re-truncates the identity.
	const startedAt = width >= 48 ? timing?.startedAt : undefined;
	const startPrefix = startedAt === undefined ? "" : `${formatActivityClock(startedAt).padEnd(CLOCK_WIDTH)} `;
	const endReserve = startedAt === undefined ? 0 : CLOCK_WIDTH + 1;
	const endedAt = startedAt === undefined ? undefined : timing?.endedAt;
	const endSuffix = endedAt === undefined ? "" : ` ${formatActivityClock(endedAt)}`;
	const leftWidth = Math.max(1, width - suffixWidth - 1 - startPrefix.length - endReserve);
	const clipped = truncateToWidth(left, leftWidth, "…");
	return `${startPrefix}${clipped}${" ".repeat(Math.max(0, leftWidth - visibleWidth(clipped)))} ${suffix}${endSuffix}`;
}
