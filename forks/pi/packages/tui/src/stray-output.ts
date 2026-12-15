import { format as formatConsoleArgs } from "node:util";

/** Where a captured write came from. `console` covers every patched console method. */
export type StrayOutputSource = "stdout" | "stderr" | "console";

export interface StrayOutputEntry {
	source: StrayOutputSource;
	text: string;
}

export interface StrayOutputDrain {
	entries: StrayOutputEntry[];
	/** Entries evicted from the bounded buffer before this drain, so the count stays honest. */
	dropped: number;
}

const MAX_ENTRIES = 256;
const MAX_BYTES = 65536;
const MAX_TEXT = 16384;
const CONSOLE_METHODS = ["log", "info", "warn", "error", "debug", "trace"] as const;

function textOf(chunk: unknown): string {
	if (typeof chunk === "string") return chunk;
	if (Buffer.isBuffer(chunk)) return chunk.toString("utf8");
	if (ArrayBuffer.isView(chunk) && !(chunk instanceof DataView)) {
		return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString("utf8");
	}
	return String(chunk);
}

/**
 * Captures output written to the terminal by anything except the TUI's own
 * renderer, while an interactive TUI owns the terminal. A raw write would land
 * on top of the rendered frame and destroy it, so captured text is buffered
 * instead and never forwarded to the real stream. The TUI writes its frames
 * through {@link writeOwn}, which always reaches the real stream.
 *
 * The buffer is bounded; evicted entries are counted so a listener can report
 * the loss. Listeners run from a microtask, never inside the write call. The
 * guard is one-way by design: a listener's own writes are buffered for a later
 * delivery rather than scheduling the listener again, so it cannot recurse or
 * livelock no matter what the listener does.
 */
export class StrayOutputCapture {
	private active = false;
	private stdoutOriginal?: typeof process.stdout.write;
	private stderrOriginal?: typeof process.stderr.write;
	private consoleOriginals: Array<{ name: string; original: (...args: unknown[]) => void }> = [];
	private captured: StrayOutputEntry[] = [];
	private bytes = 0;
	private dropped = 0;
	private listener?: () => void;
	private scheduled = false;
	private handling = false;

	get isActive(): boolean {
		return this.active;
	}

	/** Entries currently buffered, awaiting a drain. */
	get count(): number {
		return this.captured.length;
	}

	setListener(listener?: () => void): void {
		this.listener = listener;
	}

	activate(): void {
		if (this.active) return;
		this.active = true;
		this.stdoutOriginal = process.stdout.write;
		this.stderrOriginal = process.stderr.write;
		this.patchStream(process.stdout, "stdout");
		this.patchStream(process.stderr, "stderr");
		const consoleTarget = console as unknown as Record<string, (...args: unknown[]) => void>;
		for (const name of CONSOLE_METHODS) {
			const original = consoleTarget[name].bind(console) as (...args: unknown[]) => void;
			this.consoleOriginals.push({ name, original });
			consoleTarget[name] = (...args: unknown[]) => {
				this.record("console", formatConsoleArgs(...args).slice(0, MAX_TEXT));
			};
		}
	}

	deactivate(): void {
		if (!this.active) return;
		this.active = false;
		if (this.stdoutOriginal) process.stdout.write = this.stdoutOriginal;
		if (this.stderrOriginal) process.stderr.write = this.stderrOriginal;
		const consoleTarget = console as unknown as Record<string, unknown>;
		for (const { name, original } of this.consoleOriginals) consoleTarget[name] = original;
		this.consoleOriginals = [];
		this.stdoutOriginal = undefined;
		this.stderrOriginal = undefined;
	}

	/** Write a TUI-owned frame. Bypasses capture even while it is active. */
	writeOwn(data: string): boolean {
		const target = this.active && this.stdoutOriginal ? this.stdoutOriginal : process.stdout.write;
		return Boolean(target.call(process.stdout, data));
	}

	/** Return everything captured so far and clear the buffer. */
	drain(): StrayOutputDrain {
		const entries = this.captured;
		const dropped = this.dropped;
		this.captured = [];
		this.bytes = 0;
		this.dropped = 0;
		return { entries, dropped };
	}

	clear(): void {
		this.captured = [];
		this.bytes = 0;
		this.dropped = 0;
	}

	private patchStream(stream: NodeJS.WriteStream, source: StrayOutputSource): void {
		stream.write = ((chunk: unknown, encodingOrCallback?: unknown, callback?: unknown) => {
			this.record(source, textOf(chunk).slice(0, MAX_TEXT));
			const done =
				typeof encodingOrCallback === "function"
					? encodingOrCallback
					: typeof callback === "function"
						? callback
						: undefined;
			if (done) {
				// Deferred: a synchronous callback could re-enter the writer that just called us.
				queueMicrotask(() => {
					try {
						(done as (error?: Error | null) => void)(null);
					} catch {
						// A caller's callback fault must not escape the write path.
					}
				});
			}
			return true;
		}) as typeof stream.write;
	}

	private record(source: StrayOutputSource, text: string): void {
		if (!text) return;
		this.captured.push({ source, text });
		this.bytes += text.length;
		while (this.captured.length > MAX_ENTRIES || this.bytes > MAX_BYTES) {
			const evicted = this.captured.shift();
			if (!evicted) break;
			this.bytes -= evicted.text.length;
			this.dropped++;
		}
		this.schedule();
	}

	private schedule(): void {
		if (this.scheduled || this.handling || !this.listener) return;
		this.scheduled = true;
		queueMicrotask(() => {
			this.scheduled = false;
			const listener = this.listener;
			if (!listener) return;
			this.handling = true;
			try {
				listener();
			} finally {
				this.handling = false;
			}
		});
	}
}

/** The process-wide capture; the interactive TUI owns its lifetime. */
export const strayOutputCapture = new StrayOutputCapture();
