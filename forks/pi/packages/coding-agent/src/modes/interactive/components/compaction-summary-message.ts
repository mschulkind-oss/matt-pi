import {
	Box,
	Container,
	Markdown,
	type MarkdownTheme,
	MouseRegion,
	Spacer,
	stampRenderRevision,
	Text,
	TruncatedText,
} from "@earendil-works/pi-tui";
import type { MarkdownTransformer } from "../../../core/extensions/types.ts";
import { type CompactionSummaryMessage, validCompactionTokenFacts } from "../../../core/messages.ts";
import { getMarkdownTheme, theme } from "../theme/theme.ts";
import { type ActivityRowData, formatActivityRow, runningSpinnerFrame } from "./activity-row.ts";
import { keyText } from "./keybinding-hints.ts";
import { createMarkdownTransform } from "./markdown-transform.ts";

export type LiveCompactionState = "running" | "cancelled" | "error";

/**
 * Component that renders a compaction message with collapsed/expanded state.
 * Recorded compaction metadata stays quiet until its original summary is opened.
 */
export class CompactionSummaryMessageComponent extends Box {
	private expanded = false;
	private renderRevision = stampRenderRevision();
	private message: CompactionSummaryMessage;
	private markdownTheme: MarkdownTheme;
	private markdownTransformers: readonly MarkdownTransformer[];
	private messageId?: string;
	private timestamp?: string;
	private liveState?: LiveCompactionState;
	private liveDescription?: string;
	private liveStartedAt?: number;
	private liveEndedAt?: number;

	static createLive(
		reason: "manual" | "threshold" | "overflow",
		startedAt = Date.now(),
		markdownTheme: MarkdownTheme = getMarkdownTheme(),
		outputPad = 1,
		markdownTransformers: readonly MarkdownTransformer[] = [],
	): CompactionSummaryMessageComponent {
		const placeholder: CompactionSummaryMessage = {
			role: "compactionSummary",
			summary: "",
			tokensBefore: 0,
			timestamp: startedAt,
			startedAt,
		};
		const component = new CompactionSummaryMessageComponent(
			placeholder,
			markdownTheme,
			outputPad,
			markdownTransformers,
		);
		component.setRunning(reason, startedAt);
		return component;
	}

	constructor(
		message: CompactionSummaryMessage,
		markdownTheme: MarkdownTheme = getMarkdownTheme(),
		outputPad = 1,
		markdownTransformers: readonly MarkdownTransformer[] = [],
		messageId?: string,
		timestamp?: string,
	) {
		super(outputPad, 0);
		this.message = message;
		this.markdownTheme = markdownTheme;
		this.markdownTransformers = markdownTransformers;
		this.messageId = messageId;
		this.timestamp = timestamp;
		this.updateDisplay();
	}

	isRunning(): boolean {
		return this.liveState === "running";
	}

	isLiveVisible(): boolean {
		return this.liveState === "running" || this.liveState === "cancelled" || this.liveState === "error";
	}

	setRunning(reason: "manual" | "threshold" | "overflow", startedAt = Date.now()): void {
		this.liveState = "running";
		this.liveDescription = reason === "manual" ? "Compacting..." : "Auto-compacting...";
		this.liveStartedAt = startedAt;
		this.liveEndedAt = undefined;
		this.updateDisplay();
	}

	complete(message: CompactionSummaryMessage): void {
		this.message = message;
		this.liveState = undefined;
		this.liveDescription = undefined;
		this.liveStartedAt = undefined;
		this.liveEndedAt = undefined;
		this.updateDisplay();
	}

	cancel(reason: "manual" | "threshold" | "overflow", endedAt = Date.now()): void {
		this.liveState = "cancelled";
		this.liveDescription = reason === "manual" ? "Compaction cancelled" : "Auto-compaction cancelled";
		this.liveEndedAt = endedAt;
		if (this.liveStartedAt === undefined) this.liveStartedAt = endedAt;
		this.updateDisplay();
	}

	fail(errorMessage: string, endedAt = Date.now()): void {
		this.liveState = "error";
		const trimmed = errorMessage.replace(/^Compaction failed:\s*/, "");
		this.liveDescription = `Compaction failed: ${trimmed}`;
		this.liveEndedAt = endedAt;
		if (this.liveStartedAt === undefined) this.liveStartedAt = endedAt;
		this.updateDisplay();
	}

