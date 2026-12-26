import type { TextContent } from "@earendil-works/pi-ai";
import type { Component, TuiMouseEvent } from "@earendil-works/pi-tui";
import {
	Box,
	Container,
	Markdown,
	type MarkdownTheme,
	Spacer,
	stampRenderRevision,
	Text,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import { validClock } from "../../../core/activity-timeline.ts";
import type {
	MarkdownTransformer,
	MessageActivityProvider,
	MessageHintsProvider,
	MessageRenderer,
} from "../../../core/extensions/types.ts";
import type { CustomMessage } from "../../../core/messages.ts";
import {
	ActivityCache,
	type ActivityReason,
	CompactHintsCache,
	type CompactTranscriptStatus,
	normalizeTranscriptPresentation,
} from "../../../core/transcript-presentation.ts";
import { getMarkdownTheme, theme } from "../theme/theme.ts";
import { type ActivityRowData, formatActivityRow } from "./activity-row.ts";
import { CompactTranscriptComponent } from "./compact-transcript.ts";
import { keyHint, keyText } from "./keybinding-hints.ts";
import { createMarkdownTransform } from "./markdown-transform.ts";
import { SemanticTranscriptView, semanticTranscriptFrom } from "./semantic-surface.ts";
import { adapterPolicy, isExpansionClick, type TranscriptAdapterOptions } from "./transcript-adapter.ts";

const ANSI_BG_ESCAPE_RE = /\x1b\[(?:4[0-7]|10[0-7]|48;(?:5;\d+|2;\d+;\d+;\d+))m/g;

/** Structural 1-line clamp for collapsed non-communication extension output: strips background fills and caps to 1 line. */
export function clampCollapsedExtensionLines(lines: readonly string[], width: number): string[] {
	if (width <= 0 || lines.length === 0) return [];
	for (const raw of lines) {
		const cleaned = raw.replace(ANSI_BG_ESCAPE_RE, "");
		if (cleaned.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").trim().length === 0) continue;
		return [truncateToWidth(cleaned, width, "…")];
	}
	return [];
}

function isExplicitCommunicationDetails(details: unknown): boolean {
	return (
		Boolean(details) &&
		typeof details === "object" &&
		(details as { transcriptPresentation?: unknown }).transcriptPresentation === "communication"
	);
}

function firstPlainTextLine(content: CustomMessage<unknown>["content"]): string | undefined {
	const raw =
		typeof content === "string"
			? content
			: content
					.filter((c): c is TextContent => c.type === "text")
					.map((c) => c.text)
					.join("\n");
	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (trimmed.length > 0) return trimmed.slice(0, 160);
	}
	return undefined;
}

/**
 * Component that renders a custom message entry from extensions.
 * Uses distinct styling to differentiate from user messages.
 */
export class CustomMessageComponent extends Container {
	private presentation: TranscriptAdapterOptions;
	private activity = new ActivityCache();
	private activityProvider?: MessageActivityProvider;
	private hintsProvider?: MessageHintsProvider;
	private hints = new CompactHintsCache();
	private compact = new CompactTranscriptComponent({ identity: "", status: "info" });
	private message: CustomMessage<unknown>;
	private customRenderer?: MessageRenderer;
	private box: Box;
	private customComponent?: Component;
	private markdownTheme: MarkdownTheme;
	private _expanded = false;
	private outputPad: number;
	private markdownTransformers: readonly MarkdownTransformer[];
	private messageId?: string;
	private timestamp?: string;
	private detailReady = false;
	private activityItems?: { items: readonly unknown[]; rows: CustomMessageComponent[] };
	private renderRevision = stampRenderRevision();
	private touch(): void {
		this.renderRevision = stampRenderRevision();
	}

	constructor(
		message: CustomMessage<unknown>,
		customRenderer?: MessageRenderer,
		markdownTheme: MarkdownTheme = getMarkdownTheme(),
		outputPad = 1,
		presentation: TranscriptAdapterOptions = {},
		hints?: MessageHintsProvider,
		markdownTransformers: readonly MarkdownTransformer[] = [],
		messageId?: string,
		timestamp?: string,
		activity?: MessageActivityProvider,
	) {
		super();
		this.hints = new CompactHintsCache(presentation.onCompactDiagnostic);
		this.hintsProvider = hints;
		this.activity = new ActivityCache(presentation.onCompactDiagnostic);
		this.activityProvider = activity;
		this.activity.update(activity, message);
		this.presentation = presentation;
		this.hints.update(hints, message);
		this.message = message;
		this.customRenderer = customRenderer;
		this.markdownTheme = markdownTheme;
		this.outputPad = outputPad;
		this.markdownTransformers = markdownTransformers;
		this.messageId = messageId;
		this.timestamp = timestamp;

		this.addChild(new Spacer(1));

		// Create box with purple background (used for default rendering)
		this.box = new Box(1, 1, (t) => theme.bg("customMessageBg", t));

		this.rebuild();
	}

	updateMessage(message: CustomMessage<unknown>): void {
		this.touch();
		this.message = message;
		this.activity.update(this.activityProvider, message);
		this.hints.update(this.hintsProvider, message);
		this.activityItems = undefined;
		this.rebuild();
	}

	private isCommunication(): boolean {
		const disposition = this.activity.activity;
		if (disposition?.disposition === "communication") return true;
		if (semanticTranscriptFrom(this.message.details)?.disposition === "communication") return true;
		return isExplicitCommunicationDetails(this.message.details);
	}

	/** Opt-out activity folding: every extension custom message defaults to foldable activity unless explicitly communication. */
	routineActivity(
		includeExpanded = false,
	): { kind: ActivityReason; count: number; status: CompactTranscriptStatus } | undefined {
		if (
			(this._expanded && !includeExpanded) ||
			!this.message.display ||
			(this.presentation.transcriptPresentation?.().mode ?? "compact") !== "compact"
		)
			return undefined;
		if (this.isCommunication()) return undefined;
		const disposition = this.activity.activity;
		if (disposition?.disposition === "activity") {
			return {
				kind: disposition.reason,
				count: disposition.items?.length || 1,
				status: disposition.status ?? "info",
			};
		}
		return {
			kind: "observation",
			count: 1,
			status: this.hints.hints?.status ?? "info",
		};
	}

	/** Stable per-task UI copies; original model messages and batch details are never changed. */
	getActivityItems(): CustomMessageComponent[] {
		const activity = this.routineActivity(true);
		const disposition = this.activity.activity;
		if (!activity || disposition?.disposition !== "activity") return [];
		const items = disposition.items;
		if (!items || items.length <= 1) return [this];
		if (this.activityItems?.items !== items || this.activityItems.rows.length !== items.length) {
			this.activityItems = {
				items,
				rows: items.map(
					(item) =>
						new CustomMessageComponent(
							item.details === undefined ? this.message : { ...this.message, details: item.details },
							this.customRenderer,
							this.markdownTheme,
							this.outputPad,
							{ ...this.presentation, transcriptPresentation: () => normalizeTranscriptPresentation() },
							this.hintsProvider,
							this.markdownTransformers,
							this.messageId,
							this.timestamp,
							() => ({
								disposition: "activity",
								origin: disposition.origin,
								reason: disposition.reason,
								label: item.label,
								...(item.summary === undefined ? {} : { summary: item.summary }),
								...(item.status === undefined && disposition.status === undefined
									? {}
									: { status: item.status ?? disposition.status }),
								...(item.elapsedMs === undefined && disposition.elapsedMs === undefined
									? {}
									: { elapsedMs: item.elapsedMs ?? disposition.elapsedMs }),
							}),
						),
				),
			};
		}
		return this.activityItems.rows;
	}

	activityRowData(): ActivityRowData {
		const disposition = this.activity.activity;
		if (disposition?.disposition === "activity") {
			const item = disposition.items?.length === 1 ? disposition.items[0] : disposition;
			return {
				type: disposition.reason,
				description: [item.label, item.summary].filter(Boolean).join(" · "),
				metadata: item.status ?? disposition.status ?? "info",
				elapsedMs: item.elapsedMs ?? disposition.elapsedMs,
				// Receipts and observations use their persisted publication time. No end clock
				// is inferred from elapsedMs (which may describe a worker's idle age).
				startedAt:
					disposition.reason === "receipt" || disposition.reason === "observation"
						? validClock(this.message.timestamp)
						: undefined,
			};
		}
		const hintLabel = this.hints.hints?.label;
		const hintSummary = this.hints.hints?.summary;
		const fallbackSummary =
			[hintLabel, hintSummary].filter(Boolean).join(" · ") ||
			firstPlainTextLine(this.message.content) ||
			this.message.customType;
		return {
			type: "observation",
			description: fallbackSummary,
			metadata: this.hints.hints?.status ?? "info",
			startedAt: validClock(this.message.timestamp),
		};
	}
	renderActivityRow(width: number, expanded = false, hovered = false): string[] {
		return this.routineActivity(true) && width > 0
			? [formatActivityRow(this.activityRowData(), width, expanded, hovered)]
			: [];
	}

	getExpanded(): boolean {
		return this._expanded;
	}
	setExpanded(expanded: boolean): void {
		if (this._expanded !== expanded) {
			this._expanded = expanded;
			this.rebuild();
		}
	}

	setOutputPad(outputPad: number): void {
		if (this.outputPad !== outputPad) {
			this.outputPad = outputPad;
			for (const row of this.activityItems?.rows ?? []) row.setOutputPad(outputPad);
			this.rebuild();
		}
	}

	override invalidate(): void {
		super.invalidate();
		for (const row of this.activityItems?.rows ?? []) row.invalidate();
		this.rebuild();
	}

	renderVersion(): number | undefined {
		let version = this.renderRevision;
		for (const child of this.children) {
			const childVersion = child.renderVersion?.();
			if (childVersion === undefined) return undefined;
			if (childVersion > version) version = childVersion;
		}
		return version;
	}

	override render(width: number): readonly string[] {
		if (!this.message.display) return [];
		const policy = adapterPolicy(this.presentation, "message", this.message.customType);
		const communication = this.isCommunication();
		if (!this._expanded && !communication && policy.mode === "compact") {
			this.compact.setData(
				{ identity: this.message.customType, status: this.hints.hints?.status ?? "info", hints: this.hints.hints },
				1,
			);
			return this.compact.render(width);
		}
		if (!this.detailReady) this.rebuild();
		try {
			const rendered = super.render(width);
			return !this._expanded && !communication ? clampCollapsedExtensionLines(rendered, width) : rendered;
		} catch {
			return width > 0 ? [truncateToWidth("renderer unavailable", width, "")] : [];
		}
	}
	override handleMouse(event: TuiMouseEvent): ReturnType<Container["handleMouse"]> {
		if (
			!this._expanded &&
			adapterPolicy(this.presentation, "message", this.message.customType).mode === "compact" &&
			isExpansionClick(event)
		) {
			this.setExpanded(true);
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
		return super.handleMouse(event);
	}
	private rebuild(): void {
		this.touch();
		this.detailReady = false;
		if (!this._expanded && !this.isCommunication() && adapterPolicy(this.presentation, "message", this.message.customType).mode === "compact")
			return;
		this.detailReady = true;
		// Remove previous content component
		if (this.customComponent) {
			this.removeChild(this.customComponent);
			this.customComponent = undefined;
		}
		this.removeChild(this.box);

		// Try custom renderer first - it handles its own styling
		if (this.customRenderer) {
			try {
				const component = this.customRenderer(
					this.message,
					{ expanded: this._expanded, outputPad: this.outputPad, keyText, keyHint },
					theme,
				);
				if (component) {
					// Custom renderer provides its own styled component
					this.customComponent = component;
					this.addChild(component);
					return;
				}
				return;
			} catch {
				this.customComponent = new Text("renderer unavailable", 0, 0);
				this.addChild(this.customComponent);
				return;
			}
		}

		// Semantic transcript items (`details.semantic`) render through the pure semantic renderer.
		// Tracked as customComponent so the next rebuild replaces it instead of stacking a second view.
		const semantic = semanticTranscriptFrom(this.message.details);
		if (semantic) {
			this.customComponent = new SemanticTranscriptView(semantic, this._expanded, theme);
			this.addChild(this.customComponent);
			return;
		}

		// Default rendering uses our box
		this.addChild(this.box);
		this.box.clear();
		this.box.setPaddingX(this.outputPad);

		// Default rendering: label + content
		const label = theme.fg("customMessageLabel", `\x1b[1m[${this.message.customType}]\x1b[22m`);
		this.box.addChild(new Text(label, 0, 0));
		this.box.addChild(new Spacer(1));

		// Extract text content
		let text: string;
		if (typeof this.message.content === "string") {
			text = this.message.content;
		} else {
			text = this.message.content
				.filter((c): c is TextContent => c.type === "text")
				.map((c) => c.text)
				.join("\n");
		}

		this.box.addChild(
			new Markdown(
				text,
				0,
				0,
				this.markdownTheme,
				{ color: (text: string) => theme.fg("customMessageText", text) },
				{
					transform: createMarkdownTransform(
						"custom",
						() => false,
						this.markdownTransformers,
						this.messageId,
						this.timestamp,
					),
				},
			),
		);
	}
}
