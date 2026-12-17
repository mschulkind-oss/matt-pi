import { execFile } from "node:child_process";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { buildGalleryHtml } from "./frame-to-svg.mjs";

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const GO_SRC_DIR = join(REPO_ROOT, "yolo-packs/pi-native-tui/src");
const TS_RUNNER_PATH = join(REPO_ROOT, "tools/storybook/ts-runner.mjs");
const DEFAULT_OUT = join(REPO_ROOT, "docs/storybook/index.html");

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

export async function buildStorybook({ outPath = DEFAULT_OUT } = {}) {
  const started = performance.now();
  const [goStories, tsStories] = await Promise.all([
    runGoStorybookRunner(),
    runTsStorybookRunner(),
  ]);
  const stories = [...goStories, ...tsStories];
  const html = buildGalleryHtml(stories);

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
    `storybook:build wrote ${summary.totalCount} stories (${summary.goCount} go, ${summary.tsCount} ts, ${summary.bytes} bytes) to ${summary.outPath} in ${summary.elapsedMs}ms`
  );
}
