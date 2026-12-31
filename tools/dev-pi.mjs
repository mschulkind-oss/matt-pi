#!/usr/bin/env node
/**
 * dev-pi — launch pi-native-tui (or Pi core TUI with --core) directly from this
 * checkout without needing `yolo stop && yolo`.
 *
 * - Rebuilds pi-native-tui from `yolo-packs/pi-native-tui/src` into
 *   `$YOLO_DURABLE_DIR/dev-bin/pi-native-tui-go` (<1s incremental Go build) with
 *   real git commit SHA, ISO-8601 commit timestamp, and dirty status stamped in.
 * - Replaces the jail's read-only pack-mounted `matt-pi` extensions with the live
 *   files in `/workspace/extensions/`, while preserving every non-matt-pi host
 *   extension (auth, provider policy, tok-stats, etc.) from `~/.pi/agent/extensions/`.
 * - Pass `--local-core` to also run `forks/pi/packages/coding-agent/dist/cli.js`
 *   (stamping `runtime-build.js` with current `forkCommit` + `forkCommitTime`).
 */
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function readRepoExtensions(repoRoot = REPO_ROOT) {
	const packPath = join(repoRoot, "extensions/pack.json");
	const manifest = JSON.parse(readFileSync(packPath, "utf8"));
	const entries = [];
	for (const item of manifest.contributes ?? []) {
		if (item.kind !== "files" || typeof item.into !== "string" || typeof item.from !== "string") continue;
		if (!item.into.startsWith(".pi/agent/extensions/")) continue;
		const relName = item.into.slice(".pi/agent/extensions/".length);
		if (!relName || relName.includes("/")) continue;
		entries.push({
			name: relName,
			path: join(repoRoot, "extensions", item.from),
		});
	}
	return entries;
}

/**
 * Resolve extension entry paths contributed by `settings.json` `"packages"`
 * (local directories like `~/.pi/agent/yolo-patched/pi-background-tasks` and
 * `npm:<name>[@version]` installed under `<agentDir>/npm/node_modules/`).
 * Passing `--no-extensions` to Pi skips auto-discovered package extensions too,
 * so dev-pi must forward them explicitly via `-e`.
 */
export function resolvePackageExtensions(agentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent")) {
	const settingsPath = join(agentDir, "settings.json");
	if (!existsSync(settingsPath)) return [];
	let packages;
	try {
		const parsed = JSON.parse(readFileSync(settingsPath, "utf8"));
		packages = Array.isArray(parsed?.packages) ? parsed.packages : [];
	} catch {
		return [];
	}
	const out = [];
	const seen = new Set();
	for (const spec of packages) {
		if (typeof spec !== "string" || !spec.trim()) continue;
		let pkgDir;
		if (spec.startsWith("npm:")) {
			let pkgName = spec.slice(4);
			// Strip trailing @version (preserving @scope/name).
			const atIdx = pkgName.startsWith("@") ? pkgName.indexOf("@", 1) : pkgName.indexOf("@");
			if (atIdx > 0) pkgName = pkgName.slice(0, atIdx);
			pkgDir = join(agentDir, "npm", "node_modules", pkgName);
		} else if (spec.startsWith("~/")) {
			pkgDir = join(homedir(), spec.slice(2));
		} else {
			pkgDir = resolve(spec);
		}
		if (!existsSync(pkgDir)) continue;
		const pkgJsonPath = join(pkgDir, "package.json");
		let addedFromManifest = false;
		if (existsSync(pkgJsonPath)) {
			try {
				const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
				const exts = pkg?.pi?.extensions;
				if (Array.isArray(exts)) {
					for (const rel of exts) {
						if (typeof rel !== "string") continue;
						const full = resolve(pkgDir, rel);
						if (existsSync(full) && !seen.has(full)) {
							seen.add(full);
							out.push({ name: `pkg:${basename(pkgDir)}:${basename(full)}`, path: full });
							addedFromManifest = true;
						}
					}
				}
			} catch {
				// ignore malformed package.json
			}
		}
		if (!addedFromManifest) {
			for (const candidate of ["index.ts", "index.js"]) {
				const full = join(pkgDir, candidate);
				if (existsSync(full) && !seen.has(full)) {
					seen.add(full);
					out.push({ name: `pkg:${basename(pkgDir)}`, path: full });
					break;
				}
			}
		}
	}
	return out;
}

/**
 * Merge live repo extensions with non-matt-pi extensions installed in agentExtDir
 * plus package extensions from settings.json.
 * Any filename owned by the repo wins over the stale `:ro` bind mount in agentExtDir.
 */
