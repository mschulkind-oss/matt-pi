import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { frameToSvg } from "./frame-to-svg.mjs";
import { buildHubHtml } from "./hub.mjs";
import { buildFramePairs, diffFrames, readAcceptedDiffs } from "./diff.mjs";
import { DEFAULT_OUT as PI_PTY_FRAMES_PATH } from "./pi-pty-runner.mjs";

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const GO_SRC_DIR = join(REPO_ROOT, "yolo-packs/pi-native-tui/src");
const TS_RUNNER_PATH = join(REPO_ROOT, "tools/storybook/ts-runner.mjs");
const DEFAULT_OUT = join(REPO_ROOT, "docs/storybook/index.html");
const PTY_FRAMES_PATH = join(REPO_ROOT, "tools/storybook/pty-frames.json");
const FIXTURES_PATH = join(REPO_ROOT, "tools/native-tui-compare-fixtures.json");

async function runGoStorybookRunner() {
  const { stdout } = await execFileAsync(
    "go",
    ["run", "-mod=vendor", "./cmd/storybook-runner"],
    {
      cwd: GO_SRC_DIR,
      env: { ...process.env, GOPROXY: "off" },
      maxBuffer: 32 * 1024 * 1024,
    }
  );
  const parsed = JSON.parse(stdout);
  if (!Array.isArray(parsed)) {
    throw new Error("Go storybook-runner did not emit a JSON array");
  }
  return parsed;
}

async function runTsStorybookRunner() {
  const { stdout } = await execFileAsync(
    process.execPath,
    [TS_RUNNER_PATH],
    {
      cwd: REPO_ROOT,
      env: process.env,
      maxBuffer: 32 * 1024 * 1024,
    }
  );
  const parsed = JSON.parse(stdout);
  if (!Array.isArray(parsed)) {
    throw new Error("TS storybook-runner did not emit a JSON array");
  }
  return parsed;
}

/** Tier A transcript fixtures x 80/120/160 cols: Pi and native frames, diffed cell by cell. */
async function collectTranscriptPairs() {
  const { collectFormatterResults } = await import(
    pathToFileURL(join(REPO_ROOT, "tools/native-tui-compare.mjs")).href
  );
  const { tsResults, goResults } = await collectFormatterResults(FIXTURES_PATH);
  const rules = readAcceptedDiffs();
  return buildFramePairs(tsResults, goResults).map((pair) => {
    const diff = diffFrames(pair.pi, pair.native, { rules, frameId: pair.id, width: pair.width });
    return { pair, diff };
  });
}

/** Full-screen pi-native-tui PTY captures committed by `npm run storybook:pty-frames`. */
function loadPtyFrames() {
  let frames;
  try {
    frames = JSON.parse(readFileSync(PTY_FRAMES_PATH, "utf8"));
  } catch (err) {
    throw new Error(
      `missing ${PTY_FRAMES_PATH} (${err.code || err.message}); regenerate with npm run storybook:pty-frames`
    );
  }
  if (!Array.isArray(frames)) throw new Error("pty-frames.json must be a JSON array");
  return frames;
}

/** Original Pi full-screen PTY captures committed by `npm run storybook:pi-pty-frames`. */
function loadPiPtyFrames() {
  let frames;
  try {
    frames = JSON.parse(readFileSync(PI_PTY_FRAMES_PATH, "utf8"));
  } catch (err) {
    throw new Error(
      `missing ${PI_PTY_FRAMES_PATH} (${err.code || err.message}); regenerate with npm run storybook:pi-pty-frames`
    );
  }
  if (!Array.isArray(frames)) throw new Error("pi-pty-frames.json must be a JSON array");
  return frames;
}

/** Pairs each Original Pi PTY frame with the pi-native-tui frame of the same scenario id and width. */
export function buildPtyPairs(piFrames, nativeFrames) {
  return piFrames.map((pi) => {
    const width = Number(pi.width) || 120;
    const native = nativeFrames.find((f) => f.id === pi.id && (Number(f.width) || 120) === width) ?? null;
    return { id: pi.id, width, pi, native };
  });
}

function ruleNotes(diff) {
  const notes = [
    `${diff.diffCount} differing cell(s), ${diff.unexpectedCount} unexpected`,
  ];
  for (const r of diff.reasons) notes.push(`${r.ruleId} (${r.class}): ${r.reason}`);
  return notes;
}

