// Architecture and invariants: docs/reference/self-profiling-harness.md
import "./perf-resolver.mjs";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync, writeSync } from "node:fs";
import { Session as InspectorSession } from "node:inspector/promises";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { evaluateFrameBudget } from "./budgets.mjs";
import { createHeadlessTuiSession } from "./headless-driver.mjs";

const REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const PROFILER_DIR = join(REPO_ROOT, "yolo-packs", "pi-profiler", "src");
const PROFILER_BIN = join(PROFILER_DIR, "pi-profiler");
const PROFILER_GO_BIN = join(PROFILER_DIR, "pi-profiler-go");

function isUnderTmp(targetPath) {
  const normalized = resolve(targetPath);
  return (
    normalized === "/tmp" ||
    normalized.startsWith("/tmp/") ||
    normalized === "/var/tmp" ||
    normalized.startsWith("/var/tmp/")
  );
}

/**
 * Resolve and validate the durable self-profiling root directory.
 * Refuses unset, relative, or /tmp paths.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function resolveSelfProfileRoot(env = process.env) {
  const durableDir = env.YOLO_DURABLE_DIR?.trim();
  if (!durableDir) {
    throw new Error("YOLO_DURABLE_DIR is required and must be an absolute path outside /tmp");
  }
  if (!isAbsolute(durableDir)) {
    throw new Error(`YOLO_DURABLE_DIR must be an absolute path, got: ${durableDir}`);
  }
  if (isUnderTmp(durableDir)) {
    throw new Error(`Refusing YOLO_DURABLE_DIR under /tmp: ${durableDir}`);
  }
  if (existsSync(durableDir)) {
    const real = realpathSync(durableDir);
    if (isUnderTmp(real)) {
      throw new Error(`Refusing YOLO_DURABLE_DIR resolving under /tmp: ${real}`);
    }
  }
  return join(durableDir, "pi-profiler", "self");
}

/**
 * Build the per-scenario artifact directory path under $YOLO_DURABLE_DIR/pi-profiler/self/.
 * @param {string} rootDir
 * @param {string} timestamp
 * @param {string} scenarioName
 * @returns {string}
 */
export function buildScenarioArtifactDir(rootDir, timestamp, scenarioName) {
  return join(rootDir, `${timestamp}-${scenarioName}`);
}

/**
 * Ensure ./pi-profiler-go exists, auto-building via `npm run build:profiler` if absent.
 * @returns {string} Path to the pi-profiler launcher script.
 */
export function ensureProfilerBinary() {
  if (!existsSync(PROFILER_GO_BIN)) {
    console.log("pi-profiler-go not found; building via `npm run build:profiler`...");
    const result = spawnSync("npm", ["run", "build:profiler"], {
      cwd: REPO_ROOT,
      stdio: "inherit",
    });
    if (result.status !== 0) {
      throw new Error(
        "Failed to build pi-profiler-go. Ensure `go` is installed and run `npm run build:profiler`.",
      );
    }
  }
  if (!existsSync(PROFILER_BIN)) {
    throw new Error(`pi-profiler launcher missing at ${PROFILER_BIN}`);
  }
  return PROFILER_BIN;
}

/**
 * Format top ranked hotspots from `pi-profiler report --json` output.
 * @param {object} report
 * @param {number} [limit]
 * @returns {string[]}
 */
export function formatHotspotSummary(report, limit = 5) {
  const frames = Array.isArray(report?.frames) ? report.frames.slice(0, limit) : [];
  if (frames.length === 0) {
    return ["  (no CPU samples captured)"];
  }
  return frames.map((frame, idx) => {
    const fn = frame.function || "(anonymous)";
    const pct = typeof frame.sample_percent === "number" ? `${frame.sample_percent.toFixed(1)}%` : "0.0%";
    const selfSamples = frame.self_samples ?? 0;
    const inclSamples = frame.inclusive_samples ?? 0;
    const loc = frame.url ? `${frame.url}:${frame.line ?? 0}` : "<native>";
    return `  #${idx + 1} ${fn} — ${pct} (self=${selfSamples}, incl=${inclSamples}) [${loc}]`;
  });
}

/**
 * Format the final Tier 2 summary table across all scenarios.
 * @param {Array<{ name: string, verdict: ReturnType<typeof evaluateFrameBudget>, report: any, artifactDir: string }>} results
 * @returns {string}
 */
