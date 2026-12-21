#!/usr/bin/env node
/**
 * Sync a tracked fork under forks/<name> onto a newer upstream ref.
 *
 * Uses pack.json + forks/fork-snapshots.manifest.json as the single source of truth,
 * performs a 3-way merge in a scratch clone under $YOLO_DURABLE_DIR (never /tmp),
 * and optionally writes the merged tree back to forks/<name> + updates the manifest.
 */

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PACK_JSON_PATH = path.join(REPO_ROOT, "pack.json");
const MANIFEST_PATH = path.join(REPO_ROOT, "forks", "fork-snapshots.manifest.json");

export function parseSourceSpec(source) {
	if (typeof source !== "string") return null;
	const stripped = source.replace(/^git\+/, "");
	const [url, query = ""] = stripped.split("?");
	const params = new URLSearchParams(query);
	const ref = params.get("ref") || "main";
	return { url, ref };
}

export function extractForkName(patchBranch) {
	if (typeof patchBranch !== "string") return null;
	const match = /[?&]ref=patch\/([^&]+)/.exec(patchBranch);
	return match ? decodeURIComponent(match[1]) : null;
}

export function loadForkCatalog(repoRoot = REPO_ROOT) {
	const pack = JSON.parse(fs.readFileSync(path.join(repoRoot, "pack.json"), "utf8"));
	const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, "forks", "fork-snapshots.manifest.json"), "utf8"));
	const byName = new Map();
	for (const entry of manifest.forks ?? []) {
		byName.set(entry.name, {
			name: entry.name,
			upstreamBase: entry.upstream_base,
			files: entry.files,
			sourceUrl: null,
			defaultBranch: "main",
			follow: "release",
		});
	}
	for (const item of pack.contributes ?? []) {
		const name = extractForkName(item.patch_branch);
		if (!name || !byName.has(name)) continue;
		const parsed = parseSourceSpec(item.source);
		const record = byName.get(name);
		if (parsed) {
			record.sourceUrl = parsed.url;
			record.defaultBranch = parsed.ref;
		}
		record.follow = item.follow === "head" ? "head" : "release";
	}
	return [...byName.values()];
}

export function parseSemverTag(tag) {
	const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(tag.trim());
	if (!match) return null;
	return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function pickLatestSemverTag(tags) {
	const parsed = tags
		.map((tag) => ({ tag, ver: parseSemverTag(tag) }))
		.filter((entry) => entry.ver !== null);
	parsed.sort((a, b) => {
		for (let i = 0; i < 3; i += 1) {
			if (a.ver[i] !== b.ver[i]) return b.ver[i] - a.ver[i];
		}
		return 0;
	});
	return parsed[0]?.tag ?? null;
}

export function updateManifestEntry(manifest, forkName, { upstreamBase, files }) {
	const next = structuredClone(manifest);
	const entry = next.forks.find((item) => item.name === forkName);
	if (!entry) throw new Error(`Fork '${forkName}' not found in forks/fork-snapshots.manifest.json`);
	entry.upstream_base = upstreamBase;
	if (typeof files === "number") entry.files = files;
	return next;
}

export function parseArgs(argv) {
	const opts = {
		list: false,
		fork: null,
		to: null,
		fromScratch: null,
		apply: false,
		json: false,
		help: false,
	};
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--help" || arg === "-h") opts.help = true;
		else if (arg === "--list") opts.list = true;
		else if (arg === "--apply") opts.apply = true;
		else if (arg === "--json") opts.json = true;
		else if (arg === "--fork") {
			opts.fork = argv[++i] ?? null;
			if (!opts.fork) throw new Error("--fork requires a fork name");
		} else if (arg === "--to") {
			opts.to = argv[++i] ?? null;
			if (!opts.to) throw new Error("--to requires a git ref or SHA");
		} else if (arg === "--from-scratch") {
			opts.fromScratch = argv[++i] ?? null;
			if (!opts.fromScratch) throw new Error("--from-scratch requires a directory path");
		} else {
			throw new Error(`Unknown argument: ${arg}`);
		}
	}
	return opts;
}

function usage() {
	return [
		"Usage: node tools/sync-fork-upstream.mjs [options]",
		"",
		"Sync a tracked fork under forks/<name> onto a newer upstream ref using a",
		"scratch clone under $YOLO_DURABLE_DIR (never /tmp).",
		"",
		"Options:",
		"  --list                   List all tracked forks, upstream URLs, and current bases",
		"  --fork <name>            Fork name from forks/fork-snapshots.manifest.json",
		"  --to <ref>               Target upstream tag, branch, or SHA (default: pack follow rule)",
		"  --apply                  Sync merged tree into forks/<name> and update manifest",
		"  --from-scratch <dir>     Sync an already-resolved scratch clone HEAD into forks/<name>",
		"  --json                   Emit machine-readable JSON output",
		"  -h, --help               Show this help text",
	].join("\n");
}

