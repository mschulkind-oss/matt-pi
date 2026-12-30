// Topological parallel DAG builder for workspace packages in `packages/*`.
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";

const DEPENDENCY_SECTIONS = ["dependencies", "devDependencies", "peerDependencies"];

function spawnNpm(args, options) {
	if (process.platform !== "win32") return spawn("npm", args, options);
	const npmCli = process.env.npm_execpath;
	if (!npmCli) throw new Error("Cannot locate npm on Windows. Run this command through its npm script.");
	if (!existsSync(npmCli)) throw new Error(`Cannot locate the npm CLI: ${npmCli}`);
	return spawn(process.execPath, [npmCli, ...args], options);
}

function defaultRunPackage(pkg, { signal, repoRoot, skipSourceMaps }) {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new Error(`Build aborted before starting ${pkg.name}`));
			return;
		}
		const tscBin = repoRoot ? join(repoRoot, "node_modules", ".bin", "tsc") : null;
		const detached = process.platform !== "win32";
		let child;
		if (pkg.command === "tsc -p tsconfig.build.json" && tscBin && existsSync(tscBin)) {
			const args = ["-p", "tsconfig.build.json"];
			if (skipSourceMaps) args.push("--sourceMap", "false", "--declarationMap", "false", "--inlineSources", "false");
			child = spawn(tscBin, args, {
				cwd: pkg.directory,
				detached,
				stdio: ["ignore", "pipe", "pipe"],
			});
		} else {
			child = spawnNpm(["run", pkg.script], {
				cwd: pkg.directory,
				detached,
				stdio: ["ignore", "pipe", "pipe"],
			});
		}
		const chunks = [];
		child.stdout?.on("data", (chunk) => chunks.push(chunk));
		child.stderr?.on("data", (chunk) => chunks.push(chunk));

		const onAbort = () => {
			if (detached && child.pid) {
				try {
					process.kill(-child.pid, "SIGTERM");
					return;
				} catch {
					// Fall back to direct child signal if the process group already exited.
				}
			}
			if (!child.killed) child.kill("SIGTERM");
		};
		signal?.addEventListener("abort", onAbort, { once: true });

		child.on("error", (error) => {
			signal?.removeEventListener("abort", onAbort);
			reject(new Error(`Failed to spawn "${pkg.script}" for ${pkg.name}: ${error.message}`));
		});

		child.on("close", (code, termSignal) => {
			signal?.removeEventListener("abort", onAbort);
			const output = Buffer.concat(chunks).toString("utf8").trim();
			if (code === 0) {
				resolve({ output });
				return;
			}
			const detail = termSignal ? `signal ${termSignal}` : `exit code ${code}`;
			const message = output
				? `Package ${pkg.name} (${pkg.dirName}) failed "${pkg.script}" (${detail}):\n${output}`
				: `Package ${pkg.name} (${pkg.dirName}) failed "${pkg.script}" (${detail})`;
			reject(new Error(message));
		});
	});
}

/**
 * Discover buildable packages in `<repoRoot>/packages/*` and construct their
 * internal dependency DAG, validating that it is acyclic.
 */
