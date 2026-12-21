import * as fs from "node:fs";
import * as path from "node:path";
import type { Usage, SingleResult, TokenUsage } from "./types.ts";
import type { ChainStep } from "./settings.ts";
import { isDynamicParallelStep, isParallelStep } from "./settings.ts";
import { previewDisplayText, sanitizeDisplayText } from "./display-text.ts";
import { splitKnownThinkingSuffix, THINKING_LEVELS } from "./model-info.ts";

export function formatTokens(n: number): string {
	if (n < 1000) return String(n);
	if (n < 10000) return `${(n / 1000).toFixed(1)}k`;
	if (n < 999_500) return `${Math.round(n / 1000)}k`;
	return `${Number((n / 1_000_000).toFixed(1))}M`;
}

export function formatTokenUsage(usage: Pick<TokenUsage, "total" | "window">, legacyLabel = "tok"): string {
	return usage.window !== undefined
		? `${formatTokens(usage.window)} window · ${formatTokens(usage.total)} spent`
		: `${formatTokens(usage.total)} ${legacyLabel}`;
}
/**
 * How full a child's context is now, for the parent deciding whether to compact or resume it:
 * `ctx 84k/200k (42%)`, plus the peak when it was noticeably larger (a compaction since).
 * Unlike formatContextUsage, which shows the larger of the two, this reports the current window.
 */
export function formatCurrentContextUsage(usage: Pick<TokenUsage, "window" | "windowPeak">, contextLimit: number | undefined): string | undefined {
	if (usage.window === undefined || !Number.isFinite(usage.window) || contextLimit === undefined || !Number.isFinite(contextLimit) || contextLimit <= 0) return undefined;
	const used = Math.max(0, usage.window);
	const peak = usage.windowPeak !== undefined && Number.isFinite(usage.windowPeak) && usage.windowPeak > used * 1.1 ? usage.windowPeak : undefined;
	return `ctx ${formatTokens(used)}/${formatTokens(contextLimit)} (${Math.round((used / contextLimit) * 100)}%)${peak !== undefined ? `, peak ${formatTokens(peak)}` : ""}`;
}

export function formatContextUsage(usage: Pick<TokenUsage, "window" | "windowPeak">, contextLimit: number): string | undefined {
	return formatCurrentContextUsage({ window: usage.window === undefined ? undefined : Math.max(usage.window, usage.windowPeak ?? usage.window) }, contextLimit);
}

export function formatModelThinking(model?: string, thinking?: string): string {
	const parsed = model ? splitKnownThinkingSuffix(model) : undefined;
	const displayModel = parsed?.baseModel ?? model;
	const explicitThinking = THINKING_LEVELS.find((level) => level === thinking?.trim());
	const displayThinking = parsed?.thinkingSuffix ? parsed.thinkingSuffix.slice(1) : explicitThinking;
	return [displayModel, displayThinking ? `thinking ${displayThinking}` : undefined].filter(Boolean).join(" · ");
}

/** Bedrock global inference profiles name the model after a dotted prefix (`global.anthropic.<model-id>`). */
const BEDROCK_PROFILE_PREFIX = "global.";
/** Meta subscription entitlement: the catalog's own name field (`Wonder 1.0`) omits it. */
const CONTRIBUTOR_SUFFIX = "-contributor";
const MODEL_THINKING_SEAM = " · thinking ";

/**
 * The recorded model string without its thinking pair (either spelling) and trailing
 * whitespace, provider prefix and window bracket intact: the form the alias derivation
 * and the registry lookup both start from. Undefined for an absent or blank model.
 */
export function recordedModelId(modelThinking?: string): string | undefined {
	if (!modelThinking) return undefined;
	const { baseModel } = splitKnownThinkingSuffix(modelThinking);
	const seam = baseModel.lastIndexOf(MODEL_THINKING_SEAM);
	const seamSuffix = seam >= 0 ? baseModel.slice(seam + MODEL_THINKING_SEAM.length) : "";
	const withoutThinking = seam >= 0 && (THINKING_LEVELS as readonly string[]).includes(seamSuffix) ? baseModel.slice(0, seam) : baseModel;
	const id = withoutThinking.trim();
	return id || undefined;
}

