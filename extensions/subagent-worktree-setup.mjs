#!/usr/bin/env node
// pi-subagents `worktreeSetupHook`: carry untracked environment state into a
// managed worktree.
//
// A managed worktree materializes only tracked files (`node_modules` is
// symlinked automatically). Untracked inputs a child needs -- local `.env*`
// files and generated workspace manifests such as `pnpm-workspace.yaml` -- are
// therefore absent. This hook copies them from the main checkout into the
// worktree and declares every copy in `syntheticPaths`, so diff capture never
// sees them and a patch stays clean.
//
// The hook reads its stdin JSON ({ repoRoot, worktreePath, ... }) and writes one
// JSON object to stdout: { "syntheticPaths": [".env.local", "pnpm-workspace.yaml"] }.
//
// `.env*` files are copied unconditionally (root level only). A workspace
// manifest is copied only when all three hold: the main checkout lists it in
// `.pi/worktree-setup.json` as { "workspaceManifests": ["pnpm-workspace.yaml"] },
// the main checkout has it, and the worktree does not. The listing is the
// project's explicit opt-in; nothing is guessed from a filename pattern.
//
// A file the worktree already has is never touched: tracked paths cannot be
// declared synthetic, and the existing copy is authoritative.
import { copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

function readStdin() {
	return new Promise((resolve, reject) => {
		let data = "";
		process.stdin.setEncoding("utf8");
		process.stdin.on("data", (chunk) => { data += chunk; });
		process.stdin.on("end", () => resolve(data));
		process.stdin.on("error", reject);
	});
}

function entryIfExists(path) {
	try { return lstatSync(path); } catch { return undefined; }
}

function isRegularFile(path) {
	return entryIfExists(path)?.isFile() === true;
}

// The project's explicit manifest list, or [] when it has not opted in.
function listedWorkspaceManifests(repoRoot) {
	const configPath = join(repoRoot, ".pi", "worktree-setup.json");
	if (!isRegularFile(configPath)) return [];
	let parsed;
	try { parsed = JSON.parse(readFileSync(configPath, "utf8")); }
	catch (error) { throw new Error(`${configPath} is not valid JSON: ${error.message}`); }
	const listed = parsed?.workspaceManifests;
	if (listed === undefined) return [];
	if (!Array.isArray(listed) || listed.some((name) => typeof name !== "string" || !name.trim())) {
		throw new Error(`${configPath}: "workspaceManifests" must be an array of non-empty file names`);
	}
	const resolvedRoot = resolve(repoRoot);
	return listed.map((rawName) => {
		const trimmed = rawName.trim();
		if (isAbsolute(trimmed)) {
			throw new Error(`${configPath}: workspaceManifests entry ${JSON.stringify(rawName)} must be relative to repoRoot`);
		}
		const resolved = resolve(resolvedRoot, trimmed);
		const rel = relative(resolvedRoot, resolved);
		if (!rel || rel === "." || rel.startsWith("..") || isAbsolute(rel)) {
			throw new Error(`${configPath}: workspaceManifests entry ${JSON.stringify(rawName)} escapes repoRoot`);
		}
		return rel;
	});
}

async function main() {
	const input = JSON.parse(await readStdin());
	if (!input || typeof input !== "object" || Array.isArray(input)) {
		throw new Error("hook input must be a JSON object");
	}
	const { repoRoot, worktreePath } = input;
	if (typeof repoRoot !== "string" || !repoRoot.trim() || typeof worktreePath !== "string" || !worktreePath.trim()) {
		throw new Error("hook input must include non-empty repoRoot and worktreePath");
	}

	// Root-level `.env*` files, then the listed manifests that may be nested.
	const candidates = readdirSync(repoRoot)
		.filter((name) => name.startsWith(".env") && isRegularFile(join(repoRoot, name)));
	for (const name of listedWorkspaceManifests(repoRoot)) {
		if (!candidates.includes(name)) candidates.push(name);
	}

	const syntheticPaths = [];
	for (const name of candidates) {
		const source = join(repoRoot, name);
		const target = join(worktreePath, name);
		if (!isRegularFile(source)) continue;
		if (entryIfExists(target)) continue;
		mkdirSync(dirname(target), { recursive: true });
		copyFileSync(source, target);
		syntheticPaths.push(name);
	}

	process.stdout.write(JSON.stringify({ syntheticPaths }));
}

main().catch((error) => {
	process.stderr.write(`subagent worktree setup failed: ${error instanceof Error ? error.message : String(error)}\n`);
	process.exitCode = 1;
});
