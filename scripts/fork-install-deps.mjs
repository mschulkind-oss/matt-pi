// Install only the workspace packages and build/runtime dependencies needed to build
// and assemble @earendil-works/pi-coding-agent. Uses only Node.js built-ins so it can
// run before node_modules exists.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const DEFAULT_ROOT_PACKAGES = ["@earendil-works/pi-coding-agent"];
const DEFAULT_EXTRA_DEV_DEPS = ["typescript", "esbuild"];

function discoverWorkspaces(repoRoot) {
	const packagesRoot = join(repoRoot, "packages");
	const byName = new Map();
	if (!existsSync(packagesRoot)) return byName;
	for (const entry of readdirSync(packagesRoot, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const manifestPath = join(packagesRoot, entry.name, "package.json");
		if (!existsSync(manifestPath)) continue;
		const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
		if (typeof manifest.name !== "string") continue;
		byName.set(manifest.name, {
			name: manifest.name,
			dirName: entry.name,
			relDir: `packages/${entry.name}`,
			manifest,
		});
	}
	return byName;
}

function resolveLockfileKey(lockPackages, fromKey, depName) {
	const candidates = [];
	if (fromKey) {
		candidates.push(`${fromKey}/node_modules/${depName}`);
		let current = fromKey;
		while (true) {
			const idx = current.lastIndexOf("/node_modules/");
			if (idx === -1) break;
			current = current.slice(0, idx);
			candidates.push(`${current}/node_modules/${depName}`);
		}
	}
	candidates.push(`node_modules/${depName}`);
	for (const key of candidates) {
		if (Object.hasOwn(lockPackages, key)) return key;
	}
	return null;
}

function dependencyNamesOf(entry) {
	const names = new Set();
	for (const section of ["dependencies", "optionalDependencies"]) {
		for (const name of Object.keys(entry?.[section] ?? {})) names.add(name);
	}
	const peerMeta = entry?.peerDependenciesMeta ?? {};
	for (const name of Object.keys(entry?.peerDependencies ?? {})) {
		if (!peerMeta[name]?.optional) names.add(name);
	}
	return names;
}

/**
 * Compute a pruned package.json + package-lock.json containing only the transitive
 * workspace dependencies of `rootPackageNames`, their runtime/optional/non-optional-peer
 * dependencies, `@types/*` devDependencies, and `extraDevDeps` (`typescript`, `esbuild`).
 */
export function computeMinimalBuildLockfile({
	repoRoot,
	rootPackageNames = DEFAULT_ROOT_PACKAGES,
	extraDevDeps = DEFAULT_EXTRA_DEV_DEPS,
}) {
	const rootPkgPath = join(repoRoot, "package.json");
	const rootLockPath = join(repoRoot, "package-lock.json");
	const originalPkg = JSON.parse(readFileSync(rootPkgPath, "utf8"));
	const originalLock = JSON.parse(readFileSync(rootLockPath, "utf8"));
	const lockPackages = originalLock.packages ?? {};
	const workspaces = discoverWorkspaces(repoRoot);

	// 1. Transitive workspace runtime dependency closure.
	const keptWorkspaceNames = new Set();
	const wsQueue = [...rootPackageNames];
	while (wsQueue.length > 0) {
		const name = wsQueue.shift();
		if (keptWorkspaceNames.has(name)) continue;
		const ws = workspaces.get(name);
		if (!ws) continue;
		keptWorkspaceNames.add(name);
		for (const depName of Object.keys(ws.manifest.dependencies ?? {})) {
			if (workspaces.has(depName) && !keptWorkspaceNames.has(depName)) wsQueue.push(depName);
		}
		for (const depName of Object.keys(ws.manifest.optionalDependencies ?? {})) {
			if (workspaces.has(depName) && !keptWorkspaceNames.has(depName)) wsQueue.push(depName);
		}
	}

	const keptWorkspaceDirs = [...keptWorkspaceNames]
		.map((name) => workspaces.get(name).relDir)
		.sort();
	const keptWorkspaceDirSet = new Set(keptWorkspaceDirs);

	// 2. Keep build-time devDependencies: extraDevDeps + @types/* from root & kept workspaces.
	const wantedRootDevDeps = {};
	const rootDevDeps = originalPkg.devDependencies ?? {};
	for (const name of extraDevDeps) {
		if (rootDevDeps[name]) wantedRootDevDeps[name] = rootDevDeps[name];
	}
	for (const [name, version] of Object.entries(rootDevDeps)) {
		if (name.startsWith("@types/")) wantedRootDevDeps[name] = version;
	}
	for (const wsName of keptWorkspaceNames) {
		const ws = workspaces.get(wsName);
		for (const [name, version] of Object.entries(ws.manifest.devDependencies ?? {})) {
			if (name.startsWith("@types/") && !wantedRootDevDeps[name]) {
				wantedRootDevDeps[name] = version;
			}
		}
	}

	// 3. Walk package-lock.json from kept workspaces and minimal root devDeps.
	const keptKeys = new Set([""]);
	const queue = [];

	for (const relDir of keptWorkspaceDirs) {
		if (Object.hasOwn(lockPackages, relDir)) {
			keptKeys.add(relDir);
			queue.push(relDir);
		}
	}
	for (const name of Object.keys(wantedRootDevDeps)) {
		const key = resolveLockfileKey(lockPackages, "", name);
		if (key && !keptKeys.has(key)) {
			keptKeys.add(key);
			queue.push(key);
		}
	}
	for (const wsName of keptWorkspaceNames) {
		const linkKey = `node_modules/${wsName}`;
		if (Object.hasOwn(lockPackages, linkKey) && !keptKeys.has(linkKey)) {
			keptKeys.add(linkKey);
		}
	}

	// For each kept entry, also resolve dependencies declared in its workspace manifest
	// or lockfile entry, handling nested overrides and workspace links.
	while (queue.length > 0) {
		const currentKey = queue.shift();
		const entry = lockPackages[currentKey];
		if (!entry) continue;

		if (entry.link && typeof entry.resolved === "string") {
			if (keptWorkspaceDirSet.has(entry.resolved) && !keptKeys.has(entry.resolved)) {
				keptKeys.add(entry.resolved);
				queue.push(entry.resolved);
			}
			continue;
		}

		// Follow runtime + optional + non-optional peer dependencies.
		for (const depName of dependencyNamesOf(entry)) {
			const resolvedKey = resolveLockfileKey(lockPackages, currentKey, depName);
			if (!resolvedKey) continue;
			if (!keptKeys.has(resolvedKey)) {
				keptKeys.add(resolvedKey);
				queue.push(resolvedKey);
			}
		}
	}

	// 4. Construct pruned package.json.
	const prunedPkg = { ...originalPkg };
	prunedPkg.workspaces = keptWorkspaceDirs;
	prunedPkg.devDependencies = wantedRootDevDeps;
	delete prunedPkg.dependencies;

	// 5. Construct pruned package-lock.json.
	const prunedPackages = {};
	for (const key of [...keptKeys].sort()) {
		if (key === "") {
			const rootEntry = { ...lockPackages[""] };
			rootEntry.workspaces = keptWorkspaceDirs;
			rootEntry.devDependencies = wantedRootDevDeps;
			delete rootEntry.dependencies;
			prunedPackages[""] = rootEntry;
			continue;
		}
		if (keptWorkspaceDirSet.has(key)) {
			// Strip devDependencies from workspace entries inside the lockfile so npm ci
			// does not complain about missing devDependency nodes we intentionally pruned.
			const wsEntry = { ...lockPackages[key] };
			delete wsEntry.devDependencies;
			prunedPackages[key] = wsEntry;
			continue;
		}
		prunedPackages[key] = lockPackages[key];
	}

	const prunedLock = {
		...originalLock,
		packages: prunedPackages,
	};

	return {
		packageJson: prunedPkg,
		packageLock: prunedLock,
		stats: {
			originalEntries: Object.keys(lockPackages).length,
			prunedEntries: Object.keys(prunedPackages).length,
			keptWorkspaces: keptWorkspaceDirs,
		},
	};
}

function runNpmCi(repoRoot) {
	execFileSync("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], {
		cwd: repoRoot,
		stdio: "inherit",
	});
}

