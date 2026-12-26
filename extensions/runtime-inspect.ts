/**
 * runtime-inspect — consolidated `/info [versions|model|health]` command showing
 * Pi core & pi-native-tui build commits with local-time commit timestamps,
 * active model metadata (including prompt cache TTL), and runtime health.
 *
 * Extracted from `forks/pi/packages/coding-agent/src/core/model-info.ts` and
 * `forks/pi/packages/coding-agent/src/core/runtime-info.ts` behind `ctx.getRuntimeProvenance()`.
 */
import { url as inspectorUrl } from "node:inspector";
import type {
	Api,
	Model,
	ModelCost,
	ModelInputModality,
	ModelPromptCache,
	ModelThinkingLevel,
} from "@earendil-works/pi-ai";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	RuntimeProvenanceSnapshot,
} from "@earendil-works/pi-coding-agent";

/**
 * The catalog facts behind one model selection. Aliases are what a row shows, so
 * the raw id and wire id are what tell an owner which concrete model a selection calls.
 */
export interface ModelInfo {
	id: string;
	name: string;
	/** The provider's own id, stated only when it differs from `id`. */
	wireId?: string;
	provider: string;
	api: string;
	baseUrl: string;
	contextWindow: number;
	workingContextWindow?: number;
	maxTokens: number;
	reasoning: boolean;
	thinkingLevels: ModelThinkingLevel[];
	input: readonly ModelInputModality[];
	cost: ModelCost;
	promptCache?: ModelPromptCache;
}

const EXTENDED_THINKING_LEVELS: ModelThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

function getSupportedThinkingLevels<TApi extends Api>(model: Model<TApi>): ModelThinkingLevel[] {
	if (!model.reasoning) return ["off"];

	return EXTENDED_THINKING_LEVELS.filter((level) => {
		const mapped = model.thinkingLevelMap?.[level];
		if (mapped === null) return false;
		if (level === "xhigh" || level === "max") return mapped !== undefined;
		return true;
	});
}

export function getModelInfo<TApi extends Api>(model: Model<TApi>): ModelInfo {
	return {
		id: model.id,
		name: model.name,
		wireId: model.wireId,
		provider: model.provider,
		api: model.api,
		baseUrl: model.baseUrl,
		contextWindow: model.contextWindow,
		workingContextWindow: model.workingContextWindow,
		maxTokens: model.maxTokens,
		reasoning: model.reasoning,
		thinkingLevels: getSupportedThinkingLevels(model),
		input: model.input,
		cost: model.cost,
		promptCache: model.promptCache,
	};
}

const tokenCount = new Intl.NumberFormat("en-US");

function tokens(value: number): string {
	return `${tokenCount.format(value)} tokens`;
}

function cacheTiers(cache: ModelPromptCache): string {
	return Object.entries(cache)
		.filter((entry): entry is [string, number] => typeof entry[1] === "number")
		.map(([tier, seconds]) => `${tier} ${seconds}s`)
		.join(", ");
}

export function formatModelInfo(info: ModelInfo): string {
	const fields: Array<[string, string]> = [
		["Alias", info.name],
		["Model id", info.id],
	];
	if (info.wireId && info.wireId !== info.id) {
		fields.push(["Wire id", info.wireId]);
	}
	fields.push(["Provider", info.provider], ["API", info.api], ["Context window", tokens(info.contextWindow)]);
	if (info.workingContextWindow !== undefined) {
		fields.push(["Working window", tokens(info.workingContextWindow)]);
	}
	fields.push(
		["Max output", tokens(info.maxTokens)],
		["Reasoning", info.reasoning ? "yes" : "no"],
		["Thinking levels", info.thinkingLevels.join(", ")],
		["Input", info.input.join(", ")],
		[
			"Cost (USD/1M tok)",
			`input ${info.cost.input} · output ${info.cost.output} · cache read ${info.cost.cacheRead} · cache write ${info.cost.cacheWrite}`,
		],
	);
	const cache = info.promptCache ? cacheTiers(info.promptCache) : "";
	if (cache) {
		fields.push(["Prompt cache TTL", cache]);
	}
	fields.push(["Base URL", info.baseUrl || "(none)"]);

	const labelWidth = Math.max(...fields.map(([label]) => label.length + 1)) + 1;
	return fields.map(([label, value]) => `${`${label}:`.padEnd(labelWidth)}${value}`).join("\n");
}

