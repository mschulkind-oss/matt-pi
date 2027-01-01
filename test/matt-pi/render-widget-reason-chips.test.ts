import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AsyncJobState, AsyncJobStep } from "../../src/shared/types.ts";
import type { AttentionCause } from "../../src/matt-pi/fleet/fleet-roster.ts";
import {
	buildWidgetLines,
	compactJobSignals,
	LANE_ATTENTION_NEXT,
	laneAttentionChip,
	projectAsyncLane,
	renderWidget,
	widgetAttentionReason,
} from "../../src/tui/render.ts";

const plainTheme = {
	fg: (_color: string, text: string) => text,
	bg: (_color: string, text: string) => text,
	bold: (text: string) => text,
} as unknown as ExtensionContext["ui"]["theme"];

type StepWithCause = AsyncJobStep & { attentionCause?: AttentionCause };
type JobWithCause = AsyncJobState & { attentionCause?: AttentionCause; steps?: StepWithCause[] };

describe("R12: async-widget attention reason chips and compactJobSignals", () => {
	it("maps every recorded AttentionCause to its Fleet reason word, 9-col padded chip, and next action", () => {
		const cases = [
			{ cause: "no_progress", reason: "watchdog: no progress", chip: "stalled", next: "inspect stalled run" },
			{ cause: "tool_open", reason: "watchdog: tool open", chip: "tool open", next: "inspect open tool" },
			{ cause: "tool_failures", reason: "tool failed", chip: "tool err", next: "inspect tool failures" },
			{ cause: "steer_failed", reason: "steer failed", chip: "steer err", next: "inspect failed steer" },
			{ cause: "supervisor_request", reason: "needs reply", chip: "reply", next: "reply to supervisor" },
		] as const;

		for (const candidate of cases) {
			const step: StepWithCause = {
				agent: "reviewer",
				status: "running",
				label: "Review PR",
				activityState: "needs_attention",
				attentionCause: candidate.cause,
			};
			const job: JobWithCause = {
				asyncId: `job-${candidate.cause}`,
				asyncDir: `/tmp/job-${candidate.cause}`,
				status: "running",
				mode: "single",
				agents: ["reviewer"],
				steps: [step],
			};

			assert.equal(widgetAttentionReason(step, "running"), candidate.reason, candidate.cause);
			assert.equal(laneAttentionChip(step, "running"), candidate.chip, candidate.cause);
			assert.equal(LANE_ATTENTION_NEXT[candidate.reason], candidate.next, candidate.cause);

			const lane = projectAsyncLane(job);
			assert.deepEqual(lane?.chips, [candidate.chip], candidate.cause);
			assert.equal(lane?.next, candidate.next, candidate.cause);

			const rendered = buildWidgetLines([job], plainTheme, 180).join("\n");
			assert.ok(rendered.includes(`next:${candidate.next}`), `${candidate.cause}: ${rendered}`);
			assert.ok(rendered.includes(`[${candidate.chip.padEnd(9)}]`), `${candidate.cause}: ${rendered}`);
		}
	});

	it("falls back to 'needs review' / 'review' / 'review run' when needs_attention has no recorded cause, and returns undefined for healthy steps", () => {
		const unrecorded: StepWithCause = {
			agent: "worker",
			status: "running",
			label: "Build",
			activityState: "needs_attention",
		};
		assert.equal(widgetAttentionReason(unrecorded, "running"), "needs review");
		assert.equal(laneAttentionChip(unrecorded, "running"), "review");

		const healthy: StepWithCause = {
			agent: "worker",
			status: "running",
			label: "Build",
			activityState: "active_long_running",
		};
		assert.equal(widgetAttentionReason(healthy, "running"), undefined);
		assert.equal(laneAttentionChip(healthy, "running"), undefined);

		const job: JobWithCause = {
			asyncId: "job-fallback",
			asyncDir: "/tmp/job-fallback",
			status: "running",
			mode: "single",
			agents: ["worker"],
			steps: [unrecorded],
		};
		const lane = projectAsyncLane(job);
		assert.deepEqual(lane?.chips, ["review"]);
		assert.equal(lane?.next, "review run");
	});

	it("counts deduplicated Fleet attention reasons in compactJobSignals({ reasons: true }) and preserves bare attention without reasons option", () => {
		const jobs: JobWithCause[] = [
			{
				asyncId: "job-stalled",
				asyncDir: "/tmp/job-stalled",
				status: "running",
				mode: "single",
				agents: ["worker"],
				steps: [{ agent: "worker", status: "running", activityState: "needs_attention", attentionCause: "no_progress" }],
			},
			{
				asyncId: "job-reply",
				asyncDir: "/tmp/job-reply",
				status: "running",
				mode: "single",
				agents: ["scout"],
				steps: [{ agent: "scout", status: "running", activityState: "needs_attention", attentionCause: "supervisor_request" }],
			},
			{
				asyncId: "job-failed",
				asyncDir: "/tmp/job-failed",
				status: "failed",
				mode: "single",
				agents: ["reviewer"],
				steps: [{ agent: "reviewer", status: "failed", activityState: "needs_attention" }],
			},
		];

		// Ordered by FLEET_ATTENTION_REASON_ORDER; failed is not double-counted as a second attention reason.
		assert.equal(
			compactJobSignals(jobs, [], [], { reasons: true }),
			"1 failed · 1 needs reply · 1 watchdog: no progress",
		);
		assert.equal(
			compactJobSignals(jobs),
			"1 failed · 3 attention",
		);
	});

	it("surfaces attention reasons in the collapsed single-line widget summary", () => {
		const originalRows = process.stdout.rows;
		const originalCols = process.stdout.columns;
		Object.defineProperty(process.stdout, "rows", { value: 18, configurable: true });
		Object.defineProperty(process.stdout, "columns", { value: 120, configurable: true });
		const widgets: unknown[] = [];
		const ctx = {
			hasUI: true,
			ui: {
				theme: plainTheme,
				getToolsExpanded: () => false,
				requestRender: () => {},
				setWidget: (_key: string, value: unknown) => { if (value) widgets.push(value); },
			},
		} as unknown as ExtensionContext;
		try {
			const job: JobWithCause = {
				asyncId: "job-collapsed-reason",
				asyncDir: "/tmp/job-collapsed-reason",
				status: "running",
				mode: "single",
				agents: ["worker"],
				steps: [{ agent: "worker", status: "running", label: "Edit", activityState: "needs_attention", attentionCause: "tool_failures" }],
			};
			renderWidget(ctx, [job]);
			const factory = widgets.at(-1) as ((tui: unknown, theme: ExtensionContext["ui"]["theme"]) => { render: (w: number) => string[] }) | undefined;
			assert.equal(typeof factory, "function");
			const lines = factory!({ requestRender() {} }, plainTheme).render(120);
			assert.equal(lines.length, 1);
			assert.match(lines[0] ?? "", /1 tool failed/);
		} finally {
			renderWidget(ctx, []);
			Object.defineProperty(process.stdout, "rows", { value: originalRows, configurable: true });
			Object.defineProperty(process.stdout, "columns", { value: originalCols, configurable: true });
		}
	});
});
