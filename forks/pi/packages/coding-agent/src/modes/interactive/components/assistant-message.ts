import type { AssistantMessage, ThinkingContent } from "@earendil-works/pi-ai";
import {
	Box,
	type Component,
	Container,
	Markdown,
	type MarkdownTheme,
	MouseRegion,
	Spacer,
	stampRenderRevision,
	Text,
	type TuiMouseEvent,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import { validClock } from "../../../core/activity-timeline.ts";
import type {
	AssistantBlockFolder,
	AssistantBlockSegment,
	MarkdownTransformer,
	ThinkingSummaryProvider,
} from "../../../core/extensions/types.ts";
import type { ResponseMetricsView } from "../../../core/response-metrics.ts";
import type { RecordedThinkingTimings } from "../../../core/thinking-timings.ts";
import { getMarkdownTheme, theme } from "../theme/theme.ts";
import { type ActivityRowData, formatActivityRow, runningSpinnerFrame } from "./activity-row.ts";
import { applyAssistantBlockFolders } from "./assistant-block-folders.ts";
import { createMarkdownTransform } from "./markdown-transform.ts";
import { ResponseWaitingComponent } from "./response-waiting.ts";

const OSC133_ZONE_START = "\x1b]133;A\x07";
const OSC133_ZONE_END = "\x1b]133;B\x07";
const OSC133_ZONE_FINAL = "\x1b]133;C\x07";

/**
 * A Markdown block of the last update. The next update reuses it at the same position for the same kind of content, so
 * a streamed answer keeps the blocks it already rendered, also once the stream ends.
 */
interface MarkdownSlot {
	kind: "text" | "thinking";
	markdown: Markdown;
}

/**
 * Collapsed-label defaults: the first N non-blank lines joined onto one row,
 * with a character backstop for a single runaway line. The same cap is
 * thinking-summary.ts's threshold for buying a generated summary, so a block
 * that fits its collapsed row never pays for one. One line by default: a
 * collapsed row that wraps is a summary's job, not a second preview row.
 */
const DEFAULT_THINKING_PREVIEW_LINES = 1;
const DEFAULT_THINKING_PREVIEW_CHARS = 240;
const THINKING_PREVIEW_SEPARATOR = " \u00b7 ";
const THINKING_PREVIEW_ELLIPSIS = "\u2026";
/** Leads every collapsed thinking row, generated summary or quoted preview alike. */
const THINKING_ROW_MARKER = "\u2726 ";
const DEFAULT_HIDDEN_THINKING_LABEL = "Thinking...";
/**
 * A redacted block has no readable reasoning. It still gets an activity row so
 * its request is visible, but the row says so plainly rather than quoting the
 * provider's placeholder as if it were the model's words.
 */
const REDACTED_THINKING_LABEL = "Reasoning redacted";

/**
 * Stable, non-cryptographic content hash for a thinking block (cyrb53). Used
 * only as a cache key for generated summaries, so a hash collision would show
 * the wrong summary, never change what a block says.
 */
export function thinkingContentHash(text: string): string {
	let h1 = 0xdeadbeef;
	let h2 = 0x41c6ce57;
	for (let i = 0; i < text.length; i++) {
		const ch = text.charCodeAt(i);
		h1 = Math.imul(h1 ^ ch, 2654435761);
		h2 = Math.imul(h2 ^ ch, 1597334677);
	}
	h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
	h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
	return (h2 >>> 0).toString(16).padStart(8, "0") + (h1 >>> 0).toString(16).padStart(8, "0");
}

/**
 * Flattens the first `maxLines` non-blank lines of a thinking block onto one
 * row, trimmed to `maxChars` as a backstop and marked with an ellipsis when
 * that fires. Returns an empty string when the block has no visible text, so
 * the caller can fall back to its own label.
 */
function previewThinkingText(
	text: string,
	maxLines = DEFAULT_THINKING_PREVIEW_LINES,
	maxChars = DEFAULT_THINKING_PREVIEW_CHARS,
): string {
	// Never scan all of a still-growing block: this runs per streamed token.
	const scanLimit = Math.max(4096, maxChars * 2);
	const lines = text
		.slice(0, scanLimit)
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
	if (lines.length === 0) return "";
	const joined = lines.slice(0, maxLines).join(THINKING_PREVIEW_SEPARATOR);
	const truncated = lines.length > maxLines || joined.length > maxChars || text.length > scanLimit;
	const preview = joined.length > maxChars ? joined.slice(0, Math.max(0, maxChars - 1)).trimEnd() : joined;
	return preview + (truncated ? THINKING_PREVIEW_ELLIPSIS : "");
}

/**
 * Colors a collapsed thinking row's text, lifting the leading THINKING_ROW_MARKER
 * to the accent color. Markdown applies the default style per text segment, so the
 * marker is the prefix of the first one.
 */
function thinkingRowTextColor(value: string): string {
	if (value.startsWith(THINKING_ROW_MARKER)) {
		return (
			theme.fg("accent", THINKING_ROW_MARKER) + theme.fg("thinkingText", value.slice(THINKING_ROW_MARKER.length))
		);
	}
	const glyph = THINKING_ROW_MARKER.trim();
	if (value.startsWith(glyph)) {
		return theme.fg("accent", glyph) + theme.fg("thinkingText", value.slice(glyph.length));
	}
	return theme.fg("thinkingText", value);
}

/**
 * Whether a thinking block renders an activity row. Readable text always does;
 * a redacted block does even when the provider left its text empty, because the
 * row's whole job is to mark that reasoning happened. A non-redacted block with
 * no text is a provider artifact and adds no row.
 */
function rendersThinkingRow(content: ThinkingContent): boolean {
	return content.redacted === true || content.thinking.trim().length > 0;
}

/**
 * One thinking block inside a routine transcript group: readable reasoning, or a
 * redacted block standing in for reasoning the provider withheld. It is an
 * activity item like a tool row, so it joins the surrounding group instead of
 * splitting it. Readable text is shown as written: no summary is generated and the
 * canonical content is never changed here.
 */
export class ThinkingActivityItem implements Component {
	private expanded = false;
	private text: string;
	private streaming = false;
	private label: string | undefined;
	private markdownTheme: MarkdownTheme;
	private outputPad: number;
	private transformers: readonly MarkdownTransformer[];
	private markdown: Markdown | undefined;
	private startedAt?: number;
	private endedAt?: number;
	/** Output tokens of the assistant response that contains this thinking block. */
	private ownerOutput?: { tokens: number; estimated: boolean };
	/** The response's provider-reported reasoning count, which this row prefers over `ownerOutput`. */
	private reasoningTokens?: number;
	private renderRevision = stampRenderRevision();
	private touch(): void {
		this.renderRevision = stampRenderRevision();
	}

	constructor(
		text: string,
		markdownTheme: MarkdownTheme,
		outputPad: number,
		transformers: readonly MarkdownTransformer[],
		label?: string,
	) {
		this.text = text;
		this.markdownTheme = markdownTheme;
		this.outputPad = outputPad;
		this.transformers = transformers;
		this.label = label;
	}

	/** Updates the block in place, so a streamed block keeps its item identity and open state. */
	setText(text: string, streaming: boolean, label?: string): void {
		if (text === this.text && streaming === this.streaming && label === this.label) return;
		this.text = text;
		this.streaming = streaming;
		this.label = label;
		this.markdown = undefined;
		this.touch();
	}

	setStyle(markdownTheme: MarkdownTheme, outputPad: number, transformers: readonly MarkdownTransformer[]): void {
		if (markdownTheme === this.markdownTheme && outputPad === this.outputPad && transformers === this.transformers)
			return;
		this.markdownTheme = markdownTheme;
		this.outputPad = outputPad;
		this.transformers = transformers;
		this.markdown = undefined;
		this.touch();
	}

	getText(): string {
		return this.text;
	}

	/** Sets the accounted start once; a later call never moves it. */
	setAccountedStart(ms: number | undefined): void {
		const clock = validClock(ms);
		if (this.startedAt === undefined && clock !== undefined) {
			this.startedAt = clock;
			this.touch();
		}
	}

	/** Sets the run's end, or clears an earlier end when another block joins it. */
	setEndedAt(ms: number | undefined): void {
		const clock = validClock(ms);
		if (clock === this.endedAt) return;
		this.endedAt = clock;
		this.touch();
	}

	/**
	 * Attributes this row to the response that emitted the thinking block. The
	 * whole response's output count is shared by every row it produced.
	 */
	setOwnerResponseOutput(tokens: number | undefined, estimated: boolean): void {
		const next =
			Number.isSafeInteger(tokens) && (tokens as number) >= 0 ? { tokens: tokens as number, estimated } : undefined;
		if (next?.tokens === this.ownerOutput?.tokens && next?.estimated === this.ownerOutput?.estimated) return;
		this.ownerOutput = next;
		this.touch();
	}

	/**
	 * Records the response's reported reasoning count. When the provider reported
	 * one, this row shows it instead of the whole response's output count; it is
	 * never an estimate and keeps no "~" marker.
	 */
	setReasoningTokens(tokens: number | undefined): void {
		const next = Number.isSafeInteger(tokens) && (tokens as number) >= 0 ? (tokens as number) : undefined;
		if (next === this.reasoningTokens) return;
		this.reasoningTokens = next;
		this.touch();
	}

	getExpanded(): boolean {
		return this.expanded;
	}

	setExpanded(expanded: boolean): void {
		if (this.expanded === expanded) return;
		this.expanded = expanded;
		this.touch();
	}

	routineActivity(_includeExpanded = false): { kind: "thinking"; count: 1; status: "info" } {
		return { kind: "thinking", count: 1, status: "info" };
	}

	getActivityItems(): ThinkingActivityItem[] {
		return [this];
	}

	/**
	 * Elapsed time for this row: the request start to the block's own
	 * thinking_end, or to now while the block can still grow. A block with no
	 * recorded end that is no longer streaming shows no duration rather than a
	 * guess.
	 */
	private elapsedMs(): number | undefined {
		if (this.startedAt === undefined) return undefined;
		const end = this.endedAt ?? (this.streaming ? Date.now() : undefined);
		return end === undefined ? undefined : Math.max(0, end - this.startedAt);
	}

	activityRowData(): ActivityRowData {
		const knownReasoning = this.reasoningTokens !== undefined;
		return {
			type: "thinking",
			description: this.label ?? (previewThinkingText(this.text) || DEFAULT_HIDDEN_THINKING_LABEL),
			metadata: "info",
			elapsedMs: this.elapsedMs(),
			startedAt: this.startedAt,
			endedAt: this.endedAt,
			outputTokens: knownReasoning ? this.reasoningTokens : this.ownerOutput?.tokens,
			outputEstimated: knownReasoning ? false : this.ownerOutput?.estimated,
			outputReasoning: knownReasoning ? true : undefined,
		};
	}

	renderActivityRow(width: number, expanded = false, hovered = false): string[] {
		return width > 0 ? [formatActivityRow(this.activityRowData(), width, expanded, hovered)] : [];
	}

	render(width: number): readonly string[] {
		if (!this.expanded) return this.renderActivityRow(width);
		this.markdown ??= new Markdown(
			this.text.trim(),
			this.outputPad,
			0,
			this.markdownTheme,
			{
				color: (text: string) => theme.fg("thinkingText", text),
				italic: true,
			},
			{
				transform: createMarkdownTransform("assistant-thinking", () => this.streaming, this.transformers),
			},
		);
		return this.markdown.render(width);
	}

	invalidate(): void {
		this.markdown = undefined;
		this.touch();
	}

	/** A settled row is static; a streaming row's clock is read at render time. */
	renderVersion(): number | undefined {
		return this.streaming ? undefined : this.renderRevision;
	}

	/** Thinking has no row-level mouse behavior; the list row toggles it. */
	handleMouse(_event: TuiMouseEvent): undefined {
		return undefined;
	}
}

/**
 * One folded block inside an assistant transcript group: the line-count
 * disclosure, or the full block body when opened. It is an activity item like a tool or
 * thinking row, so it joins the surrounding group instead of splitting it. It is
 * not an executed call: it counts as its own category and carries only the message's
 * accounted start, plus an end captured if the block actually closed while streaming.
 */
export class FoldedAssistantBlockActivityItem implements Component {
	private blockLabel: string;
	private body: string;
	private lineCount: number;
	private closed: boolean;
	private language?: string;
	private streaming = false;
	private expanded = false;
	private markdownTheme: MarkdownTheme;
	private outputPad: number;
	private startedAt?: number;
	private endedAt?: number;
	private markdown: Markdown | undefined;
	private renderRevision = stampRenderRevision();
	private touch(): void {
		this.renderRevision = stampRenderRevision();
	}

	constructor(
		label: string,
		body: string,
		lineCount: number,
		closed: boolean,
		markdownTheme: MarkdownTheme,
		outputPad: number,
		language?: string,
	) {
		this.blockLabel = label;
		this.body = body;
		this.lineCount = lineCount;
		this.closed = closed;
		this.markdownTheme = markdownTheme;
		this.outputPad = outputPad;
		this.language = language;
	}

	/** Updates the block in place, so a streamed block keeps its item identity and open state. */
	setBlock(
		label: string,
		body: string,
		lineCount: number,
		closed: boolean,
		streaming: boolean,
		language?: string,
	): void {
		if (
			label === this.blockLabel &&
			body === this.body &&
			lineCount === this.lineCount &&
			closed === this.closed &&
			streaming === this.streaming &&
			language === this.language
		)
			return;
		this.blockLabel = label;
		this.body = body;
		this.lineCount = lineCount;
		this.closed = closed;
		this.streaming = streaming;
		this.language = language;
		this.markdown = undefined;
		this.touch();
	}

	setStyle(markdownTheme: MarkdownTheme, outputPad: number): void {
		if (markdownTheme === this.markdownTheme && outputPad === this.outputPad) return;
		this.markdownTheme = markdownTheme;
		this.outputPad = outputPad;
		this.markdown = undefined;
		this.touch();
	}

	getClosed(): boolean {
		return this.closed;
	}

	/** Sets the accounted start once; a later call never moves it. */
	setAccountedStart(ms: number | undefined): void {
		const clock = validClock(ms);
		if (this.startedAt === undefined && clock !== undefined) {
			this.startedAt = clock;
			this.touch();
		}
	}

	/** Sets the end clock from the block closing while it was still streaming. */
	setEndedAt(ms: number | undefined): void {
		const clock = validClock(ms);
		if (clock === undefined || clock === this.endedAt) return;
		this.endedAt = clock;
		this.touch();
	}

	getExpanded(): boolean {
		return this.expanded;
	}

	setExpanded(expanded: boolean): void {
		if (this.expanded === expanded) return;
		this.expanded = expanded;
		this.touch();
	}

	/** A settled block is static; a streaming block reads its clock at render time. */
	renderVersion(): number | undefined {
		return this.streaming ? undefined : this.renderRevision;
	}

	routineActivity(_includeExpanded = false): { kind: "source"; count: 1; status: "info" } {
		return { kind: "source", count: 1, status: "info" };
	}

	getActivityItems(): FoldedAssistantBlockActivityItem[] {
		return [this];
	}

	private formatLabel(): string {
		const count = `${this.lineCount} ${this.lineCount === 1 ? "line" : "lines"}`;
		return this.closed ? `${this.blockLabel} \u00b7 ${count}` : `${this.blockLabel} \u00b7 draft \u00b7 ${count}`;
	}

	/**
	 * Elapsed time: the request start to the block's own end, or to now while the block
	 * can still grow. A block with no recorded end that is no longer streaming shows no
	 * duration rather than a guess.
	 */
	private elapsedMs(): number | undefined {
		if (this.startedAt === undefined) return undefined;
		const end = this.endedAt ?? (this.streaming ? Date.now() : undefined);
		return end === undefined ? undefined : Math.max(0, end - this.startedAt);
	}

	activityRowData(): ActivityRowData {
		return {
			type: "source",
			description: this.formatLabel(),
			metadata: "info",
			elapsedMs: this.elapsedMs(),
			startedAt: this.startedAt,
			endedAt: this.endedAt,
		};
	}

	renderActivityRow(width: number, expanded = false, hovered = false): string[] {
		return width > 0 ? [formatActivityRow(this.activityRowData(), width, expanded, hovered)] : [];
	}

	/** The full block body, shown below the row when the group item is opened. */
	renderBody(width: number): readonly string[] {
		const fenced = this.language
			? `\`\`\`${this.language}\n${this.body}\n\`\`\``
			: `\`\`\`\n${this.body}\n\`\`\``;
		this.markdown ??= new Markdown(fenced, this.outputPad, 0, this.markdownTheme);
		return this.markdown.render(width);
	}

	render(width: number): readonly string[] {
		return this.expanded ? this.renderBody(width) : this.renderActivityRow(width);
	}

	invalidate(): void {
		this.markdown = undefined;
	}

	/** The list row toggles this item; it has no inner mouse behavior of its own. */
	handleMouse(_event: TuiMouseEvent): undefined {
		return undefined;
	}
}

/** Adds the transcript zone markers that legacy render() put on a whole assistant message. */
class ZoneMarkedPart implements Component {
	private readonly inner: Component;
	private readonly first: boolean;
	private readonly last: boolean;

	constructor(inner: Component, first: boolean, last: boolean) {
		this.inner = inner;
		this.first = first;
		this.last = last;
	}

	render(width: number): readonly string[] {
		const lines = this.inner.render(width).map((line) => truncateToWidth(line, Math.max(0, width)));
		if (lines.length === 0) return lines;
		if (this.first) lines[0] = OSC133_ZONE_START + lines[0];
		if (this.last) lines[lines.length - 1] = OSC133_ZONE_END + OSC133_ZONE_FINAL + lines[lines.length - 1];
		return lines;
	}

	invalidate(): void {
		this.inner.invalidate();
	}

	evictRenderCache(): void {
		this.inner.evictRenderCache?.();
	}

	/** Wraps its inner component's lines only: the zone flags are fixed at construction. */
	renderVersion(): number | undefined {
		return this.inner.renderVersion?.();
	}

	transcriptLayoutHints(): { firstBlank: boolean; lastBlank: boolean; allBlank: boolean } | undefined {
		if (this.inner instanceof Container && this.inner.children.length > 0) {
			return {
				firstBlank: this.inner.children[0] instanceof Spacer,
				lastBlank: this.inner.children[this.inner.children.length - 1] instanceof Spacer,
				allBlank: false,
			};
		}
		return undefined;
	}

	handleMouse(event: TuiMouseEvent): ReturnType<NonNullable<Component["handleMouse"]>> {
		return this.inner.handleMouse?.(event);
	}
}

/**
 * Component that renders a complete assistant message
 */
export class AssistantMessageComponent extends Container {
	private contentContainer: Container;
	private hideThinkingBlock: boolean;
	private markdownTheme: MarkdownTheme;
	private hiddenThinkingLabel: string | undefined;
	private thinkingSummaryProvider: ThinkingSummaryProvider | undefined;
	private outputPad: number;
	private markdownTransformers: readonly MarkdownTransformer[];
	private lastMessage?: AssistantMessage;
	private hasToolCalls = false;
	private turnHadToolCalls = false;
	private isStreaming = false;
	private messageId?: string;
	private timestamp?: string;
	private thinkingVisibilityOverrides = new Map<number, boolean>();
	private markdownSlots: MarkdownSlot[] = [];
	private zoneLines?: { source: readonly string[]; lines: string[] };
	/** Thinking items keyed by the first content index of their run, retaining streamed identity. */
	private thinkingItems = new Map<number, ThinkingActivityItem>();
	/** Last content index represented by each row; only that block's end finishes the row. */
	private thinkingRunEnds = new Map<number, number>();
	/** Folded assistant blocks keyed by content index and block order, so a streamed block keeps its identity. */
	private foldedBlockItems = new Map<string, FoldedAssistantBlockActivityItem>();
	/** Observed block-close clocks by block key, so a rebuilt row keeps an end it was seen to have. */
	private foldedBlockEnds = new Map<string, number>();
	/** Accounted start of this message's step, shared by its readable thinking rows. */
	private activityStart?: number;
	/** Live thinking_end clocks by content index, kept so a late-created item still gets its end. */
	private thinkingEnds = new Map<number, number>();
	private transcriptParts: { component: Component; readable: boolean }[] = [];
	private foldedBlocksExpanded = false;
	private foldedBlockOverrides = new Map<string, boolean>();
	private assistantBlockFolders: readonly AssistantBlockFolder[] | (() => readonly AssistantBlockFolder[]);
	private renderRevision = stampRenderRevision();
	private touch(): void {
		this.renderRevision = stampRenderRevision();
	}

	constructor(
		message?: AssistantMessage,
		hideThinkingBlock = false,
		markdownTheme: MarkdownTheme = getMarkdownTheme(),
		hiddenThinkingLabel: string | undefined = undefined,
		outputPad = 1,
		markdownTransformers: readonly MarkdownTransformer[] = [],
		thinkingSummaryProvider: ThinkingSummaryProvider | undefined = undefined,
		messageId?: string,
		timestamp?: string,
		assistantBlockFolders: readonly AssistantBlockFolder[] | (() => readonly AssistantBlockFolder[]) = [],
	) {
		super();

		this.hideThinkingBlock = hideThinkingBlock;
		this.markdownTheme = markdownTheme;
		this.hiddenThinkingLabel = hiddenThinkingLabel;
		this.thinkingSummaryProvider = thinkingSummaryProvider;
		this.outputPad = outputPad;
		this.markdownTransformers = markdownTransformers;
		this.messageId = messageId;
		this.timestamp = timestamp;
		this.assistantBlockFolders = assistantBlockFolders;

		// Container for text/thinking content
		this.contentContainer = new Container();
		this.addChild(this.contentContainer);

		if (message) {
			this.updateContent(message);
		}
	}

	override invalidate(): void {
		super.invalidate();
		this.touch();
		if (this.lastMessage) {
			this.updateContent(this.lastMessage);
		}
	}

	/** A streaming message changes per token; a settled one changes only with its content. */
	override renderVersion(): number | undefined {
		if (this.isStreaming) return undefined;
		return this.renderRevision;
	}

	/** Earlier assistant steps in this turn may have performed tools without a final text reply. */
	setTurnHadToolCalls(value: boolean): void {
		this.turnHadToolCalls = value;
	}

	setHideThinkingBlock(hide: boolean): void {
		this.hideThinkingBlock = hide;
		this.thinkingVisibilityOverrides.clear();
		if (this.lastMessage) {
			this.updateContent(this.lastMessage);
		}
	}

	/** Sets the default expansion of folded assistant blocks; Ctrl+O routes here through interactive mode. */
	setExpanded(expanded: boolean): void {
		if (this.foldedBlocksExpanded === expanded && this.foldedBlockOverrides.size === 0) return;
		this.foldedBlocksExpanded = expanded;
		this.foldedBlockOverrides.clear();
		if (this.lastMessage) {
			this.updateContent(this.lastMessage);
		}
	}

	private resolveBlockFolders(): readonly AssistantBlockFolder[] {
		return typeof this.assistantBlockFolders === "function"
			? this.assistantBlockFolders()
			: this.assistantBlockFolders;
	}

	setHiddenThinkingLabel(label?: string): void {
		this.hiddenThinkingLabel = label;
		if (this.lastMessage) {
			this.updateContent(this.lastMessage);
		}
	}

	setThinkingSummaryProvider(provider?: ThinkingSummaryProvider): void {
		this.thinkingSummaryProvider = provider;
		if (this.lastMessage) {
			this.updateContent(this.lastMessage);
		}
	}

	/**
	 * Builds the compact label for a collapsed thinking run: an explicitly
	 * set label wins, then a summary the extension generated for this exact
	 * text, then the block's own first lines. Every row the block's own text
	 * produces is led by THINKING_ROW_MARKER.
	 */
	private createHiddenThinkingComponent(text: string): Text | Markdown {
		if (this.hiddenThinkingLabel !== undefined) {
			return new Text(theme.italic(theme.fg("thinkingText", this.hiddenThinkingLabel)), this.outputPad, 0);
		}
		// A summary is only meaningful once the block has stopped growing; skip
		// the provider per streamed token and ask again on the final update.
		if (!this.isStreaming && this.thinkingSummaryProvider) {
			const summary = this.thinkingSummaryProvider(thinkingContentHash(text), text);
			if (summary) {
				return new Text(
					theme.fg("accent", THINKING_ROW_MARKER) + theme.italic(theme.fg("thinkingText", summary)),
					this.outputPad,
					0,
				);
			}
		}
		const preview = previewThinkingText(text);
		// Quoted previews contain the model's Markdown. Render it like expanded
		// reasoning, rather than exposing literal formatting markers in a Text row.
		// The marker is part of the source so the same row leads both states, and
		// the default style lifts it to the accent color.
		return new Markdown(
			THINKING_ROW_MARKER + (preview || DEFAULT_HIDDEN_THINKING_LABEL),
			this.outputPad,
			0,
			this.markdownTheme,
			{
				color: thinkingRowTextColor,
				italic: true,
			},
		);
	}

	setOutputPad(padding: number): void {
		this.outputPad = padding;
		// Markdown takes its padding at construction.
		this.markdownSlots = [];
		if (this.lastMessage) {
			this.updateContent(this.lastMessage);
		}
	}

	override render(width: number): readonly string[] {
		const lines = super.render(width);
		if (this.hasToolCalls || lines.length === 0) {
			return lines;
		}

		// Container output is shared across frames; copy it once per change instead of mutating it.
		if (this.zoneLines?.source !== lines) {
			const zoned = [...lines];
			zoned[0] = OSC133_ZONE_START + zoned[0];
			zoned[zoned.length - 1] = OSC133_ZONE_END + OSC133_ZONE_FINAL + zoned[zoned.length - 1];
			this.zoneLines = { source: lines, lines: zoned };
		}
		return this.zoneLines.lines;
	}

	/**
	 * Adds one assistant text block. Text without a folded segment is one
	 * Markdown component, exactly as before. A folded segment becomes a clickable
	 * fold that shows its line count, and expands to the full body on click or Ctrl+O.
	 * The message text itself is never changed.
	 */
	private addAssistantText(
		target: Container,
		text: string,
		contentIndex: number,
		segments: readonly AssistantBlockSegment[],
	): void {
		const markdownOptions = {
			transform: createMarkdownTransform(
				"assistant",
				() => this.isStreaming,
				this.markdownTransformers,
				this.messageId,
				this.timestamp,
			),
		};
		if (segments.length === 1 && segments[0]!.kind === "markdown") {
			target.addChild(
				new Markdown(text.trim(), this.outputPad, 0, this.markdownTheme, undefined, markdownOptions),
			);
			return;
		}

		let blockIndex = 0;
		segments.forEach((segment, index) => {
			if (index > 0) {
				target.addChild(new Spacer(1));
			}
			if (segment.kind === "markdown") {
				target.addChild(
					new Markdown(segment.text.trim(), this.outputPad, 0, this.markdownTheme, undefined, markdownOptions),
				);
				return;
			}
			const key = `${contentIndex}:${blockIndex++}`;
			if (!this.isFoldableBlock(segment)) {
				target.addChild(new Markdown(this.rawFoldedBlockMarkdown(segment), this.outputPad, 0, this.markdownTheme));
				return;
			}
			target.addChild(this.createBlockFold(segment, key));
		});
	}

	/** A folded block folds once it is a complete nonempty block, or while it can still grow. */
	private isFoldableBlock(segment: Extract<AssistantBlockSegment, { kind: "folded" }>): boolean {
		return (segment.closed && segment.body.trim() !== "") || (!segment.closed && this.isStreaming);
	}

	/** The literal block, rendered as ordinary text when a folded segment is not folded. */
	private rawFoldedBlockMarkdown(segment: Extract<AssistantBlockSegment, { kind: "folded" }>): string {
		if (segment.rawText !== undefined) return segment.rawText;
		const lang = segment.language ?? "";
		return `\`\`\`${lang}\n${segment.body}${segment.closed ? "\n```" : ""}`;
	}

	/** One clickable row for a folded block, collapsed to its line count or expanded to the body. */
	private createBlockFold(segment: Extract<AssistantBlockSegment, { kind: "folded" }>, key: string): MouseRegion {
		const expanded = this.foldedBlockOverrides.get(key) ?? this.foldedBlocksExpanded;
		const item = this.buildFoldedBlockItem(segment, key, false);
		item.setExpanded(expanded);
		// The legacy container path renders the row and its detail together; the activity
		// group renders them separately through ActivityListItem.
		const child: Component = {
			render: (width) =>
				item.getExpanded()
					? [...item.renderActivityRow(width, true), ...item.renderBody(width)]
					: item.renderActivityRow(width),
			invalidate: () => item.invalidate(),
		};
		return new MouseRegion(child, (event) => {
			if (event.type !== "click" || event.button !== "left") return undefined;
			this.foldedBlockOverrides.set(key, !expanded);
			if (this.lastMessage) this.updateContent(this.lastMessage);
			return { handled: true };
		});
	}

	/**
	 * Builds the activity item for one folded block with honest timing: the
	 * message's accounted start, and an end only if the block was seen to close while
	 * streaming. A block that arrives already closed was never observed live, so it keeps
	 * its start alone. `reuse` keeps a streamed block's item identity for the group path.
	 */
	private buildFoldedBlockItem(
		segment: Extract<AssistantBlockSegment, { kind: "folded" }>,
		key: string,
		reuse: boolean,
	): FoldedAssistantBlockActivityItem {
		let item = reuse ? this.foldedBlockItems.get(key) : undefined;
		if (!item) {
			item = new FoldedAssistantBlockActivityItem(
				segment.label,
				segment.body,
				segment.lineCount,
				segment.closed,
				this.markdownTheme,
				this.outputPad,
				segment.language,
			);
			if (reuse) this.foldedBlockItems.set(key, item);
		} else {
			item.setBlock(
				segment.label,
				segment.body,
				segment.lineCount,
				segment.closed,
				this.isStreaming,
				segment.language,
			);
		}
		if (segment.closed && this.isStreaming && !this.foldedBlockEnds.has(key)) this.foldedBlockEnds.set(key, Date.now());
		item.setEndedAt(this.foldedBlockEnds.get(key));
		item.setStyle(this.markdownTheme, this.outputPad);
		item.setAccountedStart(this.activityStart);
		return item;
	}

	updateContent(message: AssistantMessage, isStreaming = this.isStreaming): void {
		this.touch();
		this.lastMessage = message;
		this.isStreaming = isStreaming;

		// Clear content container
		this.contentContainer.clear();
		const previousSlots = this.markdownSlots;
		this.markdownSlots = [];
		const markdownBlock = (kind: MarkdownSlot["kind"], text: string, create: () => Markdown): Markdown => {
			const slot = previousSlots[this.markdownSlots.length];
			const markdown = slot?.kind === kind ? slot.markdown : create();
			markdown.setText(text);
			this.markdownSlots.push({ kind, markdown });
			return markdown;
		};

		// Spacers are added lazily, right before the next visible content block. This puts a blank
		// line before the first visible block and after each visible thinking run that is followed
		// by more visible content, while hidden thinking runs without a label contribute nothing.
		let needsSpacer = true;
		const addVisibleChild = (child: Component) => {
			if (needsSpacer) {
				this.contentContainer.addChild(new Spacer(1));
				needsSpacer = false;
			}
			this.contentContainer.addChild(child);
		};
		const hasVisibleText = message.content.some((c) => c.type === "text" && c.text.trim());

		const folders = this.resolveBlockFolders();
		// Render content in order
		let thinkingRunIndex = 0;
		for (let i = 0; i < message.content.length; i++) {
			const content = message.content[i];
			if (content.type === "text" && content.text.trim()) {
				// Assistant text messages with no background - trim the text
				// Set paddingY=0 to avoid extra spacing before tool executions
				const segments = applyAssistantBlockFolders(content.text.trim(), folders);
				if (segments.some((segment) => segment.kind === "folded")) {
					const folded = new Container();
					this.addAssistantText(folded, content.text, i, segments);
					addVisibleChild(folded);
				} else {
					const text = content.text.trim();
					addVisibleChild(
						markdownBlock(
							"text",
							text,
							() =>
								new Markdown(text, this.outputPad, 0, this.markdownTheme, undefined, {
									transform: createMarkdownTransform(
										"assistant",
										() => this.isStreaming,
										this.markdownTransformers,
										this.messageId,
										this.timestamp,
									),
								}),
						),
					);
				}
			} else if (content.type === "thinking") {
				const thinkingBlocks: string[] = [];
				for (; i < message.content.length; i++) {
					const thinkingContent = message.content[i];
					if (thinkingContent.type !== "thinking") {
						break;
					}
					const thinking = thinkingContent.thinking.trim();
					// Encrypted blocks contain no readable reasoning. Keep their signatures
					// in the message for replay, but neither render nor summarize placeholders.
					if (thinking && !thinkingContent.redacted) {
						thinkingBlocks.push(thinking);
					}
				}
				i--;

				if (thinkingBlocks.length === 0) {
					continue;
				}

				const runIndex = thinkingRunIndex++;
				const hidden = this.thinkingVisibilityOverrides.get(runIndex) ?? this.hideThinkingBlock;
				// A hidden run with an empty label renders nothing, including no spacing.
				if (hidden && this.hiddenThinkingLabel !== undefined && !this.hiddenThinkingLabel.trim()) {
					continue;
				}
				const thinking = thinkingBlocks.join("\n\n");
				const thinkingComponent = hidden
					? this.createHiddenThinkingComponent(thinking)
					: markdownBlock(
							"thinking",
							thinking,
							() =>
								new Markdown(
									thinking,
									this.outputPad,
									0,
									this.markdownTheme,
									{
										color: (text: string) => theme.fg("thinkingText", text),
										italic: true,
									},
									{
										transform: createMarkdownTransform(
											"assistant-thinking",
											() => this.isStreaming,
											this.markdownTransformers,
											this.messageId,
											this.timestamp,
										),
									},
								),
						);
				addVisibleChild(
					new MouseRegion(thinkingComponent, (event) => {
						if (event.type !== "click" || event.button !== "left") return undefined;
						this.thinkingVisibilityOverrides.set(runIndex, !hidden);
						if (this.lastMessage) this.updateContent(this.lastMessage);
						return { handled: true };
					}),
				);
				// Add spacing only when another visible assistant content block follows.
				// This avoids a superfluous blank line before separately-rendered tool execution blocks.
				needsSpacer = true;
			}
		}

		// Check if incomplete/failed - show after partial content.
		// For aborted/error tool calls, tool execution components show the error.
		// Length stops can happen before a tool call is complete, so surface them here too.
		const hasToolCalls = message.content.some((c) => c.type === "toolCall");
		this.hasToolCalls = hasToolCalls;
		for (const trailer of this.trailerComponents(message, hasToolCalls, hasVisibleText)) {
			this.contentContainer.addChild(trailer);
		}
		this.transcriptParts = this.buildTranscriptParts(message, hasToolCalls, hasVisibleText);
	}

	setResponseMetricsProvider(provider: (() => ResponseMetricsView | undefined) | undefined): void {
		this.responseMetricsProvider = provider;
	}
	private responseMetricsProvider?: (() => ResponseMetricsView | undefined) | undefined;

	/** Sets the accounted start for this message's thinking and folded block rows, once. */
	setActivityStart(ms: number | undefined): void {
		this.activityStart ??= validClock(ms);
		if (this.activityStart === undefined) return;
		for (const item of this.thinkingItems.values()) item.setAccountedStart(this.activityStart);
		for (const item of this.foldedBlockItems.values()) item.setAccountedStart(this.activityStart);
	}

	/** Records the live thinking_end clock for one content index. */
	markThinkingEnded(contentIndex: number, ms: number): void {
		const clock = validClock(ms);
		if (clock === undefined) return;
		this.thinkingEnds.set(contentIndex, clock);
		for (const [start, end] of this.thinkingRunEnds) {
			if (end === contentIndex) this.thinkingItems.get(start)?.setEndedAt(clock);
		}
	}

	/**
	 * Restores the per-part thinking clocks a session recorded, so a rebuilt row
	 * shows the same start and end its live session showed. Called before the
	 * message renders; a part with no recorded end keeps the timeline start alone.
	 */
	applyThinkingTimings(timings: RecordedThinkingTimings): void {
		for (const part of timings.parts) {
			if (part.endedAt !== undefined) this.thinkingEnds.set(part.index, part.endedAt);
		}
		const startedAt = timings.parts.find((part) => part.startedAt !== undefined)?.startedAt;
		if (startedAt !== undefined) this.activityStart = startedAt;
	}

	private cachedTranscriptParts?: {
		parts: { component: Component; readable: boolean }[];
		toolProjected: boolean;
		hasToolCalls: boolean;
		result: Component[];
	};

	/**
	 * Parts in content order for a routine transcript: readable thinking blocks
	 * become activity items, and runs of narration stay readable communication.
	 */
	getTranscriptParts(projectedToolCallIds: ReadonlySet<string> = new Set()): Component[] {
		const toolProjected =
			this.lastMessage?.content.some(
				(content) => content.type === "toolCall" && projectedToolCallIds.has(content.id),
			) ?? false;
		const cached = this.cachedTranscriptParts;
		if (
			cached &&
			cached.parts === this.transcriptParts &&
			cached.toolProjected === toolProjected &&
			cached.hasToolCalls === this.hasToolCalls
		) {
			return cached.result;
		}
		const parts = this.transcriptParts.filter(
			(part) =>
				!toolProjected || !(part.component instanceof ResponseWaitingComponent) || !!part.component.getMetrics(),
		);
		const readableParts = parts.filter((part) => part.readable);
		let result: Component[];
		if (this.hasToolCalls || readableParts.length === 0) {
			result = parts.map((part) => part.component);
		} else {
			const first = readableParts[0].component;
			const last = readableParts[readableParts.length - 1].component;
			result = parts.map((part) =>
				part.readable
					? new ZoneMarkedPart(part.component, part.component === first, part.component === last)
					: part.component,
			);
		}
		this.cachedTranscriptParts = {
			parts: this.transcriptParts,
			toolProjected,
			hasToolCalls: this.hasToolCalls,
			result,
		};
		return result;
	}

	private buildTranscriptParts(
		message: AssistantMessage,
		hasToolCalls: boolean,
		hasVisibleText: boolean,
	): { component: Component; readable: boolean }[] {
		const parts: { component: Component; readable: boolean }[] = [];
		const seen = new Set<number>();
		const seenFolded = new Set<string>();
		const folders = this.resolveBlockFolders();
		this.thinkingRunEnds.clear();
		let readable: Container | undefined;
		// One request's output count belongs to every row it emitted, not to a single row.
		const metrics = this.responseMetricsProvider?.();
		const ownerTokens = metrics?.facts.outputTokens;
		const ownerEstimated = metrics?.facts.basis === "sdk-estimate";
		for (let index = 0; index < message.content.length; index++) {
			const content = message.content[index];
			if (content.type === "thinking" && rendersThinkingRow(content)) {
				const startIndex = index;
				// Providers can split one opaque reasoning run into independently stopped
				// blocks. Display one row, but keep every signed block intact for API replay.
				if (content.redacted) {
					while (index + 1 < message.content.length) {
						const next = message.content[index + 1];
						if (next.type !== "thinking" || !next.redacted) break;
						index++;
					}
				}
				this.thinkingRunEnds.set(startIndex, index);
				let item = this.thinkingItems.get(startIndex);
				if (!item) {
					item = new ThinkingActivityItem(
						content.thinking,
						this.markdownTheme,
						this.outputPad,
						this.markdownTransformers,
					);
					this.thinkingItems.set(startIndex, item);
				}
				item.setStyle(this.markdownTheme, this.outputPad, this.markdownTransformers);
				item.setText(
					content.thinking,
					this.isStreaming,
					content.redacted ? REDACTED_THINKING_LABEL : this.hiddenThinkingLabel,
				);
				item.setAccountedStart(this.activityStart);
				item.setEndedAt(this.thinkingEnds.get(index));
				item.setOwnerResponseOutput(ownerTokens, ownerEstimated);
				item.setReasoningTokens(metrics?.facts.reasoningTokens);
				seen.add(startIndex);
				parts.push({ component: item, readable: false });
				readable = undefined;
			} else if (content.type === "text" && content.text.trim()) {
				const segments = applyAssistantBlockFolders(content.text.trim(), folders);
				const markdownOptions = {
					transform: createMarkdownTransform(
						"assistant",
						() => this.isStreaming,
						this.markdownTransformers,
						this.messageId,
						this.timestamp,
					),
				};
				// A tagged fence is activity, so it leaves the narration run and joins the group.
				const ensureReadable = (): Container => {
					if (!readable) {
						readable = new Container();
						readable.addChild(new Spacer(1));
						parts.push({ component: readable, readable: true });
					}
					return readable;
				};
				let fenceIndex = 0;
				for (const segment of segments) {
					if (segment.kind === "markdown") {
						ensureReadable().addChild(
							new Markdown(
								segment.text.trim(),
								this.outputPad,
								0,
								this.markdownTheme,
								undefined,
								markdownOptions,
							),
						);
						continue;
					}
					const key = `${index}:${fenceIndex++}`;
					if (!this.isFoldableBlock(segment)) {
						ensureReadable().addChild(
							new Markdown(this.rawFoldedBlockMarkdown(segment), this.outputPad, 0, this.markdownTheme),
						);
						continue;
					}
					seenFolded.add(key);
					parts.push({ component: this.buildFoldedBlockItem(segment, key, true), readable: false });
					readable = undefined;
				}
			}
		}
		for (const index of Array.from(this.thinkingItems.keys())) {
			if (!seen.has(index)) this.thinkingItems.delete(index);
		}
		for (const key of Array.from(this.foldedBlockItems.keys())) {
			if (seenFolded.has(key)) continue;
			this.foldedBlockItems.delete(key);
			this.foldedBlockEnds.delete(key);
		}
		const trailers = this.trailerComponents(message, hasToolCalls, hasVisibleText);
		if (trailers.length) {
			if (!readable) {
				readable = new Container();
				parts.push({ component: readable, readable: true });
			}
			for (const trailer of trailers) readable.addChild(trailer);
		}
		// A terminal text answer also gets the readable metrics line above the editor.
		// Tool-only, thinking-only and empty steps must not split structurally consecutive activity.
		if (metrics && hasVisibleText && !hasToolCalls && !this.isStreaming && metrics.facts.endedAt !== undefined) {
			parts.push({
				readable: false,
				component: new Text(theme.fg("dim", metrics.label), this.outputPad, 0),
			});
		}
		return parts;
	}

	/** Markers for a message that stopped before a complete answer. Each one starts with its own spacer. */
	private trailerComponents(message: AssistantMessage, hasToolCalls: boolean, hasVisibleText: boolean): Component[] {
		const trailers: Component[] = [];
		if (message.stopReason === "length") {
			trailers.push(new Spacer(1));
			trailers.push(new Text(theme.fg("error", "Response was truncated before completion."), this.outputPad, 0));
		} else {
			if (message.stopReason === "aborted") {
				const abortMessage =
					message.errorMessage && message.errorMessage !== "Request was aborted"
						? message.errorMessage
						: "Operation aborted";
				trailers.push(new Spacer(1));
				trailers.push(new Text(theme.fg("error", abortMessage), this.outputPad, 0));
			} else if (message.stopReason === "error") {
				const errorMsg = message.errorMessage || "Unknown error";
				trailers.push(new Spacer(1));
				trailers.push(new Text(theme.fg("error", `Error: ${errorMsg}`), this.outputPad, 0));
			} else if (
				message.stopReason === "stop" &&
				!this.isStreaming &&
				!hasVisibleText &&
				!hasToolCalls &&
				!this.turnHadToolCalls
			) {
				// Only a turn with no tool activity is distinguishable as a missing reply.
				// Tool/delegation-only turns may intentionally yield to asynchronous work.
				trailers.push(new Spacer(1));
				trailers.push(
					new Text(
						theme.fg("warning", "Model ended without a reply. Send a follow-up to ask it to continue."),
						this.outputPad,
						0,
					),
				);
			}
		}
		return trailers;
	}
}

export type LiveRetryState = "running" | "recovered" | "failed";

const STREAM_IDLE_TIMEOUT_RE = /no data for (\d+)ms \(streamIdleTimeoutMs\)/i;
const STREAM_FIRST_BYTE_TIMEOUT_RE = /no response after (\d+)ms \(streamFirstByteTimeoutMs\)/i;

function formatRetryTimeoutMs(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) return `${ms}ms`;
	if (ms >= 1000 && ms % 1000 === 0) return `${ms / 1000}s`;
	if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
	return `${Math.floor(ms)}ms`;
}

