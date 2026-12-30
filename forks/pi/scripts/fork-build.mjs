#!/usr/bin/env node
// Build this checkout and install the CLI for a fork delivered as a built program
// (a yolo pack's `build` line runs `node scripts/fork-build.mjs --install`). Four steps:
//
// 1. Pruned dependency install: temporarily trim package.json and package-lock.json to
//    only the workspace packages and build/runtime deps needed for @earendil-works/pi-coding-agent,
//    run `npm ci --ignore-scripts --no-audit --no-fund`, and always restore the originals.
// 2. The model catalog: take the catalog published with this version of @earendil-works/pi-ai
//    from npm, falling back to the live hydrate if the checkout is ahead of the release.
// 3. Parallel topological offline build of only the required workspace packages (skipping
//    source/declaration maps).
// 4. Directly assemble the pruned consumer install under ~/.local/share/pi-fork (no npm pack
//    or second npm install), smoke-test it, and link ~/.local/bin/pi to it.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { codingAgentName, smokeTestCodingAgent } from "./coding-agent-smoke.mjs";
import { assembleConsumerInstall } from "./consumer-assemble.mjs";
import { installForkBuildDeps } from "./fork-install-deps.mjs";
import { runParallelBuild } from "./parallel-build.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const run = (command, args) => execFileSync(command, args, { cwd: root, stdio: "inherit" });
const data = join(root, "packages/ai/src/providers/data");
const formatSeconds = (ms) => `${(ms / 1000).toFixed(1)}s`;

// Which source the catalog came from. The released catalog is data from a published
// version, while the types that consume it come from THIS tree, so the two agree only
// when the checkout is the release its package.json version names. A checkout ahead of
// that release can have types the published catalog does not satisfy -- on 2026-11-03
// upstream added a classifier group to github-copilot that the published 1.5.0 data
// lacks, and `Object.values` of the missing group widened to `unknown[]` and failed
// `npm run build:offline` with TS2322. The remedy is to fall back to the live catalog,
// which is generated from the same provider APIs the source's types describe.
function hydrateReleasedModelData() {
	if (existsSync(join(data, ".manifest.json"))) {
		console.log("fork-build: model catalog already present; keeping it");
		return "present";
	}
	const { name, version } = JSON.parse(readFileSync(join(root, "packages/ai/package.json"), "utf8"));
	const scratch = mkdtempSync(join(tmpdir(), "pi-model-data-"));
	try {
		const tarball = execFileSync(
			"npm",
			["pack", `${name}@${version}`, "--silent", "--pack-destination", scratch],
			{ cwd: scratch, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
		)
			.trim()
			.split("\n")
			.pop();
		execFileSync("tar", ["-xzf", join(scratch, tarball), "-C", scratch, "package/dist/providers/data"]);
		cpSync(join(scratch, "package/dist/providers/data"), data, { recursive: true });
		console.log(`fork-build: model catalog from ${name}@${version} on npm`);
		return "released";
	} catch (error) {
		console.log(`fork-build: ${name}@${version} is not usable from npm (${error.message.split("\n")[0]});`);
		console.log("fork-build: falling back to the live catalog hydrate");
		rmSync(data, { recursive: true, force: true });
		run("npm", ["run", "hydrate:model-data"]);
		return "live";
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

export function installConsumer({
	home = process.env.HOME || homedir(),
	assemble = assembleConsumerInstall,
	smokeTest = smokeTestCodingAgent,
} = {}) {
	const directory = join(home, ".local/share/pi-fork");
	const shareDir = dirname(directory);
	mkdirSync(shareDir, { recursive: true });
	const stagingDir = mkdtempSync(join(shareDir, ".pi-fork-staging-"));
	const backupDir = join(shareDir, `.pi-fork-backup-${process.pid}-${Date.now()}`);
	let assembleMs;
	let smokeMs;

	try {
		const assembleStart = Date.now();
		const stats = assemble({
			repoRoot: root,
			directory: stagingDir,
			rootPackageNames: [codingAgentName],
		});
		assembleMs = Date.now() - assembleStart;
		console.log(
			`fork-build: assembled consumer payload ${stats.packageCount} packages, ${stats.fileCount} files in ${formatSeconds(assembleMs)}`,
		);

		const smokeStart = Date.now();
		smokeTest(stagingDir);
		smokeMs = Date.now() - smokeStart;

		const hadExisting = existsSync(directory);
		if (hadExisting) {
			renameSync(directory, backupDir);
		}
		try {
			renameSync(stagingDir, directory);
		} catch (swapError) {
			if (hadExisting && existsSync(backupDir) && !existsSync(directory)) {
				renameSync(backupDir, directory);
			}
			throw swapError;
		}
		if (hadExisting) {
			rmSync(backupDir, { recursive: true, force: true });
		}
	} finally {
		rmSync(stagingDir, { recursive: true, force: true });
	}

	mkdirSync(join(home, ".local/bin"), { recursive: true });
	const launcher = join(home, ".local/bin/pi");
	rmSync(launcher, { force: true });
	symlinkSync("../share/pi-fork/node_modules/.bin/pi", launcher);
	return { assembleMs, smokeMs };
}

const isEntrypoint =
	typeof process.argv[1] === "string" &&
	realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));

if (isEntrypoint) {
	const totalStart = Date.now();
	const wantsInstall =
		process.argv.includes("--install") ||
		!existsSync(join(root, "node_modules/.bin/tsc")) ||
		!existsSync(join(root, "node_modules/esbuild"));

	let installMs = 0;
	if (wantsInstall) {
		const installStart = Date.now();
		installForkBuildDeps({ repoRoot: root, rootPackageNames: [codingAgentName] });
		installMs = Date.now() - installStart;
	}

	const catalogStart = Date.now();
	const catalog = hydrateReleasedModelData();
	const catalogMs = Date.now() - catalogStart;

	const buildStart = Date.now();
	try {
		await runParallelBuild({ repoRoot: root, roots: [codingAgentName], skipSourceMaps: true });
	} catch (error) {
		// A published catalog that does not compile against this tree is stale data, not a
		// source defect: the delta is the catalog source, so re-hydrate and build again.
		if (catalog === "live") throw error;
		console.log("fork-build: the released catalog does not compile against this tree (the checkout is ahead of the release its version names);");
		console.log("fork-build: discarding it, hydrating the live catalog, and rebuilding");
		rmSync(data, { recursive: true, force: true });
		run("npm", ["run", "hydrate:model-data"]);
		await runParallelBuild({ repoRoot: root, roots: [codingAgentName], skipSourceMaps: true });
	}
	const buildMs = Date.now() - buildStart;

	const { assembleMs, smokeMs } = installConsumer();
	const totalMs = Date.now() - totalStart;
	console.log(
		`fork-build: timings install=${formatSeconds(installMs)} catalog=${formatSeconds(catalogMs)} build=${formatSeconds(buildMs)} assemble=${formatSeconds(assembleMs)} smoke=${formatSeconds(smokeMs)} total=${formatSeconds(totalMs)}`,
	);
}
