import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	extractForkName,
	loadForkCatalog,
	parseArgs,
	parseSemverTag,
	parseSourceSpec,
	pickLatestSemverTag,
	updateManifestEntry,
} from "../../tools/sync-fork-upstream.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CLI = path.join(REPO_ROOT, "tools/sync-fork-upstream.mjs");

describe("sync-fork-upstream", () => {
	it("parses pack.json source specs and patch_branch names", () => {
		assert.deepEqual(
			parseSourceSpec("git+https://github.com/nicobailon/pi-subagents?ref=main"),
			{ url: "https://github.com/nicobailon/pi-subagents", ref: "main" },
		);
		assert.equal(
			extractForkName("git+ssh://git@github.com/mschulkind-oss/matt-pi?ref=patch/pi-subagents"),
			"pi-subagents",
		);
		assert.equal(extractForkName("invalid"), null);
	});

	it("loads all seven forks from pack.json + forks/fork-snapshots.manifest.json", () => {
		const catalog = loadForkCatalog(REPO_ROOT);
		assert.equal(catalog.length, 7);
		const subagents = catalog.find((entry) => entry.name === "pi-subagents");
		assert.ok(subagents);
		assert.equal(subagents.sourceUrl, "https://github.com/nicobailon/pi-subagents");
		assert.equal(subagents.follow, "release");
		const bg = catalog.find((entry) => entry.name === "pi-background-tasks");
		assert.ok(bg);
		assert.equal(bg.follow, "head");
	});

	it("picks the highest semver release tag and ignores non-semver tags", () => {
		assert.deepEqual(parseSemverTag("v0.91.0"), [0, 91, 0]);
		assert.equal(parseSemverTag("beta-1"), null);
		assert.equal(
			pickLatestSemverTag(["v0.9.0", "v0.90.0", "v0.91.0", "v0.91.0-rc.1", "nightly"]),
			"v0.91.0",
		);
	});

	it("updates a manifest fork entry without mutating the input", () => {
		const orig = {
			schema: 1,
			forks: [{ name: "pi-subagents", upstream_base: "old", files: 100 }],
		};
		const updated = updateManifestEntry(orig, "pi-subagents", { upstreamBase: "newsha", files: 1015 });
		assert.equal(orig.forks[0].upstream_base, "old");
		assert.equal(updated.forks[0].upstream_base, "newsha");
		assert.equal(updated.forks[0].files, 1015);
	});

	it("parses CLI flags and exits 0 on --help and --list --json", () => {
		assert.deepEqual(parseArgs(["--fork", "pi-subagents", "--to", "v0.91.0", "--apply"]), {
			list: false,
			fork: "pi-subagents",
			to: "v0.91.0",
			fromScratch: null,
			apply: true,
			json: false,
			help: false,
		});
		assert.throws(() => parseArgs(["--bogus"]), /Unknown argument/);
		const help = execFileSync(process.execPath, [CLI, "--help"], { encoding: "utf8" });
		assert.match(help, /--from-scratch/);
		const listJson = JSON.parse(execFileSync(process.execPath, [CLI, "--list", "--json"], { encoding: "utf8" }));
		assert.equal(listJson.length, 7);
	});

	it("hooks/pre-push warns when a main push modifies forks/*/.github/workflows/*", () => {
		const hook = path.join(REPO_ROOT, "hooks/pre-push");
		const oldSha = execFileSync("git", ["rev-parse", "7ca393aae"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
		const newSha = execFileSync("git", ["rev-parse", "8ce82af63"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
		// 7ca393aae..8ce82af63 modified forks/pi-subagents/.github/workflows/test.yml
		const res = spawnSync(
			"python3",
			[hook, "origin", "git@github.com:mschulkind-oss/matt-pi.git"],
			{
				input: `refs/heads/main ${newSha} refs/heads/main ${oldSha}\n`,
				encoding: "utf8",
			},
		);
		assert.equal(res.status, 0);
		assert.match(res.stderr, /forks\/pi-subagents: forks\/pi-subagents\/\.github\/workflows\/test\.yml/);
		assert.match(res.stderr, /project-patch-branches\.py --apply --fork pi-subagents/);
	});
});
