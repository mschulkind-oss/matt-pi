import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, renameSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { spawnSync } from "node:child_process";

test("packed runtime dependency loads with native Pi outside checkout; missing, wrong-version and missing-entry dependencies deny", { timeout: 90_000 }, () => {
  const scratchBase = process.env.APPROVAL_ARTIFACTS ?? tmpdir();
  const scratch = mkdtempSync(join(scratchBase, "approval-package-"));
  const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;
  function run(command: string, args: string[], cwd: string, overrides = {}) {
    const result = spawnSync(command, args, { cwd, env: { ...env, ...overrides }, encoding: "utf8", timeout: 60_000 });
    assert.equal(result.status, 0, `${command} ${args.join(" ")}\n${result.stdout}${result.stderr}`);
    return result.stdout;
  }
  try {
    const packed = JSON.parse(run("npm", ["pack", "--json", "--pack-destination", scratch], resolve(".")))[0];
    const paths = packed.files.map((file: any) => file.path);
    assert.ok(paths.includes("extensions/auto-mode/donor-ui.ts"));
    assert.ok(paths.includes("extensions/auto-mode/exact-consent.ts"));
    assert.ok(!paths.includes("extensions/auto-mode/manual-viewer.ts"));
    const install = join(scratch, "install"); mkdirSync(install);
    writeFileSync(join(install, "package.json"), JSON.stringify({ private: true, dependencies: { "@czottmann/pi-automode": join(scratch, packed.filename) } }));
    // Runtime-only install; Pi supplies peers. Prefer cached npm artifacts; registry downloads are allowed, never model calls.
    run("npm", ["install", "--prefer-offline", "--ignore-scripts", "--legacy-peer-deps", "--omit=dev"], install);
    const root = join(install, "node_modules/@czottmann/pi-automode");
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    assert.equal(manifest.dependencies["@gotgenes/pi-permission-system"], "36.2.1");
    assert.deepEqual(manifest.pi.extensions, ["./extensions/auto-mode.ts"]);
    const probe = join(install, "probe.ts");
    writeFileSync(probe, `import * as adapter from ${JSON.stringify(join(root, "extensions/auto-mode/donor-ui.ts"))};\n` +
      `import { setupHookTest, baseConfig, createFakeCtx } from ${JSON.stringify(resolve("tests/test-helpers.ts"))};\n` +
      `import { getChildApprovalBridge } from ${JSON.stringify(join(root, "extensions/auto-mode/child-approval.ts"))};\n` +
      `export default function () { globalThis.__approvalAdapter = adapter; globalThis.__approvalHarness = { setupHookTest, baseConfig, createFakeCtx }; globalThis.__childApprovalBridge = getChildApprovalBridge(); }`);
    const vars = { APPROVAL_PACKAGE_ROOT: root, APPROVAL_PROBE: probe };
    const output = run(process.execPath, ["--test", resolve("tests/fixtures/donor-ui.mjs")], install, vars);
    assert.match(output, /fail 0/);
    if (process.env.APPROVAL_ARTIFACTS) {
      writeFileSync(join(scratchBase, "packed-native.txt"), output);
      writeFileSync(join(scratchBase, "pack-inventory.json"), JSON.stringify(packed, null, 2));
    }
    const donor = join(install, "node_modules/@gotgenes/pi-permission-system");
    const donorManifest = join(donor, "package.json");
    const original = readFileSync(donorManifest, "utf8");
    writeFileSync(donorManifest, original.replace('"36.2.1"', '"36.2.2"'));
    run(process.execPath, [resolve("tests/fixtures/donor-failclosed.mjs")], install, vars);
    writeFileSync(donorManifest, original);
    const entry = join(donor, "src/authority/permission-prompt-component.ts");
    renameSync(entry, `${entry}.disabled`);
    run(process.execPath, [resolve("tests/fixtures/donor-failclosed.mjs")], install, vars);
    renameSync(`${entry}.disabled`, entry);
    renameSync(donor, `${donor}.disabled`);
    run(process.execPath, [resolve("tests/fixtures/donor-failclosed.mjs")], install, vars);
    renameSync(`${donor}.disabled`, donor);
  } finally {
    if (!process.env.APPROVAL_ARTIFACTS) rmSync(scratch, { recursive: true, force: true });
  }
});
