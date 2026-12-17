import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface StreamGapRecord {
	ts: string;
	kind: "inter_delta";
	provider: string;
	model: string;
	api: string;
	turnIndex: number;
	gapMs: number;
	burstChars: number;
	burstDeltas: number;
	burstSpanMs: number;
	textCharsBefore: number;
	textCharsAfter: number;
}

export interface StreamGapTrackerOptions {
	thresholdMs?: number;
	burstWindowMs?: number;
	now?: () => number;
	onRecord?: (record: StreamGapRecord) => void;
}

interface PendingBurst {
	startedAt: number;
	lastAt: number;
	gapMs: number;
	burstChars: number;
	burstDeltas: number;
	textCharsBefore: number;
	textCharsAfter: number;
}

const DEFAULT_THRESHOLD_MS = 300;
const DEFAULT_BURST_WINDOW_MS = 50;
const MAX_LOG_BYTES = 2 * 1024 * 1024;

function defaultLogPath(): string | undefined {
	const override = process.env.PI_STREAM_GAP_LOG?.trim();
	if (override === "0" || override === "off" || override === "false") return undefined;
	if (override) return override;
	const agentDir = process.env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), ".pi", "agent");
	return path.join(agentDir, "logs", "stream-gaps.jsonl");
}

function appendBoundedJsonl(logPath: string, line: string): void {
	try {
		fs.mkdirSync(path.dirname(logPath), { recursive: true });
		try {
			const stat = fs.statSync(logPath);
			if (stat.size >= MAX_LOG_BYTES) {
				const backup = `${logPath}.1`;
				try {
					fs.rmSync(backup, { force: true });
				} catch {
					// Best effort rotation.
				}
				fs.renameSync(logPath, backup);
			}
		} catch {
			// File does not exist yet.
		}
		fs.appendFileSync(logPath, `${line}\n`, "utf8");
	} catch {
		// Diagnostic logging must never disrupt streaming.
	}
}

export function createDefaultStreamGapWriter(): (record: StreamGapRecord) => void {
	return (record) => {
		const logPath = defaultLogPath();
		if (!logPath) return;
		appendBoundedJsonl(logPath, JSON.stringify(record));
	};
}

/**
 * Tracks inter-delta pauses during assistant text streaming and records metadata-only
 * gap + post-gap burst measurements to diagnose upstream SSE chunking vs UI stalls.
 */
export class StreamGapTracker {
	private readonly thresholdMs: number;
	private readonly burstWindowMs: number;
	private readonly now: () => number;
	private readonly onRecord: (record: StreamGapRecord) => void;

	private active = false;
	private provider = "";
	private model = "";
	private api = "";
	private turnIndex = 0;
	private lastDeltaAt: number | undefined;
	private textChars = 0;
	private pending: PendingBurst | undefined;

	constructor(options: StreamGapTrackerOptions = {}) {
		this.thresholdMs = options.thresholdMs ?? DEFAULT_THRESHOLD_MS;
		this.burstWindowMs = options.burstWindowMs ?? DEFAULT_BURST_WINDOW_MS;
		this.now = options.now ?? (() => performance.now());
		this.onRecord = options.onRecord ?? createDefaultStreamGapWriter();
	}

	beginMessage(meta: { provider?: string; model?: string; api?: string; turnIndex?: number }): void {
		this.flushPending();
		this.active = true;
		this.provider = meta.provider ?? "";
		this.model = meta.model ?? "";
		this.api = meta.api ?? "";
		this.turnIndex = meta.turnIndex ?? 0;
		this.lastDeltaAt = undefined;
		this.textChars = 0;
	}

	observeTextDelta(delta: string): void {
		if (!this.active || !delta) return;
		const t = this.now();
		const chars = delta.length;

		if (this.pending) {
			if (t - this.pending.lastAt <= this.burstWindowMs) {
				this.pending.lastAt = t;
				this.pending.burstChars += chars;
				this.pending.burstDeltas += 1;
				this.textChars += chars;
				this.pending.textCharsAfter = this.textChars;
				this.lastDeltaAt = t;
				return;
			}
			this.flushPending();
		}

		if (this.lastDeltaAt !== undefined) {
			const gapMs = t - this.lastDeltaAt;
			if (gapMs >= this.thresholdMs) {
				const before = this.textChars;
				this.textChars += chars;
				this.pending = {
					startedAt: t,
					lastAt: t,
					gapMs,
					burstChars: chars,
					burstDeltas: 1,
					textCharsBefore: before,
					textCharsAfter: this.textChars,
				};
				this.lastDeltaAt = t;
				return;
			}
		}

		this.textChars += chars;
		this.lastDeltaAt = t;
	}

	endMessage(): void {
		this.flushPending();
		this.active = false;
		this.lastDeltaAt = undefined;
		this.textChars = 0;
	}

	private flushPending(): void {
		if (!this.pending) return;
		const p = this.pending;
		this.pending = undefined;
		this.onRecord({
			ts: new Date().toISOString(),
			kind: "inter_delta",
			provider: this.provider,
			model: this.model,
			api: this.api,
			turnIndex: this.turnIndex,
			gapMs: Math.round(p.gapMs * 10) / 10,
			burstChars: p.burstChars,
			burstDeltas: p.burstDeltas,
			burstSpanMs: Math.round((p.lastAt - p.startedAt) * 10) / 10,
			textCharsBefore: p.textCharsBefore,
			textCharsAfter: p.textCharsAfter,
		});
	}
}
