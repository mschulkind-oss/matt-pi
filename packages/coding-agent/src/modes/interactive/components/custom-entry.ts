import type { Component, TuiMouseEvent } from "@earendil-works/pi-tui";
import { Box, Container, Spacer, stampRenderRevision, Text, truncateToWidth } from "@earendil-works/pi-tui";
import { validClock } from "../../../core/activity-timeline.ts";
import type { EntryActivityProvider, EntryHintsProvider, EntryRenderer } from "../../../core/extensions/types.ts";
import type { CustomEntry } from "../../../core/session-manager.ts";
import { ActivityCache, CompactHintsCache } from "../../../core/transcript-presentation.ts";
import { theme } from "../theme/theme.ts";
import { type ActivityRowData, formatActivityRow } from "./activity-row.ts";
import { CompactTranscriptComponent } from "./compact-transcript.ts";
import { clampCollapsedExtensionLines } from "./custom-message.ts";
import { keyHint, keyText } from "./keybinding-hints.ts";
import { SemanticTranscriptView, semanticTranscriptFrom } from "./semantic-surface.ts";
import { adapterPolicy, isExpansionClick, type TranscriptAdapterOptions } from "./transcript-adapter.ts";

function isExplicitCommunicationEntryData(data: unknown): boolean {
	return (
		Boolean(data) &&
		typeof data === "object" &&
		(data as { transcriptPresentation?: unknown }).transcriptPresentation === "communication"
	);
}

/**
 * Component that renders a custom session entry from extensions.
 * The host owns transcript spacing; renderer output should provide only its content.
 */
export class CustomEntryComponent extends Container {
	private activity = new ActivityCache();
	private presentation: TranscriptAdapterOptions;
	private hints = new CompactHintsCache();
	private compact = new CompactTranscriptComponent({ identity: "", status: "info" });
	private entry: CustomEntry<unknown>;
	private renderer: EntryRenderer;
	private eligible = false;
	private rendererFailed = false;
	private detailReady = false;
	private _expanded = false;
	private outputPad: number;
	private renderRevision = stampRenderRevision();
	private touch(): void {
		this.renderRevision = stampRenderRevision();
	}

	constructor(
		entry: CustomEntry<unknown>,
		renderer: EntryRenderer,
		presentation: TranscriptAdapterOptions = {},
		hints?: EntryHintsProvider,
		activity?: EntryActivityProvider,
		outputPad = 1,
	) {
		super();
		this.hints = new CompactHintsCache(presentation.onCompactDiagnostic);
		this.presentation = presentation;
		this.activity = new ActivityCache(presentation.onCompactDiagnostic);
		this.activity.update(activity, entry);
		this.hints.update(hints, entry);
		this.entry = entry;
		this.renderer = renderer;
		this.outputPad = outputPad;
		this.rebuild();
	}

	private isCommunication(): boolean {
		const activity = this.activity.activity;
		if (activity?.disposition === "communication") return true;
		if (semanticTranscriptFrom(this.entry.data)?.disposition === "communication") return true;
		return isExplicitCommunicationEntryData(this.entry.data);
	}

	routineActivity(includeExpanded = false) {
		if (
			!this.eligible ||
			(this._expanded && !includeExpanded) ||
			(this.presentation.transcriptPresentation?.().mode ?? "compact") !== "compact" ||
			this.isCommunication()
		) {
			return undefined;
		}
		const activity = this.activity.activity;
		if (activity?.disposition === "activity") {
			return { kind: activity.reason, count: 1, status: activity.status ?? ("info" as const) };
		}
		return { kind: "observation" as const, count: 1, status: this.hints.hints?.status ?? ("info" as const) };
	}

	activityRowData(): ActivityRowData {
		const activity = this.activity.activity;
		if (activity?.disposition === "activity") {
			return {
				type: activity.reason,
				description: [activity.label, activity.summary].filter(Boolean).join(" · "),
				metadata: activity.status ?? "info",
				elapsedMs: activity.elapsedMs,
				startedAt:
					activity.reason === "receipt" ? validClock(new Date(this.entry.timestamp).getTime()) : undefined,
			};
		}
		const fallbackSummary =
			[this.hints.hints?.label, this.hints.hints?.summary].filter(Boolean).join(" · ") || this.entry.customType;
		return {
			type: "observation",
			description: fallbackSummary,
			metadata: this.hints.hints?.status ?? "info",
			startedAt: validClock(new Date(this.entry.timestamp).getTime()),
		};
	}

	renderActivityRow(width: number, expanded = false, hovered = false): string[] {
		return this.routineActivity(true) && width > 0
			? [formatActivityRow(this.activityRowData(), width, expanded, hovered)]
			: [];
	}

	getActivityItems(): CustomEntryComponent[] {
		return this.routineActivity(true) ? [this] : [];
	}

	getExpanded(): boolean {
		return this._expanded;
	}

	hasContent(): boolean {
		return this.eligible;
	}

	setExpanded(expanded: boolean): void {
		if (this._expanded !== expanded) {
			this._expanded = expanded;
			this.rebuild();
		}
	}

	setOutputPad(outputPad: number): void {
		this.outputPad = outputPad;
		this.rebuild();
	}

	override invalidate(): void {
		super.invalidate();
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
		if (!this.hasContent()) return [];
		const policy = adapterPolicy(this.presentation, "entry", this.entry.customType);
		const communication = this.isCommunication();
		if (!this._expanded && !communication && policy.mode === "compact") {
			this.compact.setData(
				{
					identity: this.entry.customType,
					status: this.rendererFailed ? "error" : (this.hints.hints?.status ?? "info"),
					hints: this.hints.hints,
				},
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
		if (!this._expanded && isExpansionClick(event)) {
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
		this.clear();
		this.detailReady = false;
		this.eligible = false;
		this.rendererFailed = false;

		let component: Component | undefined;
		try {
			// Eligibility always follows the historical collapsed registration contract.
			const eligible = this.renderer(this.entry, { expanded: false, keyText, keyHint }, theme);
			if (!eligible) return;
			this.eligible = true;
			// The collapsed probe authorizes visibility only; discard its component entirely.
			if (!this._expanded && !this.isCommunication() && adapterPolicy(this.presentation, "entry", this.entry.customType).mode === "compact")
				return;
			this.detailReady = true;
			component = this._expanded ? this.renderer(this.entry, { expanded: true, keyText, keyHint }, theme) : eligible;
			// Semantic transcript items (`data.semantic`) render through the pure semantic renderer.
			const semantic = semanticTranscriptFrom(this.entry.data);
			if (semantic) component = new SemanticTranscriptView(semantic, this._expanded, theme);
		} catch {
			this.rendererFailed = true;
			this.detailReady = true;
			const box = new Box(this.outputPad, 1, (text) => theme.bg("customMessageBg", text));
			box.addChild(new Text(theme.fg("error", "renderer unavailable"), 0, 0));
			component = box;
			this.eligible = true;
		}

		if (!component) {
			return;
		}

		this.addChild(new Spacer(1));
		this.addChild(component);
	}
}