/**
 * Install only the minimal build dependencies using a temporary pruned lockfile,
 * always restoring the original package.json and package-lock.json. Falls back to
 * a full `npm ci` if the pruned install fails.
 */
export function installForkBuildDeps({
	repoRoot,
	rootPackageNames = DEFAULT_ROOT_PACKAGES,
	extraDevDeps = DEFAULT_EXTRA_DEV_DEPS,
	log = console.log,
	runCi = runNpmCi,
} = {}) {
	const pkgPath = join(repoRoot, "package.json");
	const lockPath = join(repoRoot, "package-lock.json");
	const originalPkgText = readFileSync(pkgPath, "utf8");
	const originalLockText = readFileSync(lockPath, "utf8");
	const wsBackups = [];
	const restoreAll = () => {
		writeFileSync(pkgPath, originalPkgText);
		writeFileSync(lockPath, originalLockText);
		for (const { path, text } of wsBackups) {
			writeFileSync(path, text);
		}
	};

	const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
	const signalHandlers = new Map();
	let interruptedSignal = null;
	const unregisterSignals = () => {
		for (const [sig, handler] of signalHandlers) {
			process.off(sig, handler);
		}
		signalHandlers.clear();
	};
	for (const sig of signals) {
		const handler = () => {
			interruptedSignal = sig;
			unregisterSignals();
			try {
				restoreAll();
			} finally {
				process.kill(process.pid, sig);
			}
		};
		signalHandlers.set(sig, handler);
		process.on(sig, handler);
	}

	let pruned;
	try {
		pruned = computeMinimalBuildLockfile({ repoRoot, rootPackageNames, extraDevDeps });
		writeFileSync(pkgPath, `${JSON.stringify(pruned.packageJson, null, "\t")}\n`);
		writeFileSync(lockPath, `${JSON.stringify(pruned.packageLock, null, "\t")}\n`);
		for (const relDir of pruned.stats.keptWorkspaces) {
			const wsPkgPath = join(repoRoot, relDir, "package.json");
			if (!existsSync(wsPkgPath)) continue;
			const origText = readFileSync(wsPkgPath, "utf8");
			wsBackups.push({ path: wsPkgPath, text: origText });
			const wsManifest = JSON.parse(origText);
			if (wsManifest.devDependencies) {
				delete wsManifest.devDependencies;
				writeFileSync(wsPkgPath, `${JSON.stringify(wsManifest, null, "\t")}\n`);
			}
		}
		log(
			`fork-install-deps: pruned lockfile ${pruned.stats.originalEntries} -> ${pruned.stats.prunedEntries} entries (${pruned.stats.keptWorkspaces.length} workspaces)`,
		);
		runCi(repoRoot);
		return { mode: "pruned", ...pruned.stats };
	} catch (error) {
		if (interruptedSignal) throw error;
		log(`fork-install-deps: pruned npm ci failed (${error.message.split("\n")[0]}); falling back to full npm ci`);
		restoreAll();
		runCi(repoRoot);
		return { mode: "fallback", ...(pruned?.stats ?? {}) };
	} finally {
		unregisterSignals();
		restoreAll();
	}
}
