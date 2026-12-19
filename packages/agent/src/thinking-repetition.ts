export const DEFAULT_THINKING_REPETITION_THRESHOLD = 8;

const MIN_SENTENCE_CHARS = 24;
const MIN_WINDOW_SIZE = 32;
const MAX_UNPUNCTUATED_BUFFER_CHARS = 2000;
const UNPUNCTUATED_PROBE_LENGTH = 40;
const UNPUNCTUATED_PROBE_OFFSET = 24;
const REASON_PREVIEW_CHARS = 120;

const SENTENCE_BOUNDARY_RE = /(?:[.!?](?=\s|[A-Z"')\]])|[\r\n]+)/;

function normalizeWhitespace(text: string): string {
	return text.trim().replace(/\s+/g, " ");
}

function formatPreview(text: string): string {
	return text.length > REASON_PREVIEW_CHARS ? `${text.slice(0, REASON_PREVIEW_CHARS - 3)}...` : text;
}

export class ThinkingRepetitionDetector {
	readonly threshold: number;
	private readonly windowSize: number;
	private buffer = "";
	private readonly window: string[] = [];
	private readonly counts = new Map<string, number>();

	constructor(threshold: number = DEFAULT_THINKING_REPETITION_THRESHOLD) {
		this.threshold = threshold;
		this.windowSize = Math.max(threshold * 4, MIN_WINDOW_SIZE);
	}

	push(delta: string): string | undefined {
		if (!delta || this.threshold <= 0 || !Number.isFinite(this.threshold)) {
			return undefined;
		}

		this.buffer += delta;

		while (true) {
			const match = SENTENCE_BOUNDARY_RE.exec(this.buffer);
			if (!match) break;
			const endIndex = match.index + match[0].length;
			const rawSentence = this.buffer.slice(0, match.index);
			this.buffer = this.buffer.slice(endIndex);
			const reason = this.observeSentence(rawSentence);
			if (reason) return reason;
		}

		if (this.buffer.length >= MAX_UNPUNCTUATED_BUFFER_CHARS) {
			const probeEnd = this.buffer.length - UNPUNCTUATED_PROBE_OFFSET;
			const probeStart = probeEnd - UNPUNCTUATED_PROBE_LENGTH;
			if (probeStart >= 0) {
				const probe = normalizeWhitespace(this.buffer.slice(probeStart, probeEnd));
				if (probe.length >= MIN_SENTENCE_CHARS) {
					const normalizedBuffer = this.buffer.replace(/\s+/g, " ");
					let count = 0;
					let searchFrom = 0;
					while (true) {
						const idx = normalizedBuffer.indexOf(probe, searchFrom);
						if (idx === -1) break;
						count++;
						if (count >= this.threshold) {
							return `Thinking stream aborted: repeated text ${count} times without sentence boundaries ("${formatPreview(probe)}")`;
						}
						searchFrom = idx + probe.length;
					}
				}
			}
			if (this.buffer.length >= MAX_UNPUNCTUATED_BUFFER_CHARS * 2) {
				this.buffer = this.buffer.slice(-MAX_UNPUNCTUATED_BUFFER_CHARS);
			}
		}

		return undefined;
	}

	private observeSentence(rawSentence: string): string | undefined {
		const normalized = normalizeWhitespace(rawSentence);
		if (normalized.length < MIN_SENTENCE_CHARS) return undefined;

		const nextCount = (this.counts.get(normalized) ?? 0) + 1;
		this.counts.set(normalized, nextCount);
		this.window.push(normalized);

		if (this.window.length > this.windowSize) {
			const evicted = this.window.shift()!;
			const prev = this.counts.get(evicted)!;
			if (prev <= 1) {
				this.counts.delete(evicted);
			} else {
				this.counts.set(evicted, prev - 1);
			}
		}

		if (nextCount >= this.threshold) {
			return `Thinking stream aborted: repeated sentence ${nextCount} times in the last ${this.window.length} sentences ("${formatPreview(normalized)}")`;
		}
		return undefined;
	}
}