function git(cwd, args, { allowFail = false } = {}) {
	const res = spawnSync("git", args, { cwd, encoding: "utf8" });
	if (res.status !== 0 && !allowFail) {
		throw new Error(`git ${args.join(" ")} failed (exit ${res.status}): ${(res.stderr || res.stdout).trim()}`);
	}
	return res;
}

function durableRoot() {
	const dir = process.env.YOLO_DURABLE_DIR || path.join(REPO_ROOT, ".yolo", "durable");
	fs.mkdirSync(dir, { recursive: true });
	return dir;
}

function syncArchiveToFork(scratchDir, ref, forkName, targetSha) {
	const forkDir = path.join(REPO_ROOT, "forks", forkName);
	fs.rmSync(forkDir, { recursive: true, force: true });
	fs.mkdirSync(forkDir, { recursive: true });
	const archive = spawnSync("git", ["archive", ref], { cwd: scratchDir, maxBuffer: 512 * 1024 * 1024 });
	if (archive.status !== 0) {
		throw new Error(`git archive ${ref} failed: ${archive.stderr?.toString("utf8")}`);
	}
	const untar = spawnSync("tar", ["-x", "-C", forkDir], { input: archive.stdout });
	if (untar.status !== 0) {
		throw new Error(`tar extract failed: ${untar.stderr?.toString("utf8")}`);
	}
	const fileList = git(scratchDir, ["ls-tree", "-r", "--name-only", ref]).stdout.trim();
	const fileCount = fileList ? fileList.split("\n").length : 0;
	const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8"));
	const prevEntry = manifest.forks.find((item) => item.name === forkName);
	const prevBase = prevEntry?.upstream_base;
	let workflowFilesChanged = [];
	if (prevBase && prevBase !== targetSha) {
		const wfDiff = git(scratchDir, ["diff", "--name-only", prevBase, targetSha, "--", ".github/workflows"], { allowFail: true });
		if (wfDiff.status === 0) {
			workflowFilesChanged = wfDiff.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
		}
	}
	const updated = updateManifestEntry(manifest, forkName, { upstreamBase: targetSha, files: fileCount });
	fs.writeFileSync(MANIFEST_PATH, `${JSON.stringify(updated, null, 2)}\n`, "utf8");
	return { forkDir, fileCount, upstreamBase: targetSha, workflowFilesChanged };
}

