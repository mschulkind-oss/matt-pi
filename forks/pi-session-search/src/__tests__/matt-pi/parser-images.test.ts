import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSession } from "../../parser";
import { readIndexLines } from "../../matt-pi/index-lines";

test("projection preserves quoted prose, key ordering, escapes and arbitrary read boundaries", () => {
  const dir = mkdtempSync(join(tmpdir(), "session-image-boundaries-"));
  const file = join(dir, "boundaries.jsonl");
  const entries = [
    { data: 'payload with escaped " quote and \\ and \n', text: '🧠 {"data":"literal prose"}', array: ["data", "keep"] },
    { a: { text: "é漢字", data: "A".repeat(512), type: "image" }, data: { nested: 42 } },
    { content: [{ type: "image", data: "more" }, { type: "text", text: "last" }] },
  ];
  const source = entries.map(e => JSON.stringify(e)).join("\r\n").replace('"data":', '"\\u0064ata" : ');
  const expected = JSON.parse(JSON.stringify(entries), (key, value) => key === "data" && typeof value === "string" ? "" : value);
  writeFileSync(file, '\uFEFF' + source);
  try {
    for (const size of [1, 2, 3, 7, 16, 31, 64, 127, 1024]) {
      const projected = [...readIndexLines(file, size)].map(line => JSON.parse(line.replace(/^\uFEFF/, "")));
      assert.deepEqual(projected, expected, `chunk size ${size}`);
    }
    writeFileSync(file, '{"bad":"unterminated\n' + JSON.stringify(entries[2]) + '\n{"partial":');
    const lines = [...readIndexLines(file, 3)];
    assert.equal(lines.length, 2); // valid row plus malformed trailing row (parser skips it)
    assert.deepEqual(JSON.parse(lines[0]!), expected[2]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("index parsing drops image data before JSON.parse, preserves text and metadata", () => {
  const dir = mkdtempSync(join(tmpdir(), "session-images-"));
  const file = join(dir, "images.jsonl");
  const payload = "A".repeat(8 * 1024 * 1024);
  const text = 'Unicode 🧠 and literal {"data":"keep this"} with \\ escapes';
  const entries = [
    { type: "session", id: "images", timestamp: "2026-10-09", cwd: "/images" },
    { type: "message", timestamp: "later", message: { role: "user", content: [
      { type: "image", data: payload, mimeType: "image/png" }, { type: "text", text },
      { data: payload, type: "image" },
    ] } },
    { type: "message", message: { role: "assistant", provider: "test", model: "test", content: [{ type: "text", text: "answer" }] } },
    { type: "message", message: { role: "toolResult", toolName: "read", details: { path: "/images/photo.png" }, content: [{ type: "image", data: payload }] } },
    { type: "session_info", name: "Image session" },
  ];
  writeFileSync(file, entries.map(e => JSON.stringify(e)).join("\n")); // no final newline
  const original = JSON.parse;
  let largestParse = 0;
  JSON.parse = (value, reviver) => {
    largestParse = Math.max(largestParse, String(value).length);
    assert.ok(String(value).length < 100_000, "image payload reached JSON.parse");
    return original(value, reviver);
  };
  try {
    const session = parseSession(file, false);
    assert.ok(session, "image-heavy session must remain indexable");
    assert.deepEqual(session.userMessages, [text]);
    assert.deepEqual(session.filesRead, ["/images/photo.png"]);
    assert.equal(session.assistantText, "answer\n");
    assert.equal(session.name, "Image session");
    assert.equal(session.endedAt, "later");
    assert.ok(largestParse < 1000);
  } finally {
    JSON.parse = original;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readIndexLines handles escapes, quotes, newlines, base64 dropping, and tail reads without scanning past count", () => {
  const dir = mkdtempSync(join(tmpdir(), "session-index-tail-"));
  const file = join(dir, "tail.jsonl");
  const base64 = "QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo0NTY3ODkw+/".repeat(40);
  const rows = [
    JSON.stringify({ type: "image", data: base64, note: 'escaped \\"quote\\" and \\\\ slash' }),
    '{"unterminated":"abc\n{"type":"text","data":"drop-me","ok":"after-newline"}',
    JSON.stringify({ empty: "", pair: ["", 'a"b'], tail: "end-without-newline" }),
  ];
  // 200+ bytes with chunkSize = 128 guarantees a full chunk followed by a tail read (count < chunkSize).
  writeFileSync(file, rows.join("\n"));

  const origIndexOf = Buffer.prototype.indexOf;
  const chunkSize = 128;
  const outOfBoundsScans: Array<{ len: number; offset: number }> = [];
  Buffer.prototype.indexOf = function (value: any, byteOffset?: any, encoding?: any) {
    const start = typeof byteOffset === "number" ? byteOffset : 0;
    const remaining = this.length - Math.max(0, start);
    // When scanning a chunk buffer directly, remaining can equal chunkSize even on a short tail read.
    if (this.length === chunkSize && remaining > 0 && start > 0) {
      outOfBoundsScans.push({ len: this.length, offset: start });
    }
    return origIndexOf.call(this, value, byteOffset, encoding);
  };

  try {
    const lines = [...readIndexLines(file, chunkSize)];
    assert.equal(lines.length, 3);
    assert.deepEqual(JSON.parse(lines[0]!), {
      type: "image",
      data: "",
      note: 'escaped \\"quote\\" and \\\\ slash',
    });
    assert.deepEqual(JSON.parse(lines[1]!), {
      type: "text",
      data: "",
      ok: "after-newline",
    });
    assert.deepEqual(JSON.parse(lines[2]!), {
      empty: "",
      pair: ["", 'a"b'],
      tail: "end-without-newline",
    });
    assert.deepEqual(outOfBoundsScans, [], "indexOf must be bounded via subarray, never scanning full chunkSize buffer");
  } finally {
    Buffer.prototype.indexOf = origIndexOf;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readIndexLines scans linearly on a 64 KiB chunk with thousands of short quoted strings", () => {
  const dir = mkdtempSync(join(tmpdir(), "session-index-scaling-"));
  const file = join(dir, "many-strings.jsonl");
  // ~64 KiB single line containing >4,000 short quoted strings.
  const items: string[] = [];
  let totalBytes = 2; // '[' and ']'
  let idx = 0;
  while (totalBytes < 63 * 1024) {
    const item = `"s${idx++}"`;
    items.push(item);
    totalBytes += item.length + 1;
  }
  const line = `[${items.join(",")}]\n`;
  writeFileSync(file, line);
  const fileBytes = Buffer.byteLength(line);
  assert.ok(items.length > 4000, `expected >4000 quoted strings, got ${items.length}`);
  assert.ok(fileBytes <= 64 * 1024, `expected <= 64 KiB, got ${fileBytes}`);

  const origIndexOf = Buffer.prototype.indexOf;
  let scannedBytes = 0;
  Buffer.prototype.indexOf = function (value: any, byteOffset?: any, encoding?: any) {
    const res = origIndexOf.call(this, value, byteOffset, encoding);
    const start = typeof byteOffset === "number" ? Math.max(0, byteOffset) : 0;
    scannedBytes += res >= 0 ? res - start + 1 : Math.max(0, this.length - start);
    return res;
  };

  try {
    const lines = [...readIndexLines(file, 64 * 1024)];
    assert.equal(lines.length, 1);
    assert.equal(lines[0], line.slice(0, -1));
    // O(count): at most 3 scans (34, 92, 10) over disjoint spans of the chunk.
    assert.ok(
      scannedBytes <= 3 * fileBytes,
      `expected O(count) <= ${3 * fileBytes} scanned bytes, got ${scannedBytes}`,
    );
  } finally {
    Buffer.prototype.indexOf = origIndexOf;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readIndexLines preserves string-valued data in custom entries", () => {
  const dir = mkdtempSync(join(tmpdir(), "session-custom-data-"));
  const file = join(dir, "custom.jsonl");
  const entries = [
    { type: "session", id: "custom-1", timestamp: "2026-10-09", cwd: "/proj" },
    { type: "message", message: { role: "user", content: [{ type: "text", text: "hi" }] } },
    { type: "custom", customType: "note", data: "searchable custom string payload" },
    { type: "message", message: { role: "user", content: [{ type: "image", data: "base64payload" }] } },
  ];
  writeFileSync(file, entries.map((e) => JSON.stringify(e)).join("\n"));
  try {
    const lines = [...readIndexLines(file)].map((l) => JSON.parse(l));
    assert.equal(lines[2].data, "searchable custom string payload");
    assert.equal(lines[3].message.content[0].data, "");

    const session = parseSession(file, false);
    assert.ok(session);
    assert.match(session.customText, /searchable custom string payload/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