export const RUNTIME_HEALTH_QUERY_EVENT = "runtime_inspect:health_query";

export interface RuntimeTransportHealth {
	capabilityVersion?: number;
	enabled?: boolean;
	coverage?: string;
	observedHealth?: unknown;
}

export interface RuntimeResponsivenessHealth {
	capabilityVersion?: number;
	configured?: boolean;
	live?: boolean;
	reason?: string;
	persistence?: string;
	coverage?: string;
	health?: unknown;
}

export interface RuntimeHealthQuery {
	transport?: RuntimeTransportHealth;
	responsiveness?: RuntimeResponsivenessHealth;
}

export interface RuntimeInfoSnapshot {
	readonly schemaVersion: 1;
	readonly build: RuntimeProvenanceSnapshot["build"];
	readonly extensions: RuntimeProvenanceSnapshot["extensions"];
	readonly transport: RuntimeTransportHealth | undefined;
	readonly responsiveness: RuntimeResponsivenessHealth | undefined;
	readonly inspector: {
		readonly status: "active" | "disabled";
		readonly origin: "existing_origin_unknown" | "not_started";
		readonly automaticEnablement: "disabled_missing_authoritative_yolo_contract";
	};
}

/** Snapshot contains no session/attempt UUID, inspector URL, or credentials. */
export function getRuntimeInfo(
	provenance: RuntimeProvenanceSnapshot,
	health: RuntimeHealthQuery = {},
): RuntimeInfoSnapshot {
	const existingInspector = !!inspectorUrl();
	return {
		schemaVersion: 1 as const,
		build: provenance.build,
		extensions: provenance.extensions,
		transport: health.transport,
		responsiveness: health.responsiveness,
		inspector: {
			status: existingInspector ? ("active" as const) : ("disabled" as const),
			origin: existingInspector ? ("existing_origin_unknown" as const) : ("not_started" as const),
			automaticEnablement: "disabled_missing_authoritative_yolo_contract" as const,
		},
	};
}

export interface NativeTuiBuildInfo {
	readonly active: boolean;
	readonly commit: string | null;
	readonly commitTime: string | null;
	readonly dirty: boolean | null;
}

export function getNativeTuiBuildInfo(env: NodeJS.ProcessEnv = process.env): NativeTuiBuildInfo {
	const commit = env.PI_NATIVE_TUI_COMMIT?.trim() || null;
	const commitTime = env.PI_NATIVE_TUI_COMMIT_TIME?.trim() || null;
	const rawDirty = env.PI_NATIVE_TUI_DIRTY?.trim();
	const dirty = rawDirty === "true" ? true : rawDirty === "false" ? false : null;
	return {
		active: commit !== null || commitTime !== null,
		commit,
		commitTime,
		dirty,
	};
}

/** Format an ISO-8601 commit timestamp in the host's local timezone (YYYY-MM-DD HH:MM:SS TZ). */
export function formatLocalCommitTime(iso: string | null | undefined, timeZone?: string): string {
	if (!iso) return "unknown";
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return iso;
	const parts = new Intl.DateTimeFormat("en-CA", {
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
		hour12: false,
		timeZoneName: "short",
		...(timeZone ? { timeZone } : {}),
	}).formatToParts(date);
	const pick = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? "";
	const tz = pick("timeZoneName");
	const hour = pick("hour") === "24" ? "00" : pick("hour");
	return `${pick("year")}-${pick("month")}-${pick("day")} ${hour}:${pick("minute")}:${pick("second")}${tz ? ` ${tz}` : ""}`;
}

function shortCommit(commit: string | null | undefined): string {
	if (!commit) return "unknown";
	return commit.length > 12 ? commit.slice(0, 12) : commit;
}

