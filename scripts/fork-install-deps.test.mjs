import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { computeMinimalBuildLockfile } from "./fork-install-deps.mjs";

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
