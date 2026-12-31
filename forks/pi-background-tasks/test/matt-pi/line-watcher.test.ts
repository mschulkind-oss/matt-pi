import { describe, expect, test } from "bun:test";

import {
  DEFAULT_LINE_DEBOUNCE_MS,
  DEFAULT_LINE_MAX_WAIT_MS,
  LINE_TRUNCATION_MARKER,
  LineWakeCoalescer,
  MAX_LINE_BUFFER_BYTES,
  MAX_PENDING_LINE_WAKE_BYTES,
  MAX_PENDING_LINE_WAKE_LINES,
  StdoutLineFramer,
  type LineWakeBatch,
  type LineWakeTimers,
} from "../../matt-pi/line-watcher.ts";

/** Manual clock: timers fire only when `advance` moves time past their deadline. */
const createClock = () => {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; callback: () => void }>();
  const adapter: LineWakeTimers = {
    now: () => now,
    setTimeout: (callback, ms) => {
      const id = nextId++;
      timers.set(id, { at: now + ms, callback });
      return id;
    },
    clearTimeout: (handle) => {
      timers.delete(handle as number);
    },
  };
  return {
    adapter,
    advance(ms: number) {
      const target = now + ms;
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= target)
          .sort(([, a], [, b]) => a.at - b.at)[0];
        if (!due) {
          break;
        }
        now = due[1].at;
        timers.delete(due[0]);
        due[1].callback();
      }
      now = target;
    },
    pendingTimerCount: () => timers.size,
  };
};

const chunk = (text: string): Buffer => Buffer.from(text, "utf8");

describe("StdoutLineFramer", () => {
  test("joins a line split across chunks and handles CRLF", () => {
    const framer = new StdoutLineFramer();
    expect(framer.push(chunk("hel"))).toEqual([]);
    expect(framer.push(chunk("lo\r\nwor"))).toEqual(["hello"]);
    expect(framer.push(chunk("ld\n"))).toEqual(["world"]);
  });

  test("ignores empty and whitespace-only lines", () => {
    const framer = new StdoutLineFramer();
    expect(framer.push(chunk("\n   \n\t\nkeep\n\r\n"))).toEqual(["keep"]);
  });

  test("keeps a multi-byte UTF-8 character split across chunks intact", () => {
    const framer = new StdoutLineFramer();
    const bytes = Buffer.from("é\n", "utf8");
    expect(framer.push(bytes.subarray(0, 1))).toEqual([]);
    expect(framer.push(bytes.subarray(1))).toEqual(["é"]);
  });

  test("truncates an overlong partial line with an explicit marker", () => {
    const framer = new StdoutLineFramer(8);
    expect(framer.push(chunk("0123456789abcdef\n"))).toEqual([
      `01234567${LINE_TRUNCATION_MARKER}`,
    ]);
  });

  test("uses the default line byte bound", () => {
    const framer = new StdoutLineFramer();
    const [line] = framer.push(chunk(`${"x".repeat(MAX_LINE_BUFFER_BYTES + 10)}\n`));
    expect(line?.endsWith(LINE_TRUNCATION_MARKER)).toBe(true);
    expect(Buffer.byteLength(line ?? "")).toBe(
      MAX_LINE_BUFFER_BYTES + LINE_TRUNCATION_MARKER.length
    );
  });

  test("end() emits an unterminated final line", () => {
    const framer = new StdoutLineFramer();
    framer.push(chunk("tail without newline"));
    expect(framer.end()).toEqual(["tail without newline"]);
    expect(framer.end()).toEqual([]);
  });
});

describe("LineWakeCoalescer timing", () => {
  test("batches a burst into one emission after the trailing debounce, without process exit", () => {
    const clock = createClock();
    const batches: LineWakeBatch[] = [];
    const coalescer = new LineWakeCoalescer({
      isBlocked: () => false,
      onBatch: (batch) => batches.push(batch),
      timers: clock.adapter,
    });

    coalescer.push(chunk("a\nb\n"));
    clock.advance(DEFAULT_LINE_DEBOUNCE_MS - 1);
    expect(batches).toHaveLength(0);
    coalescer.push(chunk("c\n"));
    clock.advance(DEFAULT_LINE_DEBOUNCE_MS - 1);
    expect(batches).toHaveLength(0);
    clock.advance(1);

    expect(batches).toEqual([{ droppedLineCount: 0, lines: ["a", "b", "c"] }]);
  });

  test("a continuous stream still flushes at the max wait from the first line", () => {
    const clock = createClock();
    const batches: LineWakeBatch[] = [];
    const coalescer = new LineWakeCoalescer({
      isBlocked: () => false,
      onBatch: (batch) => batches.push(batch),
      timers: clock.adapter,
    });

    // One line every 50 ms never leaves a 100 ms quiet gap, so only the max wait can flush.
    for (let t = 0; t < DEFAULT_LINE_MAX_WAIT_MS; t += 50) {
      coalescer.push(chunk(`line-${String(t)}\n`));
      clock.advance(50);
    }

    expect(batches).toHaveLength(1);
    expect(batches[0]?.lines).toHaveLength(DEFAULT_LINE_MAX_WAIT_MS / 50);
  });

  test("flushes immediately when the pending line cap is reached", () => {
    const clock = createClock();
    const batches: LineWakeBatch[] = [];
    const coalescer = new LineWakeCoalescer({
      isBlocked: () => false,
      onBatch: (batch) => batches.push(batch),
      timers: clock.adapter,
    });
    const lines = Array.from(
      { length: MAX_PENDING_LINE_WAKE_LINES },
      (_, index) => `n${String(index)}`
    ).join("\n");
    coalescer.push(chunk(`${lines}\n`));

    expect(batches).toHaveLength(1);
    expect(batches[0]?.lines).toHaveLength(MAX_PENDING_LINE_WAKE_LINES);
  });
});