/**
 * Formats a transient model/stream error into a concise one-line description for the
 * foreground auto-retry activity row.
 */
export function formatCompactRetryError(
	errorMessage: string,
	compactProviderError?: (message: string) => string,
): string {
	const trimmed = errorMessage.trim();
	if (!trimmed) return "Transient provider error";
	const idleMatch = STREAM_IDLE_TIMEOUT_RE.exec(trimmed);
	if (idleMatch) {
		return `Model stream timed out (${formatRetryTimeoutMs(Number(idleMatch[1]))} idle)`;
	}
	const firstByteMatch = STREAM_FIRST_BYTE_TIMEOUT_RE.exec(trimmed);
	if (firstByteMatch) {
		return `Model stream timed out (${formatRetryTimeoutMs(Number(firstByteMatch[1]))} no response)`;
	}
	const compacted = (compactProviderError ? compactProviderError(trimmed) : trimmed).replace(/\s+/g, " ").trim();
	return compacted || "Transient provider error";
}

/** Returns true when an assistant message stopped with an error and emitted no visible content. */
export function isEmptyAssistantErrorMessage(message: AssistantMessage): boolean {
	if (message.stopReason !== "error") return false;
	for (const part of message.content) {
		if (part.type === "text" && part.text.trim().length > 0) return false;
		if (part.type === "thinking" && (part.redacted || part.thinking.trim().length > 0)) return false;
		if (part.type === "toolCall") return false;
	}
	return true;
}

