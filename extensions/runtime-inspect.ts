/**
 * runtime-inspect — inspect the active model's catalog metadata (`/model-info`).
 *
 * Extracted from `forks/pi/packages/coding-agent/src/core/model-info.ts` so model
 * catalog inspection lives on the extension surface with zero core hooks.
 */
import type {
	Api,
	Model,
	ModelCost,
	ModelInputModality,
	ModelPromptCache,
	ModelThinkingLevel,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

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
}
