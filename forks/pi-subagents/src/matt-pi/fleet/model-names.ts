/**
 * The registry's own display name for a recorded model, when one is reachable.
 *
 * A row records only the model id (`provider/id`); the registry object that carries the catalog
 * `name` ("Wonder 1.0", "Spark 1.3", "DeepSeek Floor") stays on the extension context and never
 * reaches the pure row formatters. So the row reads the names out of the agent home at render
 * time, and there are **two rendered files** because yolo delivers a provider's rows on one of
 * two surfaces (`docs/pi/model-inheritance.md` §2):
 *
 * - `models.json` — the catalog rows for a provider pi does not ship (`meta`, `openrouter-200k`).
 * - `yolo-model-lists.json` — the registered rows for one pi **does** ship (`openrouter`) or one
 *   a pack narrowed; the `yolo-model-lists` extension registers them, and a launch that composes
 *   its own list hands it in `YOLO_PI_MODEL_LISTS` instead of writing the file. A provider pi
 *   ships gets no `models.json` row at all, so reading only that file leaves the owner's own
 *   `openrouter/deepseek/deepseek-v4.1-flash:floor` — named `DeepSeek Floor` — unnamed.
 *
 * Every failure is a fallback, never a throw and never a blank: a missing, unreadable or
 * malformed file, and a model neither file names, all render the id's own words via
 * `derivedDisplayName` (provider, entitlement, window bracket and `:route` suffix stripped, so
 * no fallback can spell a provider or a raw id); an absent model still renders the role alone.
 */

import * as fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { THINKING_LEVELS, splitKnownThinkingSuffix } from "../../shared/model-info.ts";
import { getAgentDir } from "../../shared/utils.ts";

const MODEL_THINKING_SEAM = ":";
const BEDROCK_PROFILE_PREFIX = "us.";
const CONTRIBUTOR_SUFFIX = "-contributor";

export function recordedModelId(modelThinking?: string): string | undefined {
	if (!modelThinking) return undefined;
	const { baseModel } = splitKnownThinkingSuffix(modelThinking);
	const seam = baseModel.lastIndexOf(MODEL_THINKING_SEAM);
	const seamSuffix = seam >= 0 ? baseModel.slice(seam + MODEL_THINKING_SEAM.length) : "";
	const withoutThinking = seam >= 0 && (THINKING_LEVELS as readonly string[]).includes(seamSuffix) ? baseModel.slice(0, seam) : baseModel;
	const id = withoutThinking.trim();
	return id || undefined;
}

export function formatModelAlias(modelThinking?: string): string | undefined {
	const recorded = recordedModelId(modelThinking);
	if (!recorded) return undefined;
	let alias = recorded.replace(/\[[^\]]*\]$/, "");
	const slash = alias.lastIndexOf("/");
	if (slash >= 0) alias = alias.slice(slash + 1);
	if (alias.startsWith(BEDROCK_PROFILE_PREFIX)) alias = alias.slice(alias.lastIndexOf(".") + 1);
	if (alias.endsWith(CONTRIBUTOR_SUFFIX)) alias = alias.slice(0, -CONTRIBUTOR_SUFFIX.length);
	alias = alias.trim();
	return alias || undefined;
}

/** A registry's `name`s, keyed by the full id a row records and by the bare id a provider may rename. */
interface ModelNameRegistry {
	byFullId: Map<string, string>;
	byId: Map<string, string>;
}

/** One file of name rows, and the env var a launch may hand the same document in instead. */
interface RegistrySource {
	path: string;
	env?: string;
}

/** The launch's own copy of the registered lists; the extension that registers them reads it first. */
const MODEL_LISTS_ENV = "YOLO_PI_MODEL_LISTS";

