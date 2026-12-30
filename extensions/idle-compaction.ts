/**
 * idle-compaction — foreground-only idle compaction before prompt-cache expiry.
 *
 * Works identically in Pi core interactive TUI and pi-native-tui (RPC).
 *
 * When a foreground interactive session finishes a turn (`agent_end`) with context usage at or
 * above `minContextPercent` of its working context window AND the active `(provider, model)` has a
 * crisp prompt-cache TTL >= `minCacheTtlSeconds`, schedules a one-shot timer to compact at
 * `ttlSeconds - safetyMarginSeconds` while the prompt cache is still warm.
 *
 * Empirical TTL catalog and compaction duration margins come from TokenBadger's 30-day ledger
 * (`TOKENBADGER-22`, n=2,622 wire-matched compactions; p95=34.9s, multi-stage p95=117.3s,
 * max=132.6s -> 150s safety margin; 900s minimum TTL floor skips 5m caches to avoid 4m churn).
 *
 * Settings (`~/.pi/agent/settings.json` under `idleCompaction`):
 *   - `enabled`: boolean (default: true)
 *   - `minContextPercent`: number 1..99 (default: 50)
 *   - `minCacheTtlSeconds`: number (default: 900 — 15m floor excludes 5m caches)
 *   - `safetyMarginSeconds`: number (default: 150 — covers >p99 and max multi-stage compactions)
 *   - `routeTtls`: Record<string, number | null> optional per-"provider/model" TTL override in
 *     seconds (null or <=0 disables idle compaction for that route)
 */
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export type CacheRetentionTier = "short" | "long";

export interface IdleCompactionConfig {
	readonly enabled: boolean;
	readonly minContextPercent: number;
	readonly minCacheTtlSeconds: number;
	readonly safetyMarginSeconds: number;
	readonly routeTtls: Readonly<Record<string, number | null>>;
}

export const DEFAULT_IDLE_COMPACTION_CONFIG: IdleCompactionConfig = Object.freeze({
	enabled: true,
	minContextPercent: 50,
	minCacheTtlSeconds: 900,
	safetyMarginSeconds: 150,
	routeTtls: Object.freeze({}),
});

export interface IdleCompactionPlan {
	readonly shouldArm: boolean;
	readonly reason: string;
	readonly routeKey?: string;
	readonly ttlSeconds?: number;
	readonly delayMs?: number;
	readonly contextPercent?: number;
}

export function isForegroundSession(
	ctx: Pick<ExtensionContext, "hasUI">,
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	if (!ctx.hasUI) return false;
	if (env.PI_SUBAGENT_CHILD === "1") return false;
	return true;
}

export function resolveRetentionTier(
	settingsCacheRetention: unknown,
	env: NodeJS.ProcessEnv = process.env,
): CacheRetentionTier {
	const raw = (env.PI_CACHE_RETENTION ?? (typeof settingsCacheRetention === "string" ? settingsCacheRetention : "")).trim().toLowerCase();
	if (raw === "long" || raw === "1h" || raw === "extended") return "long";
	return "short";
}

function normalizeModelId(id: string): string {
	return id.trim().toLowerCase();
}

/**
 * Resolve the empirical prompt-cache TTL (seconds) for a `(provider, model)` route.
 * Returns `null` when the route has probabilistic/unreliable caching or no known crisp TTL.
 */
export function resolveEmpiricalCacheTtlSeconds(
	model: Pick<Model<Api>, "provider" | "id" | "promptCache"> | undefined,
	options: {
		retention?: CacheRetentionTier;
		routeTtls?: Readonly<Record<string, number | null>>;
		observedLongCacheWrite?: boolean;
	} = {},
): number | null {
	if (!model?.provider || !model?.id) return null;
	const provider = model.provider.trim().toLowerCase();
	const id = normalizeModelId(model.id);
	const routeKey = `${provider}/${id}`;
	const exactKey = `${model.provider}/${model.id}`;

	if (options.routeTtls) {
		for (const candidateKey of [exactKey, routeKey]) {
			if (Object.prototype.hasOwnProperty.call(options.routeTtls, candidateKey)) {
				const override = options.routeTtls[candidateKey];
				return typeof override === "number" && Number.isFinite(override) && override > 0 ? override : null;
			}
		}
	}

	const isLong = options.observedLongCacheWrite === true || options.retention === "long";

	if (provider === "github-copilot") {
		// Copilot is a multi-vendor router: key strictly on underlying model family.
		if (id.startsWith("claude-")) return 3600; // Crisp ~60m cliff (cw1h observed)
		if (id.startsWith("gpt-6.")) return 1800; // Crisp ~30m cliff
		if (id.startsWith("gemini-") || id.startsWith("mai-code-")) return null; // Probabilistic decay / unreliable
	}

	if (provider === "anthropic") {
		if (id.startsWith("claude-")) return isLong ? 3600 : 300;
	}

	if (provider === "amazon-bedrock") {
		// global.openai.gpt-6.1-sol has 26% <3m churn — exclude by default.
		if (id.includes("gpt-6.1-sol")) return null;
		if (id.includes("gpt-6.2-sol")) return 1800; // Crisp ~30m cliff
		if (id.includes("claude-")) return isLong ? 3600 : 300;
	}

	const tier: CacheRetentionTier = isLong ? "long" : "short";
	const declared = model.promptCache?.[tier] ?? model.promptCache?.short;
	if (typeof declared === "number" && Number.isFinite(declared) && declared > 0) {
		return declared;
	}
	return null;
}

