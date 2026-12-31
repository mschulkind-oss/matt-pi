import { StringDecoder } from "node:string_decoder";

/** Trailing debounce after the most recent stdout line before a line batch flushes. */
export const DEFAULT_LINE_DEBOUNCE_MS = 100;
/** Upper bound on how long a line batch may wait from its first line, so streams never starve. */
export const DEFAULT_LINE_MAX_WAIT_MS = 500;
/** Pending lines held while a wake is unobserved; overflow drops the oldest lines. */
export const MAX_PENDING_LINE_WAKE_LINES = 200;
/** Pending bytes held while a wake is unobserved; overflow drops the oldest lines. */
export const MAX_PENDING_LINE_WAKE_BYTES = 16 * 1024;
/** A single partial line longer than this is truncated and marked. */
export const MAX_LINE_BUFFER_BYTES = 64 * 1024;
export const LINE_TRUNCATION_MARKER = " [line truncated]";

export interface LineWakeBatch {
  readonly lines: readonly string[];
  /** Lines dropped from the pending buffer since the previous batch was emitted. */
  readonly droppedLineCount: number;
}

export interface LineWakeTimers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  now(): number;
}

export interface LineWakeCoalescerOptions {
  /** Receives each emitted batch. */
  readonly onBatch: (batch: LineWakeBatch) => void;
  /** True while an earlier wake for this task is unobserved; emission waits until it is not. */
  readonly isBlocked: () => boolean;
  readonly debounceMs?: number;
  readonly maxWaitMs?: number;
  readonly maxLines?: number;
  readonly maxBytes?: number;
  readonly maxLineBytes?: number;
  readonly timers?: LineWakeTimers;
}

const defaultTimers: LineWakeTimers = {
  setTimeout: (callback, ms) => {
    const handle = setTimeout(callback, ms);
    handle.unref();
    return handle;
  },
  clearTimeout: (handle) => {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
  now: () => Date.now(),
};

const prefixWithinBytes = (value: string, maxBytes: number): string => {
  let bytes = 0;
  let prefix = "";
  for (const character of value) {
    const characterBytes = Buffer.byteLength(character);
    if (bytes + characterBytes > maxBytes) {
      break;
    }
    bytes += characterBytes;
    prefix += character;
  }
  return prefix;
};

/**
 * Splits stdout bytes into complete, non-blank lines. Only the bytes it is given are used, so
 * callers must feed it stdout alone; stderr would interleave into the line stream.
 */
export class StdoutLineFramer {
  readonly #decoder = new StringDecoder("utf8");
  readonly #maxLineBytes: number;
  #partial = "";
  #partialBytes = 0;
  #partialTruncated = false;

  constructor(maxLineBytes: number = MAX_LINE_BUFFER_BYTES) {
    this.#maxLineBytes = maxLineBytes;
  }

  push(chunk: Buffer): string[] {
    return this.#consume(this.#decoder.write(chunk));
  }

  /** Flushes the decoder and any unterminated final line, as at end of stream. */
  end(): string[] {
    const lines = this.#consume(this.#decoder.end());
    const tail = this.#takeLine();
    if (tail !== undefined) {
      lines.push(tail);
    }
    return lines;
  }

  #consume(text: string): string[] {
    const lines: string[] = [];
    let start = 0;
    for (;;) {
      const newline = text.indexOf("\n", start);
      if (newline === -1) {
        this.#appendPartial(text.slice(start));
        return lines;
      }
      this.#appendPartial(text.slice(start, newline));
      const line = this.#takeLine();
      if (line !== undefined) {
        lines.push(line);
      }
      start = newline + 1;
    }
  }

  #appendPartial(segment: string): void {
    if (segment.length === 0) {
      return;
    }
    const segmentBytes = Buffer.byteLength(segment);
    const room = this.#maxLineBytes - this.#partialBytes;
    if (segmentBytes <= room) {
      this.#partial += segment;
      this.#partialBytes += segmentBytes;
      return;
    }
    const kept = prefixWithinBytes(segment, room);
    this.#partial += kept;
    this.#partialBytes += Buffer.byteLength(kept);
    this.#partialTruncated = true;
  }

  /** Returns the buffered line without its terminator, or undefined when it is blank. */
  #takeLine(): string | undefined {
    let line = this.#partial;
    if (line.endsWith("\r")) {
      line = line.slice(0, -1);
    }
    if (this.#partialTruncated) {
      line += LINE_TRUNCATION_MARKER;
    }
    this.#partial = "";
    this.#partialBytes = 0;
    this.#partialTruncated = false;
    return line.trim().length === 0 ? undefined : line;
  }
}