function main() {
	let opts;
	try {
		opts = parseArgs(process.argv.slice(2));
	} catch (error) {
		console.error(`Error: ${error.message}\n\n${usage()}`);
		process.exit(2);
	}
	if (opts.help) {
		console.log(usage());
		return;
	}
	const catalog = loadForkCatalog(REPO_ROOT);
	if (opts.list) {
		if (opts.json) {
			console.log(JSON.stringify(catalog, null, 2));
		} else {
			for (const f of catalog) {
				console.log(`${f.name.padEnd(22)} base=${f.upstreamBase.slice(0, 12)} follow=${f.follow.padEnd(7)} source=${f.sourceUrl ?? "(none)"}`);
			}
		}
		return;
	}
	if (!opts.fork) {
		console.error(`Error: specify --list or --fork <name>\n\n${usage()}`);
		process.exit(2);
	}
	const fork = catalog.find((entry) => entry.name === opts.fork);
	if (!fork) {
		console.error(`Error: unknown fork '${opts.fork}'. Valid forks: ${catalog.map((f) => f.name).join(", ")}`);
		process.exit(2);
	}

	if (opts.fromScratch) {
		if (!opts.to || !opts.apply) {
			console.error("Error: --from-scratch requires --to <upstream-sha> and --apply");
			process.exit(2);
		}
		const scratchDir = path.resolve(opts.fromScratch);
		const targetSha = git(scratchDir, ["rev-parse", `${opts.to}^{commit}`]).stdout.trim();
		const synced = syncArchiveToFork(scratchDir, "HEAD", fork.name, targetSha);
		const result = { status: "applied", fork: fork.name, ...synced };
		if (opts.json) {
			console.log(JSON.stringify(result, null, 2));
		} else {
			console.log(`Synced ${synced.fileCount} files into forks/${fork.name} (upstream_base=${targetSha}).`);
			if (synced.workflowFilesChanged.length > 0) {
				console.log(`Note: upstream changed .github/workflows/* (${synced.workflowFilesChanged.join(", ")}).`);
				console.log(`GITHUB_TOKEN in CI cannot push workflow-file changes; after pushing main, project & push patch/${fork.name} over SSH:`);
				console.log(`  python3 tools/project-patch-branches.py --apply --fork ${fork.name}`);
				console.log(`  git push --force-with-lease origin refs/heads/patch/${fork.name}:refs/heads/patch/${fork.name}`);
			}
		}
		return;
	}

	if (!fork.sourceUrl) {
		console.error(`Error: fork '${fork.name}' has no upstream source URL in pack.json`);
		process.exit(1);
	}

	const scratchDir = path.join(durableRoot(), `sync-fork-${fork.name}`);
	if (!fs.existsSync(path.join(scratchDir, ".git"))) {
		fs.rmSync(scratchDir, { recursive: true, force: true });
		execFileSync("git", ["clone", "--tags", fork.sourceUrl, scratchDir], { stdio: "inherit" });
	} else {
		git(scratchDir, ["merge", "--abort"], { allowFail: true });
		git(scratchDir, ["reset", "--hard"], { allowFail: true });
		git(scratchDir, ["clean", "-fd"], { allowFail: true });
		git(scratchDir, ["fetch", "origin", "--tags"]);
	}

	let targetLabel = opts.to;
	if (!targetLabel) {
		if (fork.follow === "head") {
			targetLabel = `origin/${fork.defaultBranch}`;
		} else {
			const tags = git(scratchDir, ["tag", "-l"]).stdout.split("\n").filter(Boolean);
			targetLabel = pickLatestSemverTag(tags) ?? `origin/${fork.defaultBranch}`;
		}
	}
	const targetSha = git(scratchDir, ["rev-parse", `${targetLabel}^{commit}`]).stdout.trim();
	if (targetSha === fork.upstreamBase) {
		const result = { status: "current", fork: fork.name, targetLabel, targetSha };
		console.log(opts.json ? JSON.stringify(result, null, 2) : `${fork.name} is already current at ${targetLabel} (${targetSha.slice(0, 12)}).`);
		return;
	}

	// Build our-delta branch on top of fork.upstreamBase with the exact forks/<name> tree.
	git(scratchDir, ["checkout", "-B", "our-delta", fork.upstreamBase]);
	const tracked = git(scratchDir, ["ls-files"]).stdout.split("\n").filter(Boolean);
	for (const rel of tracked) fs.rmSync(path.join(scratchDir, rel), { force: true });
	const forkSrc = path.join(REPO_ROOT, "forks", fork.name);
	fs.cpSync(forkSrc, scratchDir, { recursive: true, force: true });
	git(scratchDir, ["add", "-A"]);
	const hasDelta = git(scratchDir, ["diff", "--cached", "--quiet"], { allowFail: true }).status !== 0;
	if (hasDelta) {
		git(scratchDir, ["commit", "-m", `matt-pi delta on ${fork.upstreamBase.slice(0, 12)}`]);
	}

	const mergeBranch = `merge-${targetSha.slice(0, 12)}`;
	git(scratchDir, ["checkout", "-B", mergeBranch, targetSha]);
	const mergeRes = git(scratchDir, ["merge", "--no-commit", "--no-ff", "our-delta"], { allowFail: true });
	const conflicts = git(scratchDir, ["diff", "--name-only", "--diff-filter=U"]).stdout.split("\n").filter(Boolean);

	if (mergeRes.status !== 0 || conflicts.length > 0) {
		const result = {
			status: "conflicts",
			fork: fork.name,
			scratchDir,
			mergeBranch,
			fromBase: fork.upstreamBase,
			targetLabel,
			targetSha,
			conflictCount: conflicts.length,
			conflicts,
			finishCommand: `node tools/sync-fork-upstream.mjs --fork ${fork.name} --from-scratch ${scratchDir} --to ${targetSha} --apply`,
		};
		if (opts.json) {
			console.log(JSON.stringify(result, null, 2));
		} else {
			console.log(`Merge of ${fork.name} onto ${targetLabel} (${targetSha.slice(0, 12)}) has ${conflicts.length} conflict(s) in ${scratchDir}:`);
			for (const file of conflicts) console.log(`  - ${file}`);
			console.log("\nResolve conflicts by intent, test in the scratch clone, commit, then run:");
			console.log(`  ${result.finishCommand}`);
		}
		process.exit(1);
	}

	git(scratchDir, ["commit", "-m", `merge: ${fork.name} onto ${targetLabel} (${targetSha.slice(0, 12)})`]);
	if (opts.apply) {
		const synced = syncArchiveToFork(scratchDir, "HEAD", fork.name, targetSha);
		const result = { status: "applied", fork: fork.name, targetLabel, targetSha, scratchDir, ...synced };
		if (opts.json) {
			console.log(JSON.stringify(result, null, 2));
		} else {
			console.log(`Clean merge applied: ${synced.fileCount} files synced into forks/${fork.name} at ${targetLabel} (${targetSha.slice(0, 12)}).`);
			if (synced.workflowFilesChanged.length > 0) {
				console.log(`Note: upstream changed .github/workflows/* (${synced.workflowFilesChanged.join(", ")}).`);
				console.log(`GITHUB_TOKEN in CI cannot push workflow-file changes; after pushing main, project & push patch/${fork.name} over SSH:`);
				console.log(`  python3 tools/project-patch-branches.py --apply --fork ${fork.name}`);
				console.log(`  git push --force-with-lease origin refs/heads/patch/${fork.name}:refs/heads/patch/${fork.name}`);
			}
		}
		return;
	}
	const result = { status: "clean", fork: fork.name, targetLabel, targetSha, scratchDir };
	console.log(opts.json ? JSON.stringify(result, null, 2) : `Clean merge verified in ${scratchDir} for ${fork.name} -> ${targetLabel} (${targetSha.slice(0, 12)}). Re-run with --apply to sync into forks/${fork.name}.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main();
}