export function parseIdleCompactionConfig(raw: unknown): IdleCompactionConfig {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return DEFAULT_IDLE_COMPACTION_CONFIG;
	}
	const obj = raw as Record<string, unknown>;
	const enabled = typeof obj.enabled === "boolean" ? obj.enabled : DEFAULT_IDLE_COMPACTION_CONFIG.enabled;
	const minContextPercent =
		typeof obj.minContextPercent === "number" && Number.isFinite(obj.minContextPercent) && obj.minContextPercent > 0 && obj.minContextPercent < 100
			? obj.minContextPercent
			: DEFAULT_IDLE_COMPACTION_CONFIG.minContextPercent;
	const minCacheTtlSeconds =
		typeof obj.minCacheTtlSeconds === "number" && Number.isFinite(obj.minCacheTtlSeconds) && obj.minCacheTtlSeconds > 0
			? obj.minCacheTtlSeconds
			: DEFAULT_IDLE_COMPACTION_CONFIG.minCacheTtlSeconds;
	const safetyMarginSeconds =
		typeof obj.safetyMarginSeconds === "number" && Number.isFinite(obj.safetyMarginSeconds) && obj.safetyMarginSeconds >= 0
			? obj.safetyMarginSeconds
			: DEFAULT_IDLE_COMPACTION_CONFIG.safetyMarginSeconds;

	const routeTtls: Record<string, number | null> = {};
	if (obj.routeTtls && typeof obj.routeTtls === "object" && !Array.isArray(obj.routeTtls)) {
		for (const [k, v] of Object.entries(obj.routeTtls as Record<string, unknown>)) {
			if (v === null) routeTtls[k] = null;
			else if (typeof v === "number" && Number.isFinite(v)) routeTtls[k] = v > 0 ? v : null;
		}
	}
	return { enabled, minContextPercent, minCacheTtlSeconds, safetyMarginSeconds, routeTtls };
}

export function planIdleCompaction(params: {
	config: IdleCompactionConfig;
	foreground: boolean;
	model: Pick<Model<Api>, "provider" | "id" | "promptCache"> | undefined;
	contextPercent: number | null | undefined;
	retention: CacheRetentionTier;
	observedLongCacheWrite?: boolean;
	compactedWhileIdle?: boolean;
}): IdleCompactionPlan {
	const { config, foreground, model, contextPercent, retention, observedLongCacheWrite, compactedWhileIdle } = params;
	if (!config.enabled) return { shouldArm: false, reason: "disabled" };
	if (!foreground) return { shouldArm: false, reason: "not_foreground" };
	if (compactedWhileIdle) return { shouldArm: false, reason: "already_compacted_while_idle" };
	if (!model) return { shouldArm: false, reason: "no_model" };

	const routeKey = `${model.provider}/${model.id}`;
	if (typeof contextPercent !== "number" || !Number.isFinite(contextPercent)) {
		return { shouldArm: false, reason: "context_usage_unknown", routeKey };
	}
	if (contextPercent < config.minContextPercent) {
		return { shouldArm: false, reason: "below_context_floor", routeKey, contextPercent };
	}

	const ttlSeconds = resolveEmpiricalCacheTtlSeconds(model, {
		retention,
		routeTtls: config.routeTtls,
		observedLongCacheWrite,
	});
	if (ttlSeconds === null) {
		return { shouldArm: false, reason: "no_reliable_cache_ttl", routeKey, contextPercent };
	}
	if (ttlSeconds < config.minCacheTtlSeconds) {
		return { shouldArm: false, reason: "ttl_below_minimum_floor", routeKey, ttlSeconds, contextPercent };
	}

	const delaySeconds = ttlSeconds - config.safetyMarginSeconds;
	if (delaySeconds <= 0) {
		return { shouldArm: false, reason: "safety_margin_exceeds_ttl", routeKey, ttlSeconds, contextPercent };
	}

	return {
		shouldArm: true,
		reason: "armed",
		routeKey,
		ttlSeconds,
		delayMs: Math.round(delaySeconds * 1000),
		contextPercent,
	};
}

interface LoadedSettings {
	config: IdleCompactionConfig;
	cacheRetention: unknown;
}

