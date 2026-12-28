import {
	type Component,
	Container,
	getRenderRevisionClock,
	getStampedOwnersSince,
	isRevisionOwnerOutsideSubtree,
	Spacer,
	stampRenderRevision,
	type TuiMouseEvent,
	truncateToWidth,
	type VirtualLineSource,
	type VirtualScrollViewport,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { stripAnsi } from "../../../utils/ansi.ts";
import { theme } from "../theme/theme.ts";
import { formatActivityRow } from "./activity-row.ts";
import { type ActivitySummaryGeometry, type ActivityTiming, formatActivitySummary } from "./activity-summary.ts";
import {
	AssistantMessageComponent,
	FoldedAssistantBlockActivityItem,
	RetryActivityComponent,
	ThinkingActivityItem,
} from "./assistant-message.ts";
import { CompactionSummaryMessageComponent } from "./compaction-summary-message.ts";
import { CustomEntryComponent } from "./custom-entry.ts";
import { CustomMessageComponent } from "./custom-message.ts";
import type { NestedActivityItem } from "./nested-activity.ts";
import { ResponseWaitingComponent } from "./response-waiting.ts";
import { SkillInvocationMessageComponent } from "./skill-invocation-message.ts";
import { ToolExecutionComponent } from "./tool-execution.ts";

type ActivityComponent =
	| ToolExecutionComponent
	| CustomEntryComponent
	| CustomMessageComponent
	| CompactionSummaryMessageComponent
	| RetryActivityComponent
	| SkillInvocationMessageComponent
	| ThinkingActivityItem
	| FoldedAssistantBlockActivityItem;
function isActivityComponent(child: Component): child is ActivityComponent {
	return (
		child instanceof ToolExecutionComponent ||
		child instanceof CustomEntryComponent ||
		child instanceof CustomMessageComponent ||
		child instanceof CompactionSummaryMessageComponent ||
		child instanceof RetryActivityComponent ||
		child instanceof SkillInvocationMessageComponent ||
		child instanceof ThinkingActivityItem ||
		child instanceof FoldedAssistantBlockActivityItem
	);
}
type ActivityItem = ActivityComponent | NestedActivityItem;
/** A rendered child's lines, reused while its revision and width are unchanged. */
type ChildRender = {
	width: number;
	version: number | undefined;
	lines: readonly string[] | undefined;
	firstBlank: boolean;
	lastBlank: boolean;
	allBlank: boolean;
};

interface LayoutHintedComponent extends Component {
	transcriptLayoutHints?(): { firstBlank: boolean; lastBlank: boolean; allBlank: boolean } | undefined;
}

const BLANK_LINE_CACHE_LIMIT = 4096;
const blankLines = new Map<string, boolean>();

/** Blankness of one rendered line, memoized by the line's own identity. */
function isBlankLine(line: string): boolean {
	const cached = blankLines.get(line);
	if (cached !== undefined) return cached;
	const blank = stripAnsi(line).trim().length === 0;
	if (blankLines.size >= BLANK_LINE_CACHE_LIMIT) {
		const oldest = blankLines.keys().next().value;
		if (oldest !== undefined) blankLines.delete(oldest);
	}
	blankLines.set(line, blank);
	return blank;
}

function sameLines(left: readonly string[], right: readonly string[]): boolean {
	if (left === right) return true;
	if (left.length !== right.length) return false;
	for (let index = 0; index < left.length; index++) if (left[index] !== right[index]) return false;
	return true;
}

/** A readable child's rendered lines, stable across frames so the presentation container can cache it. */
class ReadableChildView implements Component {
	private child: Component;
	private width: number;
	private lines: readonly string[] | undefined;
	private version: number | undefined;
	constructor(child: Component, width: number, lines: readonly string[] | undefined, version: number | undefined) {
		this.child = child;
		this.width = width;
		this.lines = lines;
		this.version = version;
	}
	update(width: number, lines: readonly string[] | undefined, version: number | undefined): void {
		if (version === undefined) {
			this.width = width;
			this.version = undefined;
			this.lines = undefined;
			return;
		}
		if (this.width !== width || this.version !== version) {
			this.width = width;
			this.version = version;
			this.lines = lines;
		} else if (lines !== undefined) {
			this.lines = lines;
		}
	}
	render(width: number): readonly string[] {
		if (this.version !== undefined && width === this.width && this.lines !== undefined) return this.lines;
		const rendered = this.child.render(width);
		if (this.version !== undefined && width === this.width) this.lines = rendered;
		return rendered;
	}
	renderVersion(): number | undefined {
		return this.version;
	}
	invalidate(): void {
		this.lines = undefined;
		this.child.invalidate?.();
	}
	evictRenderCache(): void {
		this.lines = undefined;
		this.child.evictRenderCache?.();
	}
	handleMouse(event: TuiMouseEvent): ReturnType<NonNullable<Component["handleMouse"]>> {
		return this.child.handleMouse?.(event);
	}
}

let nextActivityOwnerId = 1;
const activityOwnerIds = new WeakMap<Component, number>();
function activityOwnerIdentity(owner: ActivityComponent): string {
	if (owner instanceof ToolExecutionComponent) return owner.getToolCallId();
	let id = activityOwnerIds.get(owner);
	if (id === undefined) {
		id = nextActivityOwnerId++;
		activityOwnerIds.set(owner, id);
	}
	return `#${id}`;
}

/** Only owner-versioned settled activity components are eligible; external/live activity remains live. */
function settledRevision(child: Component): number | undefined {
	if (child instanceof ToolExecutionComponent) {
		if (!child.getActivityTiming().settled) return undefined;
		return (
			child as ToolExecutionComponent & { getActivityRenderRevision?: () => number }
		).getActivityRenderRevision?.();
	}
	if (child instanceof CompactionSummaryMessageComponent) {
		if (child.isRunning()) return undefined;
		return child.renderVersion();
	}
	if (child instanceof RetryActivityComponent) {
		if (child.isRunning()) return undefined;
		return child.renderVersion();
	}
	if (
		child instanceof ThinkingActivityItem ||
		child instanceof FoldedAssistantBlockActivityItem ||
		child instanceof SkillInvocationMessageComponent
	) {
		return child.renderVersion?.();
	}
	return undefined;
}
type ActivityGroupState = ActivitySummaryGeometry & {
	owner?: RoutineToolGroup;
	view?: ActivityPresentation;
	hoveredRow?: number;
};
function highlightWithSelectedBackground(line: string, width: number): string {
	const background = theme.getBgAnsi("selectedBg");
	const padded = line + " ".repeat(Math.max(0, width - visibleWidth(line)));
	const stableBackground = padded.replace(/\x1b\[[0-?]*[ -/]*m/g, (sgr) => `${sgr}${background}`);
	return theme.bg("selectedBg", stableBackground);
}
export type ActivityPresentation = "summary" | "head-tail" | "list" | "full";
export type RestingActivityPresentation = "summary" | "head-tail";
/** Keeps the first `head` and last `tail` items; `omitted` counts the rows in between.
 * Collapse only engages when it hides at least two rows: spending a row on the `… N more`
 * line to hide exactly one row saves nothing, so that case renders in full (`omitted` 0). */
export function sampleHeadTail<T>(
	items: readonly T[],
	head: number,
	tail: number,
): { head: T[]; omitted: number; tail: T[] } {
	if (items.length <= head + tail + 1) return { head: items.slice(), omitted: 0, tail: [] };
	return {
		head: items.slice(0, head),
		omitted: items.length - head - tail,
		tail: items.slice(items.length - tail),
	};
}
export function nextActivityPresentation(
	view: ActivityPresentation,
	resting: RestingActivityPresentation = "summary",
): ActivityPresentation {
	return view === "summary" || view === "head-tail" ? "list" : resting;
}

/**
 * Exact cache key for the settled middle range behind the `… N more` line. Width, the muted
 * token's ANSI (the theme's only effect on the line), head/tail sizes, the omitted count, the
 * response prefix and every entry's owner tool-call identity, render revision and owner index
 * join one string compared by equality: republication, output, clock, origin and expansion
 * changes all invalidate. Anything without a settled owner revision (live tools, live response
 * rows, revision-less components) disables the cache by returning undefined. Row data is never read here.
 */
function omittedMiddleKey(
	middle: readonly {
		item?: ActivityItem;
		response?: ResponseWaitingComponent;
		owner?: ActivityComponent;
		ownerIndex?: number;
	}[],
	width: number,
	head: number,
	tail: number,
	omitted: number,
	prefix: string,
): string | undefined {
	const parts: (string | number)[] = [width, theme.getFgAnsi("muted"), head, tail, omitted, prefix];
	for (const entry of middle) {
		if (!entry.item || entry.owner === undefined || entry.ownerIndex === undefined) return undefined;
		const revision = settledRevision(entry.owner);
		if (revision === undefined) return undefined;
		const identity = activityOwnerIdentity(entry.owner);
		parts.push(identity, revision, entry.ownerIndex);
	}
	return parts.join("\x1f");
}

/** Stable category order; aliases cover both ordinary row kinds and nested tool names. */
const omittedCategories: readonly [readonly string[], string, string][] = [
	[["read"], "read", "reads"],
	[["write"], "write", "writes"],
	[["edit"], "edit", "edits"],
	[["shell", "bash", "powershell"], "command", "commands"],
	[["code", "codemode"], "script", "scripts"],
	[["todo"], "todo update", "todo updates"],
	[["background", "background_task", "bg_wait"], "task control", "task controls"],
	[["memory"], "memory operation", "memory operations"],
	[["agent", "subagent"], "agent call", "agent calls"],
	[["thinking"], "thought", "thoughts"],
	[["taskResult", "task"], "result update", "result updates"],
	[["backgroundWake"], "wake-up", "wake-ups"],
	[["watch"], "watch update", "watch updates"],
	[["observation"], "observation", "observations"],
	[["receipt"], "receipt", "receipts"],
	[["event"], "event", "events"],
	[["compaction"], "compaction", "compactions"],
	[["skill"], "skill", "skills"],
	[["source"], "source", "sources"],
];

/** The collapsed inspection row for one item; head/tail and list share it so their rows are identical. */
function activityHeaderRow(
	item: ActivityItem,
	width: number,
	expanded: boolean,
	incompleteRecord: boolean,
	hovered: boolean,
): string[] {
	const header = item.renderActivityRow(width, expanded, hovered);
	if (!incompleteRecord) return header;
	const data = item.activityRowData();
	return [
		formatActivityRow({ ...data, description: `incomplete record · ${data.description}` }, width, expanded, hovered),
	];
}

/** A dense inspection header with optional renderer-owned detail underneath it. */
class ActivityListItem implements Component {
	private hovered = false;
	private incompleteRecord = false;
	private item: ActivityItem;
	private opened: Set<ActivityItem>;
	private changed: () => void;
	private renderRevision = stampRenderRevision();
	private lastExpanded: boolean;
	private lastItemVersion?: number;
	private touch(): void {
		this.renderRevision = stampRenderRevision();
	}
	constructor(item: ActivityItem, opened: Set<ActivityItem>, changed: () => void) {
		this.item = item;
		this.opened = opened;
		this.changed = changed;
		this.lastExpanded = opened.has(item);
	}
	setIncompleteRecord(incomplete: boolean): void {
		if (this.incompleteRecord === incomplete) return;
		this.incompleteRecord = incomplete;
		this.touch();
	}
	renderVersion(): number | undefined {
		const itemVersion = this.item.renderVersion?.();
		if (itemVersion === undefined) {
			this.lastItemVersion = undefined;
			return undefined;
		}
		const expanded = this.opened.has(this.item);
		if (expanded !== this.lastExpanded || this.lastItemVersion !== itemVersion) {
			this.lastExpanded = expanded;
			this.lastItemVersion = itemVersion;
			this.touch();
		}
		return this.renderRevision;
	}
	render(width: number): readonly string[] {
		if (width < 1) return [];
		const expanded = this.opened.has(this.item);
		this.item.setExpanded(expanded);
		const header = activityHeaderRow(this.item, width, expanded, this.incompleteRecord, this.hovered);
		if (!expanded) return header;
		const detail = this.item.render(width);
		return [...header, ...detail.map((line) => (this.hovered ? highlightWithSelectedBackground(line, width) : line))];
	}
	invalidate(): void {
		this.touch();
		this.item.invalidate();
	}
	handleMouseLeave(): void {
		if (this.hovered) {
			this.hovered = false;
			this.touch();
			this.changed();
		}
	}
	handleMouse(event: TuiMouseEvent): ReturnType<Container["handleMouse"]> {
		const expanded = this.opened.has(this.item);
		const target = {
			component: this,
			originX: event.screenX - event.x,
			originY: event.screenY - event.y,
			width: event.width,
			height: event.height,
		};
		if (event.type === "move") {
			const hovered = event.y === 0 || expanded;
			const changed = this.hovered !== hovered;
			this.hovered = hovered;
			if (changed) {
				this.touch();
				this.changed();
			}
			if (hovered) return { handled: true, render: changed, target };
		}
		// TUI dispatches a plain click only after ruling out drag selection and OSC8 links.
		if (
			event.type === "click" &&
			event.button === "left" &&
			!event.shift &&
			!event.alt &&
			!event.ctrl &&
			(event.clickCount ?? 1) === 1 &&
			(event.y === 0 || expanded)
		) {
			if (event.y > 0) {
				const child = this.item.handleMouse({ ...event, y: event.y - 1, height: event.height - 1 });
				if (child?.handled) {
					if (!this.item.getExpanded()) this.opened.delete(this.item);
					this.touch();
					this.changed();
					return child;
				}
			}
			if (expanded) this.opened.delete(this.item);
			else this.opened.add(this.item);
			this.item.setExpanded(this.opened.has(this.item));
			this.touch();
			this.changed();
			return { handled: true, target };
		}
		if (event.y > 0 && expanded && !(event.type === "click" && (event.shift || event.alt || event.ctrl)))
			return this.item.handleMouse({ ...event, y: event.y - 1, height: event.height - 1 });
		return undefined;
	}
}

/** A display-only summary; original components retain live state and expanded detail. */
class RoutineToolGroup extends Container {
	private tools: ActivityComponent[];
	private changed: () => void;
	private list = new Container();
	private view: ActivityPresentation;
	private showList: (selected?: ActivityItem) => void;
	private hover: ActivityGroupState;
	private showCountRow: boolean;
	private getItem: (item: ActivityItem) => ActivityListItem;
	private sampledRows: (ActivityItem | undefined)[] = [];
	private sampledRowsWidth?: number;
	private sampledRowsVersion?: number;
	private hasHiddenMiddle = false;
	private response?: ResponseWaitingComponent;
	/** The single cached `… N more` line; head/tail rows always re-render live. */
	private omittedLine?: { key: string; line: string };
	private sample: { head: number; tail: number };
	private groupRenderRevision = stampRenderRevision();
	private groupVersionCache?: {
		clock: number;
		theme: typeof theme.colors;
		hovered: boolean;
		hoveredRow?: number;
		version: number | undefined;
	};
	private lastVersionState?: {
		theme: typeof theme.colors;
		revisions: number[];
		hovered: boolean;
		hoveredRow?: number;
	};
	private cached?: {
		width: number;
		theme: typeof theme.colors;
		revisions: number[];
		hovered: boolean;
		hoveredRow?: number;
		lines: readonly string[];
	};
	private settledRevisions(): number[] | undefined {
		if (this.view !== "summary" && this.view !== "head-tail") return undefined;
		const revisions: number[] = [];
		if (this.response) {
			const responseVersion = this.response.renderVersion();
			if (responseVersion === undefined) return undefined;
			revisions.push(responseVersion);
		}
		for (const tool of this.tools) {
			const revision = settledRevision(tool);
			if (revision === undefined) return undefined;
			revisions.push(revision);
		}
		return revisions;
	}
	override renderVersion(): number | undefined {
		const clock = getRenderRevisionClock();
		const hovered = this.hover.owner === this;
		const hoveredRow = hovered ? this.hover.hoveredRow : undefined;
		const cached = this.groupVersionCache;
		if (
			cached !== undefined &&
			cached.theme === theme.colors &&
			cached.hovered === hovered &&
			cached.hoveredRow === hoveredRow
		) {
			if (cached.clock === clock) return cached.version;
			const owners = getStampedOwnersSince(cached.clock);
			if (owners?.every((o) => o !== this && o !== this.response && !this.tools.includes(o as ActivityComponent))) {
				this.groupVersionCache = { clock, theme: theme.colors, hovered, hoveredRow, version: cached.version };
				return cached.version;
			}
		}
		const revisions = this.settledRevisions();
		if (!revisions) {
			this.groupVersionCache = { clock, theme: theme.colors, hovered, hoveredRow, version: undefined };
			return undefined;
		}
		const prev = this.lastVersionState;
		if (
			!prev ||
			prev.theme !== theme.colors ||
			prev.hovered !== hovered ||
			prev.hoveredRow !== hoveredRow ||
			prev.revisions.length !== revisions.length ||
			prev.revisions.some((revision, index) => revision !== revisions[index])
		) {
			this.lastVersionState = {
				theme: theme.colors,
				revisions,
				hovered,
				hoveredRow,
			};
			this.groupRenderRevision = stampRenderRevision();
		}
		this.groupVersionCache = {
			clock: getRenderRevisionClock(),
			theme: theme.colors,
			hovered,
			hoveredRow,
			version: this.groupRenderRevision,
		};
		return this.groupRenderRevision;
	}
	matches(tools: ActivityComponent[], view: ActivityPresentation, response?: ResponseWaitingComponent): boolean {
		return (
			this.view === view &&
			this.response === response &&
			this.tools.length === tools.length &&
			this.tools.every((tool, index) => tool === tools[index])
		);
	}
	constructor(
		tools: ActivityComponent[],
		changed: () => void,
		view: ActivityPresentation,
		showCountRow: boolean,
		showList: (selected?: ActivityItem) => void,
		hover: ActivityGroupState,
		getItem: (item: ActivityItem) => ActivityListItem,
		sample: { head: number; tail: number },
		response?: ResponseWaitingComponent,
	) {
		super();
		this.response = response;
		this.hover = hover;
		this.getItem = getItem;
		this.sample = sample;
		this.view = view;
		this.showCountRow = showCountRow;
		this.showList = showList;
		this.tools = tools;
		this.changed = changed;
		for (const tool of tools) this.addChild(tool);
	}
	override render(width: number): readonly string[] {
		const revisions = this.settledRevisions();
		const cacheable = revisions !== undefined;
		const hovered = this.hover.owner === this;
		const hoveredRow = hovered ? this.hover.hoveredRow : undefined;
		const cached = this.cached;
		if (
			cacheable &&
			cached &&
			cached.width === width &&
			// `theme` is a permanent proxy; its resolved token snapshot changes with the real theme.
			cached.theme === theme.colors &&
			cached.hovered === hovered &&
			cached.hoveredRow === hoveredRow &&
			cached.revisions.length === revisions.length &&
			cached.revisions.every((revision, index) => revision === revisions[index])
		) {
			return cached.lines;
		}
		const lines = this.renderCurrent(width);
		this.cached = cacheable
			? {
					width,
					theme: theme.colors,
					revisions,
					hovered,
					hoveredRow,
					lines,
				}
			: undefined;
		return lines;
	}
	private renderCurrent(width: number): string[] {
		if (this.view === "head-tail") {
			if (this.tools.some((tool) => !tool.routineActivity(false)))
				return [...super.render(width), ...(this.response?.render(width) ?? [])];
			return this.renderHeadTail(width);
		}
		if (this.view === "list" || this.view === "full") {
			if (this.view === "full") {
				for (const tool of this.tools) {
					if (tool.routineActivity(true)) tool.setExpanded(true);
					if (tool instanceof ThinkingActivityItem || tool instanceof FoldedAssistantBlockActivityItem) {
						tool.setExpanded(true);
					}
				}
			}
			this.list.children = this.tools.flatMap((tool) => {
				const items = this.view === "full" ? [tool] : tool.getActivityItems();
				return items.map((item, index) => {
					const row = this.getItem(item);
					row.setIncompleteRecord(
						index === 0 && tool instanceof ToolExecutionComponent && tool.hasIncompleteNestedRecord(),
					);
					return row;
				});
			});
			const rows = this.list.render(width);
			return [
				...(this.showCountRow ? [...this.renderSummary(width), ...rows] : rows),
				...(this.response?.render(width) ?? []),
			];
		}
		const liveVisible = this.tools.filter(
			(tool): tool is CompactionSummaryMessageComponent | RetryActivityComponent =>
				(tool instanceof CompactionSummaryMessageComponent && tool.isLiveVisible()) ||
				(tool instanceof RetryActivityComponent && tool.isLiveVisible()),
		);
		if (liveVisible.length > 0) {
			const settled = this.tools.filter(
				(tool) => !liveVisible.includes(tool as CompactionSummaryMessageComponent | RetryActivityComponent),
			);
			const liveRows = liveVisible.flatMap((tool) => tool.renderActivityRow(width, false, false));
			if (settled.length === 0) return [...liveRows, ...(this.response?.render(width) ?? [])];
			const settledActivity = settled
				.map((tool) => tool.routineActivity(false))
				.filter((value): value is NonNullable<typeof value> => value !== undefined);
			const summaryLine =
				settledActivity.length > 0
					? [
							theme.fg(
								"muted",
								formatActivitySummary(settledActivity, width, this.hover, false, false, this.blockTiming()),
							),
						]
					: [];
			return [...summaryLine, ...liveRows, ...(this.response?.render(width) ?? [])];
		}
		return [...this.renderSummary(width), ...(this.response?.render(width) ?? [])];
	}
	/** Resting head/tail view: identical list rows with a category summary of only the omitted middle. */
	private renderHeadTail(width: number): string[] {
		if (width < 1) return [];
		const entries: {
			item?: ActivityItem;
			response?: ResponseWaitingComponent;
			incomplete: boolean;
			owner?: ActivityComponent;
			ownerIndex?: number;
		}[] = this.tools.flatMap((tool) =>
			(tool.getActivityItems() as ActivityItem[]).map((item, index) => ({
				item,
				incomplete: index === 0 && tool instanceof ToolExecutionComponent && tool.hasIncompleteNestedRecord(),
				owner: tool,
				ownerIndex: index,
			})),
		);
		if (this.response) entries.push({ response: this.response, incomplete: false });
		const sample = sampleHeadTail(entries, this.sample.head, this.sample.tail);
		this.hasHiddenMiddle = sample.omitted > 0;
		this.sampledRows = [];
		this.sampledRowsWidth = width;
		this.sampledRowsVersion = this.renderVersion();
		const row = (entry: (typeof entries)[number]) => {
			const lines = entry.response
				? entry.response.render(width)
				: activityHeaderRow(entry.item!, width, false, entry.incomplete, false);
			this.sampledRows.push(...lines.map(() => entry.item));
			return lines;
		};
		const lines = sample.head.flatMap(row);
		if (sample.omitted > 0) {
			const middle = entries.slice(sample.head.length, sample.head.length + sample.omitted);
			const metrics = this.response?.getMetrics();
			const responseOmitted =
				this.response && ![...sample.head, ...sample.tail].some((entry) => entry.response === this.response);
			const prefix = responseOmitted && metrics ? `${metrics.label} · ` : "";
			const key = omittedMiddleKey(middle, width, this.sample.head, this.sample.tail, sample.omitted, prefix);
			const omittedCache = this.omittedLine;
			if (key !== undefined && omittedCache?.key === key) {
				this.sampledRows.push(undefined);
				lines.push(omittedCache.line);
				lines.push(...sample.tail.flatMap(row));
				return this.hover.owner
					? lines.map((line, index) =>
							this.hasHiddenMiddle || index === this.hover.hoveredRow
								? highlightWithSelectedBackground(line, width)
								: line,
						)
					: lines;
			}
			const counts = new Map<string, number>();
			for (const { item } of middle) {
				if (!item) continue;
				const type = item.activityRowData().type;
				const kind = type.startsWith("memory_") ? "memory" : type;
				counts.set(kind, (counts.get(kind) ?? 0) + 1);
			}
			let other = middle.filter((entry) => entry.item).length;
			const breakdown = omittedCategories.flatMap(([kinds, singular, plural]) => {
				const count = kinds.reduce((sum, kind) => sum + (counts.get(kind) ?? 0), 0);
				other -= count;
				return count ? [`${count} ${count === 1 ? singular : plural}`] : [];
			});
			if (other) breakdown.push(`${other} other ${other === 1 ? "item" : "items"}`);
			this.sampledRows.push(undefined);
			const line = theme.fg(
				"muted",
				truncateToWidth(`${prefix}  … ${sample.omitted} more · ${breakdown.join(" · ")}`, width),
			);
			lines.push(line);
			this.omittedLine = key === undefined ? undefined : { key, line };
		}
		lines.push(...sample.tail.flatMap(row));
		return this.hover.owner
			? lines.map((line, index) =>
					this.hasHiddenMiddle || index === this.hover.hoveredRow
						? highlightWithSelectedBackground(line, width)
						: line,
				)
			: lines;
	}
	private renderSummary(width: number): readonly string[] {
		const activity = this.tools.map((tool) => tool.routineActivity(this.view !== "summary"));
		if (activity.some((value) => !value)) return super.render(width);
		const line = formatActivitySummary(
			activity.filter((value) => value !== undefined),
			width,
			this.hover,
			this.view !== "summary",
			this.tools.some((tool) => tool instanceof ToolExecutionComponent && tool.hasIncompleteNestedRecord()),
			this.blockTiming(),
		);
		const quiet = theme.fg("muted", line);
		return width < 1
			? []
			: [
					this.hover.owner
						? theme.bg("selectedBg", quiet + " ".repeat(Math.max(0, width - visibleWidth(quiet))))
						: quiet,
				];
	}
	/**
	 * Block clocks come from tool members only. The block starts with its first tool member and ends only
	 * after every tool member has settled, so out-of-order completion never shows an early end. A block
	 * with a member still running also carries its live elapsed time, measured from that start.
	 */
	private blockTiming(): ActivityTiming {
		const timings = this.tools
			.filter((tool): tool is ToolExecutionComponent => tool instanceof ToolExecutionComponent)
			.map((tool) => tool.getActivityTiming());
		const first = timings[0];
		if (!first || first.startedAt === undefined) return {};
		const starts = timings.flatMap((timing) => (timing.startedAt === undefined ? [] : [timing.startedAt]));
		const ends = timings.every((timing) => timing.settled && timing.endedAt !== undefined)
			? timings.map((timing) => timing.endedAt!)
			: undefined;
		const startedAt = Math.min(...starts);
		return {
			startedAt,
			endedAt: ends === undefined ? undefined : Math.max(...ends),
			elapsedMs: timings.some((timing) => !timing.settled) ? Math.max(0, Date.now() - startedAt) : undefined,
		};
	}
	handleMouseLeave(): void {
		if (this.hover.owner === this) {
			this.hover.owner = undefined;
			this.changed();
		}
	}
	private ensureSampledRows(width: number): void {
		const version = this.renderVersion();
		if (this.sampledRowsWidth === width && version !== undefined && this.sampledRowsVersion === version) return;
		this.renderHeadTail(width);
	}
	override handleMouse(event: TuiMouseEvent): ReturnType<Container["handleMouse"]> {
		const offset = this.showCountRow ? 1 : 0;
		const expandedView = this.view === "list" || this.view === "full";
		if (expandedView && event.y >= offset)
			return this.list.handleMouse({ ...event, y: event.y - offset, height: event.height - offset });
		if (event.type !== "move" && event.type !== "click") return undefined;
		if (this.tools.some((tool) => !tool.routineActivity(expandedView))) return super.handleMouse(event);
		if (event.type === "move") {
			if (this.view === "head-tail") this.ensureSampledRows(event.width);
			const rowTarget = this.view === "head-tail" && !this.hasHiddenMiddle && !!this.sampledRows[event.y];
			const hoveredRow = rowTarget ? event.y : undefined;
			const changed = !this.hover.owner || this.hover.hoveredRow !== hoveredRow;
			this.hover.owner = this;
			this.hover.hoveredRow = hoveredRow;
			if (changed) this.changed();
			return {
				handled: true,
				render: changed,
				target: {
					component: this,
					originX: event.screenX - event.x,
					originY: event.screenY - (rowTarget ? 0 : event.y),
					width: event.width,
					height: rowTarget ? 1 : event.height,
				},
			};
		}
		if (event.button !== "left") return undefined;
		let selected: ActivityItem | undefined;
		if (this.view === "head-tail") {
			this.ensureSampledRows(event.width);
			selected = this.hasHiddenMiddle ? undefined : this.sampledRows[event.y];
		}
		this.showList(selected);
		return {
			handled: true,
			target: {
				component: this,
				originX: event.screenX - event.x,
				originY: event.screenY - event.y,
				width: event.width,
				height: event.height,
			},
		};
	}
}

/** Default number of non-spacer transcript entries actively rendered in the live TUI tail window. */
/**
 * Data-backed live transcript window ceiling (~2,000 full turns / ~28,000 lines).
 * Keeps full history visible in normal and marathon sessions while hard-bounding the remaining
 * O(N) metadata/component operations (init, resize, Ctrl+I, Ctrl+O) to ~1 frame (<= 16.7 ms).
 */
export const DEFAULT_LIVE_TRANSCRIPT_WINDOW = 12_000;
/** Default number of older entries revealed per expansion step. */
export const DEFAULT_TRANSCRIPT_HISTORY_PAGE = 100;

/** Interactive top banner shown when older transcript entries are outside the live rendered window. */
class OlderHistoryBanner implements Component {
	private hiddenCount = 0;
	private pageSize = DEFAULT_TRANSCRIPT_HISTORY_PAGE;
	private hovered = false;
	private renderRevision = stampRenderRevision();
	private lastTheme = theme.colors;
	private readonly onLoadMore: () => void;
	private readonly onShowAll: () => void;
	private readonly onChanged: () => void;

	constructor(onLoadMore: () => void, onShowAll: () => void, onChanged: () => void) {
		this.onLoadMore = onLoadMore;
		this.onShowAll = onShowAll;
		this.onChanged = onChanged;
	}

	private touch(): void {
		this.renderRevision = stampRenderRevision();
	}

	update(hiddenCount: number, pageSize: number): void {
		if (this.hiddenCount === hiddenCount && this.pageSize === pageSize) return;
		this.hiddenCount = hiddenCount;
		this.pageSize = pageSize;
		this.touch();
	}

	renderVersion(): number {
		if (this.lastTheme !== theme.colors) {
			this.lastTheme = theme.colors;
			this.touch();
		}
		return this.renderRevision;
	}

	render(width: number): readonly string[] {
		if (width < 1 || this.hiddenCount <= 0) return [];
		const nextBatch = Math.min(this.pageSize, this.hiddenCount);
		const noun = this.hiddenCount === 1 ? "entry" : "entries";
		const label = `▲ ${this.hiddenCount.toLocaleString("en-US")} older ${noun} hidden · click or /history to load ${nextBatch} more (Shift+click or /history all for full)`;
		const line = theme.fg("muted", truncateToWidth(label, width, "…"));
		return [this.hovered ? highlightWithSelectedBackground(line, width) : line];
	}

	invalidate(): void {
		this.touch();
	}

	handleMouseLeave(): void {
		if (!this.hovered) return;
		this.hovered = false;
		this.touch();
		this.onChanged();
	}

	handleMouse(event: TuiMouseEvent): ReturnType<Container["handleMouse"]> {
		if (event.type === "move") {
			const changed = !this.hovered;
			this.hovered = true;
			if (changed) {
				this.touch();
				this.onChanged();
			}
			return {
				handled: true,
				render: changed,
				target: {
					component: this,
					originX: event.screenX - event.x,
					originY: event.screenY - event.y,
					width: event.width,
					height: 1,
				},
			};
		}
		if (event.type === "click" && event.button === "left") {
			if (event.shift || event.ctrl) this.onShowAll();
			else this.onLoadMore();
			return {
				handled: true,
				render: true,
				target: {
					component: this,
					originX: event.screenX - event.x,
					originY: event.screenY - event.y,
					width: event.width,
					height: 1,
				},
			};
		}
		return undefined;
	}
}

/** Aggregate visually consecutive routine tools without changing session entries or child traversal. */
export class RoutineToolTranscriptContainer extends Container {
	private presentation = new Container();
	private changed: () => void;
	private activityView: ActivityPresentation = "summary";
	private restingView: RestingActivityPresentation = "summary";
	private sample = { head: 2, tail: 2 };
	private opened = new Set<ActivityItem>();
	private listItems = new WeakMap<ActivityItem, ActivityListItem>();
	private summaryHovers = new WeakMap<ActivityComponent, ActivityGroupState>();
	private groups = new WeakMap<ActivityComponent, RoutineToolGroup>();
	private classifications = new WeakMap<Component, { revision: number; routine: boolean }>();
	private transcriptChildRenders = new WeakMap<Component, ChildRender>();
	private childViews = new WeakMap<Component, ReadableChildView>();
	private boundarySpacers: Spacer[] = [];
	private projectedToolCallIdsCache?: { startIndex: number; ids: Set<string> };
	private historyWindowLimit: number | undefined;
	private historyWindowExtra = 0;
	private historyWindowShowAll = false;
	private historyBanner?: OlderHistoryBanner;
	private lastRendered?: { width: number; version: number; theme: typeof theme.colors; lines: readonly string[] };
	private lastRenderedVirtual?: {
		width: number;
		version: number;
		theme: typeof theme.colors;
		source: VirtualLineSource;
	};
	private frozenPrefix?: {
		width: number;
		theme: typeof theme.colors;
		startIndex: number;
		hiddenCount: number;
		historyBannerVersion: number | undefined;
		childCount: number;
		viewLength: number;
		boundarySpacerCount: number;
		previous: "routine" | "readable" | undefined;
		readableEndsBlank: boolean;
		childVersions: (number | undefined)[];
	};
	private renderRevision = stampRenderRevision(this);
	private childSet = new Set<object>();
	private transcriptVersionCache?: { clock: number; version: number | undefined };
	private structuralVersionCache?: { clock: number; version: number; startIndex: number; hiddenCount: number };
	private pinnedWindowStartIndex?: number;
	private lastRenderedWindowStartIndex?: number;
	private lastBuiltStructure?: {
		width: number;
		theme: typeof theme.colors;
		version: number;
		startIndex: number;
		hiddenCount: number;
	};
	private frozenPrefixVerifiedClock = -1;
	private touch(): void {
		this.renderRevision = stampRenderRevision(this);
		this.lastRendered = undefined;
		this.lastRenderedVirtual = undefined;
		this.lastBuiltStructure = undefined;
		this.visibleWindowCache = undefined;
	}
	private invalidateFrozenPrefix(): void {
		this.frozenPrefix = undefined;
	}
	private visibleWindowCache?: {
		childCount: number;
		limit: number;
		pinnedStart: number | undefined;
		result: { startIndex: number; hiddenCount: number };
	};
	private resolveVisibleWindow(): { startIndex: number; hiddenCount: number } {
		const visibleLimit = this.getVisibleHistoryWindow();
		if (visibleLimit === undefined || this.children.length <= visibleLimit) {
			return { startIndex: 0, hiddenCount: 0 };
		}
		const pinnedStart = this.pinnedWindowStartIndex;
		const cached = this.visibleWindowCache;
		if (
			cached !== undefined &&
			cached.childCount === this.children.length &&
			cached.limit === visibleLimit &&
			cached.pinnedStart === pinnedStart
		) {
			return cached.result;
		}
		let visibleEntries = 0;
		let startIndex = 0;
		for (let index = this.children.length - 1; index >= 0; index--) {
			if (!(this.children[index] instanceof Spacer)) {
				visibleEntries += 1;
				if (visibleEntries === visibleLimit) {
					startIndex = index;
					break;
				}
			}
		}
		if (pinnedStart !== undefined && pinnedStart >= 0 && pinnedStart < startIndex) {
			startIndex = pinnedStart;
		}
		if (visibleEntries < visibleLimit || startIndex === 0) {
			const result = { startIndex: 0, hiddenCount: 0 };
			this.visibleWindowCache = { childCount: this.children.length, limit: visibleLimit, pinnedStart, result };
			return result;
		}
		let hiddenCount = 0;
		for (let index = 0; index < startIndex; index++) {
			if (!(this.children[index] instanceof Spacer)) hiddenCount += 1;
		}
		if (hiddenCount === 0) {
			const result = { startIndex: 0, hiddenCount: 0 };
			this.visibleWindowCache = { childCount: this.children.length, limit: visibleLimit, pinnedStart, result };
			return result;
		}
		while (startIndex < this.children.length && this.children[startIndex] instanceof Spacer) {
			startIndex += 1;
		}
		const result = { startIndex, hiddenCount };
		this.visibleWindowCache = { childCount: this.children.length, limit: visibleLimit, pinnedStart, result };
		return result;
	}
	private getProjectedToolCallIds(startIndex: number): ReadonlySet<string> {
		if (this.projectedToolCallIdsCache?.startIndex === startIndex) return this.projectedToolCallIdsCache.ids;
		const ids = new Set<string>();
		for (let index = startIndex; index < this.children.length; index++) {
			const child = this.children[index];
			if (child instanceof ToolExecutionComponent) ids.add(child.getToolCallId());
		}
		this.projectedToolCallIdsCache = { startIndex, ids };
		return ids;
	}
	private getHistoryBanner(hiddenCount: number): OlderHistoryBanner {
		if (!this.historyBanner) {
			this.historyBanner = new OlderHistoryBanner(
				() => {
					this.loadOlderHistory();
				},
				() => {
					this.showAllHistory();
				},
				this.notifyChanged,
			);
		}
		this.historyBanner.update(hiddenCount, DEFAULT_TRANSCRIPT_HISTORY_PAGE);
		return this.historyBanner;
	}
	setHistoryWindowLimit(limit: number | undefined): void {
		const normalized = limit !== undefined && Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : undefined;
		if (this.historyWindowLimit === normalized && this.historyWindowExtra === 0 && !this.historyWindowShowAll) {
			return;
		}
		this.historyWindowLimit = normalized;
		this.historyWindowExtra = 0;
		this.historyWindowShowAll = false;
		this.pinnedWindowStartIndex = undefined;
		this.lastRenderedWindowStartIndex = undefined;
		this.projectedToolCallIdsCache = undefined;
		this.notifyChanged();
	}
	getHistoryWindowLimit(): number | undefined {
		return this.historyWindowLimit;
	}
	getVisibleHistoryWindow(): number | undefined {
		if (this.historyWindowLimit === undefined || this.historyWindowShowAll) return undefined;
		return this.historyWindowLimit + this.historyWindowExtra;
	}
	getHiddenHistoryCount(): number {
		return this.resolveVisibleWindow().hiddenCount;
	}
	loadOlderHistory(count: number = DEFAULT_TRANSCRIPT_HISTORY_PAGE): number {
		const before = this.getHiddenHistoryCount();
		if (before === 0) return 0;
		const step = Number.isFinite(count) && count > 0 ? Math.floor(count) : DEFAULT_TRANSCRIPT_HISTORY_PAGE;
		this.historyWindowExtra += step;
		this.pinnedWindowStartIndex = undefined;
		this.lastRenderedWindowStartIndex = undefined;
		this.projectedToolCallIdsCache = undefined;
		const after = this.getHiddenHistoryCount();
		this.notifyChanged();
		return Math.max(0, before - after);
	}
	showAllHistory(): number {
		const hidden = this.getHiddenHistoryCount();
		if (hidden === 0 && this.historyWindowShowAll) return 0;
		this.historyWindowShowAll = true;
		this.pinnedWindowStartIndex = undefined;
		this.lastRenderedWindowStartIndex = undefined;
		this.projectedToolCallIdsCache = undefined;
		this.notifyChanged();
		return hidden;
	}
	resetHistoryWindow(): void {
		if (this.historyWindowExtra === 0 && !this.historyWindowShowAll && this.pinnedWindowStartIndex === undefined) return;
		this.historyWindowExtra = 0;
		this.historyWindowShowAll = false;
		this.pinnedWindowStartIndex = undefined;
		this.lastRenderedWindowStartIndex = undefined;
		this.projectedToolCallIdsCache = undefined;
		this.notifyChanged();
	}
	private getBoundarySpacer(index: number): Spacer {
		let spacer = this.boundarySpacers[index];
		if (!spacer) {
			spacer = new Spacer(1);
			this.boundarySpacers[index] = spacer;
		}
		return spacer;
	}
	private notifyChanged = (): void => {
		this.invalidateFrozenPrefix();
		this.touch();
		this.changed();
	};
	private isRoutine(child: Component): child is ActivityComponent {
		if (!isActivityComponent(child)) return false;
		const revision = settledRevision(child);
		const cached = this.classifications.get(child);
		if (revision !== undefined && cached?.revision === revision) return cached.routine;
		const routine = !!child.routineActivity(true);
		if (revision !== undefined) this.classifications.set(child, { revision, routine });
		return routine;
	}
	private resetHistoryCache(): void {
		this.groups = new WeakMap();
		this.classifications = new WeakMap();
		this.invalidateFrozenPrefix();
	}
	override invalidate(): void {
		this.resetHistoryCache();
		this.touch();
		super.invalidate();
	}
	override renderVersion(): number | undefined {
		const clock = getRenderRevisionClock();
		const cached = this.transcriptVersionCache;
		if (cached !== undefined && cached.clock === clock) return cached.version;
		if (cached !== undefined) {
			const owners = getStampedOwnersSince(cached.clock);
			if (owners?.every((o) => isRevisionOwnerOutsideSubtree(o, this) && !this.childSet.has(o))) {
				this.transcriptVersionCache = { clock, version: cached.version };
				if (this.frozenPrefixVerifiedClock === cached.clock) {
					this.frozenPrefixVerifiedClock = clock;
				}
				if (this.structuralVersionCache?.clock === cached.clock) {
					this.structuralVersionCache = { ...this.structuralVersionCache, clock };
				}
				return cached.version;
			}
		}
		const { startIndex, hiddenCount } = this.resolveVisibleWindow();
		let version: number | undefined = this.renderRevision;
		let structVersion = this.renderRevision;
		if (hiddenCount > 0) {
			const bannerVersion = this.getHistoryBanner(hiddenCount).renderVersion();
			if (bannerVersion > version) version = bannerVersion;
			if (bannerVersion > structVersion) structVersion = bannerVersion;
		}
		const fp = this.frozenPrefix;
		let fpValid =
			fp !== undefined &&
			hiddenCount === 0 &&
			fp.startIndex === startIndex &&
			fp.childCount > startIndex &&
			fp.childCount <= this.children.length;
		for (let index = startIndex; index < this.children.length; index++) {
			const childVersion = this.children[index]!.renderVersion?.();
			if (fpValid && index < fp!.childCount && childVersion !== fp!.childVersions[index - startIndex]) {
				fpValid = false;
			}
			if (childVersion === undefined) {
				version = undefined;
				if (index < (fp?.childCount ?? 0)) fpValid = false;
			} else {
				if (version !== undefined && childVersion > version) version = childVersion;
				if (childVersion > structVersion) structVersion = childVersion;
			}
		}
		this.frozenPrefixVerifiedClock = fpValid ? clock : -1;
		this.transcriptVersionCache = { clock, version };
		this.structuralVersionCache = { clock, version: structVersion, startIndex, hiddenCount };
		return version;
	}
	/**
	 * Structural revision of the transcript (ignores unversioned children, whose dynamic rendering is
	 * handled per-child inside `this.presentation.renderVirtual()` when visible in the viewport).
	 * Lets `renderVirtual()` skip `buildPresentation()` in O(1) even when an extension card or live
	 * spinner returns `renderVersion() === undefined`.
	 */
	private structuralVersion(startIndex: number, hiddenCount: number): number {
		const clock = getRenderRevisionClock();
		const cached = this.structuralVersionCache;
		if (cached !== undefined && cached.startIndex === startIndex && cached.hiddenCount === hiddenCount) {
			if (cached.clock === clock) return cached.version;
			const owners = getStampedOwnersSince(cached.clock);
			if (owners?.every((o) => isRevisionOwnerOutsideSubtree(o, this) && !this.childSet.has(o))) {
				this.structuralVersionCache = { clock, version: cached.version, startIndex, hiddenCount };
				return cached.version;
			}
		}
		let version = this.renderRevision;
		if (hiddenCount > 0) {
			const bannerVersion = this.getHistoryBanner(hiddenCount).renderVersion();
			if (bannerVersion > version) version = bannerVersion;
		}
		for (let index = startIndex; index < this.children.length; index++) {
			const childVersion = this.children[index]!.renderVersion?.();
			if (childVersion !== undefined && childVersion > version) version = childVersion;
		}
		this.structuralVersionCache = { clock, version, startIndex, hiddenCount };
		return version;
	}
	private getItem(item: ActivityItem): ActivityListItem {
		let row = this.listItems.get(item);
		if (!row) {
			if (this.activityView === "full") this.opened.add(item);
			else if (this.activityView === "list" && item instanceof ThinkingActivityItem && this.thinkingOpenOnInspect())
				this.opened.add(item);
			row = new ActivityListItem(item, this.opened, this.notifyChanged);
			this.listItems.set(item, row);
		}
		return row;
	}
	private thinkingOpenOnInspect: () => boolean;
	constructor(changed: () => void = () => {}, thinkingOpenOnInspect: () => boolean = () => false) {
		super();
		this.changed = changed;
		this.thinkingOpenOnInspect = thinkingOpenOnInspect;
	}
	/** Re-applies the thinking open rule to rows the next time they render. */
	refreshThinkingInspection(): void {
		for (const item of this.opened) if (item instanceof ThinkingActivityItem) this.opened.delete(item);
		this.listItems = new WeakMap();
		this.notifyChanged();
	}
	override addChild(child: Component): void {
		// New routine calls inherit inspection, not the independent plugin flag.
		if (isActivityComponent(child) && child.routineActivity(true)) child.setExpanded(this.activityView === "full");
		super.addChild(child);
		this.childSet.add(child);
		if (this.projectedToolCallIdsCache) {
			if (this.getVisibleHistoryWindow() !== undefined) {
				this.projectedToolCallIdsCache = undefined;
			} else if (child instanceof ToolExecutionComponent) {
				this.projectedToolCallIdsCache.ids.add(child.getToolCallId());
			}
		}
		this.touch();
	}
	override removeChild(child: Component): void {
		super.removeChild(child);
		this.childSet.delete(child);
		this.projectedToolCallIdsCache = undefined;
		this.invalidateFrozenPrefix();
		this.touch();
	}
	getActivityPresentation(): ActivityPresentation {
		return this.activityView;
	}
	getRestingActivityPresentation(): RestingActivityPresentation {
		return this.restingView;
	}
	setActivityViewSettings(settings: {
		restingMode: RestingActivityPresentation;
		headRows: number;
		tailRows: number;
	}): void {
		this.resetHistoryCache();
		this.restingView = settings.restingMode;
		this.sample = { head: settings.headRows, tail: settings.tailRows };
		const atResting = this.activityView === "summary" || this.activityView === "head-tail";
		if (atResting && this.activityView !== settings.restingMode) this.setActivityPresentation(settings.restingMode);
		else this.notifyChanged();
	}
	setActivityPresentation(view: ActivityPresentation): void {
		this.resetHistoryCache();
		this.activityView = view;
		this.opened.clear();
		this.listItems = new WeakMap();
		this.summaryHovers = new WeakMap();
		// Expansion for "full" / "list" is applied lazily when each visible RoutineToolGroup renders,
		// avoiding an O(N) synchronous mutation sweep across all historical turns.
		this.notifyChanged();
	}
	private buildPresentation(width: number): number {
		const { startIndex, hiddenCount } = this.resolveVisibleWindow();
		const projectedToolCallIds = this.getProjectedToolCallIds(startIndex);

		// Reuse the frozen prefix when width/theme/window match and every frozen child's version is unchanged.
		let view: Component[];
		let boundarySpacerCount = 0;
		let previous: "routine" | "readable" | undefined;
		let readableEndsBlank = false;
		let loopStart = startIndex;
		let cleanViewPrefix = 0;

		const fp = this.frozenPrefix;
		const bannerVersion = hiddenCount > 0 ? this.getHistoryBanner(hiddenCount).renderVersion() : undefined;
		let canResume =
			fp !== undefined &&
			fp.hiddenCount === hiddenCount &&
			fp.historyBannerVersion === bannerVersion &&
			fp.startIndex === startIndex &&
			fp.width === width &&
			fp.theme === theme.colors &&
			fp.childCount > startIndex &&
			fp.childCount <= this.children.length &&
			this.presentation.children.length >= fp.viewLength;
		if (canResume && fp && this.frozenPrefixVerifiedClock !== getRenderRevisionClock()) {
			for (let i = startIndex; i < fp.childCount; i++) {
				const child = this.children[i]!;
				const expected = fp.childVersions[i - startIndex];
				const actual = child.renderVersion?.();
				if (expected === undefined) {
					// Non-activity unversioned child (e.g., extension card): its structural slot in the
					// presentation is unchanged as long as it remains non-activity and unversioned;
					// Container.renderVirtual() re-renders its ReadableChildView dynamically when visible.
					if (actual !== undefined || isActivityComponent(child)) {
						canResume = false;
						break;
					}
				} else if (actual !== expected) {
					canResume = false;
					break;
				}
			}
			if (canResume) this.frozenPrefixVerifiedClock = getRenderRevisionClock();
		}

		if (canResume && fp) {
			view = this.presentation.children;
			view.length = fp.viewLength;
			boundarySpacerCount = fp.boundarySpacerCount;
			previous = fp.previous;
			readableEndsBlank = fp.readableEndsBlank;
			loopStart = fp.childCount;
			cleanViewPrefix = fp.viewLength;
		} else {
			view = [];
			if (hiddenCount > 0) {
				view.push(this.getHistoryBanner(hiddenCount));
				view.push(this.getBoundarySpacer(boundarySpacerCount++));
			}
		}

		const pushBoundarySpacer = () => {
			view.push(this.getBoundarySpacer(boundarySpacerCount++));
		};
		let pendingResponse: ResponseWaitingComponent | undefined;
		let group: ActivityComponent[] = [];
		let spaces: Component[] = [];
		const renderChild = (child: Component): ChildRender => {
			const cached = this.transcriptChildRenders.get(child);
			const version = child.renderVersion?.();
			if (cached && version !== undefined && cached.version === version) {
				if (cached.width === width) return cached;
				// Width changed for an unchanged version: blank-line boundary flags are width-independent,
				// so defer actual re-wrapping until the viewport materializes this block.
				const resized: ChildRender = {
					width,
					version,
					lines: undefined,
					firstBlank: cached.firstBlank,
					lastBlank: cached.lastBlank,
					allBlank: cached.allBlank,
				};
				this.transcriptChildRenders.set(child, resized);
				return resized;
			}
			const hints = version !== undefined ? (child as LayoutHintedComponent).transcriptLayoutHints?.() : undefined;
			if (hints !== undefined) {
				const deferred: ChildRender = {
					width,
					version,
					lines: undefined,
					firstBlank: hints.firstBlank,
					lastBlank: hints.lastBlank,
					allBlank: hints.allBlank,
				};
				this.transcriptChildRenders.set(child, deferred);
				return deferred;
			}
			const lines = child.render(width);
			if (
				cached &&
				cached.width === width &&
				cached.lines !== undefined &&
				version === undefined &&
				sameLines(cached.lines, lines)
			) {
				return cached;
			}
			const firstBlank = lines.length === 0 || isBlankLine(lines[0]!);
			const lastBlank = lines.length === 0 || isBlankLine(lines[lines.length - 1]!);
			const next: ChildRender = {
				width,
				// An unversioned child still gets a revision from the shared clock when its lines
				// change, so the presentation container can reuse it without comparing every line.
				version: version ?? stampRenderRevision(),
				lines,
				firstBlank,
				lastBlank,
				allBlank: lines.length === 0 || lines.every(isBlankLine),
			};
			this.transcriptChildRenders.set(child, next);
			return next;
		};
		const separateActivity = () => {
			// Keep exactly one boundary after any real communication, including assistant narration.
			if (previous === "readable" && !readableEndsBlank) pushBoundarySpacer();
		};
		const flush = (response: ResponseWaitingComponent | undefined = pendingResponse) => {
			if (group.length) {
				separateActivity();
				let hover = this.summaryHovers.get(group[0]);
				if (!hover) {
					hover = { widths: new Map() };
					this.summaryHovers.set(group[0], hover);
				}
				const members = group;
				const state = hover;
				const groupView = state.view ?? this.activityView;
				// Reuse renderer/mouse state only for the exact same ordered membership and view.
				let stableGroup = this.groups.get(members[0]);
				if (!stableGroup?.matches(members, groupView, response)) {
					stableGroup = new RoutineToolGroup(
						members,
						this.notifyChanged,
						groupView,
						this.activityView === "summary" || this.activityView === "head-tail",
						(selected) => {
							state.owner = undefined;
							state.hoveredRow = undefined;
							state.view = nextActivityPresentation(groupView, this.restingView);
							if (selected && state.view === "list") this.opened.add(selected);
							if (state.view !== "list") {
								for (const member of members) {
									member.setExpanded(false);
									this.opened.delete(member);
									for (const item of member.getActivityItems()) {
										item.setExpanded(false);
										this.opened.delete(item);
									}
								}
							}
							this.notifyChanged();
						},
						state,
						(item) => this.getItem(item),
						this.sample,
						response,
					);
					this.groups.set(members[0], stableGroup);
				}
				view.push(stableGroup);
				previous = "routine";
			} else if (response) {
				separateActivity();
				view.push(response);
				previous = "routine";
			}
			group = [];
			pendingResponse = undefined;
		};

		// Track a clean frozen-prefix boundary (no pending group/response/spaces) strictly before the tail.
		const childVersions = canResume && fp ? fp.childVersions : [];
		let checkpointChildCount = canResume && fp ? fp.childCount : startIndex;
		let checkpointViewLength = canResume && fp ? fp.viewLength : view.length;
		let checkpointSpacers = canResume && fp ? fp.boundarySpacerCount : boundarySpacerCount;
		let checkpointPrevious = canResume && fp ? fp.previous : previous;
		let checkpointEndsBlank = canResume && fp ? fp.readableEndsBlank : readableEndsBlank;
		let allPriorVersioned = true;

		// Never freeze the final non-spacer child so streaming/live tail updates resume in O(1)
		// without invalidating the entire frozen prefix.
		let lastNonSpacerIndex = this.children.length - 1;
		while (lastNonSpacerIndex > startIndex && this.children[lastNonSpacerIndex] instanceof Spacer) {
			lastNonSpacerIndex -= 1;
		}

		for (let index = loopStart; index < this.children.length; index++) {
			const top = this.children[index]!;
			// An assistant message contributes its thinking as activity and its narration as readable parts, in order.
			const parts = top instanceof AssistantMessageComponent ? top.getTranscriptParts(projectedToolCallIds) : [top];
			for (const child of parts) {
				if (child instanceof ResponseWaitingComponent) {
					if (pendingResponse) flush();
					if (child.getMetrics()) {
						// Numeric request observations share the budget with following owned tool rows.
						pendingResponse = child;
						spaces = [];
						continue;
					}
					// A live request row is activity, not narration, but it never contributes a recorded count.
					flush(child);
					spaces = [];
					continue;
				}
				if (this.isRoutine(child)) {
					group.push(child);
					spaces = [];
					continue;
				}
				if (child instanceof Spacer) {
					spaces.push(child);
					continue;
				}
				// Encrypted-only assistant messages render nothing and must not split a group.
				const rendered = renderChild(child);
				const lines = rendered.lines;
				if ((lines !== undefined && !lines.length) || rendered.allBlank) continue;
				flush();
				// Separate activity from readable content without doubling a message's
				// existing leading spacer or changing its mouse-coordinate layout.
				if (previous === "routine") {
					if (!rendered.firstBlank) pushBoundarySpacer();
				} else view.push(...spaces);
				// Reuse this render for the visual layout; extension renderers can be expensive.
				const childLiveVersion = child.renderVersion?.();
				const viewVersion = childLiveVersion === undefined ? undefined : rendered.version!;
				let viewChild = this.childViews.get(child);
				if (viewChild === undefined) {
					viewChild = new ReadableChildView(child, width, lines, viewVersion);
					this.childViews.set(child, viewChild);
				} else viewChild.update(width, lines, viewVersion);
				view.push(viewChild);
				previous = "readable";
				readableEndsBlank = rendered.lastBlank;
				spaces = [];
			}

			const topVersion = top.renderVersion?.();
			if (topVersion === undefined && isActivityComponent(top)) allPriorVersioned = false;
			if (allPriorVersioned && index < lastNonSpacerIndex) {
				childVersions[index - startIndex] = topVersion;
				if (group.length === 0 && !pendingResponse && spaces.length === 0) {
					checkpointChildCount = index + 1;
					checkpointViewLength = view.length;
					checkpointSpacers = boundarySpacerCount;
					checkpointPrevious = previous;
					checkpointEndsBlank = readableEndsBlank;
				}
			}
		}
		flush();
		view.push(...spaces);
		this.presentation.children = view;

		if (checkpointChildCount > startIndex) {
			childVersions.length = checkpointChildCount - startIndex;
			this.frozenPrefix = {
				width,
				theme: theme.colors,
				startIndex,
				hiddenCount,
				historyBannerVersion: bannerVersion,
				childCount: checkpointChildCount,
				viewLength: checkpointViewLength,
				boundarySpacerCount: checkpointSpacers,
				previous: checkpointPrevious,
				readableEndsBlank: checkpointEndsBlank,
				childVersions,
			};
			this.frozenPrefixVerifiedClock = getRenderRevisionClock();
		} else {
			this.frozenPrefix = undefined;
		}
		return cleanViewPrefix;
	}

	override renderVirtual(width: number, viewport?: VirtualScrollViewport): VirtualLineSource {
		// While the user is scrolled up reading earlier history, pin the visible window's top edge
		// so new messages appended at the bottom never evict older entries above the viewport and
		// shift scrollTop.
		if (viewport !== undefined && !viewport.followEnd) {
			if (this.pinnedWindowStartIndex === undefined) {
				// Use lastRenderedWindowStartIndex as fallback because touch() clears lastBuiltStructure
				// when addChild() runs after a view-only scroll in TuiAltScreen.
				this.pinnedWindowStartIndex =
					this.lastBuiltStructure?.startIndex ??
					this.lastRenderedWindowStartIndex ??
					this.resolveVisibleWindow().startIndex;
			}
		} else if (viewport !== undefined && viewport.followEnd && this.pinnedWindowStartIndex !== undefined) {
			this.pinnedWindowStartIndex = undefined;
			this.lastRenderedVirtual = undefined;
			this.visibleWindowCache = undefined;
			this.transcriptVersionCache = undefined;
			this.structuralVersionCache = undefined;
		}
		const containerVersion = this.renderVersion();
		if (
			containerVersion !== undefined &&
			this.lastRenderedVirtual &&
			this.lastRenderedVirtual.width === width &&
			this.lastRenderedVirtual.version === containerVersion &&
			this.lastRenderedVirtual.theme === theme.colors
		) {
			if (!this.lastRenderedVirtual.source.hasDeferred) {
				return this.lastRenderedVirtual.source;
			}
			// Content is unchanged: if viewport is provided, materialize newly visible rows in O(log N + viewport);
			// if viewport is undefined (e.g. Ctrl+F search), materialize the full history on demand.
			const source = this.presentation.renderVirtual(
				width,
				viewport,
				viewport !== undefined ? this.presentation.children.length : 0,
			);
			this.lastRenderedVirtual = { width, version: containerVersion, theme: theme.colors, source };
			return source;
		}
		const { startIndex, hiddenCount } = this.resolveVisibleWindow();
		this.lastRenderedWindowStartIndex = startIndex;
		const structVersion = this.structuralVersion(startIndex, hiddenCount);
		if (
			this.lastBuiltStructure &&
			this.lastBuiltStructure.width === width &&
			this.lastBuiltStructure.theme === theme.colors &&
			this.lastBuiltStructure.startIndex === startIndex &&
			this.lastBuiltStructure.hiddenCount === hiddenCount &&
			this.lastBuiltStructure.version === structVersion
		) {
			// Structure is unchanged (even if an extension card or live spinner is unversioned):
			// skip buildPresentation() completely and let Container.renderVirtual() re-render
			// visible unversioned children inside the viewport. When any child is live/unversioned
			// (containerVersion === undefined), start from 0 so non-lazy mode re-renders live rows
			// while settled versioned children still hit their O(1) version cache.
			return this.presentation.renderVirtual(
				width,
				viewport,
				viewport !== undefined && containerVersion !== undefined ? this.presentation.children.length : 0,
			);
		}
		const cleanViewPrefix = this.buildPresentation(width);
		this.lastBuiltStructure = {
			width,
			theme: theme.colors,
			version: structVersion,
			startIndex,
			hiddenCount,
		};
		const source = this.presentation.renderVirtual(width, viewport, cleanViewPrefix);
		this.lastRenderedVirtual =
			containerVersion !== undefined ? { width, version: containerVersion, theme: theme.colors, source } : undefined;
		return source;
	}

	override render(width: number): readonly string[] {
		const containerVersion = this.renderVersion();
		if (
			containerVersion !== undefined &&
			this.lastRendered &&
			this.lastRendered.width === width &&
			this.lastRendered.version === containerVersion &&
			this.lastRendered.theme === theme.colors
		) {
			return this.lastRendered.lines;
		}
		this.buildPresentation(width);
		const lines = this.presentation.render(width);
		this.lastRendered =
			containerVersion !== undefined ? { width, version: containerVersion, theme: theme.colors, lines } : undefined;
		return lines;
	}
	override handleMouse(event: TuiMouseEvent): ReturnType<Container["handleMouse"]> {
		return this.presentation.handleMouse(event);
	}
	override clear(): void {
		this.childSet.clear();
		this.projectedToolCallIdsCache = undefined;
		this.historyWindowExtra = 0;
		this.historyWindowShowAll = false;
		this.pinnedWindowStartIndex = undefined;
		this.lastRenderedWindowStartIndex = undefined;
		this.touch();
		this.resetHistoryCache();
		super.clear();
		this.presentation.clear();
		this.summaryHovers = new WeakMap();
		this.listItems = new WeakMap();
		this.opened.clear();
	}
}
