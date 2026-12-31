#!/usr/bin/env node
/**
 * Sync a tracked fork under forks/<name> onto a newer upstream ref.
 *
 * Uses pack.json + forks/fork-snapshots.manifest.json as the single source of truth,
 * performs a shallow targeted fetch + synthetic 3-way merge in a persistent git cache
 * under $YOLO_DURABLE_DIR/upstream-cache/<fork> (never /tmp, never a full-history clone),
 * and optionally writes the merged tree back to forks/<name> + updates the manifest.
 */

import { spawnSync } from "node:child_process";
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

function hasExplicitRef(source) {
	if (typeof source !== "string") return false;
	const [, query = ""] = source.split("?");
	return Boolean(new URLSearchParams(query).get("ref"));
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
			patchBranch: `patch/${entry.name}`,
			patchBranchUrl: null,
		});
	}
	for (const item of pack.contributes ?? []) {
		const name = extractForkName(item.patch_branch);
		if (!name || !byName.has(name)) continue;
		const parsed = parseSourceSpec(item.source);
		const parsedPatch = parseSourceSpec(item.patch_branch);
		const record = byName.get(name);
		if (parsed) {
			record.sourceUrl = parsed.url;
			record.defaultBranch = parsed.ref;
		}
		if (parsedPatch) {
			record.patchBranchUrl = parsedPatch.url;
			record.patchBranch = parsedPatch.ref;
		}
		record.follow =
			item.follow === "head"
				? "head"
				: item.follow === "release"
					? "release"
					: hasExplicitRef(item.source)
						? "head"
						: "release";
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
		"persistent shallow git cache under $YOLO_DURABLE_DIR/upstream-cache/<fork> (never /tmp).",
		"",
		"Options:",
		"  --list                   List all tracked forks, upstream URLs, and current bases",
		"  --fork <name>            Fork name from forks/fork-snapshots.manifest.json",
		"  --to <ref>               Target upstream tag, branch, or SHA (default: pack follow rule)",
		"  --apply                  Sync merged tree into forks/<name> and update manifest",
		"  --from-scratch <dir>     Sync an already-resolved cache/scratch HEAD into forks/<name>",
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

export function resolveUpstreamCacheDir(forkName, { env = process.env, repoRoot = REPO_ROOT } = {}) {
	const durable = env.YOLO_DURABLE_DIR || path.join(repoRoot, ".yolo", "durable");
	return path.join(durable, "upstream-cache", forkName);
}

export function parseLsRemoteTags(output) {
	const tags = new Map();
	for (const line of output.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		const [sha, ref] = trimmed.split(/\s+/);
		if (!sha || !ref || !ref.startsWith("refs/tags/")) continue;
		const rawName = ref.slice("refs/tags/".length);
		if (rawName.endsWith("^{}")) {
			tags.set(rawName.slice(0, -3), sha);
		} else if (!tags.has(rawName)) {
			tags.set(rawName, sha);
		}
	}
	return tags;
}

function ensureRemote(repoDir, name, url) {
	if (!url) return;
	const existing = git(repoDir, ["remote", "get-url", name], { allowFail: true });
	if (existing.status !== 0) {
		git(repoDir, ["remote", "add", name, url]);
	} else if (existing.stdout.trim() !== url) {
		git(repoDir, ["remote", "set-url", name, url]);
	}
}

export function ensureUpstreamCacheRepo(cacheDir, { upstreamUrl, originUrl = null } = {}) {
	if (!fs.existsSync(path.join(cacheDir, ".git"))) {
		fs.mkdirSync(cacheDir, { recursive: true });
		git(cacheDir, ["init", "-q"]);
	} else {
		git(cacheDir, ["merge", "--abort"], { allowFail: true });
		git(cacheDir, ["reset", "--hard"], { allowFail: true });
		git(cacheDir, ["clean", "-fd"], { allowFail: true });
	}
	ensureRemote(cacheDir, "upstream", upstreamUrl);
	ensureRemote(cacheDir, "origin", originUrl);
	if (git(cacheDir, ["config", "user.name"], { allowFail: true }).status !== 0) {
		git(cacheDir, ["config", "user.name", "sync-fork-upstream"]);
	}
	if (git(cacheDir, ["config", "user.email"], { allowFail: true }).status !== 0) {
		git(cacheDir, ["config", "user.email", "sync-fork-upstream@local"]);
	}
	return cacheDir;
}

export function hasCommit(repoDir, sha) {
	return git(repoDir, ["cat-file", "-e", `${sha}^{commit}`], { allowFail: true }).status === 0;
}

export function fetchShallowCommit(repoDir, remote, sha) {
	if (hasCommit(repoDir, sha)) return false;
	git(repoDir, ["fetch", "--depth=1", remote, sha]);
	return true;
}

export function fetchShallowBranch(repoDir, remote, branch) {
	git(repoDir, ["fetch", "--depth=1", remote, branch]);
	return git(repoDir, ["rev-parse", "FETCH_HEAD^{commit}"]).stdout.trim();
}

export function performSyntheticThreeWayMerge(repoDir, { baseRef, theirsRef, oursRef, mergeBranch }) {
	const baseTree = git(repoDir, ["rev-parse", `${baseRef}^{tree}`]).stdout.trim();
	const theirsTree = git(repoDir, ["rev-parse", `${theirsRef}^{tree}`]).stdout.trim();
	const oursTree = git(repoDir, ["rev-parse", `${oursRef}^{tree}`]).stdout.trim();

	const synBase = git(repoDir, ["commit-tree", baseTree, "-m", `synthetic base (${baseRef.slice(0, 12)})`]).stdout.trim();
	const synTheirs = git(repoDir, ["commit-tree", theirsTree, "-p", synBase, "-m", `synthetic theirs (${theirsRef.slice(0, 12)})`]).stdout.trim();
	const synOurs = git(repoDir, ["commit-tree", oursTree, "-p", synBase, "-m", `synthetic ours (${oursRef.slice(0, 12)})`]).stdout.trim();

	git(repoDir, ["checkout", "-B", mergeBranch, synTheirs]);
	const mergeRes = git(repoDir, ["merge", "--no-commit", "--no-ff", synOurs], { allowFail: true });
	const conflicts = git(repoDir, ["diff", "--name-only", "--diff-filter=U"]).stdout.split("\n").filter(Boolean);

	return {
		synBase,
		synTheirs,
		synOurs,
		mergeBranch,
		clean: mergeRes.status === 0 && conflicts.length === 0,
		conflicts,
	};
}

function resolveOriginUrl(repoRoot, fallbackUrl) {
	const res = git(repoRoot, ["remote", "get-url", "origin"], { allowFail: true });
	const configured = res.status === 0 ? res.stdout.trim() : "";
	return configured || fallbackUrl || null;
}

function resolveTargetRef(cacheDir, fork, requestedRef) {
	if (requestedRef) {
		if (/^[0-9a-f]{40}$/i.test(requestedRef)) {
			return { targetLabel: requestedRef, targetSha: requestedRef.toLowerCase() };
		}
		const normalized = requestedRef.replace(/^(origin|upstream)\//, "");
		const lsRes = git(cacheDir, [
			"ls-remote",
			"upstream",
			`refs/tags/${normalized}`,
			`refs/tags/${normalized}^{}`,
			`refs/heads/${normalized}`,
		]);
		const byRef = new Map();
		for (const line of lsRes.stdout.split("\n")) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			const [sha, ref] = trimmed.split(/\s+/);
			if (sha && ref) byRef.set(ref, sha);
		}
		const resolved =
			byRef.get(`refs/tags/${normalized}^{}`) ??
			byRef.get(`refs/tags/${normalized}`) ??
			byRef.get(`refs/heads/${normalized}`);
		if (resolved) {
			return { targetLabel: requestedRef, targetSha: resolved };
		}
		const local = git(cacheDir, ["rev-parse", "--verify", `${requestedRef}^{commit}`], { allowFail: true });
		if (local.status === 0) {
			return { targetLabel: requestedRef, targetSha: local.stdout.trim() };
		}
		const fetchedSha = fetchShallowBranch(cacheDir, "upstream", normalized);
		return { targetLabel: requestedRef, targetSha: fetchedSha };
	}

	if (fork.follow === "release") {
		const tagsOut = git(cacheDir, ["ls-remote", "--tags", "upstream"]).stdout;
		const tagMap = parseLsRemoteTags(tagsOut);
		const latestTag = pickLatestSemverTag([...tagMap.keys()]);
		if (latestTag) {
			return { targetLabel: latestTag, targetSha: tagMap.get(latestTag) };
		}
	}

	const branch = fork.defaultBranch || "main";
	const headsOut = git(cacheDir, ["ls-remote", "--heads", "upstream", `refs/heads/${branch}`]).stdout;
	const firstLine = headsOut.split("\n").map((l) => l.trim()).find(Boolean);
	if (!firstLine) {
		throw new Error(`Could not resolve upstream branch '${branch}' for fork '${fork.name}'`);
	}
	const [sha] = firstLine.split(/\s+/);
	return { targetLabel: branch, targetSha: sha };
}

export function assertLocalForkClean(repoRoot, forkName) {
	const rel = path.join("forks", forkName);
	const status = git(repoRoot, ["status", "--porcelain", "--", rel], { allowFail: true });
	if (status.status === 0 && status.stdout.trim().length > 0) {
		throw new Error(`Refusing to overwrite ${rel}: uncommitted local changes exist:\n${status.stdout.trim()}`);
	}
}

export function materializeLocalForkCommit(repoRoot, scratchDir, forkName, baseSha) {
	const treeRes = git(repoRoot, ["rev-parse", "--verify", `HEAD:forks/${forkName}`], { allowFail: true });
	if (treeRes.status !== 0) return null;
	const tmpWork = fs.mkdtempSync(path.join(scratchDir, "local-ours-"));
	try {
		const archive = spawnSync("git", ["archive", `HEAD:forks/${forkName}`], {
			cwd: repoRoot,
			maxBuffer: 512 * 1024 * 1024,
		});
		if (archive.status !== 0) return null;
		const untar = spawnSync("tar", ["-x", "-C", tmpWork], { input: archive.stdout });
		if (untar.status !== 0) return null;
		const indexFile = path.join(scratchDir, `local-ours-index-${process.pid}`);
		const env = { ...process.env, GIT_INDEX_FILE: indexFile, GIT_WORK_TREE: tmpWork };
		const addRes = spawnSync("git", ["-C", scratchDir, "add", "-A", "-f"], { env, encoding: "utf8" });
		if (addRes.status !== 0) return null;
		const writeTreeRes = spawnSync("git", ["-C", scratchDir, "write-tree"], { env, encoding: "utf8" });
		if (writeTreeRes.status !== 0) return null;
		const treeSha = writeTreeRes.stdout.trim();
		fs.rmSync(indexFile, { force: true });
		return git(scratchDir, ["commit-tree", treeSha, "-p", baseSha, "-m", `local forks/${forkName} snapshot`]).stdout.trim();
	} finally {
		fs.rmSync(tmpWork, { recursive: true, force: true });
	}
}

function syncArchiveToFork(scratchDir, ref, forkName, targetSha) {
	assertLocalForkClean(REPO_ROOT, forkName);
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

	const originUrl = resolveOriginUrl(REPO_ROOT, fork.patchBranchUrl);
	if (!originUrl) {
		console.error(`Error: fork '${fork.name}' has no origin remote or patch_branch URL in pack.json`);
		process.exit(1);
	}

	const scratchDir = resolveUpstreamCacheDir(fork.name);
	ensureUpstreamCacheRepo(scratchDir, { upstreamUrl: fork.sourceUrl, originUrl });

	const { targetLabel, targetSha } = resolveTargetRef(scratchDir, fork, opts.to);
	if (targetSha === fork.upstreamBase) {
		const result = { status: "current", fork: fork.name, targetLabel, targetSha };
		console.log(opts.json ? JSON.stringify(result, null, 2) : `${fork.name} is already current at ${targetLabel} (${targetSha.slice(0, 12)}).`);
		return;
	}

	fetchShallowCommit(scratchDir, "upstream", fork.upstreamBase);
	fetchShallowCommit(scratchDir, "upstream", targetSha);
	const oursSha =
		materializeLocalForkCommit(REPO_ROOT, scratchDir, fork.name, fork.upstreamBase) ??
		fetchShallowBranch(scratchDir, "origin", fork.patchBranch);

	const mergeBranch = `merge-${targetSha.slice(0, 12)}`;
	const merge = performSyntheticThreeWayMerge(scratchDir, {
		baseRef: fork.upstreamBase,
		theirsRef: targetSha,
		oursRef: oursSha,
		mergeBranch,
	});
	const { conflicts } = merge;

	if (!merge.clean) {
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