/**
 * Coalesces complete stdout lines into trailing-debounced batches. A batch is emitted once
 * lines stop arriving for `debounceMs`, or `maxWaitMs` after its first line, or as soon as the
 * pending buffer reaches its line or byte cap. While `isBlocked()` is true (an earlier wake is
 * still unobserved) nothing is emitted: lines keep accumulating in a bounded buffer that drops
 * its oldest lines on overflow and counts them. Call `flush()` once the block lifts.
 *
 * The coalescer never pauses the source stream; backpressure is expressed only by this buffer.
 */
export class LineWakeCoalescer {
  readonly #framer: StdoutLineFramer;
  readonly #onBatch: (batch: LineWakeBatch) => void;
  readonly #isBlocked: () => boolean;
  readonly #debounceMs: number;
  readonly #maxWaitMs: number;
  readonly #maxLines: number;
  readonly #maxBytes: number;
  readonly #timers: LineWakeTimers;
  #pending: string[] = [];
  #pendingBytes = 0;
  #dropped = 0;
  #batchStartedAt = 0;
  #timer: unknown;

  constructor(options: LineWakeCoalescerOptions) {
    this.#framer = new StdoutLineFramer(options.maxLineBytes);
    this.#onBatch = options.onBatch;
    this.#isBlocked = options.isBlocked;
    this.#debounceMs = options.debounceMs ?? DEFAULT_LINE_DEBOUNCE_MS;
    this.#maxWaitMs = options.maxWaitMs ?? DEFAULT_LINE_MAX_WAIT_MS;
    this.#maxLines = options.maxLines ?? MAX_PENDING_LINE_WAKE_LINES;
    this.#maxBytes = options.maxBytes ?? MAX_PENDING_LINE_WAKE_BYTES;
    this.#timers = options.timers ?? defaultTimers;
  }

  get pendingLineCount(): number {
    return this.#pending.length;
  }

  push(chunk: Buffer): void {
    for (const line of this.#framer.push(chunk)) {
      this.#add(line);
    }
  }

  /** Stream ended (process exited): emit what remains, ignoring the block. */
  finish(): void {
    for (const line of this.#framer.end()) {
      this.#add(line);
    }
    this.#cancelTimer();
    if (this.#pending.length > 0) {
      this.#emit();
    }
  }

  /** Emits the pending batch if nothing blocks it. Safe to call at any time. */
  flush(): void {
    if (this.#pending.length === 0 || this.#isBlocked()) {
      return;
    }
    this.#emit();
  }

  /** Drops pending lines and the timer without emitting (manual stop, shutdown). */
  clear(): void {
    this.#cancelTimer();
    this.#pending = [];
    this.#pendingBytes = 0;
    this.#dropped = 0;
  }

  #capLineBytes(line: string): string {
    if (Buffer.byteLength(line) <= this.#maxBytes) {
      return line;
    }
    const markerBytes = Buffer.byteLength(LINE_TRUNCATION_MARKER);
    if (this.#maxBytes <= markerBytes) {
      return prefixWithinBytes(line, this.#maxBytes);
    }
    return `${prefixWithinBytes(line, this.#maxBytes - markerBytes)}${LINE_TRUNCATION_MARKER}`;
  }

  #add(rawLine: string): void {
    const line = this.#capLineBytes(rawLine);
    if (this.#pending.length === 0) {
      this.#batchStartedAt = this.#timers.now();
    }
    this.#pending.push(line);
    this.#pendingBytes += Buffer.byteLength(line);
    if (this.#isBlocked()) {
      this.#enforceCaps();
      return;
    }
    if (
      this.#pending.length >= this.#maxLines ||
      this.#pendingBytes >= this.#maxBytes
    ) {
      this.#emit();
      return;
    }
    this.#armTimer();
  }

  #enforceCaps(): void {
    while (
      this.#pending.length > this.#maxLines ||
      this.#pendingBytes > this.#maxBytes
    ) {
      const dropped = this.#pending.shift();
      if (dropped === undefined) {
        return;
      }
      this.#pendingBytes -= Buffer.byteLength(dropped);
      this.#dropped += 1;
    }
  }

  #armTimer(): void {
    this.#cancelTimer();
    const untilMaxWait =
      this.#batchStartedAt + this.#maxWaitMs - this.#timers.now();
    const delay = Math.max(0, Math.min(this.#debounceMs, untilMaxWait));
    this.#timer = this.#timers.setTimeout(() => {
      this.#timer = undefined;
      this.flush();
    }, delay);
  }

  #cancelTimer(): void {
    if (this.#timer !== undefined) {
      this.#timers.clearTimeout(this.#timer);
      this.#timer = undefined;
    }
  }

  #emit(): void {
    this.#cancelTimer();
    const batch: LineWakeBatch = {
      droppedLineCount: this.#dropped,
      lines: this.#pending,
    };
    this.#pending = [];
    this.#pendingBytes = 0;
    this.#dropped = 0;
    this.#onBatch(batch);
  }
}
