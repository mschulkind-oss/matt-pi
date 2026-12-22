import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	ensureUpstreamCacheRepo,
	extractForkName,
	fetchShallowBranch,
	fetchShallowCommit,
	hasCommit,
	loadForkCatalog,
	parseArgs,
	parseLsRemoteTags,
	parseSemverTag,
	parseSourceSpec,
	performSyntheticThreeWayMerge,
	pickLatestSemverTag,
	resolveUpstreamCacheDir,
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

	it("loads all six forks from pack.json + forks/fork-snapshots.manifest.json", () => {
		const catalog = loadForkCatalog(REPO_ROOT);
		assert.equal(catalog.length, 6);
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
		assert.equal(listJson.length, 6);
	});

	it("hooks/pre-push warns when a main push modifies forks/*/.github/workflows/*", () => {
		const hook = path.join(REPO_ROOT, "hooks/pre-push");
		const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "pre-push-test-"));
		try {
			const gitEnv = {
				...process.env,
				GIT_AUTHOR_NAME: "Test",
				GIT_AUTHOR_EMAIL: "test@example.com",
				GIT_COMMITTER_NAME: "Test",
				GIT_COMMITTER_EMAIL: "test@example.com",
			};
			execFileSync("git", ["init", "-b", "main"], { cwd: tmpRepo, env: gitEnv });
			fs.writeFileSync(path.join(tmpRepo, "README.md"), "init\n");
			execFileSync("git", ["add", "."], { cwd: tmpRepo, env: gitEnv });
			execFileSync("git", ["commit", "-m", "init"], { cwd: tmpRepo, env: gitEnv });
			const oldSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: tmpRepo, encoding: "utf8" }).trim();

			const wfDir = path.join(tmpRepo, "forks/pi-subagents/.github/workflows");
			fs.mkdirSync(wfDir, { recursive: true });
			fs.writeFileSync(path.join(wfDir, "test.yml"), "name: test\n");
			execFileSync("git", ["add", "."], { cwd: tmpRepo, env: gitEnv });
			execFileSync("git", ["commit", "-m", "touch workflow"], { cwd: tmpRepo, env: gitEnv });
			const newSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: tmpRepo, encoding: "utf8" }).trim();

			const hookCopyDir = path.join(tmpRepo, "hooks");
			fs.mkdirSync(hookCopyDir, { recursive: true });
			const hookCopy = path.join(hookCopyDir, "pre-push");
			fs.copyFileSync(hook, hookCopy);

			const res = spawnSync(
				"python3",
				[hookCopy, "origin", "git@github.com:mschulkind-oss/matt-pi.git"],
				{
					cwd: tmpRepo,
					input: `refs/heads/main ${newSha} refs/heads/main ${oldSha}\n`,
					encoding: "utf8",
				},
			);
			assert.equal(res.status, 0);
			assert.match(res.stderr, /forks\/pi-subagents: forks\/pi-subagents\/\.github\/workflows\/test\.yml/);
			assert.match(res.stderr, /project-patch-branches\.py --apply --fork pi-subagents/);
		} finally {
			fs.rmSync(tmpRepo, { recursive: true, force: true });
		}
	});

	it("resolves persistent upstream cache dir from YOLO_DURABLE_DIR or .yolo/durable fallback", () => {
		assert.equal(
			resolveUpstreamCacheDir("pi", {
				env: { YOLO_DURABLE_DIR: "/durable/root" },
				repoRoot: "/workspace/repo",
			}),
			path.join("/durable/root", "upstream-cache", "pi"),
		);
		assert.equal(
			resolveUpstreamCacheDir("pi-subagents", {
				env: {},
				repoRoot: "/workspace/repo",
			}),
			path.join("/workspace/repo", ".yolo", "durable", "upstream-cache", "pi-subagents"),
		);
	});

	it("parses ls-remote tag output preferring peeled ^{} commit SHAs", () => {
		const tags = parseLsRemoteTags([
			"1111111111111111111111111111111111111111\trefs/tags/v1.0.0",
			"2222222222222222222222222222222222222222\trefs/tags/v1.0.0^{}",
			"3333333333333333333333333333333333333333\trefs/tags/v1.0.1",
			"4444444444444444444444444444444444444444\trefs/heads/main",
		].join("\n"));
		assert.equal(tags.get("v1.0.0"), "2222222222222222222222222222222222222222");
		assert.equal(tags.get("v1.0.1"), "3333333333333333333333333333333333333333");
		assert.equal(tags.has("main"), false);
	});

	it("shallow-fetches only base/target/patch commits and performs synthetic 3-way merge (clean + conflict)", () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sync-fork-cache-test-"));
		const runGit = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
		try {
			const upstreamDir = path.join(tmp, "upstream");
			const originDir = path.join(tmp, "origin");
			const cacheDir = path.join(tmp, "durable", "upstream-cache", "demo-fork");
			fs.mkdirSync(upstreamDir, { recursive: true });
			fs.mkdirSync(originDir, { recursive: true });

			// Seed upstream with base -> intermediate (must NOT be fetched) -> target -> conflictTarget.
			runGit(upstreamDir, ["init", "-q"]);
			runGit(upstreamDir, ["config", "user.name", "test"]);
			runGit(upstreamDir, ["config", "user.email", "test@test"]);
			runGit(upstreamDir, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
			fs.writeFileSync(path.join(upstreamDir, "shared.txt"), "line1\nline2\nline3\nline4\nline5\n");
			fs.writeFileSync(path.join(upstreamDir, "conflict.txt"), "original\n");
			runGit(upstreamDir, ["add", "-A"]);
			runGit(upstreamDir, ["commit", "-q", "-m", "base"]);
			const baseSha = runGit(upstreamDir, ["rev-parse", "HEAD"]);

			fs.writeFileSync(path.join(upstreamDir, "intermediate.txt"), "intermediate-only\n");
			runGit(upstreamDir, ["add", "-A"]);
			runGit(upstreamDir, ["commit", "-q", "-m", "intermediate"]);
			const intermediateSha = runGit(upstreamDir, ["rev-parse", "HEAD"]);

			fs.writeFileSync(path.join(upstreamDir, "shared.txt"), "line1-upstream\nline2\nline3\nline4\nline5\n");
			fs.writeFileSync(path.join(upstreamDir, "upstream-only.txt"), "from-upstream\n");
			runGit(upstreamDir, ["add", "-A"]);
			runGit(upstreamDir, ["commit", "-q", "-m", "target"]);
			const targetSha = runGit(upstreamDir, ["rev-parse", "HEAD"]);

			fs.writeFileSync(path.join(upstreamDir, "conflict.txt"), "upstream-conflict\n");
			runGit(upstreamDir, ["add", "-A"]);
			runGit(upstreamDir, ["commit", "-q", "-m", "conflict-target"]);
			const conflictTargetSha = runGit(upstreamDir, ["rev-parse", "HEAD"]);

			// Seed origin with patch/demo-fork diverging from base.
			runGit(originDir, ["init", "-q"]);
			runGit(originDir, ["config", "user.name", "test"]);
			runGit(originDir, ["config", "user.email", "test@test"]);
			runGit(originDir, ["checkout", "-q", "-b", "patch/demo-fork"]);
			fs.writeFileSync(path.join(originDir, "shared.txt"), "line1\nline2\nline3\nline4\nline5-ours\n");
			fs.writeFileSync(path.join(originDir, "conflict.txt"), "ours-conflict\n");
			fs.writeFileSync(path.join(originDir, "ours-only.txt"), "from-ours\n");
			runGit(originDir, ["add", "-A"]);
			runGit(originDir, ["commit", "-q", "-m", "patch/demo-fork"]);

			ensureUpstreamCacheRepo(cacheDir, {
				upstreamUrl: `file://${upstreamDir}`,
				originUrl: `file://${originDir}`,
			});

			// First fetch downloads; second fetch is skipped via cat-file -e.
			assert.equal(fetchShallowCommit(cacheDir, "upstream", baseSha), true);
			assert.equal(fetchShallowCommit(cacheDir, "upstream", baseSha), false);
			assert.equal(fetchShallowCommit(cacheDir, "upstream", targetSha), true);
			assert.equal(fetchShallowCommit(cacheDir, "upstream", targetSha), false);
			assert.equal(hasCommit(cacheDir, intermediateSha), false);

			const oursSha = fetchShallowBranch(cacheDir, "origin", "patch/demo-fork");
			assert.equal(hasCommit(cacheDir, oursSha), true);

			// Clean 3-way merge onto targetSha (where conflict.txt was untouched by upstream).
			const cleanMerge = performSyntheticThreeWayMerge(cacheDir, {
				baseRef: baseSha,
				theirsRef: targetSha,
				oursRef: oursSha,
				mergeBranch: "merge-clean",
			});
			assert.equal(cleanMerge.clean, true);
			assert.deepEqual(cleanMerge.conflicts, []);
			assert.equal(
				fs.readFileSync(path.join(cacheDir, "shared.txt"), "utf8"),
				"line1-upstream\nline2\nline3\nline4\nline5-ours\n",
			);
			assert.equal(fs.readFileSync(path.join(cacheDir, "upstream-only.txt"), "utf8"), "from-upstream\n");
			assert.equal(fs.readFileSync(path.join(cacheDir, "ours-only.txt"), "utf8"), "from-ours\n");
			assert.equal(fs.readFileSync(path.join(cacheDir, "conflict.txt"), "utf8"), "ours-conflict\n");
			runGit(cacheDir, ["commit", "-q", "-m", "merge clean"]);

			// Reuse same cache repo for a conflicting 3-way merge onto conflictTargetSha.
			ensureUpstreamCacheRepo(cacheDir, {
				upstreamUrl: `file://${upstreamDir}`,
				originUrl: `file://${originDir}`,
			});
			assert.equal(fetchShallowCommit(cacheDir, "upstream", conflictTargetSha), true);
			const conflictMerge = performSyntheticThreeWayMerge(cacheDir, {
				baseRef: baseSha,
				theirsRef: conflictTargetSha,
				oursRef: oursSha,
				mergeBranch: "merge-conflict",
			});
			assert.equal(conflictMerge.clean, false);
			assert.deepEqual(conflictMerge.conflicts, ["conflict.txt"]);

			// Re-entering ensureUpstreamCacheRepo aborts the conflicted merge cleanly.
			ensureUpstreamCacheRepo(cacheDir, {
				upstreamUrl: `file://${upstreamDir}`,
				originUrl: `file://${originDir}`,
			});
			assert.equal(runGit(cacheDir, ["status", "--porcelain"]), "");
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});
});
