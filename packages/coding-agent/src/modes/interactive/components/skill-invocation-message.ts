import { Container, Markdown, type MarkdownTheme, Spacer, stampRenderRevision, Text } from "@earendil-works/pi-tui";
import type { ParsedSkillBlock } from "../../../core/agent-session.ts";
import type { MarkdownTransformer } from "../../../core/extensions/types.ts";
import { getMarkdownTheme, theme } from "../theme/theme.ts";
import { type ActivityRowData, formatActivityRow } from "./activity-row.ts";
import { createMarkdownTransform } from "./markdown-transform.ts";

/** Renders a skill invocation as routine activity; its full, unchanged body is available in activity detail. */
export class SkillInvocationMessageComponent extends Container {
	private expanded = false;
	private skillBlock: ParsedSkillBlock;
	private markdownTheme: MarkdownTheme;
	private outputPad: number;
	private markdownTransformers: readonly MarkdownTransformer[];
	private messageId?: string;
	private timestamp?: string;
	private renderRevision = stampRenderRevision();
	private touch(): void {
		this.renderRevision = stampRenderRevision();
	}

	constructor(
		skillBlock: ParsedSkillBlock,
		markdownTheme: MarkdownTheme = getMarkdownTheme(),
		outputPad = 1,
		markdownTransformers: readonly MarkdownTransformer[] = [],
		messageId?: string,
		timestamp?: string,
	) {
		super();
		this.skillBlock = skillBlock;
		this.markdownTheme = markdownTheme;
		this.outputPad = outputPad;
		this.markdownTransformers = markdownTransformers;
		this.messageId = messageId;
		this.timestamp = timestamp;
	}

	getExpanded(): boolean {
		return this.expanded;
	}

	routineActivity(includeExpanded = false): { kind: "skill"; count: number; status: "info" } | undefined {
		return this.expanded && !includeExpanded ? undefined : { kind: "skill", count: 1, status: "info" };
	}

	getActivityItems(): SkillInvocationMessageComponent[] {
		return [this];
	}

	activityRowData(): ActivityRowData {
		return { type: "skill", description: this.skillBlock.name, metadata: "loaded" };
	}

	renderActivityRow(width: number, expanded = false, hovered = false): string[] {
		return width > 0 ? [formatActivityRow(this.activityRowData(), width, expanded, hovered)] : [];
	}

	setExpanded(expanded: boolean): void {
		if (this.expanded === expanded) return;
		this.expanded = expanded;
		this.rebuild();
	}

	setOutputPad(outputPad: number): void {
		if (this.outputPad === outputPad) return;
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
		if (!this.expanded) return this.renderActivityRow(width);
		return super.render(width);
	}

	private rebuild(): void {
		this.touch();
		this.clear();
		if (!this.expanded) return;
		this.addChild(new Text(theme.fg("muted", `Skill: ${this.skillBlock.name}`), this.outputPad, 0));
		this.addChild(new Spacer(1));
		this.addChild(
			new Markdown(this.skillBlock.content, this.outputPad, 0, this.markdownTheme, undefined, {
				transform: createMarkdownTransform(
					"custom",
					() => false,
					this.markdownTransformers,
					this.messageId,
					this.timestamp,
				),
			}),
		);
	}
}