export function formatVerdictTable(results) {
  const lines = [];
  lines.push("");
  lines.push("=== Tier 2 Self-Profiling Summary (60 FPS <= 16.6ms p95 / 30 FPS <= 33.3ms p95) ===");
  for (const item of results) {
    const { name, verdict, report, artifactDir } = item;
    const samples = report?.samples ?? 0;
    lines.push(
      `[${verdict.status.toUpperCase()}] ${name} | frames=${verdict.frameCount} | p95=${verdict.p95Ms ?? "n/a"}ms | p99=${verdict.p99Ms ?? "n/a"}ms | max=${verdict.maxMs ?? "n/a"}ms | jank=${verdict.jankCount} | stalls=${verdict.stallCount} | samples=${samples}`,
    );
    if (verdict.violations.length > 0) {
      lines.push(`  budget notes: ${verdict.violations.join("; ")}`);
    }
    lines.push(`  artifacts: ${artifactDir}`);
    lines.push(...formatHotspotSummary(report, 5));
  }
  return lines.join("\n");
}

export function countRecorderStalls(stallsPath) {
  if (!existsSync(stallsPath)) return { jank: 0, stalls: 0 };
  const raw = readFileSync(stallsPath, "utf8").trim();
  if (!raw) return { jank: 0, stalls: 0 };
  let jank = 0;
  let stalls = 0;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line);
      const ms = typeof rec.delayMs === "number" ? rec.delayMs : rec.durationMs;
      if (rec.kind === "event_loop_stall" || (typeof ms === "number" && ms >= 150)) {
        stalls++;
      } else if (rec.kind === "event_loop_jank" || (typeof ms === "number" && ms >= 50)) {
        jank++;
      }
    } catch {
      // Ignore malformed lines; pi-profiler reports them separately.
    }
  }
  return { jank, stalls };
}

async function runScenarioUnderInspector(scenarioName, { rootDir, timestamp, profilerBin }, buildSessionOptions, workloadFn) {
  writeSync(2, `[perf-profile] running ${scenarioName}...\n`);
  const artifactDir = buildScenarioArtifactDir(rootDir, timestamp, scenarioName);
  mkdirSync(artifactDir, { recursive: true, mode: 0o700 });

  const cpuprofilePath = join(artifactDir, `${scenarioName}.cpuprofile`);
  const stallsPath = join(artifactDir, "perf-stalls.jsonl");
  const capturePath = join(artifactDir, "capture.json");

  const prevLogDir = process.env.PI_PERF_LOG_DIR;
  process.env.PI_PERF_LOG_DIR = artifactDir;

  const frameTimingsMs = [];
  const inspector = new InspectorSession();
  inspector.connect();

  let profilerStarted = false;
  let requestedAt = new Date().toISOString();
  let headlessSession;

  try {
    headlessSession = await createHeadlessTuiSession(buildSessionOptions?.() ?? {});
    headlessSession.setFrameListener((durationMs) => {
      if (typeof durationMs === "number" && Number.isFinite(durationMs)) {
        frameTimingsMs.push(durationMs);
      }
    });

    await inspector.post("Profiler.enable");
    await inspector.post("Profiler.setSamplingInterval", { interval: 1000 });
    requestedAt = new Date().toISOString();
    await inspector.post("Profiler.start");
    profilerStarted = true;

    await workloadFn(headlessSession, frameTimingsMs);
  } finally {
    const stoppedAt = new Date().toISOString();
    try {
      if (profilerStarted) {
        const { profile } = await inspector.post("Profiler.stop");
        writeFileSync(cpuprofilePath, JSON.stringify(profile), { encoding: "utf8", mode: 0o600 });
        writeFileSync(
          capturePath,
          JSON.stringify(
            {
              record_version: 1,
              pid: process.pid,
              process_started_at: new Date(Date.now() - process.uptime() * 1000).toISOString(),
              process_start_basis: "wall-minus-uptime",
              capture_requested_at: requestedAt,
              capture_stopped_at: stoppedAt,
              wall_clock_basis: "request-bounds",
            },
            null,
            2,
          ),
          { encoding: "utf8", mode: 0o600 },
        );
      }
      await inspector.post("Profiler.disable").catch(() => {});
    } finally {
      inspector.disconnect();
    }

    if (!existsSync(stallsPath)) {
      writeFileSync(stallsPath, "", { encoding: "utf8", mode: 0o600 });
    }

    headlessSession?.setFrameListener(undefined);
    await headlessSession?.dispose();

    if (prevLogDir === undefined) {
      delete process.env.PI_PERF_LOG_DIR;
    } else {
      process.env.PI_PERF_LOG_DIR = prevLogDir;
    }
  }

  if (frameTimingsMs.length === 0) {
    throw new Error(`Scenario "${scenarioName}" rendered 0 frames`);
  }

  const reportRaw = execFileSync(
    profilerBin,
    ["report", cpuprofilePath, "--stalls", stallsPath, "--json", "--top", "10"],
    { encoding: "utf8" },
  );
  const report = JSON.parse(reportRaw);
  const { jank, stalls } = countRecorderStalls(stallsPath);
  const reportStalls = typeof report?.recorder?.stalls === "number" ? report.recorder.stalls : 0;
  const verdict = evaluateFrameBudget(frameTimingsMs, {
    recorderJankCount: jank,
    recorderStallCount: Math.max(stalls, reportStalls),
  });

  return { name: scenarioName, verdict, report, artifactDir };
}

