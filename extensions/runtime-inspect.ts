/**
 * runtime-inspect — inspect the active model's catalog metadata (`/model-info`) and
 * runtime provenance/health (`/runtime`).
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

export function formatRuntimeInfo(info: RuntimeInfoSnapshot): string {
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
		`Fork commit at build: ${build.forkCommit ?? "unknown"}; ${dirty(build.dirty)}`,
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
	pi.registerCommand("model-info", {
		description: "Show the current model's raw id, provider, limits, and cost",
		handler: async (_args: string, ctx: ExtensionCommandContext) => {
			const model = ctx.model;
			if (!model) {
				ctx.ui.notify("No model is selected", "error");
				return;
			}
			ctx.ui.notify(formatModelInfo(getModelInfo(model)), "info");
		},
	});

	pi.registerCommand("runtime", {
		description: "Show running build, loaded extensions, recording health, and inspector status",
		handler: async (_args: string, ctx: ExtensionCommandContext) => {
			const provenance = ctx.getRuntimeProvenance();
			const healthQuery: RuntimeHealthQuery = {};
			pi.events?.emit(RUNTIME_HEALTH_QUERY_EVENT, healthQuery);
			ctx.ui.notify(formatRuntimeInfo(getRuntimeInfo(provenance, healthQuery)), "info");
		},
	});
}
