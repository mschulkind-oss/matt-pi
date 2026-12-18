import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { frameToSvg } from "./frame-to-svg.mjs";
import { buildHubHtml } from "./hub.mjs";
import { buildFramePairs, diffFrames, readAcceptedDiffs } from "./diff.mjs";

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

function ruleNotes(diff) {
  const notes = [
    `${diff.diffCount} differing cell(s), ${diff.unexpectedCount} unexpected`,
  ];
  for (const r of diff.reasons) notes.push(`${r.ruleId} (${r.class}): ${r.reason}`);
  return notes;
}

export function buildHubCards({ transcript, stories, ptyFrames }) {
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

  for (const story of stories) {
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

export async function buildStorybook({ outPath = DEFAULT_OUT } = {}) {
  const started = performance.now();
  const [goStories, tsStories, transcript] = await Promise.all([
    runGoStorybookRunner(),
    runTsStorybookRunner(),
    collectTranscriptPairs(),
  ]);
  const stories = [...goStories, ...tsStories];
  const ptyFrames = loadPtyFrames();
  const cards = buildHubCards({ transcript, stories, ptyFrames });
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
  const summary = await buildStorybook({ outPath });
  console.log(
    `storybook:build wrote ${summary.cardCount} cards (${summary.totalCount} stories: ${summary.goCount} go, ${summary.tsCount} ts; ${summary.transcriptCount} transcript pairs; ${summary.ptyCount} PTY frames; ${summary.bytes} bytes) to ${summary.outPath} in ${summary.elapsedMs}ms`
  );
}
