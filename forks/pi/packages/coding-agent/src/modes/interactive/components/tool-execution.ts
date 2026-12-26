import type { ImageContent, NestedToolCalls, TextContent } from "@earendil-works/pi-ai";
import {
	Box,
	type Component,
	Container,
	getCapabilities,
	Image,
	MouseRegion,
	Spacer,
	Text,
	type TUI,
	type TuiMouseEvent,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { validClock } from "../../../core/activity-timeline.ts";
import { getForegroundBashStartedAt } from "../../../core/tools/bash.ts";
import type {
	ToolActivityProvider,
	ToolDefinition,
	ToolRenderContext,
	ToolRenderers,
} from "../../../core/extensions/types.ts";
import type { TranscriptPresentationSnapshot } from "../../../core/settings-manager.ts";
import {
	hasOwnedCompactHints,
	ownedCompactProvider,
	pauseCompactDetail,
} from "../../../core/tools/renderers/compact-ownership.ts";
import {
	ActivityCache,
	type ActivityReason,
	CompactHintsCache,
	type CompactTranscriptStatus,
	normalizeTranscriptPresentation,
	resolveTranscriptPresentation,
} from "../../../core/transcript-presentation.ts";
import { type ActivityRowData, formatActivityElapsed, formatActivityRow, runningSpinnerFrame } from "./activity-row.ts";
import type { RecordedCodemodeOrigin } from "./codemode-origin.ts";
import { CompactTranscriptComponent, type CompactTranscriptData, getDisplayStatus } from "./compact-transcript.ts";
import { type NestedActivityCall, NestedActivityItem } from "./nested-activity.ts";

/** What this component needs from a tool: how to draw it, without executing it. */
export type { ToolRenderers };

import { formatToolCallWithArgs, getTextOutput as getRenderedTextOutput } from "../../../core/tools/render-utils.ts";
import { ensurePngTranscoder } from "../../../utils/image-convert.ts";
import { theme } from "../theme/theme.ts";
import { keyHint, keyText } from "./keybinding-hints.ts";

const FALLBACK_PREVIEW_LINES = 10;

export interface ToolExecutionOptions {
	activityProvider?: ToolActivityProvider;
	onCompactDiagnostic?: (message: string) => void;
	transcriptPresentation?: () => TranscriptPresentationSnapshot;
	showImages?: boolean;
	imageWidthCells?: number;
	outputPad?: number;
}

export class ToolExecutionComponent extends Container {
	private activityRenderRevision = 0;
	/** Mutation token for historical activity caches; reads never advance it. */
	getActivityRenderRevision(): number {
		this.readPresentation();
		return this.activityRenderRevision;
	}
	private presentation: () => TranscriptPresentationSnapshot;
	private presentationSnapshot?: TranscriptPresentationSnapshot;
	private readPresentation(): TranscriptPresentationSnapshot {
		const next = this.presentation();
		if (this.presentationSnapshot !== next) {
			this.presentationSnapshot = next;
			this.activityRenderRevision++;
		}
		return next;
	}
	private activityCache = new ActivityCache();
	private activityProvider?: ToolActivityProvider;
	private hintsCache = new CompactHintsCache();
	private compactRow = new CompactTranscriptComponent({ identity: "", status: "preparing" });
	private detailDirty = true;
	private startedAt?: number;
	private endedAt?: number;
	/** Accounted start: when this item's time begins to count (see ActivityTimeline). */
	private accountedStart?: number;
	/** Persisted (or provisional, live) end of this item's own work. */
	private recordedEnd?: number;
	/** First argument streaming observation, used only for the live phase hint. */
	private argsStreamingAt?: number;
	private recordedNestedCalls?: NestedToolCalls;
	private contentBox: Box;
	private contentText: Text;
	private contentTextRegion: MouseRegion;
	private selfRenderContainer: Container;
	private selfRenderHeight = 0;
	// Self-rendered output for the content lines it was built from, so an unchanged tool returns the same array.
	private selfLines?: { source: readonly string[]; lines: readonly string[] };
	private callRendererComponent?: Component;
	private resultRendererComponent?: Component;
	private rendererState: any = {};
	private imageComponents: Image[] = [];
	/** Inputs of imageComponents, so updateDisplay can reuse images and keep their converted PNG data. */
	private imageSources: Array<{ data: string; mimeType: string; widthCells: number }> = [];
	private imageSpacers: Spacer[] = [];
	private toolName: string;
	private toolCallId: string;
	private args: any;
	private expanded = false;
	private showImages: boolean;
	private imageWidthCells: number;
	private outputPad: number;
	private isPartial = true;
	private toolDefinition?: ToolRenderers;
	private ui: TUI;
	private cwd: string;
	private executionStarted = false;
	private argsComplete = false;
	/** `updateArgs()` ran since the last display update; the next render applies it. */
	private argsPending = false;
	private result?: {
		content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
		isError: boolean;
		details?: any;
		durationMs?: number;
	};
	private hideComponent = false;
	private nestedItems = new Map<string, NestedActivityItem>();
	private codemodeOrigin?: RecordedCodemodeOrigin;
	/** Output tokens of the request that emitted this tool call; shared by its sibling rows. */
	private ownerOutput?: { tokens: number; estimated: boolean };
	setCodemodeOrigin(origin: RecordedCodemodeOrigin | undefined): void {
		const next = this.toolName === "codemode" && origin?.toolCallId === this.toolCallId ? origin : undefined;
		if (this.codemodeOrigin === next) return;
		this.codemodeOrigin = next;
		this.activityRenderRevision++;
	}

	/**
	 * Attributes this row to the assistant response that emitted the tool call.
	 * A row with no known owning request keeps an undefined count and an empty
	 * output-token cell.
	 */
	setOwnerResponseOutput(tokens: number | undefined, estimated: boolean): void {
		const known = Number.isSafeInteger(tokens) && (tokens as number) >= 0;
		const next = known ? { tokens: tokens as number, estimated } : undefined;
		if (this.ownerOutput?.tokens === next?.tokens && this.ownerOutput?.estimated === next?.estimated) return;
		this.ownerOutput = next;
		this.activityRenderRevision++;
	}

	constructor(
		toolName: string,
		toolCallId: string,
		args: any,
		options: ToolExecutionOptions = {},
		toolDefinition: ToolRenderers | ToolDefinition<any, any, any> | undefined,
		ui: TUI,
		cwd: string,
	) {
		super();
		this.activityCache = new ActivityCache(options.onCompactDiagnostic);
		this.activityProvider = options.activityProvider;
		this.hintsCache = new CompactHintsCache(options.onCompactDiagnostic);
		const defaultPresentation = normalizeTranscriptPresentation();
		this.presentation = options.transcriptPresentation ?? (() => defaultPresentation);
		this.toolName = toolName;
		this.toolCallId = toolCallId;
		this.args = args;
		this.toolDefinition = toolDefinition;
		this.showImages = options.showImages ?? true;
		this.imageWidthCells = options.imageWidthCells ?? 60;
		this.outputPad = options.outputPad ?? 1;
		this.ui = ui;
		this.cwd = cwd;

		this.addChild(new Spacer(1));

		// Always create all shell variants. contentBox is used for default renderer-based composition.
		// selfRenderContainer is used when the tool renders its own framing.
		// contentText is reserved for generic fallback rendering when no tool definition exists.
		this.contentBox = new Box(1, 1, (text: string) => theme.bg("toolPendingBg", text));
		this.contentText = new Text("", 1, 1, (text: string) => theme.bg("toolPendingBg", text));
		this.contentTextRegion = this.createResultRegion(this.contentText);
		this.selfRenderContainer = new Container();

		if (this.hasRendererDefinition()) {
			this.addChild(this.getRenderShell() !== "default" ? this.selfRenderContainer : this.contentBox);
		} else {
			this.addChild(this.contentTextRegion);
		}

		this.refreshHints();
		this.updateDisplay();
	}

	private policy() {
		const policy = resolveTranscriptPresentation(this.readPresentation(), "tool", this.toolName);
		// Communication remains outside grouped activity; preserve its existing bounded
		// renderer/hint policy instead of forcing an expanded legacy diagnostic card.
		if (this.activityCache.activity?.disposition === "communication") {
			const hints = this.hintsCache.hints;
			return hints?.label || hints?.summary || hints?.error ? policy : { ...policy, mode: "legacy" as const };
		}
		// Ordinary calls and failures are activity; only validated producer communication
		// may opt out. Legacy renderer availability and tool names are not classification.
		if (this.readPresentation().mode === "compact") return { ...policy, mode: "compact" as const };
		return policy;
	}
	private isCompact(): boolean {
		return !this.expanded && this.policy().mode === "compact";
	}
	private isRoutineRenderer(): boolean {
		return Boolean(
			this.toolDefinition &&
				hasOwnedCompactHints(this.toolDefinition) &&
				["bash", "powershell", "read", "write", "edit"].includes(this.toolName),
		);
	}

	/** Safe classification for display-only aggregation; never exposes arguments or output. */
	routineActivity(includeExpanded = false):
		| {
				kind: "shell" | "read" | "write" | "edit" | "tool" | ActivityReason;
				status: "preparing" | CompactTranscriptStatus;
		  }
		| undefined {
		if ((this.expanded && !includeExpanded) || this.readPresentation().mode !== "compact") return undefined;
		const activity = this.activityCache.activity;
		if (activity?.disposition === "communication") return undefined;
		if (activity?.disposition === "activity") return { kind: activity.reason, status: activity.status ?? "info" };
		let kind: "shell" | "read" | "write" | "edit" | "tool" = "tool";
		if (this.isRoutineRenderer()) {
			if (this.toolName === "bash" || this.toolName === "powershell") kind = "shell";
			else if (this.toolName === "read" || this.toolName === "write" || this.toolName === "edit")
				kind = this.toolName;
		}
		return {
			kind,
			status: this.result && !this.isPartial ? "completed" : this.executionStarted ? "running" : "preparing",
		};
	}

	private refreshHints(): void {
		this.activityCache.update(this.activityProvider, {
			args: this.args,
			result: this.result
				? {
						content: this.result.content.filter(
							(block): block is TextContent | ImageContent =>
								(block.type === "text" && typeof block.text === "string") ||
								(block.type === "image" &&
									typeof block.data === "string" &&
									typeof block.mimeType === "string"),
						),
						details: this.result.details,
					}
				: undefined,
			toolCallId: this.toolCallId,
			cwd: this.cwd,
			argsComplete: this.argsComplete,
			executionStarted: this.executionStarted,
			isPartial: this.isPartial,
			isError: this.result?.isError ?? false,
		});
		this.hintsCache.update(
			this.toolDefinition
				? ownedCompactProvider(this.toolDefinition.getCompactHints, this.toolDefinition)
				: undefined,
			{
				args: this.args,
				result: this.result ? { content: this.result.content as any, details: this.result.details } : undefined,
				toolCallId: this.toolCallId,
				cwd: this.cwd,
				argsComplete: this.argsComplete,
				executionStarted: this.executionStarted,
				isPartial: this.isPartial,
				isError: this.result?.isError ?? false,
			},
		);
	}

	private getCallRenderer(): ToolDefinition<any, any>["renderCall"] | undefined {
		return this.toolDefinition?.renderCall;
	}

	private getResultRenderer(): ToolDefinition<any, any>["renderResult"] | undefined {
		return this.toolDefinition?.renderResult;
	}

	private hasRendererDefinition(): boolean {
		return this.toolDefinition !== undefined;
	}

	private getRenderShell(): "default" | "self" | "inline" {
		return this.toolDefinition?.renderShell ?? "default";
	}

	private getRenderContext(lastComponent: Component | undefined): ToolRenderContext {
		return {
			args: this.args,
			startedAt: this.startedAt,
			endedAt: this.endedAt,
			result: this.result ? { content: this.result.content as any, details: this.result.details } : undefined,
			toolCallId: this.toolCallId,
			invalidate: () => {
				this.invalidate();
				this.ui.requestRender();
			},
			lastComponent,
			state: this.rendererState,
			cwd: this.cwd,
			executionStarted: this.executionStarted,
			argsComplete: this.argsComplete,
			isPartial: this.isPartial,
			expanded: this.expanded,
			showImages: this.showImages,
			isError: this.result?.isError ?? false,
			durationMs: this.isPartial ? undefined : this.result?.durationMs,
			outputPad: this.outputPad,
			keyText,
			keyHint,
		};
	}

	private createCallFallback(): Component {
		return new Text(formatToolCallWithArgs(this.toolName, this.args, theme, this.expanded), 0, 0);
	}

	private createResultFallback(): Component | undefined {
		const output = this.getTextOutput();
		if (!output) {
			return undefined;
		}

		const lines = output.split("\n");
		const displayLines = this.expanded ? lines : lines.slice(0, FALLBACK_PREVIEW_LINES);
		const remaining = lines.length - displayLines.length;
		let text = displayLines.map((line) => theme.fg("toolOutput", line)).join("\n");
		if (remaining > 0) {
			text += `${theme.fg("muted", `\n... (${remaining} more lines,`)} ${keyHint("app.tools.expandAll", "to expand")}${theme.fg("muted", ")")}`;
		}
		return new Text(text, 0, 0);
	}

	private createResultRegion(component: Component): MouseRegion {
		return new MouseRegion(component, (event) => {
			if (!this.result || event.type !== "click" || event.button !== "left") return undefined;
			this.setExpanded(!this.expanded);
			return { handled: true };
		});
	}

	/**
	 * Show new partial arguments. Applied at the next render, so a call streaming many argument deltas between two
	 * frames runs its renderer once per frame, not once per delta (#9265).
	 */
	updateArgs(args: any): void {
		if (this.result && !this.isPartial) return;
		this.args = args;
		this.refreshHints();
		this.activityRenderRevision++;
		this.detailDirty = true;
		this.argsPending = true;
		this.ui.requestRender();
	}

	/** Sets the accounted start once; later calls for the same item do not move it. */
	setAccountedStart(ms: number | undefined): void {
		const clock = validClock(ms);
		if (this.accountedStart === undefined && clock !== undefined) {
			this.accountedStart = clock;
			this.activityRenderRevision++;
		}
	}

	/** Overwrites the end with the latest trustworthy observation (a persisted result beats a live provisional one). */
	setRecordedEnd(ms: number | undefined): void {
		const clock = validClock(ms);
		if (clock !== undefined && clock !== this.recordedEnd) {
			this.recordedEnd = clock;
			this.activityRenderRevision++;
		}
	}

	markArgsStreaming(): void {
		if (this.argsStreamingAt !== undefined) return;
		this.argsStreamingAt = Date.now();
		this.activityRenderRevision++;
	}

	getActivityTiming(): { startedAt?: number; endedAt?: number; settled: boolean } {
		const settled = this.isSettled();
		return { startedAt: this.accountedStart, endedAt: settled ? this.recordedEnd : undefined, settled };
	}

	/** A live tool reads its clock and streaming state; a settled one changes only with its revision. */
	override renderVersion(): number | undefined {
		return this.isSettled() ? this.getActivityRenderRevision() : undefined;
	}

	private isSettled(): boolean {
		return this.result !== undefined && !this.isPartial;
	}

	markExecutionStarted(): void {
		if (this.executionStarted) return;
		this.executionStarted = true;
		this.startedAt ??= Date.now();
		this.refreshHints();
		this.updateDisplay();
		this.ui.requestRender();
	}

	setArgsComplete(): void {
		if (this.argsComplete) return;
		this.argsComplete = true;
		this.refreshHints();
		this.updateDisplay();
		this.ui.requestRender();
	}

	updateResult(
		result: {
			content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
			details?: any;
			isError: boolean;
			/** Execution time of a final result. */
			durationMs?: number;
		},
		isPartial = false,
	): void {
		if (isPartial && this.result && !this.isPartial) return;
		this.result = result;
		this.isPartial = isPartial;
		if (!isPartial) this.endedAt ??= Date.now();
		this.refreshHints();
		this.updateDisplay();
	}

	setExpanded(expanded: boolean): void {
		if (this.expanded === expanded) return;
		this.expanded = expanded;
		this.updateDisplay();
	}

	setOutputPad(outputPad: number): void {
		if (this.outputPad === outputPad) return;
		this.outputPad = outputPad;
		this.updateDisplay();
	}

	setShowImages(show: boolean): void {
		if (this.showImages === show) return;
		this.showImages = show;
		this.updateDisplay();
	}

	setImageWidthCells(width: number): void {
		const normalized = Math.max(1, Math.floor(width));
		if (this.imageWidthCells === normalized) return;
		this.imageWidthCells = normalized;
		this.updateDisplay();
	}

	override invalidate(): void {
		super.invalidate();
		this.updateDisplay();
	}

	private compactData(): CompactTranscriptData {
		const settled = this.result !== undefined && !this.isPartial;
		return {
			identity: this.toolName,
			quietActivity: true,
			status: settled
				? this.result!.isError
					? "error"
					: "completed"
				: this.executionStarted
					? "running"
					: "preparing",
			// Only a call still in flight carries a clock; once it returns the state and the recorded
			// clocks take over, so no duration outlives its tool.
			elapsedMs: this.executionStarted && !settled ? this.getElapsedMs() : undefined,
			hints: this.hintsCache.hints,
		};
	}

	getToolCallId(): string {
		return this.toolCallId;
	}
	setRecordedNestedCalls(record: NestedToolCalls | undefined): void {
		// Accepted external records may reuse an identity; conservatively invalidate on publication.
		this.recordedNestedCalls = record;
		this.activityRenderRevision++;
	}
	hasIncompleteNestedRecord(): boolean {
		return this.recordedNestedCalls?.complete === false;
	}
	/** Split only recorded executions; JavaScript source is never parsed to invent calls. */
	getActivityItems(): (ToolExecutionComponent | NestedActivityItem)[] {
		if (this.activityProvider) return [this];
		let calls: unknown = this.result?.details?.calls;
		if (this.recordedNestedCalls || !Array.isArray(calls) || !calls.length) {
			const record = this.recordedNestedCalls;
			if (
				record &&
				typeof record.complete === "boolean" &&
				Array.isArray(record.calls) &&
				record.calls.length <= 4096
			) {
				try {
					calls = record.calls.map((call) => ({
						...call,
						args:
							call.arguments === undefined
								? `Arguments omitted${call.argumentsBytes === undefined ? "" : ` (${call.argumentsBytes} bytes)`}`
								: JSON.stringify(call.arguments),
					}));
				} catch {
					return [this];
				}
			}
		}
		if (
			this.toolName !== "codemode" ||
			!Array.isArray(calls) ||
			!calls.length ||
			calls.length > 4096 ||
			!calls.every(
				(call) =>
					call &&
					typeof call === "object" &&
					typeof call.id === "string" &&
					call.id &&
					typeof call.name === "string" &&
					call.name &&
					typeof call.args === "string" &&
					["running", "ok", "error", "cancelled", "unfinished"].includes(call.status) &&
					(call.error === undefined || typeof call.error === "string") &&
					(call.durationMs === undefined || (Number.isFinite(call.durationMs) && call.durationMs >= 0)) &&
					(call.cost === undefined || (Number.isFinite(call.cost) && call.cost >= 0)),
			) ||
			new Set(calls.map((call) => call.id)).size !== calls.length
		)
			return [this];
		const ids = new Set(calls.map((call) => call.id));
		for (const id of this.nestedItems.keys()) if (!ids.has(id)) this.nestedItems.delete(id);
		const recordedCalls = calls as NestedActivityCall[];
		const items = recordedCalls.map((call) => {
			let item = this.nestedItems.get(call.id);
			if (!item) {
				item = new NestedActivityItem(call);
				this.nestedItems.set(call.id, item);
			} else item.update(call);
			// A nested call belongs to the same request as its parent tool call.
			item.setOwnerResponseOutput(this.ownerOutput?.tokens, this.ownerOutput?.estimated ?? false);
			let origin: string | undefined;
			if (this.codemodeOrigin && call.id.startsWith(`${this.toolCallId}/`)) {
				origin = this.codemodeOrigin.tag;
				// Recorded codemode ancestors establish a chain; script text and bare IDs never do.
				const ancestors = recordedCalls.filter(
					(parent) =>
						parent.name === "codemode" &&
						parent.id !== call.id &&
						call.id.startsWith(`${parent.id}/`) &&
						parent.id.startsWith(`${this.toolCallId}/`),
				);
				ancestors.sort((a, b) => a.id.length - b.id.length);
				for (const parent of ancestors) origin += `>${parent.id.slice(parent.id.lastIndexOf("/") + 1)}`;
			}
			item.setOrigin(origin);
			return item;
		});
		// The real parent remains locally inspectable; rows are not additional native calls.
		return this.codemodeOrigin ? [this, ...items] : items;
	}

	getExpanded(): boolean {
		return this.expanded;
	}
	/** Primary duration: accounted start to the item's end, or to now while it runs. */
	getElapsedMs(): number | undefined {
		if (this.accountedStart !== undefined) {
			if (this.isSettled())
				return this.recordedEnd === undefined ? undefined : Math.max(0, this.recordedEnd - this.accountedStart);
			return Math.max(0, Date.now() - this.accountedStart);
		}
		if (this.startedAt !== undefined) return Math.max(0, (this.endedAt ?? Date.now()) - this.startedAt);
		return undefined; // No duration can be reconstructed from an old result without execution timestamps.
	}
	/** Live-only split of the opened item's time: first token, argument streaming, and raw execution. */
	private phaseHint(): string {
		const now = Date.now();
		const parts: string[] = [];
		const add = (label: string, ms: number | undefined) => {
			const text = ms === undefined ? "" : formatActivityElapsed(ms);
			if (text) parts.push(`${label} ${text}`);
		};
		if (this.argsStreamingAt !== undefined && this.accountedStart !== undefined)
			add("wait", this.argsStreamingAt - this.accountedStart);
		if (this.argsStreamingAt !== undefined) add("args", (this.startedAt ?? now) - this.argsStreamingAt);
		if (this.startedAt !== undefined) add("run", (this.endedAt ?? now) - this.startedAt);
		return parts.join(" ");
	}
	activityRowData(): ActivityRowData {
		const activity = this.activityCache.activity;
		const timing = this.getActivityTiming();
		if (activity?.disposition === "activity") {
			const activityStatus = activity.status ?? "info";
			return {
				type: activity.reason,
				description: [activity.label, activity.summary].filter(Boolean).join(" · "),
				metadata: activityStatus,
				spinner: this.isPartial && timing.endedAt === undefined && activityStatus === "running" ? runningSpinnerFrame() : undefined,
				// A producer-recorded duration wins; otherwise a receipt shows the tool's own accounted
				// start-to-recorded-end interval, never a guessed one (undefined without a recorded end).
				elapsedMs: activity.elapsedMs ?? this.getElapsedMs(),
				startedAt: timing.startedAt,
				endedAt: timing.endedAt,
				outputTokens: this.ownerOutput?.tokens,
				outputEstimated: this.ownerOutput?.estimated,
			};
		}
		const data = this.compactData();
		const type = this.routineActivity(true)?.kind ?? "tool";
		const description = data.hints?.inspectionLabel || data.hints?.label || data.hints?.summary || data.identity;
		const displayStatus = getDisplayStatus(data);
		const status = displayStatus === "completed" ? "done" : displayStatus;
		const progress = data.hints?.progress;
		const withProgress = progress ? `${description} · ${progress.completed}/${progress.total}` : description;
		const phase = this.expanded ? this.phaseHint() : "";
		return {
			origin: this.codemodeOrigin?.tag,
			type,
			description: phase ? `${withProgress} · ${phase}` : withProgress,
			metadata: status,
			spinner: this.isPartial && timing.endedAt === undefined && status === "running" ? runningSpinnerFrame() : undefined,
			elapsedMs: this.getElapsedMs(),
			startedAt: timing.startedAt,
			endedAt: timing.endedAt,
			outputTokens: this.ownerOutput?.tokens,
			outputEstimated: this.ownerOutput?.estimated,
		};
	}
	/** One safe, bounded row for explicit inspection without invoking detail renderers. */
	renderActivityRow(width: number, expanded = false, hovered = false): string[] {
		if (width <= 0) return [];
		const lines = [formatActivityRow(this.activityRowData(), width, expanded, hovered)];
		const bgHint = this.runningBashBackgroundHint(width);
		if (bgHint) lines.push(bgHint);
		return lines;
	}

	private runningBashBackgroundHint(width: number): string | undefined {
		if (width <= 0 || this.toolName !== "bash" || !this.executionStarted || (this.result && !this.isPartial)) {
			return undefined;
		}
		const startedAt = getForegroundBashStartedAt();
		if (startedAt === undefined) return undefined;
		const elapsedSecs = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
		if (elapsedSecs < 5) return undefined;
		return theme.fg("dim", truncateToWidth("  ↳ Ctrl+B to background", width, ""));
	}

	override render(width: number): readonly string[] {
		let lines: readonly string[];
		if (this.isCompact()) {
			this.compactRow.setData(this.compactData(), this.policy().maxLines);
			const pad = Math.max(0, Math.min(width - 1, this.outputPad));
			lines = this.compactRow.render(Math.max(0, width - pad)).map((line) => " ".repeat(pad) + line);
		} else {
			try {
				lines = this.renderDetail(width);
			} catch {
				return width > 0 ? [truncateToWidth("renderer unavailable", width, "")] : [];
			}
		}
		const bgHint = this.runningBashBackgroundHint(width);
		return bgHint ? [...lines, bgHint] : lines;
	}
	private renderDetail(width: number): readonly string[] {
		if (this.detailDirty || this.argsPending) this.updateDisplay();
		if (this.hideComponent) {
			this.selfLines = undefined;
			return [];
		}

		if (this.hasRendererDefinition() && this.getRenderShell() !== "default") {
			let contentLines = this.selfRenderContainer.render(width);
			// Only merge one-line call/result pairs that fit. Expanded, wrapped and
			// image-bearing results keep their original layout and click regions.
			if (
				this.getRenderShell() === "inline" &&
				this.result &&
				!this.expanded &&
				contentLines.length === 2 &&
				this.imageComponents.length === 0
			) {
				const joined = `${contentLines[0]?.trimEnd()} · ${contentLines[1]?.trimEnd()}`;
				if (visibleWidth(joined) <= width) contentLines = [joined];
			}
			this.selfRenderHeight = contentLines.length;
			if (contentLines.length === 0 && this.imageComponents.length === 0) {
				this.selfLines = undefined;
				return [];
			}
			if (this.imageComponents.length === 0 && this.selfLines?.source === contentLines) return this.selfLines.lines;

			const lines: string[] = [];
			if (contentLines.length > 0) {
				lines.push("");
				// Append in a loop: spreading hundreds of thousands of wrapped lines exceeds V8's argument limit.
				for (const line of contentLines) lines.push(line);
			}
			for (let i = 0; i < this.imageComponents.length; i++) {
				const spacer = this.imageSpacers[i];
				if (spacer) {
					lines.push(...spacer.render(width));
				}
				const imageComponent = this.imageComponents[i];
				if (imageComponent) {
					lines.push(...imageComponent.render(width));
				}
			}
			// Image lines depend on the image components, not on contentLines, so they are not kept.
			this.selfLines = this.imageComponents.length === 0 ? { source: contentLines, lines } : undefined;
			return lines;
		}

		return super.render(width);
	}

	override handleMouse(event: TuiMouseEvent): ReturnType<Container["handleMouse"]> {
		if (this.isCompact()) {
			if (event.type === "click" && event.button === "left") {
				this.setExpanded(true);
				this.ui.requestRender();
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
			return undefined;
		}
		if (!this.hasRendererDefinition() || this.getRenderShell() === "default") return super.handleMouse(event);
		if (event.y <= 0 || event.y > this.selfRenderHeight) return undefined;
		return this.selfRenderContainer.handleMouse({
			...event,
			y: event.y - 1,
			height: this.selfRenderHeight,
		});
	}

	private updateDisplay(): void {
		this.argsPending = false;
		this.activityRenderRevision++;
		this.detailDirty = true;
		if (this.isCompact()) {
			pauseCompactDetail(this.resultRendererComponent);
			return;
		}
		this.detailDirty = false;
		// Hydrate lifecycle clocks before first expanded shell rendering.
		const bgFn = this.isPartial
			? (text: string) => theme.bg("toolPendingBg", text)
			: this.result?.isError
				? (text: string) => theme.bg("toolErrorBg", text)
				: (text: string) => theme.bg("toolSuccessBg", text);

		let hasContent = false;
		this.hideComponent = false;
		if (this.hasRendererDefinition()) {
			const renderContainer = this.getRenderShell() !== "default" ? this.selfRenderContainer : this.contentBox;
			if (renderContainer instanceof Box) {
				renderContainer.setBgFn(bgFn);
				renderContainer.setPaddingX(this.outputPad);
			}
			renderContainer.clear();

			const callRenderer = this.getCallRenderer();
			if (!callRenderer) {
				renderContainer.addChild(this.createResultRegion(this.createCallFallback()));
				hasContent = true;
			} else {
				try {
					const component = callRenderer(this.args, theme, this.getRenderContext(this.callRendererComponent));
					this.callRendererComponent = component;
					renderContainer.addChild(this.createResultRegion(component));
					hasContent = true;
				} catch {
					this.callRendererComponent = undefined;
					renderContainer.addChild(this.createResultRegion(new Text("renderer unavailable", 0, 0)));
					hasContent = true;
				}
			}

			if (this.result) {
				const resultRenderer = this.getResultRenderer();
				if (!resultRenderer) {
					const component = this.createResultFallback();
					if (component) {
						renderContainer.addChild(this.createResultRegion(component));
						hasContent = true;
					}
				} else {
					try {
						const component = resultRenderer(
							{ content: this.result.content as any, details: this.result.details },
							{ expanded: this.expanded, isPartial: this.isPartial },
							theme,
							this.getRenderContext(this.resultRendererComponent),
						);
						this.resultRendererComponent = component;
						renderContainer.addChild(this.createResultRegion(component));
						hasContent = true;
					} catch {
						this.resultRendererComponent = undefined;
						const component = new Text("renderer unavailable", 0, 0);
						if (component) {
							renderContainer.addChild(this.createResultRegion(component));
							hasContent = true;
						}
					}
				}
			}
		} else {
			this.contentText.setCustomBgFn(bgFn);
			this.contentText.setPaddingX(this.outputPad);
			this.contentText.setText(this.formatToolExecution());
			hasContent = true;
		}

		const previousImages = this.imageComponents;
		const previousSources = this.imageSources;
		for (const img of this.imageComponents) {
			this.removeChild(img);
		}
		this.imageComponents = [];
		this.imageSources = [];
		for (const spacer of this.imageSpacers) {
			this.removeChild(spacer);
		}
		this.imageSpacers = [];

		if (this.result) {
			const imageBlocks = this.result.content.filter((c) => c.type === "image");
			const caps = getCapabilities();
			for (const img of imageBlocks) {
				if (caps.images && this.showImages && img.data && img.mimeType) {
					const spacer = new Spacer(1);
					this.addChild(spacer);
					this.imageSpacers.push(spacer);
					const source = { data: img.data, mimeType: img.mimeType, widthCells: this.imageWidthCells };
					const index = this.imageComponents.length;
					const previous = previousSources[index];
					const imageComponent =
						previous?.data === source.data &&
						previous.mimeType === source.mimeType &&
						previous.widthCells === source.widthCells
							? previousImages[index]
							: new Image(
									source.data,
									source.mimeType,
									{ fallbackColor: (s: string) => theme.fg("toolOutput", s) },
									{ maxWidthCells: source.widthCells },
								);
					if (source.mimeType !== "image/png") {
						ensurePngTranscoder(() => {
							this.invalidate();
							this.ui.requestRender();
						});
					}
					this.imageComponents.push(imageComponent);
					this.imageSources.push(source);
					this.addChild(imageComponent);
				}
			}
		}

		if (this.hasRendererDefinition() && !hasContent && this.imageComponents.length === 0) {
			this.hideComponent = true;
		}
	}

	private getTextOutput(): string {
		return getRenderedTextOutput(this.result, this.showImages);
	}

	private formatToolExecution(): string {
		let text = theme.fg("toolTitle", theme.bold(this.toolName));
		const content = JSON.stringify(this.args, null, 2);
		if (content) {
			text += `\n\n${content}`;
		}
		const output = this.getTextOutput();
		if (output) {
			text += `\n${output}`;
		}
		return text;
	}
}
