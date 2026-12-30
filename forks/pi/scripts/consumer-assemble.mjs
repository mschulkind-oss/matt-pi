// Directly assemble the standalone consumer install in ~/.local/share/pi-fork from
// the already-built workspace packages and installed node_modules, skipping npm pack
// and a second npm install. Uses only Node.js built-ins and ./consumer-prune.mjs.
import {
	chmodSync,
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, posix, relative } from "node:path";
import { packageUsesSrcAtRuntime, PRUNE_DIR_NAMES, shouldPruneFile } from "./consumer-prune.mjs";

function discoverWorkspaces(repoRoot) {
	const packagesRoot = join(repoRoot, "packages");
	const byName = new Map();
	if (!existsSync(packagesRoot)) return byName;
	for (const entry of readdirSync(packagesRoot, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const dir = join(packagesRoot, entry.name);
		const manifestPath = join(dir, "package.json");
		if (!existsSync(manifestPath)) continue;
		const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
		if (typeof manifest.name !== "string") continue;
		byName.set(manifest.name, { name: manifest.name, dir, manifest });
	}
	return byName;
}

function runtimeDepsOf(manifest) {
	const deps = new Map();
	for (const name of Object.keys(manifest?.dependencies ?? {})) {
		deps.set(name, true);
	}
	const peerMeta = manifest?.peerDependenciesMeta ?? {};
	for (const name of Object.keys(manifest?.peerDependencies ?? {})) {
		const required = !peerMeta[name]?.optional;
		if (required || !deps.has(name)) {
			deps.set(name, Boolean(deps.get(name)) || required);
		}
	}
	for (const name of Object.keys(manifest?.optionalDependencies ?? {})) {
		if (!deps.has(name)) deps.set(name, false);
	}
	return [...deps.entries()].map(([name, required]) => ({ name, required }));
}

function packageDestPath(destRoot, name) {
	return join(destRoot, "node_modules", ...name.split("/"));
}

function copyFilteredTree(src, dest, { isPackageRoot = false, skipSrc = false } = {}) {
	if (!existsSync(src)) return 0;
	const stat = lstatSync(src);
	if (stat.isSymbolicLink()) return 0;
	if (stat.isFile()) {
		const name = src.split("/").at(-1);
		if (shouldPruneFile(name)) return 0;
		mkdirSync(dirname(dest), { recursive: true });
		copyFileSync(src, dest);
		if (stat.mode & 0o111) {
			try {
				chmodSync(dest, stat.mode & 0o777);
			} catch {
				// Ignore chmod failures on restricted filesystems.
			}
		}
		return 1;
	}
	if (!stat.isDirectory()) return 0;

	let copied = 0;
	const entries = readdirSync(src, { withFileTypes: true });
	for (const entry of entries) {
		const name = entry.name;
		if (isPackageRoot && name === "node_modules") continue;
		if (isPackageRoot && PRUNE_DIR_NAMES.has(name)) continue;
		if (isPackageRoot && skipSrc && name === "src") continue;
		const childSrc = join(src, name);
		const childDest = join(dest, name);
		if (entry.isSymbolicLink()) continue;
		if (entry.isDirectory()) {
			copied += copyFilteredTree(childSrc, childDest, { isPackageRoot: false, skipSrc: false });
		} else if (entry.isFile()) {
			if (shouldPruneFile(name)) continue;
			mkdirSync(dest, { recursive: true });
			copyFileSync(childSrc, childDest);
			const fileStat = lstatSync(childSrc);
			if (fileStat.mode & 0o111) {
				try {
					chmodSync(childDest, fileStat.mode & 0o777);
				} catch {
					// Ignore chmod failures on restricted filesystems.
				}
			}
			copied += 1;
		}
	}
	return copied;
}

function compileFilesRules(files) {
	const rules = [];
	for (const rawEntry of files) {
		const trimmed = String(rawEntry).trim();
		if (!trimmed) continue;
		const negated = trimmed.startsWith("!");
		const pattern = (negated ? trimmed.slice(1) : trimmed).replace(/^\.\//, "").replace(/\/+$/, "");
		if (!pattern) continue;
		const hasGlob = /[*?[{]/.test(pattern);
		rules.push({
			negated,
			matches(relPath) {
				if (posix.matchesGlob(relPath, pattern)) return true;
				return !hasGlob && relPath.startsWith(`${pattern}/`);
			},
		});
	}
	return rules;
}

function collectWorkspaceFiles(srcDir, { skipSrc, rules, relPrefix = "", isRoot = true } = {}) {
	const results = [];
	if (!existsSync(srcDir)) return results;
	for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
		if (entry.isSymbolicLink()) continue;
		const name = entry.name;
		if (isRoot && name === "node_modules") continue;
		if (isRoot && PRUNE_DIR_NAMES.has(name)) continue;
		if (isRoot && skipSrc && name === "src") continue;
		const relPath = relPrefix ? `${relPrefix}/${name}` : name;
		const fullPath = join(srcDir, name);
		if (entry.isDirectory()) {
			results.push(...collectWorkspaceFiles(fullPath, { skipSrc, rules, relPrefix: relPath, isRoot: false }));
		} else if (entry.isFile()) {
			if (shouldPruneFile(name)) continue;
			let included = false;
			for (const rule of rules) {
				if (rule.matches(relPath)) included = !rule.negated;
			}
			if (included) results.push({ relPath, fullPath });
		}
	}
	return results;
}

function copyWorkspacePackage(srcDir, destDir, manifest) {
	mkdirSync(destDir, { recursive: true });
	let copied = 0;
	copyFileSync(join(srcDir, "package.json"), join(destDir, "package.json"));
	copied += 1;

	const skipSrc = !packageUsesSrcAtRuntime(srcDir);
	const files = Array.isArray(manifest.files) ? manifest.files : ["dist"];
	const rules = compileFilesRules(files);
	const copiedRelPaths = new Set(["package.json"]);

	for (const { relPath, fullPath } of collectWorkspaceFiles(srcDir, { skipSrc, rules })) {
		if (copiedRelPaths.has(relPath)) continue;
		copiedRelPaths.add(relPath);
		const destPath = join(destDir, relPath);
		mkdirSync(dirname(destPath), { recursive: true });
		copyFileSync(fullPath, destPath);
		const fileStat = lstatSync(fullPath);
		if (fileStat.mode & 0o111) {
			try {
				chmodSync(destPath, fileStat.mode & 0o777);
			} catch {
				// Ignore chmod failures on restricted filesystems.
			}
		}
		copied += 1;
	}

	// Preserve LICENSE files when present.
	for (const name of readdirSync(srcDir)) {
		if (/^licen[sc]e(\.|$)/i.test(name) && !shouldPruneFile(name) && !copiedRelPaths.has(name)) {
			const srcPath = join(srcDir, name);
			if (lstatSync(srcPath).isFile()) {
				copyFileSync(srcPath, join(destDir, name));
				copiedRelPaths.add(name);
				copied += 1;
			}
		}
	}
	return copied;
}

function resolveInstalledDep(repoRoot, searchChain, depName, workspaces) {
	// Walk from the innermost consumer node_modules outward to repoRoot/node_modules.
	for (const holder of searchChain) {
		const candidate = join(holder.srcDir, "node_modules", ...depName.split("/"));
		if (existsSync(join(candidate, "package.json"))) {
			const realCandidate = realpathSync(candidate);
			const ws = workspaces.get(depName);
			if (ws && realCandidate === realpathSync(ws.dir)) {
				return {
					srcDir: ws.dir,
					destDir: packageDestPath(holder.rootDestDir, depName),
					isWorkspace: true,
					holderDestDir: holder.rootDestDir,
					nestedOverride: false,
				};
			}
			const isNested = holder.destBase !== null;
			return {
				srcDir: candidate,
				destDir: isNested
					? join(holder.destBase, "node_modules", ...depName.split("/"))
					: packageDestPath(holder.rootDestDir, depName),
				isWorkspace: false,
				holderDestDir: holder.rootDestDir,
				nestedOverride: isNested,
			};
		}
	}

	// Fallback to repo root node_modules.
	const rootCandidate = join(repoRoot, "node_modules", ...depName.split("/"));
	if (existsSync(join(rootCandidate, "package.json"))) {
		const ws = workspaces.get(depName);
		if (ws && realpathSync(rootCandidate) === realpathSync(ws.dir)) {
			return {
				srcDir: ws.dir,
				destDir: null,
				isWorkspace: true,
				nestedOverride: false,
			};
		}
		return {
			srcDir: rootCandidate,
			destDir: null,
			isWorkspace: false,
			nestedOverride: false,
		};
	}

	// Direct workspace lookup if not linked at root.
	const ws = workspaces.get(depName);
	if (ws) {
		return { srcDir: ws.dir, destDir: null, isWorkspace: true, nestedOverride: false };
	}
	return null;
}

/**
 * Assemble a pruned consumer install under `directory` directly from the built
 * workspace packages and installed `repoRoot/node_modules`.
 */
export function assembleConsumerInstall({
	repoRoot,
	directory,
	rootPackageNames = ["@earendil-works/pi-coding-agent"],
}) {
	const workspaces = discoverWorkspaces(repoRoot);
	const parentDir = dirname(directory);
	mkdirSync(parentDir, { recursive: true });
	const stagingDir = mkdtempSync(join(parentDir, ".consumer-assemble-"));
	const backupDir = join(parentDir, `.consumer-backup-${process.pid}-${Date.now()}`);

	const visitedDestDirs = new Set();
	const queue = [];
	let fileCount = 0;
	let packageCount = 0;

	const enqueue = ({ name, srcDir, destDir, isWorkspace, chain }) => {
		if (visitedDestDirs.has(destDir)) return;
		visitedDestDirs.add(destDir);
		queue.push({ name, srcDir, destDir, isWorkspace, chain });
	};

	try {
		mkdirSync(join(stagingDir, "node_modules", ".bin"), { recursive: true });

		const rootDeps = {};
		for (const rootName of rootPackageNames) {
			const ws = workspaces.get(rootName);
			if (!ws) throw new Error(`Workspace package not found for consumer assembly: ${rootName}`);
			rootDeps[rootName] = ws.manifest.version;
			enqueue({
				name: rootName,
				srcDir: ws.dir,
				destDir: packageDestPath(stagingDir, rootName),
				isWorkspace: true,
				chain: [{ srcDir: ws.dir, destBase: packageDestPath(stagingDir, rootName), rootDestDir: stagingDir }],
			});
		}

		while (queue.length > 0) {
			const item = queue.shift();
			const manifest = JSON.parse(readFileSync(join(item.srcDir, "package.json"), "utf8"));
			if (item.isWorkspace) {
				fileCount += copyWorkspacePackage(item.srcDir, item.destDir, manifest);
			} else {
				const skipSrc = !packageUsesSrcAtRuntime(item.srcDir);
				fileCount += copyFilteredTree(item.srcDir, item.destDir, { isPackageRoot: true, skipSrc });
			}
			packageCount += 1;

			const nextChain = [
				{ srcDir: item.srcDir, destBase: item.destDir, rootDestDir: stagingDir },
				...item.chain,
			];
			for (const dep of runtimeDepsOf(manifest)) {
				const resolved = resolveInstalledDep(repoRoot, nextChain, dep.name, workspaces);
				if (!resolved) {
					if (dep.required) {
						throw new Error(`Missing required dependency "${dep.name}" for "${item.name}"`);
					}
					continue; // Optional dep not installed on this platform.
				}
				const destDir = resolved.destDir ?? packageDestPath(stagingDir, dep.name);
				const depChain = resolved.isWorkspace
					? [{ srcDir: resolved.srcDir, destBase: destDir, rootDestDir: stagingDir }]
					: resolved.nestedOverride
						? nextChain
						: [{ srcDir: resolved.srcDir, destBase: destDir, rootDestDir: stagingDir }];
				enqueue({
					name: dep.name,
					srcDir: resolved.srcDir,
					destDir,
					isWorkspace: resolved.isWorkspace,
					chain: depChain,
				});
			}
		}

		// Write consumer manifest.
		const consumerManifest = {
			private: true,
			type: "module",
			dependencies: rootDeps,
		};
		writeFileSync(join(stagingDir, "package.json"), `${JSON.stringify(consumerManifest, null, "\t")}\n`);
		fileCount += 1;

		// Link all bins declared by root packages into node_modules/.bin.
		const binDir = join(stagingDir, "node_modules", ".bin");
		for (const rootName of rootPackageNames) {
			const pkgDir = packageDestPath(stagingDir, rootName);
			const manifest = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
			const bins =
				typeof manifest.bin === "string"
					? { [rootName.split("/").at(-1)]: manifest.bin }
					: (manifest.bin ?? {});
			for (const [binName, target] of Object.entries(bins)) {
				const absTarget = join(pkgDir, target.replace(/^\.\//, ""));
				if (existsSync(absTarget)) {
					try {
						chmodSync(absTarget, 0o755);
					} catch {
						// Ignore chmod errors.
					}
				}
				const linkPath = join(binDir, binName);
				rmSync(linkPath, { force: true });
				symlinkSync(relative(binDir, absTarget), linkPath);
			}
		}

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

	return { packageCount, fileCount };
}
