import { parseStreamingJson } from "@earendil-works/pi-ai";
import { type Component, stampRenderRevision, Text, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { validClock } from "../../../core/activity-timeline.ts";
import { sanitizeTranscriptText } from "../../../core/transcript-presentation.ts";
import type { CodemodeNestedCall } from "../../../extensions/codemode/tool.ts";
import { theme } from "../theme/theme.ts";
import { type ActivityRowData, formatActivityRow } from "./activity-row.ts";

export type NestedActivityCall = Omit<CodemodeNestedCall, "status"> & {
	status: CodemodeNestedCall["status"] | "unfinished";
};

function sameNestedCall(left: NestedActivityCall, right: NestedActivityCall): boolean {
	return (
		left === right ||
		(left.id === right.id &&
			left.name === right.name &&
			left.args === right.args &&
			left.status === right.status &&
			left.startedAt === right.startedAt &&
			left.endedAt === right.endedAt &&
			left.durationMs === right.durationMs &&
			left.error === right.error &&
			left.cost === right.cost)
	);
}

/** A UI-only view of an executed nested call. Its record does not retain result output. */
export class NestedActivityItem implements Component {
	private call: NestedActivityCall;
	private origin?: string;
	private renderRevision = stampRenderRevision();
	private touch(): void {
		this.renderRevision = stampRenderRevision();
	}
	setOrigin(origin: string | undefined): void {
		if (this.origin === origin) return;
		this.origin = origin;
		this.touch();
	}
	private expanded = false;
	private observedStartedAt?: number;
	private observedDurationMs?: number;
	/** The last parsed preview and the argument text it was parsed from. */
	private parsedArgs?: { args: string; value: Record<string, unknown> };
	/** Output tokens of the request that emitted the parent tool call. */
	private ownerOutput?: { tokens: number; estimated: boolean };
	setOwnerResponseOutput(tokens: number | undefined, estimated: boolean): void {
		const next =
			Number.isSafeInteger(tokens) && (tokens as number) >= 0 ? { tokens: tokens as number, estimated } : undefined;
		if (this.ownerOutput?.tokens === next?.tokens && this.ownerOutput?.estimated === next?.estimated) return;
		this.ownerOutput = next;
		this.touch();
	}
	constructor(call: NestedActivityCall) {
		this.call = call;
		if (call.status === "running") this.observedStartedAt = validClock(call.startedAt) ?? Date.now();
	}
	update(call: NestedActivityCall): void {
		const same = sameNestedCall(this.call, call);
		const hadObservedDuration = this.observedDurationMs !== undefined;
		this.call = call;
		if (call.status === "running") this.observedStartedAt ??= validClock(call.startedAt) ?? Date.now();
		else if (this.observedStartedAt !== undefined)
			this.observedDurationMs ??= Math.max(0, Date.now() - this.observedStartedAt);
		if (!same || (!hadObservedDuration && this.observedDurationMs !== undefined)) this.touch();
	}
	getExpanded(): boolean {
		return this.expanded;
	}
	setExpanded(expanded: boolean): void {
		if (this.expanded === expanded) return;
		this.expanded = expanded;
		this.touch();
	}
	renderVersion(): number | undefined {
		return this.call.status === "running" ? undefined : this.renderRevision;
	}
	invalidate(): void {
		this.touch();
	}
	handleMouse(_event: TuiMouseEvent): undefined {
		return undefined;
	}
	/**
	 * The row's arguments preview, parsed at most once per argument text. A repaint (a clock tick,
	 * a child-activity frame) calls `activityRowData()` again with unchanged args, and re-running the
	 * tolerant parser for a row that cannot have changed was most of the live render cost.
	 */
	private streamingArgs(): Record<string, unknown> {
		const args = this.call.args;
		const cached = this.parsedArgs;
		if (cached !== undefined && cached.args === args) return cached.value;
		const value = parseStreamingJson<Record<string, unknown>>(args);
		this.parsedArgs = { args, value };
		return value;
	}

	activityRowData(): ActivityRowData {
		let description = this.call.name;
		const args = this.streamingArgs();
		if (
			["read", "write", "edit", "bash", "powershell"].includes(this.call.name) &&
			args &&
			typeof args === "object"
		) {
			const value = args.path ?? args.file_path ?? args.command;
			if (typeof value === "string" && value) description = value;
		} else if (this.call.name.startsWith("models.")) description = this.call.args || this.call.name;
		else if (args && typeof args === "object" && typeof args.action === "string") description = args.action;
		return {
			origin: this.origin,
			type: this.call.name,
			description: description || this.call.name,
			metadata: this.call.status,
			startedAt: validClock(this.call.startedAt),
			endedAt: this.call.status === "running" ? undefined : validClock(this.call.endedAt),
			elapsedMs:
				this.call.durationMs ??
				(this.observedStartedAt === undefined
					? undefined
					: (this.observedDurationMs ?? Math.max(0, Date.now() - this.observedStartedAt))),
			outputTokens: this.ownerOutput?.tokens,
			outputEstimated: this.ownerOutput?.estimated,
		};
	}
	renderActivityRow(width: number, expanded = false, hovered = false): string[] {
		return width > 0 ? [formatActivityRow(this.activityRowData(), width, expanded, hovered)] : [];
	}
	render(width: number): readonly string[] {
		if (!this.expanded) return this.renderActivityRow(width);
		const lines = [
			theme.fg("accent", sanitizeTranscriptText(this.call.name)),
			`Arguments (recorded preview): ${Array.from(sanitizeTranscriptText(this.call.args)).slice(0, 8192).join("")}`,
			`Status: ${this.call.status}`,
		];
		if (this.call.durationMs !== undefined) lines.push(`Duration: ${Math.round(this.call.durationMs)} ms`);
		if (this.call.cost !== undefined) lines.push(`Cost: $${this.call.cost}`);
		if (this.call.error)
			lines.push(
				`Error (recorded preview): ${Array.from(sanitizeTranscriptText(this.call.error)).slice(0, 2048).join("")}`,
			);
		lines.push(
			theme.fg(
				"muted",
				"Nested result output is not retained in this call record; inspect the parent script/output for available results.",
			),
		);
		return new Text(lines.join("\n"), 0, 0).render(width);
	}
}
