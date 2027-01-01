import { existsSync, readdirSync, readFileSync, rmSync, rmdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export const PRUNE_DIR_NAMES = new Set(["docs", "doc", "examples", "example", "__tests__", "test", "tests"]);

const PRUNE_FILE_SUFFIXES = [
	".d.ts",
	".d.mts",
	".d.cts",
	".d.ts.map",
	".d.mts.map",
	".d.cts.map",
	".js.map",
	".mjs.map",
	".cjs.map",
	".map",
	".mts",
	".md",
	".css",
	".scss",
	".tsbuildinfo",
];

export function shouldPruneFile(name) {
	const lower = name.toLowerCase();
	if (PRUNE_FILE_SUFFIXES.some((suffix) => lower.endsWith(suffix))) return true;
	return lower === "changelog" || lower === "history";
}

function runtimeReferencesSrc(value, inTypes = false) {
	if (inTypes) return false;
	if (typeof value === "string") return /(?:^|\/)src(?:\/|$)/.test(value);
	if (Array.isArray(value)) return value.some((item) => runtimeReferencesSrc(item, false));
	if (value && typeof value === "object") {
		return Object.entries(value).some(([k, v]) => runtimeReferencesSrc(v, k === "types"));
	}
	return false;
}

export function packageUsesSrcAtRuntime(pkgDir) {
	const manifestPath = join(pkgDir, "package.json");
	if (!existsSync(manifestPath)) return true;
	try {
		const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
		return (
			runtimeReferencesSrc(manifest.main) ||
			runtimeReferencesSrc(manifest.module) ||
			runtimeReferencesSrc(manifest.bin) ||
			runtimeReferencesSrc(manifest.exports)
		);
	} catch {
		return true;
	}
}

function countFiles(dir) {
	if (!existsSync(dir)) return 0;
	let count = 0;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.isSymbolicLink() || entry.isFile()) count += 1;
		else if (entry.isDirectory()) count += countFiles(join(dir, entry.name));
	}
	return count;
}

function pruneDir(dir, isPackageRoot) {
	if (!existsSync(dir)) return;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isSymbolicLink()) continue;
		if (entry.isDirectory()) {
			if (entry.name === ".bin") continue;
			if (isPackageRoot && PRUNE_DIR_NAMES.has(entry.name)) {
				rmSync(full, { recursive: true, force: true });
				continue;
			}
			if (isPackageRoot && entry.name === "src" && !packageUsesSrcAtRuntime(dir)) {
				rmSync(full, { recursive: true, force: true });
				continue;
			}
			const dirBase = basename(dir);
			const parentBase = basename(dirname(dir));
			const childIsPackageRoot =
				(dirBase === "node_modules" && !entry.name.startsWith("@")) ||
				(parentBase === "node_modules" && dirBase.startsWith("@"));
			pruneDir(full, childIsPackageRoot);
			try {
				if (readdirSync(full).length === 0) rmdirSync(full);
			} catch {
				// Ignore non-empty or already-removed directories.
			}
		} else if (entry.isFile() && shouldPruneFile(entry.name)) {
			rmSync(full, { force: true });
		}
	}
}

export function pruneConsumerInstall(directory) {
	const beforeFiles = countFiles(directory);
	rmSync(join(directory, "artifacts"), { recursive: true, force: true });
	rmSync(join(directory, "package-lock.json"), { force: true });
	const nodeModules = join(directory, "node_modules");
	if (existsSync(nodeModules)) {
		pruneDir(nodeModules, false);
	}
	const afterFiles = countFiles(directory);
	return { beforeFiles, afterFiles, removedFiles: beforeFiles - afterFiles };
}
