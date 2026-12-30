/**
 * model-fallback — route `model_error` to ordered fallback models from `settings.json` (`modelFallbacks`).
 *
 * Extracted from `forks/pi/packages/coding-agent/src/core/agent-session.ts` behind the `H5`
 * `model_error` extension hook while keeping the existing `modelFallbacks` settings key and schema.
 */
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, ModelErrorEvent, ModelErrorEventResult } from "@earendil-works/pi-coding-agent";

export type ModelFallbacksMap = Record<string, readonly string[]>;

export interface ModelFallbackOptions {
	agentDir?: string;
	readFallbacks?: (ctx: ExtensionContext) => Promise<ModelFallbacksMap | undefined> | ModelFallbacksMap | undefined;
}

function resolveDefaultAgentDir(): string {
	const envDir = process.env.PI_CODING_AGENT_DIR?.trim();
	if (envDir) return envDir;
	return join(homedir(), ".pi", "agent");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readSettingsModelFallbacks(settingsPath: string): Promise<ModelFallbacksMap | undefined> {
	try {
		const raw = await readFile(settingsPath, "utf8");
		const parsed: unknown = JSON.parse(raw);
		if (!isPlainObject(parsed) || !isPlainObject(parsed.modelFallbacks)) return undefined;
		const result: Record<string, readonly string[]> = {};
		for (const [key, value] of Object.entries(parsed.modelFallbacks)) {
			if (Array.isArray(value)) {
				result[key] = value.filter((item): item is string => typeof item === "string");
			}
		}
		return result;
	} catch {
		return undefined;
	}
}

async function loadMergedModelFallbacks(ctx: ExtensionContext, agentDir: string): Promise<ModelFallbacksMap | undefined> {
	const globalFallbacks = await readSettingsModelFallbacks(join(agentDir, "settings.json"));
	const isTrusted =
		typeof (ctx as { isProjectTrusted?: () => boolean }).isProjectTrusted === "function"
			? ctx.isProjectTrusted()
			: false;
	const projectFallbacks =
		isTrusted && ctx.cwd
			? await readSettingsModelFallbacks(join(ctx.cwd, ".pi", "settings.json"))
			: undefined;
	if (!globalFallbacks && !projectFallbacks) return undefined;
	return { ...globalFallbacks, ...projectFallbacks };
}

export function registerModelFallback(pi: Pick<ExtensionAPI, "on">, options: ModelFallbackOptions = {}): void {
	const agentDir = options.agentDir ?? resolveDefaultAgentDir();
	const readFallbacks = options.readFallbacks ?? ((ctx: ExtensionContext) => loadMergedModelFallbacks(ctx, agentDir));

	pi.on("model_error", async (event: ModelErrorEvent, ctx: ExtensionContext): Promise<ModelErrorEventResult | undefined> => {
		const fallbacks = await readFallbacks(ctx);
		if (!fallbacks) return undefined;
		const key = `${event.model.provider}/${event.model.id}`;
		const rawList = fallbacks[key];
		if (!Array.isArray(rawList) || rawList.length === 0) return undefined;

		const candidates = rawList
			.map((ref) => (typeof ref === "string" ? ref.trim() : ""))
			.filter((ref) => ref.length > 0 && !event.visited.has(ref));
		if (candidates.length === 0) return undefined;

		return { fallbackModels: candidates };
	});
}

export default function modelFallbackExtension(pi: ExtensionAPI): void {
	registerModelFallback(pi);
}