export function buildWorkspaceGraph(repoRoot, { roots } = {}) {
	const packagesRoot = join(repoRoot, "packages");
	const entries = readdirSync(packagesRoot, { withFileTypes: true })
		.filter((entry) => entry.isDirectory() && existsSync(join(packagesRoot, entry.name, "package.json")))
		.sort((left, right) => left.name.localeCompare(right.name));

	const rawNodes = [];
	for (const entry of entries) {
		const directory = join(packagesRoot, entry.name);
		const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
		const scripts = manifest.scripts ?? {};
		const script =
			typeof scripts["build:offline"] === "string"
				? "build:offline"
				: typeof scripts.build === "string"
					? "build"
					: null;
		if (!script) continue;

		const rawDeps = new Set();
		for (const section of DEPENDENCY_SECTIONS) {
			for (const depName of Object.keys(manifest[section] ?? {})) {
				rawDeps.add(depName);
			}
		}
		const runtimeDeps = new Set();
		for (const section of ["dependencies", "optionalDependencies"]) {
			for (const depName of Object.keys(manifest[section] ?? {})) {
				runtimeDeps.add(depName);
			}
		}

		rawNodes.push({
			name: manifest.name,
			dirName: entry.name,
			directory,
			script,
			command: scripts[script],
			rawDeps,
			runtimeDeps,
		});
	}

	const rawByName = new Map(rawNodes.map((node) => [node.name, node]));
	let selectedNodes = rawNodes;
	if (Array.isArray(roots) && roots.length > 0) {
		for (const rootName of roots) {
			if (!rawByName.has(rootName)) {
				throw new Error(`Unknown workspace build root: ${rootName}`);
			}
		}
		const keep = new Set();
		const queue = [...roots];
		while (queue.length > 0) {
			const name = queue.shift();
			if (keep.has(name)) continue;
			const node = rawByName.get(name);
			if (!node) continue;
			keep.add(name);
			for (const depName of node.runtimeDeps) {
				if (rawByName.has(depName) && !keep.has(depName)) queue.push(depName);
			}
		}
		selectedNodes = rawNodes.filter((node) => keep.has(node.name));
	}

	const byName = new Map(selectedNodes.map((node) => [node.name, node]));
	const nodes = selectedNodes.map((node) => ({
		name: node.name,
		dirName: node.dirName,
		directory: node.directory,
		script: node.script,
		command: node.command,
		deps: [...node.rawDeps].filter((depName) => byName.has(depName)).sort(),
		dependents: [],
	}));

	const nodeByName = new Map(nodes.map((node) => [node.name, node]));
	for (const node of nodes) {
		for (const depName of node.deps) {
			nodeByName.get(depName).dependents.push(node.name);
		}
	}
	for (const node of nodes) {
		node.dependents.sort();
	}

	// Validate acyclicity and compute a canonical topological order (Kahn's algorithm).
	const inDegree = new Map(nodes.map((node) => [node.name, node.deps.length]));
	const queue = nodes
		.filter((node) => node.deps.length === 0)
		.map((node) => node.name)
		.sort();
	const order = [];

	while (queue.length > 0) {
		const current = queue.shift();
		order.push(current);
		for (const dependentName of nodeByName.get(current).dependents) {
			const nextDegree = inDegree.get(dependentName) - 1;
			inDegree.set(dependentName, nextDegree);
			if (nextDegree === 0) {
				queue.push(dependentName);
				queue.sort();
			}
		}
	}

	if (order.length !== nodes.length) {
		const cyclic = nodes
			.filter((node) => inDegree.get(node.name) > 0)
			.map((node) => node.name)
			.sort();
		throw new Error(`Cyclic workspace build dependency detected among: ${cyclic.join(", ")}`);
	}

	return { nodes, order };
}

/**
 * Execute a workspace build graph in topological order with bounded concurrency.
 * Fails fast on the first package error, aborting in-flight builds and waiting
 * for them to exit before rejecting.
 */
export async function executeBuildGraph(
	graph,
	{
		concurrency = Math.max(1, availableParallelism()),
		runPackage = defaultRunPackage,
		log = console.log,
		repoRoot,
		skipSourceMaps = false,
	} = {},
) {
	if (!Number.isInteger(concurrency) || concurrency < 1) {
		throw new RangeError(`concurrency must be a positive integer, got ${concurrency}`);
	}

	const nodeByName = new Map(graph.nodes.map((node) => [node.name, node]));
	const remainingDeps = new Map(graph.nodes.map((node) => [node.name, node.deps.length]));
	const ready = graph.nodes
		.filter((node) => node.deps.length === 0)
		.map((node) => node.name)
		.sort();
	const completed = [];
	const inFlight = new Set();
	const controller = new AbortController();
	let firstError = null;

	return new Promise((resolve, reject) => {
		const schedule = () => {
			if (firstError) {
				if (inFlight.size === 0) reject(firstError);
				return;
			}

			while (inFlight.size < concurrency && ready.length > 0) {
				const name = ready.shift();
				const pkg = nodeByName.get(name);
				const startedAt = Date.now();
				const task = Promise.resolve()
					.then(() => runPackage(pkg, { signal: controller.signal, repoRoot, skipSourceMaps }))
					.then(
						(result) => {
							inFlight.delete(task);
							if (!firstError) {
								completed.push(pkg.name);
								const elapsedMs = Date.now() - startedAt;
								log(`parallel-build: built ${pkg.dirName} (${pkg.script}) in ${elapsedMs}ms`);
								if (result?.output) log(result.output);
								for (const dependentName of pkg.dependents) {
									const nextCount = remainingDeps.get(dependentName) - 1;
									remainingDeps.set(dependentName, nextCount);
									if (nextCount === 0) ready.push(dependentName);
								}
							}
							schedule();
						},
						(error) => {
							inFlight.delete(task);
							if (!firstError) {
								firstError = error;
								controller.abort();
							}
							schedule();
						},
					);
				inFlight.add(task);
			}

			if (inFlight.size === 0 && ready.length === 0) {
				if (completed.length !== graph.nodes.length) {
					reject(new Error(`Incomplete build: built ${completed.length} of ${graph.nodes.length} packages`));
				} else {
					resolve(completed);
				}
			}
		};

		schedule();
	});
}

/**
 * Discover the workspace build DAG under `repoRoot` and execute it in parallel.
 */
export async function runParallelBuild({ repoRoot, roots, concurrency, runPackage, log, skipSourceMaps = false } = {}) {
	const graph = buildWorkspaceGraph(repoRoot, { roots });
	return executeBuildGraph(graph, { concurrency, runPackage, log, repoRoot, skipSourceMaps });
}
