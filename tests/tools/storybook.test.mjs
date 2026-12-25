import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { frameToSvg, graphemeWidth } from "../../tools/storybook/frame-to-svg.mjs";
import { buildHubHtml } from "../../tools/storybook/hub.mjs";
import { buildStorybook } from "../../tools/storybook/build.mjs";
import { collectTsStories } from "../../tools/storybook/ts-runner.mjs";
import {
  captureStorybookScreenshots,
  findChromiumBinary,
  resolveScreenshotOutDir,
} from "../../tools/storybook/screenshots.mjs";

test("frameToSvg renders SGR styles, background rects, ruler, and XML-escaped text", () => {
  const svg = frameToSvg({
    id: "test-1",
    title: "Test Frame",
    width: 120,
    rows: [
      {
        cells: [
          { ch: "<", fg: "#7aa2f7", bg: "#1a1e29", bold: true },
          { ch: "a", fg: "#7aa2f7", bg: "#1a1e29", bold: true },
          { ch: "&", fg: "#9ece6a", italic: true, underline: true, dim: true },
        ],
      },
    ],
  });

  assert.match(svg, /^<svg class="term" viewBox="0 0 \d+ \d+" xmlns="http:\/\/www\.w3\.org\/2000\/svg">/);
  assert.match(svg, /<rect[^>]*fill="#1a1e29"/);
  assert.match(svg, /font-weight="bold"/);
  assert.match(svg, /font-style="italic"/);
  assert.match(svg, /text-decoration="underline"/);
  assert.match(svg, /opacity="0\.62"/);
  assert.ok(svg.includes("&lt;a</tspan>"), "expected XML-escaped <a");
  assert.ok(svg.includes("&amp;</tspan>"), "expected XML-escaped &");
  assert.ok(svg.includes(">80</text>"));
  assert.ok(svg.includes(">120</text>"));
});

test("frameToSvg handles empty and zero-row frames cleanly", () => {
  for (const rows of [[], undefined]) {
    const svg = frameToSvg({ id: "empty", width: 80, rows });
    assert.match(svg, /^<svg class="term"/);
    assert.match(svg, /0 rows · empty frame/);
  }
});

test("frameToSvg advances column x-coordinates accurately for wide Unicode glyphs", () => {
  assert.equal(graphemeWidth("日"), 2);
  assert.equal(graphemeWidth("🚀"), 2);
  assert.equal(graphemeWidth("A"), 1);

  const svg = frameToSvg({
    id: "wide-glyphs",
    width: 80,
    rows: [
      {
        cells: [
          { ch: "日", w: 2, fg: "#d8dee9" },
          { ch: "|", w: 1, fg: "#7aa2f7" },
        ],
      },
    ],
  });

  // PAD_X = 14, CELL_W = 7.2 -> col 0 is x="14", col 2 (after width-2 glyph) is x="28.4"
  assert.ok(svg.includes(`<tspan x="14" fill="#d8dee9">日</tspan>`));
  assert.ok(svg.includes(`<tspan x="28.4" fill="#7aa2f7">|</tspan>`));
});