function formatDirty(value: boolean | null | undefined): string {
	return value === null || value === undefined ? "unknown" : value ? "dirty" : "clean";
}

function displayExtensionName(ext: { name: string; path?: string | null }): string {
	const rawPath = ext.path?.trim();
	if (!rawPath || rawPath.startsWith("builtin:")) return ext.name;
	const parts = rawPath.replace(/\\/g, "/").split("/").filter(Boolean);
	const base = parts[parts.length - 1] ?? ext.name;
	const nmIdx = parts.lastIndexOf("node_modules");
	if (nmIdx >= 0 && nmIdx + 1 < parts.length) {
		const pkg = parts[nmIdx + 1];
		if (pkg.startsWith("@") && nmIdx + 2 < parts.length) return `${pkg}/${parts[nmIdx + 2]}`;
		return pkg;
	}
	if (/^index\.[cm]?[jt]sx?$/i.test(base)) {
		const skip = new Set(["src", "dist", "build", "lib", "out", "ext", "extension", "extensions"]);
		for (let i = parts.length - 2; i >= 0; i--) {
			if (!skip.has(parts[i].toLowerCase())) return parts[i];
		}
	}
	return ext.name;
}

function formatBuildMeta(
	commit: string | null | undefined,
	dirty: boolean | null | undefined,
	commitTime: string | null | undefined,
	timeZone?: string,
): string {
	const parts: string[] = [];
	if (commit) {
		const dirtySuffix = dirty === null || dirty === undefined ? "" : ` (${dirty ? "dirty" : "clean"})`;
		parts.push(`commit ${shortCommit(commit)}${dirtySuffix}`);
	}
	if (commitTime) {
		parts.push(formatLocalCommitTime(commitTime, timeZone));
	}
	return parts.join(" · ");
}

export function formatVersionsInfo(
	provenance: RuntimeProvenanceSnapshot,
	nativeTui: NativeTuiBuildInfo = getNativeTuiBuildInfo(),
	options: { includeExtensions?: boolean; timeZone?: string } = {},
): string {
	const build = provenance.build;
	const coreMeta = formatBuildMeta(build.forkCommit, build.dirty, build.forkCommitTime, options.timeZone);
	const coreDigest = !coreMeta && build.buildDigest ? `build ${shortCommit(build.buildDigest)}` : "";
	const coreDetail = coreMeta || coreDigest;
	const lines: string[] = [
		"Versions:",
		`  Pi core:       v${build.version} (${build.origin})${coreDetail ? ` · ${coreDetail}` : ""}`,
	];
	if (nativeTui.active) {
		const natMeta = formatBuildMeta(nativeTui.commit, nativeTui.dirty, nativeTui.commitTime, options.timeZone);
		lines.push(`  pi-native-tui: ${natMeta || "active"}`);
	} else {
		lines.push("  pi-native-tui: not active");
	}
	if (options.includeExtensions && provenance.extensions.length > 0) {
		const versioned: string[] = [];
		const builtins: string[] = [];
		const loose: string[] = [];
		for (const ext of provenance.extensions) {
			const name = displayExtensionName(ext);
			const meta = formatBuildMeta(ext.commit, ext.dirty, ext.commitTime, options.timeZone);
			if (name.startsWith("builtin:")) {
				builtins.push(name.slice("builtin:".length));
			} else if (ext.version || meta) {
				const ver = ext.version ? `v${ext.version}` : "unversioned";
				versioned.push(`    ${name}: ${ver}${meta ? ` · ${meta}` : ""}`);
			} else {
				loose.push(name);
			}
		}
		if (versioned.length > 0) {
			lines.push("  Extensions:");
			lines.push(...versioned);
		}
		if (builtins.length > 0) {
			lines.push(`  Built-ins (${builtins.length}): ${builtins.join(", ")}`);
		}
		if (loose.length > 0) {
			lines.push(`  Local scripts (${loose.length}): ${loose.join(", ")}`);
		}
	}
	return lines.join("\n");
}

