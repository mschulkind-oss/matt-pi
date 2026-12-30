import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildWorkspaceGraph, executeBuildGraph, runParallelBuild } from "./parallel-build.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

const EXPECTED_BUILD_OFFLINE_DIRS = [
	"agent",
	"ai",
	"chord",
	"codemode",
	"coding-agent",
	"durable",
	"env",
	"mcp",
	"schema",
	"telemetry",
	"tui",
];

test("buildWorkspaceGraph discovers all 11 build:offline packages with acyclic topological order", () => {
	const graph = buildWorkspaceGraph(repoRoot);
	const dirs = graph.nodes.map((node) => node.dirName).sort();
	assert.deepEqual(dirs, EXPECTED_BUILD_OFFLINE_DIRS);
	assert.equal(graph.nodes.length, 11);
	assert.equal(graph.order.length, 11);

	const nodeByName = new Map(graph.nodes.map((node) => [node.name, node]));
	const indexByName = new Map(graph.order.map((name, index) => [name, index]));

	// Verify script selection: ai uses build:offline, all others use build.
	assert.equal(nodeByName.get("@earendil-works/pi-ai")?.script, "build:offline");
	for (const node of graph.nodes) {
		if (node.dirName !== "ai") {
			assert.equal(node.script, "build", `expected ${node.dirName} to use "build"`);
		}
	}

	// Verify every internal @earendil-works/* dependency edge from package.json appears strictly before its dependent.
	for (const node of graph.nodes) {
		const manifest = JSON.parse(readFileSync(join(node.directory, "package.json"), "utf8"));
		for (const section of ["dependencies", "devDependencies", "peerDependencies"]) {
			for (const depName of Object.keys(manifest[section] ?? {})) {
				if (!depName.startsWith("@earendil-works/") || !nodeByName.has(depName)) continue;
				assert.ok(node.deps.includes(depName), `expected ${node.name} to depend on ${depName}`);
				assert.ok(
					indexByName.get(depName) < indexByName.get(node.name),
					`expected dependency ${depName} before ${node.name}`,
				);
			}
		}
	}
});

test("buildWorkspaceGraph filters to coding-agent runtime closure when roots is specified", () => {
	const graph = buildWorkspaceGraph(repoRoot, { roots: ["@earendil-works/pi-coding-agent"] });
	const dirs = graph.nodes.map((node) => node.dirName).sort();
	assert.deepEqual(dirs, ["agent", "ai", "codemode", "coding-agent", "mcp", "schema", "telemetry", "tui"]);
	assert.equal(graph.nodes.length, 8);
	assert.equal(graph.order.length, 8);

	const indexByName = new Map(graph.order.map((name, index) => [name, index]));
	for (const node of graph.nodes) {
		for (const dep of node.deps) {
			assert.ok(
				indexByName.get(dep) < indexByName.get(node.name),
				`expected dependency ${dep} before ${node.name}`,
			);
		}
	}
});

test("buildWorkspaceGraph rejects cyclic workspace dependencies", (t) => {
	const fixtureRoot = mkdtempSync(join(tmpdir(), "pi-parallel-build-cycle-"));
	t.after(() => rmSync(fixtureRoot, { recursive: true, force: true }));

	mkdirSync(join(fixtureRoot, "packages", "a"), { recursive: true });
	mkdirSync(join(fixtureRoot, "packages", "b"), { recursive: true });
	writeFileSync(
		join(fixtureRoot, "packages", "a", "package.json"),
		JSON.stringify({
			name: "@earendil-works/pkg-a",
			scripts: { build: "echo a" },
			dependencies: { "@earendil-works/pkg-b": "1.0.0" },
		}),
	);
	writeFileSync(
		join(fixtureRoot, "packages", "b", "package.json"),
		JSON.stringify({
			name: "@earendil-works/pkg-b",
			scripts: { build: "echo b" },
			devDependencies: { "@earendil-works/pkg-a": "1.0.0" },
		}),
	);

	assert.throws(() => buildWorkspaceGraph(fixtureRoot), /Cyclic workspace build dependency/);
});