export function resolveMergedExtensions({
	repoRoot = REPO_ROOT,
	agentExtDir = join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "extensions"),
} = {}) {
	const repoExts = readRepoExtensions(repoRoot);
	const repoNames = new Set(repoExts.map((e) => e.name));
	const hostExts = [];
	if (existsSync(agentExtDir)) {
		for (const entry of readdirSync(agentExtDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
			if (entry.name.startsWith(".")) continue;
			if (repoNames.has(entry.name)) continue;
			const full = join(agentExtDir, entry.name);
			let st;
			try {
				st = statSync(full);
			} catch {
				continue;
			}
			if (st.isFile() && /\.(?:[cm]?js|ts)$/.test(entry.name)) {
				hostExts.push({ name: entry.name, path: full });
			} else if (st.isDirectory() && (existsSync(join(full, "index.ts")) || existsSync(join(full, "index.js")) || existsSync(join(full, "package.json")))) {
				hostExts.push({ name: entry.name, path: full });
			}
		}
	}
	const pkgExts = resolvePackageExtensions(dirname(agentExtDir));
	return [...hostExts, ...pkgExts, ...repoExts];
}

export function parseDevArgs(argv) {
	let core = false;
	let localCore = false;
	let dryRun = false;
	const passthrough = [];
	for (const arg of argv) {
		if (arg === "--core") core = true;
		else if (arg === "--local-core") localCore = true;
		else if (arg === "--dry-run") dryRun = true;
		else passthrough.push(arg);
	}
	return { core, localCore, dryRun, passthrough };
}

export function buildExtensionArgs(extensions) {
	const args = ["--no-extensions"];
	for (const ext of extensions) {
		args.push("-e", ext.path);
	}
	return args;
}

function gitInfo(repoRoot) {
	const run = (...args) => {
		try {
			return execFileSync("git", ["-C", repoRoot, ...args], {
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
			}).trim();
		} catch {
			return "";
		}
	};
	const commit = run("rev-parse", "HEAD") || "unknown";
	const commitTime = run("show", "-s", "--format=%cI", "HEAD") || "unknown";
	const dirty = run("status", "--porcelain") ? "true" : "false";
	return { commit, commitTime, dirty };
}

function devBinDir(repoRoot) {
	const base = process.env.YOLO_DURABLE_DIR || join(repoRoot, ".yolo/durable");
	const dir = join(base, "dev-bin");
	mkdirSync(dir, { recursive: true });
	return dir;
}

function buildNativeTui(repoRoot, outDir) {
	const { commit, commitTime, dirty } = gitInfo(repoRoot);
	const dest = join(outDir, "pi-native-tui-go");
	const tmp = `${dest}.tmp.${process.pid}`;
	const ldflags = `-X main.buildCommit=${commit} -X main.buildCommitTime=${commitTime} -X main.buildDirty=${dirty}`;
	execFileSync(
		"go",
		["build", "-mod=vendor", "-trimpath", "-ldflags", ldflags, "-o", tmp, "./cmd/pi-native-tui"],
		{
			cwd: join(repoRoot, "yolo-packs/pi-native-tui/src"),
			env: { ...process.env, CGO_ENABLED: "0" },
			stdio: "inherit",
		},
	);
	execFileSync("mv", ["-f", tmp, dest]);
	return { bin: dest, commit, commitTime, dirty };
}

function prepareLocalCoreBin(repoRoot, outDir) {
	const cliPath = join(repoRoot, "forks/pi/packages/coding-agent/dist/cli.js");
	if (!existsSync(cliPath)) {
		throw new Error(`Local Pi core dist not found at ${cliPath}. Build forks/pi first.`);
	}
	const stampScript = join(repoRoot, "forks/pi/scripts/stamp-runtime-build.mjs");
	if (existsSync(stampScript)) {
		execFileSync(process.execPath, [stampScript], { stdio: "inherit" });
	}
	const shim = join(outDir, "pi-local-core");
	writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${cliPath}" "$@"\n`, "utf8");
	chmodSync(shim, 0o755);
	return shim;
}

function main() {
	const { core, localCore, dryRun, passthrough } = parseDevArgs(process.argv.slice(2));
	const extensions = resolveMergedExtensions();
	const extArgs = buildExtensionArgs(extensions);
	const outDir = devBinDir(REPO_ROOT);

	const env = { ...process.env };
	if (localCore) {
		if (dryRun) {
			const cliPath = join(REPO_ROOT, "forks/pi/packages/coding-agent/dist/cli.js");
			if (!existsSync(cliPath)) {
				throw new Error(`Local Pi core dist not found at ${cliPath}. Build forks/pi first.`);
			}
			env.PI_BIN = join(outDir, "pi-local-core");
		} else {
			env.PI_BIN = prepareLocalCoreBin(REPO_ROOT, outDir);
		}
	}

	let binary;
	if (core) {
		binary = env.PI_BIN || "pi";
	} else if (dryRun) {
		binary = join(outDir, "pi-native-tui-go");
	} else {
		const built = buildNativeTui(REPO_ROOT, outDir);
		binary = built.bin;
		console.error(
			`[dev-pi] pi-native-tui ${built.commit.slice(0, 12)} (${built.dirty === "true" ? "dirty" : "clean"}) · ${extensions.length} extensions (${readRepoExtensions().length} live from workspace)`,
		);
	}

	const finalArgs = [...extArgs, ...passthrough];
	if (dryRun) {
		console.log(JSON.stringify({ binary, piBin: env.PI_BIN ?? "pi", extensionCount: extensions.length, args: finalArgs }, null, 2));
		return;
	}

	const res = spawnSync(binary, finalArgs, { env, stdio: "inherit" });
	process.exit(res.status ?? (res.signal ? 1 : 0));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main();
}