describe("LineWakeCoalescer backpressure", () => {
  test("holds emission while an earlier wake is unobserved, then flushes once it is observed", () => {
    const clock = createClock();
    let blocked = true;
    const batches: LineWakeBatch[] = [];
    const coalescer = new LineWakeCoalescer({
      isBlocked: () => blocked,
      onBatch: (batch) => batches.push(batch),
      timers: clock.adapter,
    });

    coalescer.push(chunk("one\ntwo\n"));
    clock.advance(DEFAULT_LINE_MAX_WAIT_MS * 4);
    expect(batches).toHaveLength(0);
    expect(coalescer.pendingLineCount).toBe(2);
    expect(clock.pendingTimerCount()).toBe(0);

    blocked = false;
    coalescer.flush();
    expect(batches).toEqual([{ droppedLineCount: 0, lines: ["one", "two"] }]);
  });

  test("drops the oldest lines past the cap, counts them, and keeps the newest", () => {
    const clock = createClock();
    let blocked = false;
    const batches: LineWakeBatch[] = [];
    const coalescer = new LineWakeCoalescer({
      isBlocked: () => blocked,
      onBatch: (batch) => batches.push(batch),
      timers: clock.adapter,
    });

    // Blocked from the start: nothing emits, so every line past the cap is dropped.
    blocked = true;
    const total = MAX_PENDING_LINE_WAKE_LINES * 3 + 5;
    for (let index = 0; index < total; index += 1) {
      coalescer.push(chunk(`L${String(index)}\n`));
    }
    expect(batches).toHaveLength(0);
    expect(coalescer.pendingLineCount).toBe(MAX_PENDING_LINE_WAKE_LINES);

    blocked = false;
    coalescer.flush();
    const [batch] = batches;
    expect(batch?.lines).toHaveLength(MAX_PENDING_LINE_WAKE_LINES);
    expect(batch?.lines[0]).toBe(`L${String(total - MAX_PENDING_LINE_WAKE_LINES)}`);
    expect(batch?.lines.at(-1)).toBe(`L${String(total - 1)}`);
    expect(batch?.droppedLineCount).toBe(total - MAX_PENDING_LINE_WAKE_LINES);
  });

  test("bounds pending bytes as well as lines and reports the drops", () => {
    const clock = createClock();
    let blocked = true;
    const batches: LineWakeBatch[] = [];
    const coalescer = new LineWakeCoalescer({
      isBlocked: () => blocked,
      onBatch: (batch) => batches.push(batch),
      timers: clock.adapter,
    });
    const line = "x".repeat(4096);
    for (let index = 0; index < 8; index += 1) {
      coalescer.push(chunk(`${line}\n`));
    }

    expect(coalescer.pendingLineCount).toBe(MAX_PENDING_LINE_WAKE_BYTES / 4096);
    blocked = false;
    coalescer.flush();
    expect(batches[0]?.droppedLineCount).toBe(8 - MAX_PENDING_LINE_WAKE_BYTES / 4096);
  });

  test("finish() emits the tail even while blocked, and clear() drops it", () => {
    const clock = createClock();
    let blocked = true;
    const batches: LineWakeBatch[] = [];
    const coalescer = new LineWakeCoalescer({
      isBlocked: () => blocked,
      onBatch: (batch) => batches.push(batch),
      timers: clock.adapter,
    });
    coalescer.push(chunk("kept\n"));
    coalescer.finish();
    expect(batches).toEqual([{ droppedLineCount: 0, lines: ["kept"] }]);

    blocked = false;
    coalescer.push(chunk("discarded\n"));
    coalescer.clear();
    clock.advance(DEFAULT_LINE_MAX_WAIT_MS * 2);
    coalescer.flush();
    expect(batches).toHaveLength(1);
    expect(coalescer.pendingLineCount).toBe(0);
  });

  test("truncates a single line larger than maxBytes while blocked instead of emptying the buffer and dropping droppedLineCount", () => {
    const clock = createClock();
    let blocked = true;
    const batches: LineWakeBatch[] = [];
    const coalescer = new LineWakeCoalescer({
      isBlocked: () => blocked,
      onBatch: (batch) => batches.push(batch),
      timers: clock.adapter,
    });

    coalescer.push(chunk("earlier-1\nearlier-2\n"));
    const huge = "z".repeat(MAX_PENDING_LINE_WAKE_BYTES + 4096);
    coalescer.push(chunk(`${huge}\n`));

    expect(coalescer.pendingLineCount).toBe(1);
    blocked = false;
    coalescer.flush();

    expect(batches).toHaveLength(1);
    expect(batches[0]?.droppedLineCount).toBe(2);
    expect(batches[0]?.lines).toHaveLength(1);
    expect(Buffer.byteLength(batches[0]?.lines[0] ?? "")).toBeLessThanOrEqual(
      MAX_PENDING_LINE_WAKE_BYTES
    );
    expect(batches[0]?.lines[0]).toContain("[line truncated]");
  });
});
