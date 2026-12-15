import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSession } from "../parser";
import { readIndexLines } from "../index-lines";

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
