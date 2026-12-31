import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { buildNodeOptions, discoverSuites, parseArgs, resolveVitestPackage } from "../../tools/run-fork-units.mjs";

const REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const RESOLVER_PATH = join(REPO_ROOT, "tests/helpers/pi-sdk-resolver.mjs");
const RUNNER_PATH = join(REPO_ROOT, "tools/run-fork-units.mjs");

test("parseArgs parses --fork, --list, --dry-run, and --help", () => {
  assert.deepEqual(parseArgs(["--fork", "pi", "--fork=pi-subagents", "--list", "--dry-run"]), {
    forks: ["pi", "pi-subagents"],
    list: true,
    dryRun: true,
    help: false,
  });
  assert.equal(parseArgs(["-h"]).help, true);
  assert.throws(() => parseArgs(["--fork"]), /requires a fork name/);
  assert.throws(() => parseArgs(["--bogus"]), /Unknown argument/);
});

test("buildNodeOptions appends resolver once without duplicating", () => {
  const once = buildNodeOptions("");
  assert.equal(once, `--import ${RESOLVER_PATH}`);
  assert.equal(buildNodeOptions(once), once);
  assert.equal(buildNodeOptions("--no-warnings"), `--no-warnings --import ${RESOLVER_PATH}`);
});

test("discoverSuites covers all active target forks", () => {
  const suites = discoverSuites();
  const forks = new Set(suites.map((s) => s.fork));
  for (const expected of ["pi", "pi-subagents", "pi-automode", "pi-background-tasks", "pi-manage-todo-list", "pi-session-search"]) {
    assert.ok(forks.has(expected), `expected suite discovery to include ${expected}`);
  }
  const rpcUiProtocol = suites.find((s) => s.name === "pi/packages/coding-agent-rpc-ui-protocol");
  assert.ok(rpcUiProtocol, "expected coding-agent-rpc-ui-protocol suite to be discovered");
});

test("run-fork-units --list and --dry-run exit 0", () => {
  const listRes = spawnSync(process.execPath, [RUNNER_PATH, "--list"], { encoding: "utf8" });
  assert.equal(listRes.status, 0, listRes.stderr);
  assert.match(listRes.stdout, /pi\/packages\/tui/);
  assert.match(listRes.stdout, /pi-subagents\/unit/);

  const dryRes = spawnSync(process.execPath, [RUNNER_PATH, "--dry-run", "--fork", "pi-manage-todo-list"], {
    encoding: "utf8",
  });
  assert.equal(dryRes.status, 0, dryRes.stderr);
  assert.match(dryRes.stdout, /fork-units: \d+ suite\(s\) planned/);
});

test("resolveVitestPackage returns null when vitest is missing and resolves when installed", () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "run-fork-units-vitest-"));
  try {
    writeFileSync(join(tempRoot, "package.json"), JSON.stringify({ name: "fake-coding-agent", version: "1.0.0" }));
    assert.equal(resolveVitestPackage(tempRoot), null);

    const vitestDir = join(tempRoot, "node_modules", "vitest");
    mkdirSync(vitestDir, { recursive: true });
    const vitestPkgPath = join(vitestDir, "package.json");
    writeFileSync(vitestPkgPath, JSON.stringify({ name: "vitest", version: "1.0.0" }));
    assert.equal(resolveVitestPackage(tempRoot), vitestPkgPath);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("discoverSuites marks coding-agent-rpc-ui-protocol skipped with reason when vitest is absent", () => {
  const suite = discoverSuites().find((s) => s.name === "pi/packages/coding-agent-rpc-ui-protocol");
  assert.ok(suite, "expected pi/packages/coding-agent-rpc-ui-protocol suite");
  if (suite.reason === null) {
    assert.match(suite.args[0], /vitest\.mjs$/);
  } else {
    assert.match(suite.reason, /vitest/);
  }
});

test("pi-sdk-resolver resolves bare packages and subpaths via PI_SDK_RESOLVER_NODE_MODULES for ESM and CJS", () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "pi-sdk-resolver-test-"));
  try {
    const pkgDir = join(tempRoot, "node_modules", "fake-bare-pkg");
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(
      join(pkgDir, "package.json"),
      JSON.stringify({
        name: "fake-bare-pkg",
        version: "1.0.0",
        type: "module",
        exports: {
          ".": "./index.mjs",
          "./sub": "./sub.mjs",
        },
      }),
    );
    writeFileSync(join(pkgDir, "index.mjs"), "export const value = 42;\n");
    writeFileSync(join(pkgDir, "sub.mjs"), "export const subValue = 99;\n");

    const script = [
      'import assert from "node:assert/strict";',
      'import { createRequire } from "node:module";',
      'import { value } from "fake-bare-pkg";',
      'import { subValue } from "fake-bare-pkg/sub";',
      "const require = createRequire(import.meta.url);",
      'assert.equal(value, 42);',
      'assert.equal(subValue, 99);',
      'assert.match(require.resolve("fake-bare-pkg"), /fake-bare-pkg/);',
    ].join("\n");

    const res = spawnSync(process.execPath, ["--import", RESOLVER_PATH, "--input-type=module", "-e", script], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: {
        ...process.env,
        PI_SDK_RESOLVER_NODE_MODULES: join(tempRoot, "node_modules"),
      },
    });
    assert.equal(res.status, 0, res.stderr);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("pi-sdk-resolver skips missing wildcard-matched targets in resolveFromRoots", () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "pi-sdk-resolver-missing-"));
  try {
    const pkgDir = join(tempRoot, "node_modules", "fake-wildcard-pkg");
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(
      join(pkgDir, "package.json"),
      JSON.stringify({
        name: "fake-wildcard-pkg",
        version: "1.0.0",
        type: "module",
        exports: {
          "./*": "./dist/*.js",
        },
      }),
    );

    const script = [
      'import assert from "node:assert/strict";',
      'await assert.rejects(() => import("fake-wildcard-pkg/missing"), { code: "ERR_MODULE_NOT_FOUND" });',
    ].join("\n");

    const res = spawnSync(process.execPath, ["--import", RESOLVER_PATH, "--input-type=module", "-e", script], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: {
        ...process.env,
        PI_SDK_RESOLVER_NODE_MODULES: join(tempRoot, "node_modules"),
      },
    });
    assert.equal(res.status, 0, res.stderr);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
