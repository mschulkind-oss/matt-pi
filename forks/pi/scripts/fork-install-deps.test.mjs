import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { computeMinimalBuildLockfile, installForkBuildDeps } from "./fork-install-deps.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

const EXPECTED_KEPT_WORKSPACES = [
	"packages/agent",
	"packages/ai",
	"packages/codemode",
	"packages/coding-agent",
	"packages/mcp",
	"packages/schema",
	"packages/telemetry",
	"packages/tui",
];

test("computeMinimalBuildLockfile keeps only coding-agent closure, build tools, and nested overrides", () => {
	const originalLock = JSON.parse(readFileSync(join(repoRoot, "package-lock.json"), "utf8"));
	const { packageJson, packageLock, stats } = computeMinimalBuildLockfile({ repoRoot });

	assert.deepEqual(stats.keptWorkspaces, EXPECTED_KEPT_WORKSPACES);
	assert.deepEqual(packageJson.workspaces, EXPECTED_KEPT_WORKSPACES);
	assert.deepEqual(packageLock.packages[""].workspaces, EXPECTED_KEPT_WORKSPACES);
	assert.ok(stats.prunedEntries < stats.originalEntries, "expected lockfile to shrink");

	const keys = Object.keys(packageLock.packages);

	// Excluded unused apps, workspaces, and heavy dev dependencies.
	for (const prefix of ["apps/", "packages/durable", "packages/env", "packages/evals", "packages/chord"]) {
		assert.equal(
			keys.some((key) => key.startsWith(prefix)),
			false,
			`expected ${prefix} to be excluded from pruned lockfile`,
		);
	}
	for (const excluded of [
		"node_modules/@biomejs/biome",
		"node_modules/@cloudflare/vitest-plugin",
		"node_modules/pnpm",
		"node_modules/vitest",
		"node_modules/wrangler",
		"node_modules/miniflare",
	]) {
		assert.equal(Object.hasOwn(packageLock.packages, excluded), false, `expected ${excluded} to be excluded`);
	}

	// Required build tools and runtime packages retained with exact resolved/integrity.
	for (const required of [
		"node_modules/typescript",
		"node_modules/esbuild",
		"node_modules/@types/node",
		"node_modules/@earendil-works/pi-coding-agent",
		"node_modules/@earendil-works/pi-ai",
		"node_modules/@anthropic-ai/sdk",
	]) {
		assert.equal(Object.hasOwn(packageLock.packages, required), true, `expected ${required} to be retained`);
		assert.deepEqual(packageLock.packages[required], originalLock.packages[required]);
	}

	// Optional platform packages for esbuild are retained.
	assert.equal(
		keys.some((key) => key.startsWith("node_modules/@esbuild/")),
		true,
		"expected @esbuild/* optional dependencies to be retained",
	);
});

test("installForkBuildDeps restores package.json, package-lock.json, and workspace manifests on SIGINT", () => {
	const scratch = mkdtempSync(join(process.env.YOLO_DURABLE_DIR || tmpdir(), "fork-install-deps-signal-"));
	const origKill = process.kill;
	try {
		mkdirSync(join(scratch, "packages/app"), { recursive: true });
		const origRootPkg = JSON.stringify({ name: "root", private: true, workspaces: ["packages/*"], devDependencies: { typescript: "5.0.0", vitest: "1.0.0" } }, null, "\t") + "\n";
		const origLock = JSON.stringify({
			name: "root",
			lockfileVersion: 3,
			packages: {
				"": { name: "root", workspaces: ["packages/*"], devDependencies: { typescript: "5.0.0", vitest: "1.0.0" } },
				"packages/app": { name: "@scope/app", version: "1.0.0", devDependencies: { vitest: "1.0.0" } },
				"node_modules/typescript": { version: "5.0.0" },
				"node_modules/vitest": { version: "1.0.0" },
			},
		}, null, "\t") + "\n";
		const origAppPkg = JSON.stringify({ name: "@scope/app", version: "1.0.0", devDependencies: { vitest: "1.0.0" } }, null, "\t") + "\n";

		writeFileSync(join(scratch, "package.json"), origRootPkg);
		writeFileSync(join(scratch, "package-lock.json"), origLock);
		writeFileSync(join(scratch, "packages/app/package.json"), origAppPkg);

		const killedSignals = [];
		process.kill = ((_pid, sig) => {
			killedSignals.push(sig);
			throw new Error(`signal:${sig}`);
		});

		assert.throws(
			() =>
				installForkBuildDeps({
					repoRoot: scratch,
					rootPackageNames: ["@scope/app"],
					log: () => {},
					runCi: () => {
						process.emit("SIGINT");
					},
				}),
			/signal:SIGINT/,
		);

		assert.deepEqual(killedSignals, ["SIGINT"]);
		assert.equal(readFileSync(join(scratch, "package.json"), "utf8"), origRootPkg);
		assert.equal(readFileSync(join(scratch, "package-lock.json"), "utf8"), origLock);
		assert.equal(readFileSync(join(scratch, "packages/app/package.json"), "utf8"), origAppPkg);
	} finally {
		process.kill = origKill;
		rmSync(scratch, { recursive: true, force: true });
	}
});
