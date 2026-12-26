// Directly assemble the standalone consumer install in ~/.local/share/pi-fork from
// the already-built workspace packages and installed node_modules, skipping npm pack
// and a second npm install. Uses only Node.js built-ins and ./consumer-prune.mjs.
import {
	chmodSync,
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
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
	const deps = new Set();
	for (const section of ["dependencies", "optionalDependencies"]) {
		for (const name of Object.keys(manifest?.[section] ?? {})) deps.add(name);
	}
	return [...deps];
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

function copyWorkspacePackage(srcDir, destDir, manifest) {
	mkdirSync(destDir, { recursive: true });
	let copied = 0;
	copyFileSync(join(srcDir, "package.json"), join(destDir, "package.json"));
	copied += 1;

	const skipSrc = !packageUsesSrcAtRuntime(srcDir);
	const files = Array.isArray(manifest.files) ? manifest.files : ["dist"];
	const copiedRoots = new Set();
	for (const rawEntry of files) {
		const cleaned = String(rawEntry).replace(/^\.\//, "").replace(/\/+$/, "");
		if (!cleaned) continue;
		// Normalize globbed directory patterns such as "dist/**/*" or "native/linux/prebuilds/**/*.node"
		// down to their static directory prefix before filtering.
		const globIdx = cleaned.indexOf("*");
		const entry =
			globIdx === -1
				? cleaned
				: cleaned.slice(0, globIdx).replace(/\/[^/]*$/, "").replace(/\/+$/, "");
		if (!entry || copiedRoots.has(entry)) continue;
		const top = entry.split("/")[0];
		if (PRUNE_DIR_NAMES.has(top)) continue;
		if (top === "src" && skipSrc) continue;
		if (shouldPruneFile(entry)) continue;
		const srcPath = join(srcDir, entry);
		if (!existsSync(srcPath)) continue;
		copiedRoots.add(entry);
		copied += copyFilteredTree(srcPath, join(destDir, entry), { isPackageRoot: false, skipSrc: false });
	}
	// Preserve LICENSE files when present.
	for (const name of readdirSync(srcDir)) {
		if (/^licen[sc]e(\.|$)/i.test(name) && !shouldPruneFile(name)) {
			const srcPath = join(srcDir, name);
			if (lstatSync(srcPath).isFile()) {
				copyFileSync(srcPath, join(destDir, name));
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
	rmSync(directory, { recursive: true, force: true });
	mkdirSync(join(directory, "node_modules", ".bin"), { recursive: true });

	const visitedDestDirs = new Set();
	const queue = [];
	let fileCount = 0;
	let packageCount = 0;

	const enqueue = ({ name, srcDir, destDir, isWorkspace, chain }) => {
		if (visitedDestDirs.has(destDir)) return;
		visitedDestDirs.add(destDir);
		queue.push({ name, srcDir, destDir, isWorkspace, chain });
	};

	const rootDeps = {};
	for (const rootName of rootPackageNames) {
		const ws = workspaces.get(rootName);
		if (!ws) throw new Error(`Workspace package not found for consumer assembly: ${rootName}`);
		rootDeps[rootName] = ws.manifest.version;
		enqueue({
			name: rootName,
			srcDir: ws.dir,
			destDir: packageDestPath(directory, rootName),
			isWorkspace: true,
			chain: [{ srcDir: ws.dir, destBase: packageDestPath(directory, rootName), rootDestDir: directory }],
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
			{ srcDir: item.srcDir, destBase: item.destDir, rootDestDir: directory },
			...item.chain,
		];
		for (const depName of runtimeDepsOf(manifest)) {
			const resolved = resolveInstalledDep(repoRoot, nextChain, depName, workspaces);
			if (!resolved) continue; // Optional native dep not installed on this platform.
			const destDir = resolved.destDir ?? packageDestPath(directory, depName);
			const depChain = resolved.isWorkspace
				? [{ srcDir: resolved.srcDir, destBase: destDir, rootDestDir: directory }]
				: resolved.nestedOverride
					? nextChain
					: [{ srcDir: resolved.srcDir, destBase: destDir, rootDestDir: directory }];
			enqueue({
				name: depName,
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
	writeFileSync(join(directory, "package.json"), `${JSON.stringify(consumerManifest, null, "\t")}\n`);
	fileCount += 1;

	// Link all bins declared by root packages into node_modules/.bin.
	const binDir = join(directory, "node_modules", ".bin");
	for (const rootName of rootPackageNames) {
		const pkgDir = packageDestPath(directory, rootName);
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

	return { packageCount, fileCount };
}
