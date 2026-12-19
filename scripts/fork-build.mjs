#!/usr/bin/env node
// Build this checkout and install the CLI the way a consumer installs a release, for a
// fork that is delivered as a built program (a yolo pack's `build` line runs this after
// `npm ci --ignore-scripts`). Three steps:
//
// 1. The model catalog. `npm run build` regenerates it from several live provider APIs
//    (models.dev, OpenRouter, Vercel AI Gateway, NVIDIA NIM, Radius) with --strict, so
//    any one of them being down fails the build. Instead, take the catalog published
//    with this version of @earendil-works/pi-ai -- the one a released pi of this version
//    ships -- from the npm registry the install already uses. A version not on npm yet
//    (a tag pushed before its publish) falls back to the live hydrate, and says so.
// 2. Parallel topological offline build of every workspace package with no catalog fetch.
// 3. Pack the public packages, install them under ~/.local/share/pi-fork as a consumer
//    would, smoke-test that install, and link ~/.local/bin/pi to it.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	installConsumer as installLocalConsumer,
	smokeTestNpmConsumer,
} from "./local-package-install.mjs";
import { pruneConsumerInstall } from "./consumer-prune.mjs";
import { produceArtifactSet } from "./package-artifacts.mjs";
import { codingAgentName, smokeTestCodingAgent } from "./coding-agent-smoke.mjs";
import { runParallelBuild } from "./parallel-build.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const run = (command, args) => execFileSync(command, args, { cwd: root, stdio: "inherit" });
const data = join(root, "packages/ai/src/providers/data");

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

function installConsumer() {
	const home = process.env.HOME;
	const directory = join(home, ".local/share/pi-fork");
	const artifacts = join(directory, "artifacts");
	const artifactSet = produceArtifactSet({ repoRoot: root, outDir: artifacts, build: false, force: true });
	// Every alias a consumer resolves at runtime must be a direct dependency here: an override
	// alone never installs a package nothing demands. chord is one -- pi-subagents' background-
	// child peer gate requires it, and upstream v1.2.0 dropped coding-agent's demand for it.
	installLocalConsumer({ artifactSet, directory, packageNames: [codingAgentName, "@earendil-works/chord"] });
	smokeTestNpmConsumer({ artifactSet, directory, packageName: codingAgentName });
	const pruneStats = pruneConsumerInstall(directory);
	console.log(
		`fork-build: pruned consumer payload ${pruneStats.beforeFiles} -> ${pruneStats.afterFiles} files (-${pruneStats.removedFiles})`,
	);
	smokeTestCodingAgent(directory);
	mkdirSync(join(home, ".local/bin"), { recursive: true });
	const launcher = join(home, ".local/bin/pi");
	rmSync(launcher, { force: true });
	symlinkSync("../share/pi-fork/node_modules/.bin/pi", launcher);
}

const catalog = hydrateReleasedModelData();
try {
	await runParallelBuild({ repoRoot: root });
} catch (error) {
	// A published catalog that does not compile against this tree is stale data, not a
	// source defect: the delta is the catalog source, so re-hydrate and build again.
	if (catalog === "live") throw error;
	console.log("fork-build: the released catalog does not compile against this tree (the checkout is ahead of the release its version names);");
	console.log("fork-build: discarding it, hydrating the live catalog, and rebuilding");
	rmSync(data, { recursive: true, force: true });
	run("npm", ["run", "hydrate:model-data"]);
	await runParallelBuild({ repoRoot: root });
}
installConsumer();