	getExpanded(): boolean {
		return this.expanded;
	}
	routineActivity(
		includeExpanded = false,
	): { kind: "compaction"; count: number; status: "running" | "error" | "cancelled" | "info" } | undefined {
		if (this.expanded && !includeExpanded) return undefined;
		if (this.liveState === "running") return { kind: "compaction", count: 1, status: "running" };
		if (this.liveState === "error") return { kind: "compaction", count: 1, status: "error" };
		if (this.liveState === "cancelled") return { kind: "compaction", count: 1, status: "cancelled" };
		return { kind: "compaction", count: 1, status: "info" };
	}
	getActivityItems(): CompactionSummaryMessageComponent[] {
		return [this];
	}
	private contextDescription(compact = true): string {
		const facts = this.message.contextTokenFacts;
		if (!validCompactionTokenFacts(facts))
			return `Context compacted · from ${this.message.tokensBefore.toLocaleString()} tokens`;
		const count = (value: number, estimated: boolean) =>
			`${estimated ? "~" : ""}${compact && value >= 1000 ? `${Math.round(value / 1000)}k` : value.toLocaleString()}`;
		return `Compacted ${count(facts.before.tokens, facts.before.estimated)} → ${count(facts.after.tokens, facts.after.estimated)} tokens`;
	}
	activityRowData(): ActivityRowData {
		if (this.liveState === "running") {
			const startedAt = this.liveStartedAt;
			return {
				type: "compaction",
				description: this.liveDescription ?? "Auto-compacting...",
				metadata: "running",
				spinner: runningSpinnerFrame(),
				startedAt,
				elapsedMs: startedAt !== undefined ? Math.max(0, Date.now() - startedAt) : undefined,
			};
		}
		if (this.liveState === "cancelled" || this.liveState === "error") {
			const startedAt = this.liveStartedAt;
			const endedAt = this.liveEndedAt;
			return {
				type: "compaction",
				description:
					this.liveDescription ?? (this.liveState === "cancelled" ? "Auto-compaction cancelled" : "Compaction failed"),
				metadata: this.liveState,
				startedAt,
				elapsedMs: startedAt !== undefined && endedAt !== undefined ? Math.max(0, endedAt - startedAt) : undefined,
				endedAt,
			};
		}
		const endedAt =
			Number.isFinite(this.message.timestamp) && this.message.timestamp > 0 ? this.message.timestamp : undefined;
		const startedAt =
			this.message.startedAt !== undefined &&
			Number.isFinite(this.message.startedAt) &&
			this.message.startedAt > 0
				? this.message.startedAt
				: endedAt;
		const elapsedMs =
			this.message.durationMs !== undefined &&
			Number.isFinite(this.message.durationMs) &&
			this.message.durationMs >= 0
				? this.message.durationMs
				: startedAt !== undefined && endedAt !== undefined && endedAt >= startedAt
					? endedAt - startedAt
					: undefined;
		return {
			type: "compaction",
			description: this.contextDescription(),
			metadata: "done",
			startedAt,
			elapsedMs,
			endedAt,
		};
	}
	renderActivityRow(width: number, expanded = false, hovered = false): string[] {
		return width > 0 ? [formatActivityRow(this.activityRowData(), width, expanded, hovered)] : [];
	}

	setExpanded(expanded: boolean): void {
		this.expanded = expanded;
		this.updateDisplay();
	}

	setOutputPad(outputPad: number): void {
		this.setPaddingX(outputPad);
	}

	override invalidate(): void {
		super.invalidate();
		this.updateDisplay();
	}

	override renderVersion(): number | undefined {
		return this.liveState === "running" ? undefined : this.renderRevision;
	}

	private updateDisplay(): void {
		this.renderRevision = stampRenderRevision();
		this.clear();
		const content = new Container();

		if (this.liveState !== undefined) {
			const label = this.liveDescription ?? "Auto-compacting...";
			const color = this.liveState === "error" ? "error" : "muted";
			content.addChild(new TruncatedText(theme.fg(color, label), 0, 0));
			this.addChild(content);
			return;
		}

		const tokenStr = this.message.tokensBefore.toLocaleString();
		if (this.expanded) {
			content.addChild(new Text(theme.fg("customMessageLabel", "Context compacted"), 0, 0));
			content.addChild(new Spacer(1));
			const transform = createMarkdownTransform(
				"summary",
				() => false,
				this.markdownTransformers,
				this.messageId,
				this.timestamp,
			);
			const facts = this.message.contextTokenFacts;
			const header = validCompactionTokenFacts(facts)
				? `**${this.contextDescription(false)}**\n\nBasis: ${facts.before.basis} → ${facts.after.basis}; whole retained context. Recorded tokensBefore: ${tokenStr}.\n\n`
				: `**Compacted from ${tokenStr} tokens**\n\n`;
			content.addChild(
				new Markdown(
					this.message.summary,
					0,
					0,
					this.markdownTheme,
					{ color: (text: string) => theme.fg("customMessageText", text) },
					// Transformers see only the summary content, not Pi's header.
					{ transform: (markdown, width) => header + transform(markdown, width) },
				),
			);
		} else {
			content.addChild(
				new TruncatedText(
					theme.fg("muted", `${this.contextDescription()} (`) +
						theme.fg("dim", keyText("app.tools.expandAll")) +
						theme.fg("muted", " to expand)"),
					0,
					0,
				),
			);
		}

		this.addChild(
			new MouseRegion(content, (event) => {
				if (event.type !== "click" || event.button !== "left") return undefined;
				this.setExpanded(!this.expanded);
				return { handled: true };
			}),
		);
	}
}