/**
 * Single in-place activity row for foreground model auto-retries. Updates across
 * retry 1/N → 2/N → N/N and transitions in-place to recovered (✓) or failed (✗)
 * while retaining the full raw error text in its expandable detail body.
 */
export class RetryActivityComponent extends Container {
	private state: LiveRetryState = "running";
	private attempt = 1;
	private maxAttempts = 0;
	private baseSummary = "Transient provider error";
	private rawError = "";
	private startedAt: number;
	private endedAt?: number;
	private expanded = false;
	private outputPad: number;
	private renderRevision = stampRenderRevision();

	static createLive(
		attempt: number,
		maxAttempts: number,
		errorMessage: string,
		startedAt = Date.now(),
		outputPad = 1,
		compactProviderError?: (message: string) => string,
	): RetryActivityComponent {
		return new RetryActivityComponent(attempt, maxAttempts, errorMessage, startedAt, outputPad, compactProviderError);
	}

	constructor(
		attempt: number,
		maxAttempts: number,
		errorMessage: string,
		startedAt = Date.now(),
		outputPad = 1,
		compactProviderError?: (message: string) => string,
	) {
		super();
		this.startedAt = startedAt;
		this.outputPad = outputPad;
		this.updateAttempt(attempt, maxAttempts, errorMessage, startedAt, compactProviderError);
	}

