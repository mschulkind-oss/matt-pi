import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const DEFAULT_HTML = join(REPO_ROOT, "docs/storybook/index.html");
const DEFAULT_CANDIDATES = [
  "chromium",
  "chromium-browser",
  "google-chrome",
  "google-chrome-stable",
];

export function resolveScreenshotOutDir(outArg, env = process.env) {
  if (outArg) {
    return resolve(outArg);
  }
  const durableBase = env.YOLO_DURABLE_DIR || join(REPO_ROOT, ".yolo/durable");
  return join(resolve(durableBase), "storybook-png");
}

function resolveExecutable(candidate) {
  if (!candidate) return null;
  if (candidate.includes("/")) {
    return existsSync(candidate) ? candidate : null;
  }
  try {
    const resolved = execFileSync("which", [candidate], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return resolved || null;
  } catch {
    return null;
  }
}

export function findChromiumBinary({
  chromiumBin = process.env.CHROMIUM_BIN,
  candidates = DEFAULT_CANDIDATES,
} = {}) {
  if (chromiumBin !== undefined && chromiumBin !== "") {
    const resolved = resolveExecutable(chromiumBin);
    if (resolved) return resolved;
    throw new Error(
      `Headless Chromium binary "${chromiumBin}" not found. Install Chromium or set CHROMIUM_BIN to a valid executable.`
    );
  }

  for (const name of candidates) {
    const resolved = resolveExecutable(name);
    if (resolved) return resolved;
  }

  throw new Error(
    `Headless Chromium not found (tried: ${candidates.join(", ")}). Install Chromium or set CHROMIUM_BIN=/path/to/chromium to capture storybook PNGs.`
  );
}

export async function captureStorybookScreenshots({
  htmlPath = DEFAULT_HTML,
  outDir,
  chromiumBin,
  viewports = [{ name: "gallery-desktop", width: 1440, height: 2400 }],
} = {}) {
  const absHtml = resolve(htmlPath);
  if (!existsSync(absHtml)) {
    throw new Error(
      `Storybook HTML not found at ${absHtml}. Run "npm run storybook:build" first.`
    );
  }

  const bin = findChromiumBinary({ chromiumBin });
  const absOutDir = resolveScreenshotOutDir(outDir);
  mkdirSync(absOutDir, { recursive: true });

  const fileUrl = pathToFileURL(absHtml).href;
  const files = [];

  for (const vp of viewports) {
    const outFile = join(absOutDir, `${vp.name}.png`);
    await execFileAsync(
      bin,
      [
        "--headless",
        "--no-sandbox",
        "--disable-gpu",
        "--disable-dev-shm-usage",
        "--hide-scrollbars",
        `--screenshot=${outFile}`,
        `--window-size=${vp.width},${vp.height}`,
        fileUrl,
      ],
      {
        cwd: REPO_ROOT,
        maxBuffer: 16 * 1024 * 1024,
      }
    );

    if (!existsSync(outFile) || statSync(outFile).size === 0) {
      throw new Error(`Chromium exited without writing screenshot: ${outFile}`);
    }
    files.push({
      name: vp.name,
      path: outFile,
      bytes: statSync(outFile).size,
      width: vp.width,
      height: vp.height,
    });
  }

  return {
    htmlPath: absHtml,
    outDir: absOutDir,
    chromiumBin: bin,
    files,
  };
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--html" && argv[i + 1]) opts.htmlPath = argv[++i];
    else if (arg.startsWith("--html=")) opts.htmlPath = arg.slice("--html=".length);
    else if (arg === "--out" && argv[i + 1]) opts.outDir = argv[++i];
    else if (arg.startsWith("--out=")) opts.outDir = arg.slice("--out=".length);
    else if (arg === "--chromium" && argv[i + 1]) opts.chromiumBin = argv[++i];
    else if (arg.startsWith("--chromium=")) opts.chromiumBin = arg.slice("--chromium=".length);
  }
  return opts;
}

const isCli =
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url;

if (isCli) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const result = await captureStorybookScreenshots(opts);
    for (const f of result.files) {
      console.log(
        `storybook:screenshots wrote ${f.path} (${f.bytes} bytes, ${f.width}x${f.height}) via ${result.chromiumBin}`
      );
    }
  } catch (err) {
    console.error(`storybook:screenshots error: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
