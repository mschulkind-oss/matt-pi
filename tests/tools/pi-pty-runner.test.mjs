import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { richSessionLines, scenarioGroups, resolveOriginalPiCli, compactFrame } from "../../tools/storybook/pi-pty-runner.mjs";
import { buildPtyPairs } from "../../tools/storybook/build.mjs";

test("rich session fixture is valid JSONL with a session header and a tool round trip", () => {
  const lines = richSessionLines("/tmp/ws").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines[0].type, "session");
  assert.equal(lines[0].cwd, "/tmp/ws");
  assert.ok(lines.some((l) => l.message?.role === "toolResult"));
});

test("scenario groups cover startup, rich transcript, Ctrl+O, /model and /resume", () => {
  const names = scenarioGroups({ richPath: "/x.jsonl" }).flatMap((g) => g.steps.map((s) => s.name)).filter(Boolean);
  for (const n of ["01-startup-empty", "05-rich-transcript-all", "06-expanded-tools-and-diff", "03-model-picker-search", "04-resume-picker"]) {
    assert.ok(names.includes(n), n);
  }
});

test("resolveOriginalPiCli fails loudly when no CLI exists", () => {
  assert.throws(() => resolveOriginalPiCli({ env: {}, candidates: ["/nonexistent/cli.js"] }), /Original Pi CLI not found/);
});

test("compactFrame trims trailing blank cells and tags the surface", () => {
  const f = compactFrame({ id: "x", title: "t", surface: "native-tui", width: 3, height: 1, rows: [{ cells: [{ ch: "a" }, { ch: " " }, { ch: " " }] }] }, { theme: "dark" });
  assert.equal(f.surface, "original-pi");
  assert.deepEqual(f.rows[0].cells, [{ ch: "a" }]);
});

test("buildPtyPairs pairs by scenario id and width", () => {
  const pi = [{ id: "a", width: 120, rows: [] }, { id: "b", width: 120, rows: [] }];
  const native = [{ id: "a", width: 120, rows: [] }];
  const pairs = buildPtyPairs(pi, native);
  assert.equal(pairs[0].native, native[0]);
  assert.equal(pairs[1].native, null);
});