	private touch(): void {
		this.renderRevision = stampRenderRevision();
	}

	isRunning(): boolean {
		return this.state === "running";
	}

	isLiveVisible(): boolean {
		return this.state === "running" || this.state === "failed";
	}

	updateAttempt(
		attempt: number,
		maxAttempts: number,
		errorMessage: string,
		now = Date.now(),
		compactProviderError?: (message: string) => string,
	): void {
		this.state = "running";
		this.attempt = attempt > 0 ? attempt : Math.max(1, this.attempt);
		if (maxAttempts > 0) this.maxAttempts = maxAttempts;
		if (errorMessage.trim()) {
			this.rawError = errorMessage;
			this.baseSummary = formatCompactRetryError(errorMessage, compactProviderError);
		}
		if (!Number.isFinite(this.startedAt) || this.startedAt <= 0) this.startedAt = now;
		this.endedAt = undefined;
		this.rebuildDetail();
	}

	succeed(attempts: number, endedAt = Date.now()): void {
		this.state = "recovered";
		if (attempts > 0) this.attempt = attempts;
		this.endedAt = endedAt;
		this.rebuildDetail();
	}

	fail(
		attempts: number,
		finalError?: string,
		endedAt = Date.now(),
		compactProviderError?: (message: string) => string,
	): void {
		this.state = "failed";
		if (attempts > 0) this.attempt = attempts;
		if (finalError && finalError.trim()) {
			this.rawError = finalError;
			if (finalError.trim() !== "Retry cancelled" || !this.baseSummary) {
				this.baseSummary = formatCompactRetryError(finalError, compactProviderError);
			}
		}
		this.endedAt = endedAt;
		this.rebuildDetail();
	}

