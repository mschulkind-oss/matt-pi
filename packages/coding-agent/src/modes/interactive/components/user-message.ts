import { Container, Markdown, type MarkdownTheme, stampRenderRevision, Text } from "@earendil-works/pi-tui";
import type { MarkdownTransformer } from "../../../core/extensions/types.ts";
import { getMarkdownTheme, theme } from "../theme/theme.ts";
import { createMarkdownTransform } from "./markdown-transform.ts";

const OSC133_ZONE_START = "\x1b]133;A\x07";
const OSC133_ZONE_END = "\x1b]133;B\x07";
const OSC133_ZONE_FINAL = "\x1b]133;C\x07";

/** Long-input fold thresholds. A message folds when it exceeds either limit. */
export interface LongInputFoldOptions {
	enabled: boolean;
	maxLines: number;
	maxCodePoints: number;
}

const DEFAULT_LONG_INPUT_FOLD: LongInputFoldOptions = { enabled: true, maxLines: 20, maxCodePoints: 2000 };
const LONG_INPUT_PREVIEW_LINES = 5;
const LONG_INPUT_PREVIEW_CODE_POINTS = 500;
const PASTE_MARKER_MIN_LINES = 10;

/** Display-only folding options for a user message. The canonical text is never changed. */
export interface UserMessageFoldOptions {
	/** UTF-16 [start, end) regions of the text that came from large pastes. */
	pasteRanges?: readonly { start: number; end: number }[];
	/** Long-input fold thresholds; omitted means the built-in defaults. */
	longInputFold?: LongInputFoldOptions;
	/** Key label shown in fold hints. Default "ctrl+o". */
	expandHint?: string;
}

/**
 * Component that renders a user message
 */
export class UserMessageComponent extends Container {
	private text: string;
	private markdownTheme: MarkdownTheme;
	private outputPad: number;
	private markdownTransformers: readonly MarkdownTransformer[];
	private messageId?: string;
	private timestamp?: string;
	private zoneLines?: { source: readonly string[]; lines: string[] };
	private fold: UserMessageFoldOptions;
	private expanded = false;
	private renderRevision = stampRenderRevision();
	private touch(): void {
		this.renderRevision = stampRenderRevision();
	}

	constructor(
		text: string,
		markdownTheme: MarkdownTheme = getMarkdownTheme(),
		outputPad = 1,
		markdownTransformers: readonly MarkdownTransformer[] = [],
		messageId?: string,
		timestamp?: string,
		fold: UserMessageFoldOptions = {},
	) {
		super();
		this.text = text;
		this.markdownTheme = markdownTheme;
		this.outputPad = outputPad;
		this.markdownTransformers = markdownTransformers;
		this.messageId = messageId;
		this.timestamp = timestamp;
		this.fold = fold;
		this.rebuild();
	}

	setOutputPad(padding: number): void {
		this.outputPad = padding;
		this.rebuild();
	}

	/** Show the full message (true) or the folded view (false, the default). */
	setExpanded(expanded: boolean): void {
		this.expanded = expanded;
		this.rebuild();
	}

	/** The canonical message text, never folded. */
	getText(): string {
		return this.text;
	}

	private rebuild(): void {
		this.touch();
		this.clear();
		// The transcript owns blank separation; only message content is colored.
		// Markdown colors its own background without a second full-width Box copy.
		const folded = this.expanded ? undefined : (this.pasteFold() ?? this.longInputFold());
		this.addChild(this.markdown(folded?.markdown ?? this.text));
		if (folded) {
			this.addChild(new Text(theme.fg("dim", folded.hint), this.outputPad, 0));
		}
	}

	private markdown(content: string): Markdown {
		return new Markdown(
			content,
			this.outputPad,
			0,
			this.markdownTheme,
			{
				color: (text: string) => theme.fg("userMessageText", text),
				bgColor: (text: string) => theme.bg("userMessageBg", text),
			},
			{
				preserveOrderedListMarkers: true,
				preserveBackslashEscapes: true,
				transform: createMarkdownTransform(
					"user",
					() => false,
					this.markdownTransformers,
					this.messageId,
					this.timestamp,
				),
			},
		);
	}

	private expandHint(): string {
		return this.fold.expandHint ?? "ctrl+o";
	}

	/**
	 * Replace each paste region with a marker. Ranges are used only if every one is valid;
	 * otherwise they are treated as missing provenance.
	 */
	private pasteFold(): { markdown: string; hint: string } | undefined {
		const ranges = this.fold.pasteRanges;
		if (!ranges || ranges.length === 0 || !this.validPasteRanges(ranges)) return undefined;
		let markdown = "";
		let cursor = 0;
		for (const range of ranges) {
			markdown += this.text.slice(cursor, range.start);
			const region = this.text.slice(range.start, range.end);
			const lines = region.split("\n").length;
			markdown +=
				lines > PASTE_MARKER_MIN_LINES ? `[pasted +${lines} lines]` : `[pasted ${Array.from(region).length} chars]`;
			cursor = range.end;
		}
		markdown += this.text.slice(cursor);
		return { markdown, hint: `${this.expandHint()} to expand pasted text` };
	}

	private validPasteRanges(ranges: readonly { start: number; end: number }[]): boolean {
		let previousEnd = 0;
		for (const { start, end } of ranges) {
			if (!Number.isInteger(start) || !Number.isInteger(end)) return false;
			if (start < previousEnd || start >= end || end > this.text.length) return false;
			previousEnd = end;
		}
		return true;
	}

	/** Fallback fold for long messages without paste provenance. Never labelled as pasted. */
	private longInputFold(): { markdown: string; hint: string } | undefined {
		const config = this.fold.longInputFold ?? DEFAULT_LONG_INPUT_FOLD;
		if (!config.enabled) return undefined;
		const lines = this.text.split("\n").length;
		const codePoints = Array.from(this.text).length;
		if (lines <= config.maxLines && codePoints <= config.maxCodePoints) return undefined;

		let preview = this.text.split("\n").slice(0, LONG_INPUT_PREVIEW_LINES).join("\n");
		const previewPoints = Array.from(preview);
		if (previewPoints.length > LONG_INPUT_PREVIEW_CODE_POINTS) {
			preview = `${previewPoints.slice(0, LONG_INPUT_PREVIEW_CODE_POINTS).join("")}…`;
		}
		return {
			markdown: preview,
			hint: `long input folded · ${lines} lines, ${codePoints} chars · ${this.expandHint()} to expand`,
		};
	}

	renderVersion(): number | undefined {
		return this.renderRevision;
	}

	transcriptLayoutHints(): { firstBlank: boolean; lastBlank: boolean; allBlank: boolean } {
		return { firstBlank: false, lastBlank: false, allBlank: false };
	}

	override render(width: number): readonly string[] {
		const lines = super.render(width);
		if (lines.length === 0) {
			return lines;
		}

		// Container output is shared across frames; copy it once per change instead of mutating it.
		if (this.zoneLines?.source !== lines) {
			const zoned = [...lines];
			zoned[0] = OSC133_ZONE_START + zoned[0];
			zoned[zoned.length - 1] += OSC133_ZONE_END + OSC133_ZONE_FINAL;
			this.zoneLines = { source: lines, lines: zoned };
		}
		return this.zoneLines.lines;
	}
}