export function formatRuntimeInfo(info: RuntimeInfoSnapshot, timeZone?: string): string {
	const build = info.build;
	const dirty = (value: boolean | null) => (value === null ? "unknown" : value ? "dirty" : "clean");
	const transportLines = info.transport
		? [
				`Transport: capability=${info.transport.capabilityVersion ?? "unknown"} enabled=${info.transport.enabled ?? false} coverage=${info.transport.coverage ?? "unknown"}`,
				`Observed recorder health: ${info.transport.observedHealth ? JSON.stringify(info.transport.observedHealth) : "unavailable"}`,
			]
		: ["Transport: unavailable", "Observed recorder health: unavailable"];
	const responsivenessLines = info.responsiveness
		? [
				`Core responsiveness: capability=${info.responsiveness.capabilityVersion ?? "unknown"} configured=${info.responsiveness.configured ?? false} live=${info.responsiveness.live ?? false} reason=${info.responsiveness.reason ?? "unknown"} persistence=${info.responsiveness.persistence ?? "unknown"} coverage=${info.responsiveness.coverage ?? "unknown"}`,
				`Observed responsiveness health: ${info.responsiveness.health ? JSON.stringify(info.responsiveness.health) : "unavailable"}`,
			]
		: ["Core responsiveness: unavailable", "Observed responsiveness health: unavailable"];

	return [
		`Running Pi: ${build.version} (${build.origin})`,
		`Fork commit at build: ${build.forkCommit ?? "unknown"}; ${dirty(build.dirty)}; committed ${formatLocalCommitTime(build.forkCommitTime, timeZone)}`,
		`Build digest (${build.digestScope}): ${build.buildDigest ?? "unknown"}`,
		"Loaded extensions (entry snapshots; dependency graphs are not attested):",
		...info.extensions.map(
			(extension) =>
				`  ${extension.name}: version=${extension.version ?? "unknown"} commit=${extension.commit ?? "unknown"} ${dirty(extension.dirty)} origin=${extension.origin} entryDigest=${extension.entryDigest ?? "unknown"} uncertainty=${extension.uncertainty ?? "none"}`,
		),
		...transportLines,
		...responsivenessLines,
		`Inspector: ${info.inspector.status}; origin=${info.inspector.origin}; ${info.inspector.automaticEnablement}`,
	].join("\n");
}

export default function runtimeInspectExtension(pi: ExtensionAPI): void {
	pi.registerCommand("info", {
		description: "Show Pi core & native-tui versions (commit + local time), active model, and runtime health (/info [versions|model|health])",
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			const sub = args.trim().toLowerCase();
			if (sub === "model") {
				const model = ctx.model;
				if (!model) {
					ctx.ui.notify("No model is selected", "error");
					return;
				}
				ctx.ui.notify(formatModelInfo(getModelInfo(model)), "info");
				return;
			}
			if (sub === "health" || sub === "runtime") {
				const provenance = ctx.getRuntimeProvenance();
				const healthQuery: RuntimeHealthQuery = {};
				pi.events?.emit(RUNTIME_HEALTH_QUERY_EVENT, healthQuery);
				ctx.ui.notify(formatRuntimeInfo(getRuntimeInfo(provenance, healthQuery)), "info");
				return;
			}
			const provenance = ctx.getRuntimeProvenance();
			const nativeTui = getNativeTuiBuildInfo();
			if (sub === "versions" || sub === "version") {
				ctx.ui.notify(formatVersionsInfo(provenance, nativeTui, { includeExtensions: true }), "info");
				return;
			}
			const sections = [formatVersionsInfo(provenance, nativeTui, { includeExtensions: false })];
			if (ctx.model) {
				sections.push("", "Active model:", formatModelInfo(getModelInfo(ctx.model)));
			} else {
				sections.push("", "Active model: (none selected)");
			}
			sections.push("", "Details: /info versions · /info model · /info health");
			ctx.ui.notify(sections.join("\n"), "info");
		},
	});
}