async function main() {
  process.prependListener("uncaughtException", (err) => {
    writeSync(2, `[perf-profile] uncaughtException: ${err?.stack ?? err}\n`);
  });
  writeSync(2, "[perf-profile] starting\n");
  const rootDir = resolveSelfProfileRoot();
  mkdirSync(rootDir, { recursive: true, mode: 0o700 });
  const profilerBin = ensureProfilerBinary();
  const timestamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

  const { Markdown, Text } = await import("@earendil-works/pi-tui");
  const { getMarkdownTheme } = await import("@earendil-works/pi-coding-agent");
  const { SubagentFleetStatus } = await import("../../forks/pi-subagents/src/tui/fleet-status.ts");
  const { resolveModelDisplayName } = await import("../../forks/pi-subagents/src/matt-pi/fleet/model-names.ts");

  const results = [];

  // Scenario 1: idle-all-extensions
  results.push(
    await runScenarioUnderInspector("idle-all-extensions", { rootDir, timestamp, profilerBin }, undefined, async (session) => {
      await session.renderNow();
      await new Promise((r) => setTimeout(r, 1200));
      await session.renderNow();
    }),
  );

  // Scenario 2: heavy-real-transcript-typing-and-scroll
  results.push(
    await runScenarioUnderInspector(
      "heavy-real-transcript-typing-and-scroll",
      { rootDir, timestamp, profilerBin },
      undefined,
      async (session) => {
        const mdTheme = getMarkdownTheme();
        for (let i = 0; i < 300; i++) {
          if (i % 3 === 0) {
            session.chatContainer.addChild(
              new Markdown(
                `### Turn ${i}\n\n\`\`\`diff\n- const oldVal = ${i};\n+ const newVal = ${i + 1};\n\`\`\`\n`,
                1,
                0,
                mdTheme,
              ),
            );
          } else {
            session.chatContainer.addChild(
              new Text(`$ bash step ${i}: exit 0 (output line 1\noutput line 2)`, 1, 0),
            );
          }
        }
        await session.renderNow();

        for (let i = 0; i < 200; i++) {
          session.terminal.sendInput(String.fromCharCode(97 + (i % 26)));
          if (i % 20 === 0) {
            session.footer?.invalidate?.();
            await session.renderNow();
          }
        }
        for (let i = 0; i < 100; i++) {
          session.terminal.sendInput(i < 50 ? "\x1b[5~" : "\x1b[6~");
          if (i % 20 === 0) {
            await session.renderNow();
          }
        }
        await session.renderNow();
      },
    ),
  );

  // Scenario 3: subagent-fleet-and-supervisor
  results.push(
    await runScenarioUnderInspector(
      "subagent-fleet-and-supervisor",
      { rootDir, timestamp, profilerBin },
      undefined,
      async (session) => {
        const models = [
          "anthropic/claude-sonnet-4-6:high",
          "openai-codex/gpt-5.3-codex:medium",
          "google/gemini-2.5-pro:low",
          "deepseek/deepseek-r1:high",
        ];
        const runs = Array.from({ length: 20 }, (_, i) => ({
          runId: `run-${i}`,
          agent: `worker-${i % 4}`,
          model: models[i % models.length],
          status: i % 5 === 0 ? "completed" : "running",
          startedAt: 1_700_000_000_000 - i * 1000,
          task: `Inspect module ${i}`,
        }));
        const fakeState = {
          asyncRuns: new Map(runs.map((r) => [r.runId, r])),
          asyncJobs: new Map(runs.map((r) => [r.runId, { ...r, asyncId: r.runId }])),
          foregroundControls: new Map(),
          nestedRuns: new Map(),
          workflowRuns: new Map(),
          pendingRequests: new Map(),
          workflows: new Map(),
          getAsyncRuns: () => runs,
          getWorkflows: () => [],
          listActiveRuns: () => runs.filter((r) => r.status === "running"),
        };
        const fakeTheme = {
          fg: (_color, text) => text,
          bold: (text) => text,
          italic: (text) => text,
          dim: (text) => text,
        };
        const fleetWidget = new SubagentFleetStatus(fakeState, () => fakeTheme, {
          maxRows: 20,
          widgetEnabled: true,
        });
        await session.renderNow();

        try {
          for (let frame = 0; frame < 60; frame++) {
            for (const run of runs) {
              resolveModelDisplayName(run.model);
            }
            fleetWidget.invalidate?.();
            fleetWidget.render(120, fakeTheme);
            if (frame % 10 === 0) {
              await session.renderNow();
            }
          }
        } finally {
          fleetWidget.dispose?.();
        }
      },
    ),
  );

  // Scenario 4: streaming-and-turn-boundaries
  results.push(
    await runScenarioUnderInspector(
      "streaming-and-turn-boundaries",
      { rootDir, timestamp, profilerBin },
      () => ({
        turns: Array.from({ length: 3 }, (_, t) => ({
          chunks: [
            `# Turn ${t + 1} Summary\n\n`,
            "```ts\nexport function compute(x: number): number {\n  return x * 2;\n}\n```\n",
            "Completed turn with deterministic markdown and code blocks.",
          ],
        })),
      }),
      async (session) => {
        for (let i = 0; i < 3; i++) {
          await session.session.prompt(`Stream turn ${i + 1}`);
          await session.renderNow();
        }
      },
    ),
  );

  // Scenario 5: scroll-up-chaos-matrix
  results.push(
    await runScenarioUnderInspector(
      "scroll-up-chaos-matrix",
      { rootDir, timestamp, profilerBin },
      () => ({
        turns: [
          {
            chunks: [
              "Streaming chunk 1\n",
              "```js\nconsole.log('chaos matrix');\n```\n",
              "Streaming chunk 2\n",
            ],
          },
        ],
      }),
      async (session) => {
        const mdTheme = getMarkdownTheme();
        for (let i = 0; i < 80; i++) {
          session.chatContainer.addChild(
            i % 2 === 0
              ? new Markdown(`## Entry ${i}\n\nLine A\nLine B\n`, 1, 0, mdTheme)
              : new Text(`Tool output ${i}: ok`, 1, 0),
          );
        }
        await session.renderNow();

        session.transcriptScrollView?.scrollBy?.(-25);
        await session.renderNow();

        // Fire concurrent mutations while scrolled up.
        session.mode.showWarning?.("Concurrent warning during scroll-up");
        session.mode.showError?.("Concurrent error during scroll-up");
        session.mode.showStatus?.("Concurrent status during scroll-up");
        session.footer?.invalidate?.();
        await session.renderNow();

        await session.session.prompt("Trigger concurrent stream while scrolled up");
        await session.renderNow();

        for (const chunk of session.terminal.chunks) {
          if (chunk.includes("\x1b[3J")) {
            throw new Error("scroll-up-chaos-matrix emitted forbidden \\x1b[3J scrollback erase");
          }
        }

        session.transcriptScrollView?.scrollToEnd?.();
        await session.renderNow();
      },
    ),
  );

  console.log(formatVerdictTable(results));

  const strict = process.argv.includes("--strict") || process.env.PERF_PROFILE_STRICT === "1";
  const incomplete = results.filter((r) => r.verdict.status === "incomplete");
  const failed = results.filter((r) => r.verdict.status === "fail");
  if (incomplete.length > 0 || (strict && failed.length > 0)) {
    process.exitCode = 1;
  }
}

const isEntrypoint =
  process.argv[1] &&
  resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);

if (isEntrypoint) {
  main().catch((err) => {
    writeSync(2, `perf-profile failed: ${err?.stack ?? err}\n`);
    process.exit(1);
  });
}