test("runParallelBuild runs independent packages concurrently and respects dependency order", async () => {
	const graph = buildWorkspaceGraph(repoRoot);
	const finished = new Set();
	let active = 0;
	let maxConcurrency = 0;

	const completed = await runParallelBuild({
		repoRoot,
		concurrency: 4,
		log: () => {},
		runPackage: async (pkg) => {
			for (const dep of pkg.deps) {
				assert.ok(finished.has(dep), `${pkg.name} started before dependency ${dep} finished`);
			}
			active += 1;
			maxConcurrency = Math.max(maxConcurrency, active);
			await new Promise((resolve) => setTimeout(resolve, 15));
			active -= 1;
			finished.add(pkg.name);
		},
	});

	assert.equal(completed.length, graph.nodes.length);
	assert.ok(maxConcurrency > 1, `expected concurrency > 1, got ${maxConcurrency}`);
	assert.ok(maxConcurrency <= 4, `expected concurrency <= 4, got ${maxConcurrency}`);
});

test("executeBuildGraph fails fast, aborts in-flight builds, and propagates the error", async () => {
	const graph = buildWorkspaceGraph(repoRoot);
	const started = new Set();
	let abortedCount = 0;

	await assert.rejects(
		executeBuildGraph(graph, {
			concurrency: 4,
			log: () => {},
			runPackage: (pkg, { signal }) =>
				new Promise((resolve, reject) => {
					started.add(pkg.name);
					if (pkg.dirName === "schema") {
						setTimeout(() => reject(new Error("synthetic schema build failure")), 5);
						return;
					}
					const timer = setTimeout(() => resolve({ output: "" }), 200);
					signal.addEventListener(
						"abort",
						() => {
							clearTimeout(timer);
							abortedCount += 1;
							reject(new Error(`aborted ${pkg.name}`));
						},
						{ once: true },
					);
				}),
		}),
		/synthetic schema build failure/,
	);

	assert.ok(abortedCount > 0, "expected in-flight sibling builds to be aborted");
	assert.equal(started.has("@earendil-works/pi-ai"), false, "dependent pi-ai must not start after schema fails");
	assert.equal(
		started.has("@earendil-works/pi-coding-agent"),
		false,
		"dependent pi-coding-agent must not start after schema fails",
	);
});

test("buildWorkspaceGraph throws on unknown roots", () => {
	assert.throws(
		() => buildWorkspaceGraph(repoRoot, { roots: ["@earendil-works/does-not-exist"] }),
		/Unknown workspace build root: @earendil-works\/does-not-exist/,
	);
});

test("defaultRunPackage terminates child process group on abort", async (t) => {
	const fixtureRoot = mkdtempSync(join(tmpdir(), "pi-parallel-build-abort-"));
	t.after(() => rmSync(fixtureRoot, { recursive: true, force: true }));

	mkdirSync(join(fixtureRoot, "packages", "slow"), { recursive: true });
	mkdirSync(join(fixtureRoot, "packages", "fail"), { recursive: true });
	const pidFile = join(fixtureRoot, "grandchild.pid");
	const slowCmd = `${JSON.stringify(process.execPath)} -e "const { spawn } = require('node:child_process'); const { writeFileSync } = require('node:fs'); const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']); writeFileSync(${JSON.stringify(pidFile)}, String(child.pid)); setInterval(() => {}, 1000);"`;
	const failCmd = `${JSON.stringify(process.execPath)} -e "setTimeout(() => process.exit(1), 150)"`;

	writeFileSync(
		join(fixtureRoot, "packages", "slow", "package.json"),
		JSON.stringify({ name: "@earendil-works/slow", scripts: { build: slowCmd } }),
	);
	writeFileSync(
		join(fixtureRoot, "packages", "fail", "package.json"),
		JSON.stringify({ name: "@earendil-works/fail", scripts: { build: failCmd } }),
	);

	await assert.rejects(
		runParallelBuild({ repoRoot: fixtureRoot, concurrency: 2, log: () => {} }),
		/failed "build"/,
	);

	// Wait briefly for grandchild PID to be written if slow started, then verify it's not alive.
	if (existsSync(pidFile)) {
		const grandchildPid = Number(readFileSync(pidFile, "utf8").trim());
		if (Number.isInteger(grandchildPid) && grandchildPid > 0) {
			await new Promise((r) => setTimeout(r, 100));
			assert.throws(() => process.kill(grandchildPid, 0), /ESRCH/);
		}
	}
});