export function buildHubCards({ transcript, stories, ptyFrames, piPtyFrames = [], rules = [] }) {
  const cards = [];

  for (const { pair, diff } of transcript) {
    const label = `${pair.id} @${pair.width}`;
    const overlay = diff.diffs;
    cards.push({
      tab: "compare",
      id: `compare-${pair.id}-${pair.width}`,
      title: label,
      width: pair.width,
      status: diff.status,
      meta: "Pi vs native",
      panels: [
        { label: "Original Pi (TS)", svg: frameToSvg(pair.pi, { overlay }) },
        { label: "Our Pi (pi-native-tui Go)", svg: frameToSvg(pair.native, { overlay }) },
      ],
      notes: ruleNotes(diff),
    });
    cards.push({
      tab: "original",
      id: `original-${pair.id}-${pair.width}`,
      title: label,
      width: pair.width,
      status: diff.status,
      meta: "transcript",
      panels: [{ label: "Original Pi (TS)", svg: frameToSvg(pair.pi) }],
      notes: [],
    });
    cards.push({
      tab: "ours",
      id: `ours-${pair.id}-${pair.width}`,
      title: label,
      width: pair.width,
      status: diff.status,
      meta: "transcript",
      panels: [{ label: "Our Pi (pi-native-tui Go)", svg: frameToSvg(pair.native) }],
      notes: [],
    });
  }

  // Semantic primitive stories share an id across the Go and TS runners; pair
  // them into side-by-side compare cards so the diff is visible and counted.
  const tsStoriesById = new Map(stories.filter((s) => s.runtime !== "go").map((s) => [s.id, s]));
  for (const story of stories) {
    const tsTwin = story.runtime === "go" ? tsStoriesById.get(story.id) : undefined;
    if (tsTwin) {
      const sizeW = Number(story.width) || 80;
      const diff = diffFrames(tsTwin, story, { rules, frameId: story.id, width: sizeW });
      cards.push({
        tab: "compare",
        id: `compare-${story.id}`,
        title: story.title || story.id,
        width: String(sizeW),
        status: diff.status,
        meta: "semantic primitive · Pi vs native",
        panels: [
          { label: `Original Pi (TS) · ${tsTwin.title || story.id}`, svg: frameToSvg(tsTwin, { overlay: diff.diffs }) },
          { label: `Our Pi (pi-native-tui Go) · ${story.title || story.id}`, svg: frameToSvg(story, { overlay: diff.diffs }) },
        ],
        notes: ruleNotes(diff),
      });
      continue;
    }
    const tab = story.runtime === "go" ? "ours" : "original";
    const sizeW = Number(story.width) || 80;
    cards.push({
      tab,
      id: `story-${story.id}`,
      title: story.title || story.id,
      width: String(sizeW),
      status: "n/a",
      meta: `${story.runtime || "go"} · ${story.state || "idle"}`,
      panels: [{ label: story.title || story.id, svg: frameToSvg(story) }],
      notes: story.note ? [story.note] : [],
    });
  }

  for (const { id, width, pi, native } of buildPtyPairs(piPtyFrames, ptyFrames)) {
    const label = `${id} @${width}`;
    const label2 = `Original Pi full-screen (${id})`;
    if (native) {
      const diff = diffFrames(pi, native, { rules, frameId: id, width });
      cards.push({
        tab: "compare",
        id: `compare-pty-${id}-${width}`,
        title: label,
        width: String(width),
        status: diff.status,
        meta: "PTY full-screen · Pi vs native",
        panels: [
          { label: "Original Pi (TS) full-screen", svg: frameToSvg(pi, { overlay: diff.diffs }) },
          { label: "Our Pi (pi-native-tui Go) full-screen", svg: frameToSvg(native, { overlay: diff.diffs }) },
        ],
        notes: ruleNotes(diff),
      });
    }
    cards.push({
      tab: "original",
      id: `original-pty-${id}-${width}`,
      title: label,
      width: String(width),
      status: "n/a",
      meta: `PTY ${width}×${pi.height ?? pi.rows.length} dark`,
      panels: [{ label: label2, svg: frameToSvg(pi) }],
      notes: native ? [] : ["no pi-native-tui frame for this scenario"],
    });
  }

  for (const frame of ptyFrames) {
    const width = Number(frame.width) || 120;
    cards.push({
      tab: "ours",
      id: `pty-${frame.id}`,
      title: frame.id,
      width: String(width),
      status: "n/a",
      meta: `PTY ${width}×${frame.height ?? frame.rows.length} ${frame.theme || "dark"}`,
      panels: [{ label: frame.title || frame.id, svg: frameToSvg(frame) }],
      notes: [],
    });
  }

  return cards;
}

export async function buildStorybook({ outPath = DEFAULT_OUT, fast = false } = {}) {
  const started = performance.now();
  const [goStories, tsStories, transcript] = await Promise.all([
    runGoStorybookRunner(),
    runTsStorybookRunner(),
    collectTranscriptPairs(),
  ]);
  const stories = [...goStories, ...tsStories];
  const ptyFrames = loadPtyFrames();
  const piPtyFrames = fast ? [] : loadPiPtyFrames();
  const rules = readAcceptedDiffs();
  const cards = buildHubCards({ transcript, stories, ptyFrames, piPtyFrames, rules });
  const html = buildHubHtml(cards, { title: "matt-pi Visual Parity Storybook" });

  const absOut = resolve(outPath);
  mkdirSync(dirname(absOut), { recursive: true });
  const tmpOut = `${absOut}.tmp-${process.pid}`;
  writeFileSync(tmpOut, html, "utf8");
  renameSync(tmpOut, absOut);

  return {
    outPath: absOut,
    goCount: goStories.length,
    tsCount: tsStories.length,
    totalCount: stories.length,
    transcriptCount: transcript.length,
    ptyCount: ptyFrames.length,
    piPtyCount: piPtyFrames.length,
    cardCount: cards.length,
    bytes: Buffer.byteLength(html, "utf8"),
    elapsedMs: Math.round(performance.now() - started),
  };
}

function parseOutArg(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--out" && argv[i + 1]) {
      return argv[i + 1];
    }
    if (argv[i].startsWith("--out=")) {
      return argv[i].slice("--out=".length);
    }
  }
  return DEFAULT_OUT;
}

const isCli =
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url;

if (isCli) {
  const outPath = parseOutArg(process.argv.slice(2));
  const fast = process.argv.slice(2).includes("--fast");
  const summary = await buildStorybook({ outPath, fast });
  console.log(
    `storybook:build wrote ${summary.cardCount} cards (${summary.totalCount} stories: ${summary.goCount} go, ${summary.tsCount} ts; ${summary.transcriptCount} transcript pairs; ${summary.ptyCount} PTY frames; ${summary.piPtyCount} Original Pi PTY frames${fast ? " (--fast: skipped)" : ""}; ${summary.bytes} bytes) to ${summary.outPath} in ${summary.elapsedMs}ms`
  );
}