test("buildHubHtml emits self-contained HTML with tabs, status, width, canvas, and overlay controls", () => {
  const cell = (ch) => ({ ch });
  const svg = frameToSvg({ id: "h", width: 80, rows: [{ cells: [cell("H"), cell("i")] }] }, {
    overlay: [{ row: 0, col: 1, kind: "text" }],
  });
  const html = buildHubHtml([
    { tab: "compare", id: "c-1", title: "Compare 1", width: 80, status: "accepted", panels: [{ label: "Pi", svg }, { label: "Native", svg }], notes: ["palette-only-colors (palette-only): reason"] },
    { tab: "original", id: "o-1", title: "TS Story", width: 48, status: "n/a", panels: [{ label: "TS", svg }], notes: [] },
    { tab: "ours", id: "u-1", title: "PTY", width: 120, status: "n/a", panels: [{ label: "PTY", svg }], notes: [] },
  ]);

  assert.match(html, /^<!DOCTYPE html>/);
  for (const tab of ["compare", "original", "ours"]) {
    assert.ok(html.includes(`data-set="tab" data-group="tab" data-value="${tab}"`), `missing tab ${tab}`);
  }
  assert.ok(html.includes("Side-by-Side Compare"));
  assert.ok(html.includes("Original Pi Storybook"));
  assert.ok(html.includes("Our Pi Storybook"));
  for (const st of ["unexpected", "accepted", "identical"]) {
    assert.ok(html.includes(`data-set="status" data-group="status" data-value="${st}"`), `missing status chip ${st}`);
  }
  for (const w of ["48", "80", "120", "160"]) {
    assert.ok(html.includes(`data-set="width" data-group="width" data-value="${w}"`), `missing width ${w}`);
  }
  for (const c of ["warm", "black", "light"]) {
    assert.ok(html.includes(`data-set="canvas" data-group="canvas" data-value="${c}"`), `missing canvas ${c}`);
  }
  assert.ok(html.includes('data-set="overlay"'), "missing diff overlay toggle");
  assert.ok(html.includes('class="ov ov-text"'), "expected overlay rect for diff cell");
  const htmlNoSvgNs = html.replaceAll("http://www.w3.org/2000/svg", "");
  assert.ok(!/(src|href)\s*=\s*["']?https?:/i.test(htmlNoSvgNs), "expected zero external asset references");
  assert.ok(!/url\(\s*["']?https?:/i.test(htmlNoSvgNs), "expected zero external url() references");
  assert.ok(!htmlNoSvgNs.includes("<link ") && !htmlNoSvgNs.includes("@import"), "expected no external stylesheets");
});

test("storybook:build produces byte-identical HTML across repeated runs", async () => {
  const scratchBase = process.env.YOLO_DURABLE_DIR || tmpdir();
  const dir = mkdtempSync(join(scratchBase, "storybook-determinism-"));
  const outA = join(dir, "a.html");
  const outB = join(dir, "b.html");
  try {
    const resA = await buildStorybook({ outPath: outA });
    const resB = await buildStorybook({ outPath: outB });
    assert.ok(resA.goCount >= 10, `expected >=10 Go stories, got ${resA.goCount}`);
    assert.ok(resA.tsCount >= 8, `expected >=8 TS stories, got ${resA.tsCount}`);
    assert.equal(resA.totalCount, resB.totalCount);

    const htmlA = readFileSync(outA, "utf8");
    const htmlB = readFileSync(outB, "utf8");
    assert.equal(htmlA, htmlB, "expected byte-identical storybook output");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("collectTsStories renders STATUS_BAR_STORY_FIXTURES across 48/80/120/160 cols", async () => {
  const stories = await collectTsStories();
  const statusBarStories = stories.filter((s) => s.surface === "status-bar");
  assert.equal(statusBarStories.length, 16);
  for (const name of ["idle", "streaming-pills", "context-warning-92", "dirty-worktree"]) {
    for (const width of [48, 80, 120, 160]) {
      const found = statusBarStories.find((s) => s.id === `ts-footer-${name}-${width}`);
      assert.ok(found, `missing status-bar story for ${name} at ${width} cols`);
      assert.ok(found.rows.length >= 1, `expected non-empty rows for ${found.id}`);
    }
  }
});

// The repository root is wherever this checkout lives. The fallback must sit under it, even when that
// checkout is itself under /tmp (as in the gate's ephemeral clean checkouts).
const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));

test("screenshots.mjs resolves durable output dir (never /tmp) and fails cleanly when Chromium or HTML is absent", async () => {
  const outFromEnv = resolveScreenshotOutDir(undefined, { YOLO_DURABLE_DIR: "/var/durable/run1" });
  assert.equal(outFromEnv, "/var/durable/run1/storybook-png");
  assert.ok(!outFromEnv.startsWith("/tmp"));

  const outFallback = resolveScreenshotOutDir(undefined, {});
  assert.equal(outFallback, join(REPO_ROOT, ".yolo/durable/storybook-png"));

  assert.throws(
    () => findChromiumBinary({ chromiumBin: "/nonexistent/chromium-missing" }),
    /Headless Chromium binary "\/nonexistent\/chromium-missing" not found/
  );
  assert.throws(
    () => findChromiumBinary({ chromiumBin: "", candidates: ["nonexistent-chromium-xyz-123"] }),
    /Headless Chromium not found/
  );

  await assert.rejects(
    () => captureStorybookScreenshots({ htmlPath: "/nonexistent/storybook-index.html" }),
    /Storybook HTML not found/
  );
});
