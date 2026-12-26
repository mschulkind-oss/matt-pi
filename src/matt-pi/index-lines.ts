import { openSync, readSync, closeSync } from "node:fs";

/**
 * Index-only JSONL projection. None of ParsedSession's extracted fields uses
 * string-valued `data` properties; image blocks store base64 there. Replace
 * those values with "" while reading, before allocating/parsing a JSON object.
 * Original session files and the transcript reader are deliberately untouched.
 *
 * Memory is proportional to one projected entry plus a 64 KiB read buffer,
 * not the session or its image payloads. Quoted text, escapes, UTF-8 split across
 * reads, key order, and data strings crossing reads are preserved correctly.
 */
export function* readIndexLines(file: string, chunkSize = 64 * 1024): Generator<string> {
  const fd = openSync(file, "r");
  const buf = Buffer.allocUnsafe(chunkSize);
  let parts: Buffer[] = [];
  let inString = false;
  let escaped = false;
  let dropping = false;
  let token: string | null = null;
  let lastString: string | null = null;
  let dataValue = false;
  const reset = () => {
    inString = escaped = dropping = dataValue = false;
    token = lastString = null;
  };
  const capture = (buf: Buffer, start: number, end: number) => {
    if (token !== null) {
      token = token.length + end - start <= 64 ? token + buf.toString("utf8", start, end) : null;
    }
  };
  try {
    while (true) {
      const count = readSync(fd, buf, 0, chunkSize, null);
      if (!count) break;
      let segment = 0;
      let i = 0;
      while (i < count) {
        if (inString) {
          if (escaped) {
            if (buf[i] === 10) { // malformed JSONL: recover at the next line
              parts = []; segment = ++i; reset(); continue;
            }
            capture(buf, i, i + 1);
            escaped = false; i++; continue;
          }
          // Native scans skip long base64 spans without a JS visit per byte.
          let end = count;
          const quote = buf.subarray(i, count).indexOf(34);
          if (quote >= 0) end = i + quote;
          for (const byte of [92, 10]) {
            if (end <= i) break;
            const found = buf.subarray(i, end).indexOf(byte);
            if (found >= 0) end = i + found;
          }
          capture(buf, i, end);
          i = end;
          if (i === count) break;
          const byte = buf[i]!;
          if (byte === 10) { parts = []; segment = ++i; reset(); continue; }
          capture(buf, i, i + 1);
          if (byte === 92) { escaped = true; i++; continue; }
          inString = false;
          lastString = dropping ? null : token;
          if (dropping) segment = i; // retain only the closing quote
          dropping = false;
          i++;
          continue;
        }
        const byte = buf[i]!;
        if (byte === 10) {
          if (segment < i) parts.push(Buffer.from(buf.subarray(segment, i)));
          yield Buffer.concat(parts).toString("utf8");
          parts = []; segment = ++i; reset(); continue;
        }
        if (byte === 34) {
          inString = true;
          dropping = dataValue;
          token = dropping ? null : '"';
          lastString = null;
          dataValue = false;
          if (dropping) {
            parts.push(Buffer.from(buf.subarray(segment, i + 1))); // retain opening quote
            segment = i + 1;
          }
        } else if (byte === 58) {
          dataValue = lastString === '"data"';
          if (!dataValue && lastString?.includes("\\")) {
            try { dataValue = JSON.parse(lastString) === "data"; } catch { /* malformed entry */ }
          }
          lastString = null;
        } else if (byte !== 32 && byte !== 9 && byte !== 13) {
          dataValue = false;
          lastString = null;
        }
        i++;
      }
      if (!dropping && segment < count) parts.push(Buffer.from(buf.subarray(segment, count)));
    }
    if (parts.length && !inString) yield Buffer.concat(parts).toString("utf8");
  } finally {
    closeSync(fd);
  }
}