	private summaryText(): string {
		const attempts = Math.max(1, this.attempt);
		if (this.state === "running") {
			return this.maxAttempts > 0
				? `${this.baseSummary} · retry ${attempts}/${this.maxAttempts}`
				: `${this.baseSummary} · retry ${attempts}`;
		}
		if (this.state === "recovered") {
			return `${this.baseSummary} ×${attempts} · recovered`;
		}
		return `${this.baseSummary} ×${attempts} · failed`;
	}

	getExpanded(): boolean {
		return this.expanded;
	}

	setExpanded(expanded: boolean): void {
		if (this.expanded === expanded) return;
		this.expanded = expanded;
		this.rebuildDetail();
	}

	setOutputPad(outputPad: number): void {
		if (this.outputPad === outputPad) return;
		this.outputPad = outputPad;
		this.rebuildDetail();
	}

	routineActivity(
		includeExpanded = false,
	): { kind: "retry"; count: number; status: "running" | "error" | "completed" } | undefined {
		if (this.expanded && !includeExpanded) return undefined;
		if (this.state === "running") return { kind: "retry", count: 1, status: "running" };
		if (this.state === "failed") return { kind: "retry", count: 1, status: "error" };
		return { kind: "retry", count: 1, status: "completed" };
	}

	getActivityItems(): RetryActivityComponent[] {
		return [this];
	}