/**
 * Short owner-style alias for a recorded model string: the model id minus the
 * provider prefix, entitlement/routing qualifiers and window bracket, in the
 * id's own spelling. `resolveModelDisplayName` in model-names.ts prefers the
 * registry's own `name` and falls back to this:
 * `meta/muse-wonder-1.0-contributor` reads `muse-wonder-1.0`,
 * `deepseek/deepseek-v4.1-flash:floor` reads `deepseek-v4.1-flash:floor`.
 * A missing model stays missing: undefined in, undefined out, so rows render
 * the role alone instead of fabricating a name.
 */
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

/**
 * Format usage statistics into a compact string
 */
export function formatUsage(u: Usage, model?: string): string {
	const parts: string[] = [];
	if (u.turns) parts.push(`${u.turns} turn${u.turns > 1 ? "s" : ""}`);
	if (u.input) parts.push(`in:${formatTokens(u.input)}`);
	if (u.output) parts.push(`out:${formatTokens(u.output)}`);
	if (u.cacheRead) parts.push(`R${formatTokens(u.cacheRead)}`);
	if (u.cacheWrite) parts.push(`W${formatTokens(u.cacheWrite)}`);
	if (u.cost) parts.push(`$${u.cost.toFixed(4)}`);
	if (model) parts.push(model);
	return parts.join(" ");
}

export function formatDuration(ms: number): string {
	if (ms < 1000) return `${ms}ms`;
	if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
	return `${Math.floor(ms / 60000)}m${Math.floor((ms % 60000) / 1000)}s`;
}

export function buildChainSummary(
	steps: ChainStep[],
	results: SingleResult[],
	chainDir: string,
	status: "completed" | "failed",
	failedStep?: { index: number; error: string },
): string {
	const stepNames = steps
		.map((step) => (isParallelStep(step) ? `parallel[${step.parallel.length}]` : isDynamicParallelStep(step) ? `expand:${step.parallel.agent}` : step.agent))
		.join(" → ");

	const totalDuration = results.reduce((sum, r) => sum + (r.progress?.durationMs || 0), 0);
	const durationStr = formatDuration(totalDuration);

	const progressPath = path.join(chainDir, "progress.md");
	const hasProgress = fs.existsSync(progressPath);
	const allSkills = new Set<string>();
	for (const r of results) {
		if (r.skills) r.skills.forEach((s) => allSkills.add(s));
	}
	const skillsLine = allSkills.size > 0 ? `🔧 Skills: ${[...allSkills].join(", ")}` : "";

	if (status === "completed") {
		const stepWord = results.length === 1 ? "step" : "steps";
		return `✅ Chain completed: ${stepNames} (${results.length} ${stepWord}, ${durationStr})${skillsLine ? `\n${skillsLine}` : ""}

📋 Progress: ${hasProgress ? progressPath : "(none)"}
📁 Artifacts: ${chainDir}`;
	} else {
		const stepInfo = failedStep ? ` at step ${failedStep.index + 1}` : "";
		const errorInfo = failedStep?.error ? `: ${failedStep.error}` : "";
		return `❌ Chain failed${stepInfo}${errorInfo}${skillsLine ? `\n${skillsLine}` : ""}

📋 Progress: ${hasProgress ? progressPath : "(none)"}
📁 Artifacts: ${chainDir}`;
	}
}

export function formatToolCall(name: string, args: Record<string, unknown>, expanded = false): string {
	switch (name) {
		case "bash": {
			const command = typeof args.command === "string" ? args.command : "";
			return `$ ${previewDisplayText(command, expanded ? 240 : 60)}`;
		}
		case "read":
		case "write":
		case "edit": {
			const target = typeof args.path === "string"
				? args.path
				: typeof args.file_path === "string"
					? args.file_path
					: "";
			return `${name} ${sanitizeDisplayText(shortenPath(target))}`;
		}
		default: {
			return `${name} ${previewDisplayText(JSON.stringify(args), expanded ? 160 : 40)}`;
		}
	}
}

/**
 * Shorten a path by replacing home directory with ~
 */
export function shortenPath(p: string): string {
	const home = process.env.HOME;
	if (home && p.startsWith(home)) {
		return `~${p.slice(home.length)}`;
	}
	return p;
}
