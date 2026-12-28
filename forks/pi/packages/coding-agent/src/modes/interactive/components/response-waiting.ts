import { type Component, stampRenderRevision } from "@earendil-works/pi-tui";
import { sanitizeTranscriptText } from "../../../core/transcript-presentation.ts";
import { formatActivityRow, runningSpinnerFrame } from "./activity-row.ts";

export interface WaitingMetricsFacts {
	startedAt: number;
	elapsedMs: number;
	responseAtMs?: number;
	connectMs?: number;
	answerAtMs?: number;
	reasoningDeltas?: number;
	endedAt?: number;
	outputTokens?: number;
	basis: "sdk-reported" | "sdk-estimate" | "unknown";
	phase: "waiting" | "streaming" | "finished" | "error" | "aborted";
}

export interface WaitingMetricsView {
	facts: WaitingMetricsFacts;
	clock: string;
	rate: string;
	label: string;
}

function preStreamPhaseLabel(facts: WaitingMetricsFacts): string | undefined {
	if (facts.endedAt !== undefined || facts.answerAtMs !== undefined) return undefined;
	const deltas = facts.reasoningDeltas;
	if (deltas) return `thinking · ${deltas}`;
	if (facts.connectMs === undefined) return "awaiting first token";
	return "connecting · awaiting first token";
}

/**
 * One reading of a live request: the phase text and the elapsed time it was read at.
 * `form` is the shape of the phase (which facts exist), so a transition between phases
 * replaces the reading at once while only the numbers wait for the next whole second.
 */
interface PhaseSample {
	form: string;
	second: number;
	label: string | undefined;
	elapsedMs: number;
}

/** Shared numeric request observation row; legacy empty placeholders remain live-only. */
export class ResponseWaitingComponent implements Component {
	private startedAt: number;
	private description: "waiting for response" | "streaming response" | "waiting on model";
	private rowType: "response" | "model";
	private metrics: (() => WaitingMetricsView | undefined) | undefined;
	private preview: string;
	private phaseSample: PhaseSample | undefined;
	private renderRevision = stampRenderRevision();
	private settledRevision: number | undefined;
	constructor(
		startedAt: number,
		description: "waiting for response" | "streaming response" | "waiting on model" = "waiting for response",
		metrics?: () => WaitingMetricsView | undefined,
		preview = "",
		rowType: "response" | "model" = description === "waiting on model" ? "model" : "response",
	) {
		// Bound work per streamed update, flatten lines and remove terminal commands.
		this.preview = sanitizeTranscriptText(preview.slice(0, 4096));
		if (this.preview && preview.length > 4096) this.preview += "…";
		this.metrics = metrics;
		this.startedAt = startedAt;
		this.description = description;
		this.rowType = rowType;
	}
	getMetrics(): WaitingMetricsView | undefined {
		return this.metrics?.();
	}
	invalidate(): void {
		this.renderRevision = stampRenderRevision();
		this.settledRevision = undefined;
	}
	renderVersion(): number | undefined {
		if (this.settledRevision !== undefined) return this.settledRevision;
		const metrics = this.getMetrics();
		if (metrics && metrics.facts.endedAt !== undefined) {
			this.settledRevision = this.renderRevision;
			return this.settledRevision;
		}
		return undefined;
	}
	/**
	 * The live pre-stream phase and the row's clock, sampled together so the label and the shared
	 * elapsed column read as one instant, and keyed by the whole second they were read in: the
	 * spinner repaints this row far more often than that. The label itself is phase-only; only
	 * the shared column carries a ticking time.
	 */
	private samplePhase(facts: WaitingMetricsFacts): PhaseSample {
		const form = `${facts.phase}|${facts.responseAtMs !== undefined}|${facts.answerAtMs !== undefined}|${facts.endedAt !== undefined}|${facts.reasoningDeltas ?? 0}`;
		const second = Math.floor(facts.elapsedMs / 1000);
		const cached = this.phaseSample;
		if (cached && cached.form === form && cached.second === second) return cached;
		this.phaseSample = { form, second, label: preStreamPhaseLabel(facts), elapsedMs: facts.elapsedMs };
		return this.phaseSample;
	}
	render(width: number): string[] {
		const metrics = this.getMetrics();
		const sample = metrics ? this.samplePhase(metrics.facts) : undefined;
		// Pre-stream the row reports the phase; the request's own rate takes over when the phase
		// is over, and a host that reports no facts at all keeps the legacy label.
		const label = metrics ? (sample?.label ?? metrics.rate) : this.description;
		const metadata =
			metrics?.facts.phase === "aborted"
				? "cancelled"
				: metrics?.facts.phase === "error"
					? "error"
					: metrics?.facts.endedAt
						? "completed"
						: "running";
		return width > 0
			? [
					formatActivityRow(
						{
							type: this.rowType,
							description: this.preview ? `${label} · ${this.preview}` : label,
							metadata,
							spinner: metadata === "running" && this.rowType === "model" ? runningSpinnerFrame() : undefined,
							metricClock: metrics?.clock,
							outputTokens: metrics?.facts.outputTokens,
							outputEstimated: metrics?.facts.basis === "sdk-estimate",
							startedAt: metrics?.facts.startedAt ?? this.startedAt,
							endedAt: metrics?.facts.endedAt,
							elapsedMs: sample?.elapsedMs ?? Math.max(0, Date.now() - this.startedAt),
						},
						width,
					),
				]
			: [];
	}
}
