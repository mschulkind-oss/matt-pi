#!/usr/bin/env node
// Architecture and invariants: docs/reference/self-profiling-harness.md
/**
 * Run unit-test suites across the five fork snapshots under Node 24 without
 * requiring duplicate node_modules installs in the container.
 *
 * Uses tests/helpers/pi-sdk-resolver.mjs via NODE_OPTIONS so both top-level
 * test processes and spawned child node processes resolve shared packages from
 * local fork installs (`~/.local/share/pi-fork/node_modules`,
 * `~/.pi/agent/yolo-patched/<fork>/node_modules`) when a fork lacks its own install.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const RESOLVER_PATH = join(REPO_ROOT, "tests/helpers/pi-sdk-resolver.mjs");
const BUN_PRELOAD_PATH = join(REPO_ROOT, "tests/helpers/pi-sdk-bun-preload.mjs");

function resolveBunBinary() {
  for (const candidate of ["/mise/installs/bun/latest/bin/bun"]) {
    if (existsSync(candidate)) return candidate;
  }
  return hasBinary("bun") ? "bun" : null;
}

function printHelp() {
  console.log(`Usage: node tools/run-fork-units.mjs [options]

Run unit-test suites across forks/pi, forks/pi-subagents, forks/pi-automode,
forks/pi-background-tasks, and forks/pi-extensions without adding them to
default \`npm test\`.

Options:
  --fork <name>   Run only the named fork (repeatable).
  --list          List configured fork unit suites and exit.
  --dry-run       Print commands that would run without executing them.
  -h, --help      Show this help text.
`);
}

export function parseArgs(argv) {
  const forks = [];
  let list = false;
  let dryRun = false;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--list") {
      list = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--fork") {
      const value = argv[++i];
      if (!value) throw new Error("--fork requires a fork name");
      forks.push(value);
    } else if (arg.startsWith("--fork=")) {
      forks.push(arg.slice("--fork=".length));
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { forks, list, dryRun, help };
}

function realHomes() {
  const homes = new Set();
  if (homedir()) homes.add(homedir());
  try {
    const pwHome = userInfo().homedir;
    if (pwHome) homes.add(pwHome);
  } catch {}
  return [...homes];
}

function findPiForkNodeModules() {
  for (const home of realHomes()) {
    const candidate = join(home, ".local/share/pi-fork/node_modules");
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function canResolveFrom(pkg, fromDir) {
  try {
    const req = createRequire(join(fromDir, "package.json"));
    req.resolve(pkg);
    return true;
  } catch {
    return false;
  }
}

function resolveVitestPackage(codingAgentDir) {
  const candidates = [codingAgentDir];
  const gitCommon = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
    cwd: codingAgentDir,
    encoding: "utf8",
  });
  if (gitCommon.status === 0 && gitCommon.stdout.trim()) {
    const commonRoot = dirname(gitCommon.stdout.trim());
    const mainCodingAgent = join(commonRoot, "forks", "pi", "packages", "coding-agent");
    if (mainCodingAgent !== codingAgentDir && existsSync(join(mainCodingAgent, "package.json"))) {
      candidates.push(mainCodingAgent);
    }
  }
  let lastErr;
  for (const dir of candidates) {
    try {
      return createRequire(join(dir, "package.json")).resolve("vitest/package.json");
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(
    `vitest is not installed for ${codingAgentDir}; run \`npm ci --ignore-scripts\` in forks/pi (${lastErr?.message})`,
  );
}

function hasBinary(cmd) {
  const res = spawnSync("which", [cmd], { stdio: "ignore" });
  return res.status === 0;
}

function hasPackageInRoots(pkg, forkDir) {
  if (canResolveFrom(pkg, forkDir)) return true;
  for (const home of realHomes()) {
    if (existsSync(join(home, ".local/share/pi-fork/node_modules", pkg, "package.json"))) return true;
    const patchedDir = join(home, ".pi/agent/yolo-patched");
    if (existsSync(patchedDir)) {
      for (const entry of readdirSync(patchedDir, { withFileTypes: true })) {
        if (entry.isDirectory() && existsSync(join(patchedDir, entry.name, "node_modules", pkg, "package.json"))) {
          return true;
        }
      }
    }
  }
  return false;
}

export function buildNodeOptions(existing = process.env.NODE_OPTIONS ?? "") {
  const flag = `--import ${RESOLVER_PATH}`;
  if (existing.includes(RESOLVER_PATH)) return existing;
  return existing.trim() ? `${existing.trim()} ${flag}` : flag;
}

function collectTuiTests(tuiDir) {
  const testDir = join(tuiDir, "test");
  const files = readdirSync(testDir)
    .filter((name) => name.endsWith(".test.ts"))
    .sort()
    .map((name) => `test/${name}`);
  const hasXterm = canResolveFrom("@xterm/headless", tuiDir);
  return files.filter((rel) => {
    const content = readFileSync(join(tuiDir, rel), "utf8");
    if (!hasXterm && content.includes("virtual-terminal")) return false;
    // Always exclude vitest-only specs because this runner invokes `node --test`.
    if (/from\s+["']vitest["']/.test(content)) return false;
    return true;
  });
}

export function discoverSuites() {
  const suites = [];
  const piForkModules = findPiForkNodeModules();

  // 1. forks/pi
  const piDir = join(REPO_ROOT, "forks/pi");
  const tuiDir = join(piDir, "packages/tui");
  suites.push({
    fork: "pi",
    name: "pi/packages/tui",
    cwd: tuiDir,
    cmd: "node",
    args: ["--experimental-strip-types", "--test", "--test-reporter=dot", ...collectTuiTests(tuiDir)],
    reason: null,
  });

  const codingAgentDir = join(piDir, "packages/coding-agent");
  suites.push({
    fork: "pi",
    name: "pi/packages/coding-agent-rpc",
    cwd: codingAgentDir,
    cmd: "node",
    args: ["--experimental-strip-types", "--test", "--test-reporter=dot", "test/rpc-ui-bridge.test.ts"],
    reason: null,
  });
  // vitest-only spec: run through the repo-local vitest entry point, not node --test.
  const vitestEntry = join(
    dirname(resolveVitestPackage(codingAgentDir)),
    "vitest.mjs",
  );
  suites.push({
    fork: "pi",
    name: "pi/packages/coding-agent-rpc-ui-protocol",
    cwd: codingAgentDir,
    cmd: "node",
    args: [vitestEntry, "--run", "--configLoader", "native", "test/rpc-ui-protocol.test.ts"],
    reason: null,
  });
  suites.push({
    fork: "pi",
    name: "pi/packages/coding-agent-cached-compaction-telemetry",
    cwd: codingAgentDir,
    cmd: "node",
    args: ["--experimental-strip-types", "--test", "--test-reporter=dot", "test/cached-compaction-telemetry.test.ts"],
    reason: null,
  });

  suites.push({
    fork: "pi",
    name: "pi/packages/coding-agent-cached-compaction-planner",
    cwd: REPO_ROOT,
    cmd: "node",
    args: [
      "--experimental-strip-types",
      "--import",
      "./tests/helpers/pi-sdk-resolver.mjs",
      "--test",
      "--test-reporter=dot",
      "forks/pi/packages/coding-agent/test/cached-compaction-planner.test.ts",
    ],
    reason: null,
  });
  suites.push({
    fork: "pi",
    name: "pi/packages/coding-agent-cached-compaction-session",
    cwd: REPO_ROOT,
    cmd: "node",
    args: [
      "--experimental-strip-types",
      "--import",
      "./tests/helpers/pi-sdk-resolver.mjs",
      "--test",
      "--test-reporter=dot",
      "forks/pi/packages/coding-agent/test/cached-compaction-session.test.ts",
    ],
    reason: null,
  });

  suites.push({
    fork: "pi",
    name: "pi/packages/coding-agent-semantic-surface",
    cwd: REPO_ROOT,
    cmd: "node",
    args: [
      "--experimental-strip-types",
      "--import",
      "./tests/helpers/pi-sdk-resolver.mjs",
      "--test",
      "--test-reporter=dot",
      "forks/pi/packages/coding-agent/test/semantic-surface.test.ts",
    ],
    reason: null,
  });

  const piScriptsReady = canResolveFrom("typescript", piDir) && existsSync(join(piDir, "node_modules/pnpm/bin/pnpm.mjs"));
  suites.push({
    fork: "pi",
    name: "pi/scripts",
    cwd: piDir,
    cmd: "node",
    args: ["--experimental-strip-types", "--test", "--test-reporter=dot", "scripts/*.test.mjs", "scripts/*.test.ts"],
    reason: piScriptsReady ? null : "requires forks/pi/node_modules (typescript, pnpm)",
  });

  // 2. forks/pi-subagents
  const subagentsDir = join(REPO_ROOT, "forks/pi-subagents");
  const hasAcorn = hasPackageInRoots("acorn", subagentsDir);
  const subagentsFastUnitTests = [
    "test/unit/agents.test.ts",
    "test/unit/capability-ceiling.test.ts",
    "test/unit/child-tool-plan.test.ts",
    "test/unit/control-channel.test.ts",
    "test/unit/delegation.test.ts",
    "test/unit/extension-context.test.ts",
    "test/unit/external-runs.test.ts",
    "test/unit/model-settings.test.ts",
    "test/unit/preflight.test.ts",
    "test/unit/workflow-graph.test.ts",
    "test/unit/workflow-source-folder.test.ts",
    ...(hasAcorn ? ["test/unit/workflow-trace-growth.test.ts"] : []),
    "test/unit/worktree-lock.test.ts",
  ].filter((rel) => existsSync(join(subagentsDir, rel)));

  const subagentsFull = canResolveFrom("oxlint", subagentsDir);
  suites.push({
    fork: "pi-subagents",
    name: "pi-subagents/unit",
    cwd: subagentsDir,
    cmd: "node",
    args: [
      "--experimental-strip-types",
      "--import",
      "./test/support/isolated-temp-root.mjs",
      "--test",
      "--test-reporter=dot",
      ...(subagentsFull ? ["test/unit/*.test.ts"] : subagentsFastUnitTests),
    ],
    reason: null,
  });

  // 3. forks/pi-automode
  const automodeDir = join(REPO_ROOT, "forks/pi-automode");
  const automodeReady = hasPackageInRoots("unbash", automodeDir);
  suites.push({
    fork: "pi-automode",
    name: "pi-automode/unit",
    cwd: automodeDir,
    cmd: "node",
    args: ["--experimental-strip-types", "--test", "--test-reporter=dot", "tests/*.test.ts"],
    reason: automodeReady ? null : "requires unbash (not in fork or shared node_modules)",
  });

  // 4. forks/pi-background-tasks
  const bgDir = join(REPO_ROOT, "forks/pi-background-tasks");
  const bunBin = resolveBunBinary();
  suites.push({
    fork: "pi-background-tasks",
    name: "pi-background-tasks/unit",
    cwd: bgDir,
    cmd: bunBin ?? "bun",
    args: [
      "test",
      "--preload",
      BUN_PRELOAD_PATH,
      "core.test.ts",
      "index.test.ts",
      "journal.test.ts",
      "service.test.ts",
      "tui.test.ts",
      "test/matt-pi/lower-panel-navigation.test.ts",
      "test/matt-pi/watchers.test.ts",
    ],
    env: piForkModules ? { PI_FORK_NODE_MODULES: piForkModules } : {},
    reason: bunBin ? null : "requires bun runtime (bun:test)",
  });

  // 4b. forks/pi-manage-todo-list
  const todoDir = join(REPO_ROOT, "forks/pi-manage-todo-list");
  suites.push({
    fork: "pi-manage-todo-list",
    name: "pi-manage-todo-list/unit",
    cwd: todoDir,
    cmd: bunBin ?? "bun",
    args: ["test", "--preload", BUN_PRELOAD_PATH, "test/matt-pi/activity.test.ts", "test/e2e.test.ts"],
    env: piForkModules ? { PI_FORK_NODE_MODULES: piForkModules } : {},
    reason: bunBin ? null : "requires bun runtime (bun:test)",
  });

  // 5. forks/pi-extensions
  const extDir = join(REPO_ROOT, "forks/pi-extensions");
  const recapDir = join(extDir, "packages/pi-session-recap");
  suites.push({
    fork: "pi-extensions",
    name: "pi-extensions/pi-session-recap",
    cwd: recapDir,
    cmd: "node",
    args: ["--test", "--test-reporter=dot", "tests/matt-pi/owned-runtime.test.mjs"],
    env: piForkModules ? { PI_RECAP_TEST_NODE_MODULES: piForkModules } : {},
    reason: null,
  });

  const autoContinueDir = join(extDir, "packages/pi-auto-continue");
  suites.push({
    fork: "pi-extensions",
    name: "pi-extensions/pi-auto-continue",
    cwd: autoContinueDir,
    cmd: "node",
    args: [
      "--experimental-strip-types",
      "--test",
      "--test-reporter=dot",
      "tests/classifier.test.ts",
      "tests/config.test.ts",
      "tests/extension.test.ts",
      "tests/formatter.test.ts",
      "tests/retry-manager.test.ts",
    ],
    reason: null,
  });

  return suites;
}

function main() {
  const { forks, list, dryRun, help } = parseArgs(process.argv.slice(2));
  if (help) {
    printHelp();
    return 0;
  }

  let suites = discoverSuites();
  if (forks.length > 0) {
    const wanted = new Set(forks);
    suites = suites.filter((s) => wanted.has(s.fork));
    if (suites.length === 0) {
      console.error(`No fork suites matched: ${forks.join(", ")}`);
      return 2;
    }
  }

  if (list) {
    for (const suite of suites) {
      const status = suite.reason ? `SKIP (${suite.reason})` : "RUN";
      console.log(`${suite.name}\t${status}`);
    }
    return 0;
  }

  const nodeOptions = buildNodeOptions();
  let executed = 0;

  for (const suite of suites) {
    if (suite.reason) {
      console.log(`[skip] ${suite.name}: ${suite.reason}`);
      continue;
    }
    console.log(`[run]  ${suite.name}`);
    if (dryRun) {
      console.log(`       (cd ${suite.cwd} && ${suite.cmd} ${suite.args.join(" ")})`);
      executed += 1;
      continue;
    }
    const res = spawnSync(suite.cmd, suite.args, {
      cwd: suite.cwd,
      stdio: "inherit",
      env: {
        ...process.env,
        NODE_OPTIONS: nodeOptions,
        ...(suite.env ?? {}),
      },
    });
    if (res.status !== 0) {
      console.error(`[fail] ${suite.name} exited with ${res.status ?? res.signal}`);
      return res.status || 1;
    }
    executed += 1;
  }

  console.log(`fork-units: ${executed} suite(s) ${dryRun ? "planned" : "passed"}`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