/** Both rendered files, `models.json` first so a row it already named keeps exactly that name. */
function registrySources(): RegistrySource[] {
	const agentDir = getAgentDir();
	return [
		{ path: path.join(agentDir, "models.json") },
		{ path: path.join(agentDir, "yolo-model-lists.json"), env: MODEL_LISTS_ENV },
	];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** One `providers[<provider>].models[]` row: the id a record names and the name to show for it. */
interface RegistryRow {
	fullId: string;
	id: string;
	name: string;
}

/** Every named row in one rendered document, in file order. `[route]`/`[200k]` in an id is left in the id. */
function registryRows(value: unknown): RegistryRow[] {
	if (!isRecord(value) || !isRecord(value.providers)) return [];
	const rows: RegistryRow[] = [];
	for (const [provider, config] of Object.entries(value.providers)) {
		const models = isRecord(config) ? config.models : undefined;
		if (!Array.isArray(models)) continue;
		for (const model of models) {
			if (!isRecord(model)) continue;
			const id = typeof model.id === "string" ? model.id.trim() : "";
			const name = typeof model.name === "string" ? model.name.trim() : "";
			if (!id || !name) continue;
			rows.push({ fullId: `${provider}/${id}`, id, name });
		}
	}
	return rows;
}

/** The rows as one registry: a full id keeps its first name, a bare id only while every provider agrees. */
function buildRegistry(rows: readonly RegistryRow[]): ModelNameRegistry {
	const byFullId = new Map<string, string>();
	const byId = new Map<string, string>();
	const ambiguous = new Set<string>();
	for (const row of rows) {
		if (!byFullId.has(row.fullId)) byFullId.set(row.fullId, row.name);
		const seen = byId.get(row.id);
		if (seen === undefined) byId.set(row.id, row.name);
		else if (seen !== row.name) ambiguous.add(row.id);
	}
	for (const id of ambiguous) byId.delete(id);
	return { byFullId, byId };
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

interface CachedRegistry {
	agentDir: string;
	handed: string | undefined;
	modelsPath: string;
	listsPath: string;
	registry: ModelNameRegistry;
}

let cachedRegistry: CachedRegistry | undefined;
let watchedAgentDir: string | undefined;
let activeWatcher: fs.FSWatcher | undefined;
let writeHooksInstalled = false;

const require = createRequire(import.meta.url);

function pathToString(target: unknown): string | undefined {
	if (typeof target === "string") return target;
	if (target instanceof URL) return target.protocol === "file:" ? fileURLToPath(target) : undefined;
	if (Buffer.isBuffer(target)) return target.toString("utf8");
	return undefined;
}

function invalidateIfModelFile(target: unknown, includeDirRemoval = false): void {
	const cached = cachedRegistry;
	if (!cached) return;
	const p = pathToString(target);
	if (!p) return;
	if (p.endsWith("models.json") || p.endsWith("yolo-model-lists.json")) {
		const resolved = path.resolve(p);
		if (resolved === cached.modelsPath || resolved === cached.listsPath) {
			cachedRegistry = undefined;
		}
		return;
	}
	if (includeDirRemoval) {
		const resolved = path.resolve(p);
		if (resolved === cached.agentDir || cached.agentDir.startsWith(`${resolved}${path.sep}`)) {
			cachedRegistry = undefined;
		}
	}
}

/**
 * Intercept same-process synchronous file mutations to `models.json` / `yolo-model-lists.json`
 * so callers (including synchronous unit tests) see immediate invalidation without hot-path `statSync`.
 */
function ensureWriteHooks(): void {
	if (writeHooksInstalled) return;
	writeHooksInstalled = true;
	const cjsFs = require("node:fs") as Record<string, unknown>;
	const singleArgMethods = ["writeFileSync", "appendFileSync", "truncateSync", "unlinkSync"] as const;
	for (const method of singleArgMethods) {
		const orig = cjsFs[method];
		if (typeof orig !== "function") continue;
		const wrapped = function (this: unknown, target: unknown, ...rest: unknown[]) {
			invalidateIfModelFile(target);
			return (orig as (...args: unknown[]) => unknown).apply(this, [target, ...rest]);
		};
		Object.assign(wrapped, orig);
		cjsFs[method] = wrapped;
	}
	const rmOrig = cjsFs.rmSync;
	if (typeof rmOrig === "function") {
		const wrappedRm = function (this: unknown, target: unknown, ...rest: unknown[]) {
			invalidateIfModelFile(target, true);
			return (rmOrig as (...args: unknown[]) => unknown).apply(this, [target, ...rest]);
		};
		Object.assign(wrappedRm, rmOrig);
		cjsFs.rmSync = wrappedRm;
	}
	const twoArgMethods = ["renameSync", "copyFileSync"] as const;
	for (const method of twoArgMethods) {
		const orig = cjsFs[method];
		if (typeof orig !== "function") continue;
		const wrapped = function (this: unknown, src: unknown, dest: unknown, ...rest: unknown[]) {
			if (method === "renameSync") invalidateIfModelFile(src);
			invalidateIfModelFile(dest);
			return (orig as (...args: unknown[]) => unknown).apply(this, [src, dest, ...rest]);
		};
		Object.assign(wrapped, orig);
		cjsFs[method] = wrapped;
	}
	syncBuiltinESMExports();
}

function ensureWatcher(agentDir: string): void {
	if (watchedAgentDir === agentDir && activeWatcher) return;
	if (activeWatcher) {
		try {
			activeWatcher.close();
		} catch {}
		activeWatcher = undefined;
	}
	watchedAgentDir = agentDir;
	try {
		const watcher = fs.watch(agentDir, { persistent: false }, (_eventType, filename) => {
			if (!filename || filename === "models.json" || filename === "yolo-model-lists.json") {
				cachedRegistry = undefined;
			}
		});
		watcher.on("error", () => {
			if (activeWatcher === watcher) activeWatcher = undefined;
			cachedRegistry = undefined;
		});
		activeWatcher = watcher;
	} catch {
		// Agent directory may not exist yet; synchronous hooks and env checks still invalidate.
	}
}

function readSourceValue(source: RegistrySource, handed?: string): unknown {
	if (handed) return parseJson(handed);
	try {
		return parseJson(fs.readFileSync(source.path, "utf-8"));
	} catch {
		return undefined;
	}
}

/**
 * The registry both files compose, memoized in memory by `(agentDir, YOLO_PI_MODEL_LISTS)` and
 * invalidated immediately on env changes, same-process fs mutations, or `fs.watch` events —
 * avoiding any `fs.statSync` calls on the render hot path.
 */
function modelNameRegistry(): ModelNameRegistry {
	const agentDir = getAgentDir();
	const handed = process.env[MODEL_LISTS_ENV]?.trim() || undefined;
	const cached = cachedRegistry;
	const watcherActive = Boolean(activeWatcher && watchedAgentDir === agentDir);
	if (cached && cached.agentDir === agentDir && cached.handed === handed && watcherActive) {
		return cached.registry;
	}
	ensureWriteHooks();
	const sources = registrySources();
	const registry = buildRegistry(
		sources.flatMap((source) => {
			const value = readSourceValue(source, source.env ? handed : undefined);
			return value === undefined ? [] : registryRows(value);
		}),
	);
	cachedRegistry = {
		agentDir,
		handed,
		modelsPath: path.resolve(agentDir, "models.json"),
		listsPath: path.resolve(agentDir, "yolo-model-lists.json"),
		registry,
	};
	ensureWatcher(agentDir);
	return registry;
}

/** The registry keys a recorded model may match, window-bracketed variant first. */
function lookupBases(recorded: string): string[] {
	const unbracketed = recorded.replace(/\[[^\]]*\]$/, "").trim();
	return unbracketed && unbracketed !== recorded ? [recorded, unbracketed] : [recorded];
}

/**
 * The ids a recorded string may name, longest first: the whole string, then each suffix after a
 * slash. An id may itself contain a slash (`openrouter-200k/deepseek/deepseek-v4.1-flash:floor`),
 * so the registry, not the string, decides where the provider segment ends.
 */
function idCandidates(recorded: string): string[] {
	const ids = [recorded];
	let index = recorded.indexOf("/");
	while (index >= 0 && index < recorded.length - 1) {
		ids.push(recorded.slice(index + 1));
		index = recorded.indexOf("/", index + 1);
	}
	return ids;
}

/** A route/entitlement tag on the wire id (`:floor`, `:nitro`, `:free`), which names no model. */
const WIRE_SUFFIX = /:[^:/]+$/;

/**
 * The display name for a model no registry names: the id's own words with the provider,
 * entitlement, window bracket and `:route` suffix gone, so a fallback cell cannot spell a
 * provider or a raw id. `deepseek/deepseek-v4.1-flash:floor` reads `DeepSeek V4.1 Flash`;
 * `meta/muse-wonder-1.0-contributor` reads `Muse Wonder 1.0`. A version token keeps its shape
 * (`v4.1` upper-cased, never split), and a name with no such words stays undefined, so a row
 * with nothing to name renders the role alone rather than a separator.
 */
function derivedDisplayName(modelThinking?: string): string | undefined {
	const alias = formatModelAlias(modelThinking)?.replace(WIRE_SUFFIX, "").trim();
	if (!alias) return undefined;
	const words = alias.split(/[-_\s]+/).filter(Boolean);
	const name = words.map((word: string) => /^v?\d/.test(word) ? word.toUpperCase() : `${word.charAt(0).toUpperCase()}${word.slice(1)}`).join(" ");
	return name || undefined;
}

/**
 * The registry display name for a recorded model (`meta/muse-wonder-1.0-contributor` reads
 * `Wonder 1.0`, `openrouter/deepseek/deepseek-v4.1-flash:floor` reads `DeepSeek Floor`), else the
 * id's own words (`muse-spark-1.3`, `deepseek-v4.1-flash:floor` read `Muse Spark 1.3`,
 * `DeepSeek V4.1 Flash`), else undefined so a row renders the role alone.
 */
export function resolveModelDisplayName(modelThinking?: string): string | undefined {
	const recorded = recordedModelId(modelThinking);
	if (!recorded) return undefined;
	const registry = modelNameRegistry();
	for (const base of lookupBases(recorded)) {
		const name = registry.byFullId.get(base);
		if (name) return name;
		for (const id of idCandidates(base)) {
			const byId = registry.byId.get(id);
			if (byId) return byId;
		}
	}
	return derivedDisplayName(modelThinking);
}