	activityRowData(): ActivityRowData {
		const startedAt = validClock(this.startedAt);
		if (this.state === "running") {
			return {
				type: "retry",
				description: this.summaryText(),
				metadata: "running",
				spinner: runningSpinnerFrame(),
				startedAt,
				elapsedMs: startedAt !== undefined ? Math.max(0, Date.now() - startedAt) : undefined,
			};
		}
		const endedAt = validClock(this.endedAt);
		return {
			type: "retry",
			description: this.summaryText(),
			metadata: this.state === "recovered" ? "done" : "failed",
			startedAt,
			elapsedMs: startedAt !== undefined && endedAt !== undefined ? Math.max(0, endedAt - startedAt) : undefined,
			endedAt,
		};
	}

	renderActivityRow(width: number, expanded = false, hovered = false): string[] {
		return width > 0 ? [formatActivityRow(this.activityRowData(), width, expanded, hovered)] : [];
	}

	override renderVersion(): number | undefined {
		return this.state === "running" ? undefined : this.renderRevision;
	}

	override invalidate(): void {
		super.invalidate();
		this.rebuildDetail();
	}

	override render(width: number): readonly string[] {
		if (!this.expanded) return this.renderActivityRow(width, false, false);
		return super.render(width);
	}

	private rebuildDetail(): void {
		this.touch();
		this.clear();
		if (!this.expanded) return;
		this.addChild(new Spacer(1));
		const bgToken =
			this.state === "running" ? "toolPendingBg" : this.state === "failed" ? "toolErrorBg" : "toolSuccessBg";
		const box = new Box(1, 1, (text) => theme.bg(bgToken, text));
		const title = `${theme.bold(theme.fg("toolTitle", "retry"))} ${theme.fg("muted", this.summaryText())}`;
		box.addChild(new Text(title, 0, 0));
		if (this.rawError) {
			box.addChild(new Spacer(1));
			box.addChild(new Text(theme.fg("toolOutput", this.rawError), 0, 0));
		}
		this.addChild(box);
	}
}