async function readSettingsAsync(settingsPath: string): Promise<LoadedSettings> {
	try {
		const raw = JSON.parse(await readFile(settingsPath, "utf8")) as Record<string, unknown>;
		return {
			config: parseIdleCompactionConfig(raw.idleCompaction),
			cacheRetention: raw.cacheRetention,
		};
	} catch {
		return { config: DEFAULT_IDLE_COMPACTION_CONFIG, cacheRetention: undefined };
	}
}

export interface IdleCompactionExtensionOptions {
	settingsPath?: string;
	env?: NodeJS.ProcessEnv;
	setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
	clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}

export function createIdleCompactionExtension(options: IdleCompactionExtensionOptions = {}) {
	const env = options.env ?? process.env;
	const rawAgentDir = env.PI_CODING_AGENT_DIR;
	const agentDir = rawAgentDir && rawAgentDir.trim() ? rawAgentDir.trim() : join(homedir(), ".pi", "agent");
	const settingsPath = options.settingsPath ?? join(agentDir, "settings.json");
	const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
	const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle));

	return function idleCompactionExtension(pi: ExtensionAPI): void {
		let timer: ReturnType<typeof setTimeout> | undefined;
		let generation = 0;
		let compactedWhileIdle = false;
		let observedLongCacheWrite = false;
		let cachedSettings: LoadedSettings = {
			config: DEFAULT_IDLE_COMPACTION_CONFIG,
			cacheRetention: undefined,
		};

		const cancelTimer = () => {
			generation++;
			if (timer !== undefined) {
				clearTimer(timer);
				timer = undefined;
			}
		};

		const refreshSettings = async () => {
			cachedSettings = await readSettingsAsync(settingsPath);
		};

		pi.on("session_start", async (_event, ctx) => {
			cancelTimer();
			compactedWhileIdle = false;
			observedLongCacheWrite = false;
			if (!isForegroundSession(ctx, env)) return;
			await refreshSettings();
		});

		pi.on("session_tree", () => {
			cancelTimer();
			compactedWhileIdle = false;
			observedLongCacheWrite = false;
		});

		pi.on("model_select", () => {
			cancelTimer();
			observedLongCacheWrite = false;
		});

		pi.on("agent_start", () => {
			cancelTimer();
			compactedWhileIdle = false;
		});

		pi.on("session_compact", () => {
			cancelTimer();
			compactedWhileIdle = true;
		});

		pi.on("session_shutdown", () => {
			cancelTimer();
		});

		pi.on("message_end", (event) => {
			const msg = (event as { message?: { role?: string; usage?: Record<string, unknown> } })?.message;
			if (msg?.role !== "assistant" || !msg.usage) return;
			// Detect observed 1h cache writes (Anthropic/Bedrock extended retention) when present.
			const cw1h = Number(msg.usage.cacheWrite1h ?? msg.usage.ephemeral_1h_input_tokens ?? 0);
			const cw5m = Number(msg.usage.cacheWrite5m ?? msg.usage.ephemeral_5m_input_tokens ?? 0);
			const cwTotal = Number(msg.usage.cacheWrite ?? 0);
			if (cw1h > 0) observedLongCacheWrite = true;
			else if (cw5m > 0 || cwTotal > 0 || msg.usage.cacheWrite1h === 0 || msg.usage.ephemeral_1h_input_tokens === 0) {
				observedLongCacheWrite = false;
			}
		});

		pi.on("agent_end", async (_event, ctx) => {
			cancelTimer();
			if (!isForegroundSession(ctx, env)) return;
			const myGen = generation;
			await refreshSettings();
			if (myGen !== generation) return;

			const usage = ctx.getContextUsage?.();
			const plan = planIdleCompaction({
				config: cachedSettings.config,
				foreground: isForegroundSession(ctx, env),
				model: ctx.model,
				contextPercent: usage?.percent,
				retention: resolveRetentionTier(cachedSettings.cacheRetention, env),
				observedLongCacheWrite,
				compactedWhileIdle,
			});

			if (!plan.shouldArm || plan.delayMs === undefined) return;

			const armedGen = generation;
			timer = setTimer(() => {
				timer = undefined;
				if (armedGen !== generation) return;
				if (!ctx.isIdle?.() || ctx.hasPendingMessages?.()) return;
				compactedWhileIdle = true;
				const ttlMins = Math.round((plan.ttlSeconds ?? 0) / 60);
				const pct = Math.round(plan.contextPercent ?? 0);
				ctx.ui.notify(`Idle compaction: context at ${pct}%, compacting before ${ttlMins}m cache expires`, "info");
				try {
					ctx.compact();
				} catch {
					// Never crash the session if compaction cannot start.
				}
			}, plan.delayMs);
		});
	};
}

export default createIdleCompactionExtension();
