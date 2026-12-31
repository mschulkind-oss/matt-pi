#!/usr/bin/env node
// Architecture and invariants: docs/reference/cached-compaction.md
/**
 * Offline read-only session backtester for cache-preserving compaction.
 *
 * Scans Pi `.jsonl` session files, reconstructs compaction points along each
 * compaction's branch history, evaluates `planCachedCompaction()`, and reports
 * eligibility rates, skip-reason breakdown, and estimated input-token / cost
 * savings without mutating any session or approval files.
 */
import "../tests/helpers/pi-sdk-resolver.mjs";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [
	{ getAgentDir },
	{ getPromptCacheTtlMs },
	{ estimateTokens },
	{ buildCachedSummaryInstructionText, resolveRuntimeBuildId },
	{
		CACHED_COMPACTION_SERIALIZER_VERSION,
		CACHED_COMPACTION_STRATEGY_VERSION,
		DEFAULT_FRESHNESS_WINDOW_MS,
		extractBoundaryAnchor,
		planCachedCompaction,
	},
	{ computeRouteFingerprint, loadRouteApprovals, matchRouteApproval, resolveDefaultRoutesPath },
	{ AuthStorage },
	{ ModelRuntime },
	{ InMemoryCodingAgentModelsStore },
] = await Promise.all([
	import("../forks/pi/packages/coding-agent/src/config.ts"),
	import("../forks/pi/packages/ai/src/cache-warming.ts"),
	import("../forks/pi/packages/coding-agent/src/core/compaction/compaction.ts"),
	import("../forks/pi/packages/coding-agent/src/core/compaction/cached-executor.ts"),
	import("../forks/pi/packages/coding-agent/src/core/compaction/cached-planner.ts"),
	import("../forks/pi/packages/coding-agent/src/core/compaction/cached-route.ts"),
	import("../forks/pi/packages/coding-agent/src/core/auth-storage.ts"),
	import("../forks/pi/packages/coding-agent/src/core/model-runtime.ts"),
	import("../forks/pi/packages/coding-agent/src/core/models-store.ts"),
]);

const DEFAULT_RESERVE_TOKENS = 16384;
const ESTIMATE_DISCLAIMER = "Diagnostic estimates only — not invoices";

export function getDefaultSessionsDir() {
	return join(getAgentDir(), "sessions");
}

export function printHelp() {
	const defaultSessionsDir = getDefaultSessionsDir();
	console.log(`Usage: node tools/cached-compaction-backtest.mjs [options]

Offline read-only backtester for cache-preserving compaction over Pi .jsonl sessions.
Reconstructs compaction points, runs planCachedCompaction(), and reports eligibility
rates, skip reasons, and estimated input-token/cost savings.

Options:
  --sessions-dir <dir>          Session .jsonl directory or file (repeatable;
                                default: ${defaultSessionsDir}).
  --assume-approved             Synthesize approvals for all observed routes.
  --freshness-window-ms <ms>    Override prompt-cache freshness window in ms
                                (default: model TTL, approval TTL, or ${DEFAULT_FRESHNESS_WINDOW_MS}).
  --routes-path <path>          Read-only route approvals JSON path
                                (default: ${resolveDefaultRoutesPath()}).
  --json                        Emit machine-readable JSON instead of formatted text.
  -h, --help                    Show this help message and exit.

Notes:
  - Strictly read-only: never mutates session files, approval files, or caches.
  - Cost and token-savings figures are diagnostic estimates only, never invoices.

Examples:
  node tools/cached-compaction-backtest.mjs --assume-approved
  node tools/cached-compaction-backtest.mjs --json --sessions-dir ~/.pi/agent/sessions --freshness-window-ms 600000
`);
}

export class UsageError extends Error {
	constructor(message) {
		super(message);
		this.name = "UsageError";
	}
}

export function parseArgs(argv) {
	const sessionsDirs = [];
	let assumeApproved = false;
	let freshnessWindowMs;
	let routesPath;
	let json = false;
	let help = false;

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--help" || arg === "-h") {
			help = true;
		} else if (arg === "--json") {
			json = true;
		} else if (arg === "--assume-approved") {
			assumeApproved = true;
		} else if (arg === "--sessions-dir") {
			const val = argv[++i];
			if (!val) throw new UsageError("--sessions-dir requires a path");
			sessionsDirs.push(val);
		} else if (arg.startsWith("--sessions-dir=")) {
			const val = arg.slice("--sessions-dir=".length);
			if (!val) throw new UsageError("--sessions-dir requires a path");
			sessionsDirs.push(val);
		} else if (arg === "--freshness-window-ms") {
			const raw = argv[++i];
			const val = Number(raw);
			if (!raw || !Number.isFinite(val) || val <= 0) {
				throw new UsageError("--freshness-window-ms requires a positive number");
			}
			freshnessWindowMs = val;
		} else if (arg.startsWith("--freshness-window-ms=")) {
			const raw = arg.slice("--freshness-window-ms=".length);
			const val = Number(raw);
			if (!raw || !Number.isFinite(val) || val <= 0) {
				throw new UsageError("--freshness-window-ms requires a positive number");
			}
			freshnessWindowMs = val;
		} else if (arg === "--routes-path") {
			const val = argv[++i];
			if (!val) throw new UsageError("--routes-path requires a path");
			routesPath = val;
		} else if (arg.startsWith("--routes-path=")) {
			const val = arg.slice("--routes-path=".length);
			if (!val) throw new UsageError("--routes-path requires a path");
			routesPath = val;
		} else {
			throw new UsageError(`Unknown argument: ${arg}`);
		}
	}

	return {
		help,
		json,
		sessionsDirs: sessionsDirs.length > 0 ? sessionsDirs : [getDefaultSessionsDir()],
		assumeApproved,
		freshnessWindowMs,
		routesPath,
	};
}

function collectJsonlFiles(paths, warnings) {
	const files = [];
	const seen = new Set();
	const visit = (targetPath) => {
		if (!existsSync(targetPath)) {
			warnings.push(`Path does not exist: ${targetPath}`);
			return;
		}
		let st;
		try {
			st = statSync(targetPath);
		} catch (err) {
			warnings.push(`Cannot stat ${targetPath}: ${err.message}`);
			return;
		}
		if (st.isFile()) {
			const resolved = resolve(targetPath);
			if (!seen.has(resolved)) {
				seen.add(resolved);
				files.push(targetPath);
			}
			return;
		}
		if (st.isDirectory()) {
			let entries;
			try {
				entries = readdirSync(targetPath, { withFileTypes: true });
			} catch (err) {
				warnings.push(`Cannot read directory ${targetPath}: ${err.message}`);
				return;
			}
			entries.sort((a, b) => a.name.localeCompare(b.name));
			for (const entry of entries) {
				const full = join(targetPath, entry.name);
				if (entry.isDirectory()) {
					visit(full);
				} else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
					const resolved = resolve(full);
					if (!seen.has(resolved)) {
						seen.add(resolved);
						files.push(full);
					}
				}
			}
		}
	};
	for (const p of paths) visit(p);
	return files;
}

function parseSessionFile(filePath, warnings) {
	let content;
	try {
		content = readFileSync(filePath, "utf8");
	} catch (err) {
		warnings.push(`Cannot read ${filePath}: ${err.message}`);
		return { entries: [], malformedLines: 0 };
	}

	const entries = [];
	let malformedLines = 0;
	const lines = content.split(/\r?\n/);
	for (const line of lines) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			entries.push(JSON.parse(trimmed));
		} catch {
			malformedLines += 1;
		}
	}
	return { entries, malformedLines };
}

function estimateMessagesTokens(messages) {
	let tokens = 0;
	for (const message of messages) {
		tokens += estimateTokens(message);
	}
	return tokens;
}

function parseTimestampMs(ts) {
	if (typeof ts === "number" && Number.isFinite(ts)) return ts;
	if (typeof ts === "string" && ts.length > 0) {
		const parsed = Date.parse(ts);
		if (Number.isFinite(parsed)) return parsed;
	}
	return undefined;
}

function buildBranchUpToCompaction(entries, compactionIndex, entriesById) {
	const compactionEntry = entries[compactionIndex];
	if (compactionEntry.parentId && entriesById.has(compactionEntry.parentId)) {
		const chain = [];
		const visited = new Set();
		let cursorId = compactionEntry.parentId;
		while (cursorId && entriesById.has(cursorId) && !visited.has(cursorId)) {
			visited.add(cursorId);
			const node = entriesById.get(cursorId);
			chain.push(node);
			cursorId = node.parentId ?? null;
		}
		chain.reverse();
		return chain;
	}
	return entries.slice(0, compactionIndex).filter((e) => e && e.type !== "session");
}

function getCompactionTrigger(compactionEntry) {
	const recorded = compactionEntry?.details?.cachedSummary?.trigger;
	if (recorded === "manual" || recorded === "threshold" || recorded === "overflow") {
		return recorded;
	}
	return "threshold";
}

function incrementMap(map, key, delta = 1) {
	map[key] = (map[key] ?? 0) + delta;
}

function roundUsd(microDollars) {
	return Math.round(microDollars) / 1_000_000;
}

export async function createReadOnlyModelResolver() {
	const agentModelsPath = join(getAgentDir(), "models.json");
	const modelsPath = existsSync(agentModelsPath) ? agentModelsPath : null;
	const runtime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsPath,
		modelsStore: new InMemoryCodingAgentModelsStore(),
		allowModelNetwork: false,
	});
	return (provider, modelId) => {
		if (!provider || !modelId) return undefined;
		return runtime.getPhysicalModel(provider, modelId) ?? runtime.getModel(provider, modelId);
	};
}

function buildFallbackModelDescriptor(provider, modelId, api) {
	return {
		id: modelId,
		wireId: modelId,
		provider,
		api: api || "openai-completions",
		baseUrl: "",
		compat: undefined,
	};
}

export async function backtestCachedCompaction(options = {}) {
	const sessionsDirs =
		Array.isArray(options.sessionsDirs) && options.sessionsDirs.length > 0
			? options.sessionsDirs
			: [getDefaultSessionsDir()];
	const assumeApproved = Boolean(options.assumeApproved);
	const freshnessWindowMs = options.freshnessWindowMs;
	const routesPath = options.routesPath ?? resolveDefaultRoutesPath();
	const buildId = options.buildId ?? resolveRuntimeBuildId();
	const resolveModel = options.resolveModel ?? (await createReadOnlyModelResolver());

	const warnings = [];
	const approvalsResult = assumeApproved ? { path: routesPath, approvals: [], exists: false } : loadRouteApprovals(routesPath);
	if (!assumeApproved && approvalsResult.loadError) {
		warnings.push(`Route approvals load error (${approvalsResult.path}): ${approvalsResult.loadError}`);
	}

	const sessionFiles = collectJsonlFiles(sessionsDirs, warnings);
	let sessionsWithCompactions = 0;
	let malformedLines = 0;
	let compactionPointsTotal = 0;
	let eligibleCount = 0;
	let skippedCount = 0;
	const skipReasonBreakdown = {};

	let standalonePromptTokensSum = 0;
	let cachedReadTokensSum = 0;
	let cachedUncachedInputTokensSum = 0;
	let estimatedInputTokensSavedSum = 0;
	let estimatedStandalonePromptMicroDollarsSum = 0;
	let estimatedCachedPromptMicroDollarsSum = 0;

	const routeAccMap = new Map();

	const getOrCreateRouteAcc = (routeId) => {
		let acc = routeAccMap.get(routeId);
		if (!acc) {
			acc = {
				routeId,
				compactionPointsTotal: 0,
				eligibleCount: 0,
				skippedCount: 0,
				skipReasonBreakdown: {},
				estimatedInputTokensSaved: 0,
				estimatedSavedMicroDollars: 0,
			};
			routeAccMap.set(routeId, acc);
		}
		return acc;
	};

	for (const filePath of sessionFiles) {
		const parsed = parseSessionFile(filePath, warnings);
		malformedLines += parsed.malformedLines;

		const entries = parsed.entries;
		const entriesById = new Map();
		for (const entry of entries) {
			if (entry && typeof entry.id === "string" && entry.id.length > 0) {
				entriesById.set(entry.id, entry);
			}
		}

		let fileHasCompaction = false;

		for (let i = 0; i < entries.length; i += 1) {
			const entry = entries[i];
			if (!entry || entry.type !== "compaction") continue;

			fileHasCompaction = true;
			compactionPointsTotal += 1;

			const branch = buildBranchUpToCompaction(entries, i, entriesById);

			let selectorProvider;
			let selectorModelId;
			let currentThinkingLevel = "medium";
			let contextLimit = null;
			let lastPrevCompactionIndex = -1;
			let previousSummary;
			let lastAssistantIndex = -1;
			let lastAssistantEntry;
			let lastAssistantSelectorProvider;
			let lastAssistantSelectorModelId;
			let lastAssistantThinkingLevel = currentThinkingLevel;
			let warmRefreshEntry;

			for (let b = 0; b < branch.length; b += 1) {
				const node = branch[b];
				if (!node) continue;
				if (node.type === "model_change") {
					selectorProvider = node.provider;
					selectorModelId = node.modelId;
				} else if (node.type === "thinking_level_change" && typeof node.thinkingLevel === "string") {
					currentThinkingLevel = node.thinkingLevel;
				} else if (node.type === "context_limit_change") {
					contextLimit = node.context_limit ?? null;
				} else if (node.type === "compaction") {
					lastPrevCompactionIndex = b;
					previousSummary = typeof node.summary === "string" ? node.summary : undefined;
				} else if (node.type === "message" && node.message?.role === "assistant") {
					const stopReason = node.message.stopReason;
					if (stopReason !== "error" && stopReason !== "aborted") {
						lastAssistantIndex = b;
						lastAssistantEntry = node;
						lastAssistantSelectorProvider = selectorProvider;
						lastAssistantSelectorModelId = selectorModelId;
						lastAssistantThinkingLevel = currentThinkingLevel;
					}
				} else if (node.type === "usage" && node.kind === "cache_warm") {
					warmRefreshEntry = node;
				}
			}

			// Determine active window of entries since previous compaction's firstKeptEntryId
			let activeStartIndex = 0;
			if (lastPrevCompactionIndex >= 0) {
				const prevCompaction = branch[lastPrevCompactionIndex];
				const prevKeptIdx = prevCompaction.firstKeptEntryId
					? branch.findIndex((n) => n?.id === prevCompaction.firstKeptEntryId)
					: -1;
				activeStartIndex = prevKeptIdx >= 0 ? prevKeptIdx : lastPrevCompactionIndex + 1;
			}

			const firstKeptIndex = entry.firstKeptEntryId
				? branch.findIndex((n) => n?.id === entry.firstKeptEntryId)
				: -1;
			const firstKeptEntry = firstKeptIndex >= 0 ? branch[firstKeptIndex] : undefined;

			const earlierEndIndex = firstKeptIndex >= 0 ? firstKeptIndex : branch.length;
			const earlierMessages = [];
			for (let b = activeStartIndex; b < earlierEndIndex; b += 1) {
				const node = branch[b];
				if (node?.type === "message" && node.message) {
					earlierMessages.push(node.message);
				}
			}

			const messagesUpToLastAssistant = [];
			if (lastAssistantIndex >= 0) {
				for (let b = activeStartIndex; b <= lastAssistantIndex; b += 1) {
					const node = branch[b];
					if (node?.type === "message" && node.message) {
						messagesUpToLastAssistant.push(node.message);
					}
				}
			}

			let lastMessageNode;
			let hasInterveningUserMessage = false;
			for (let b = 0; b < branch.length; b += 1) {
				const node = branch[b];
				if (node?.type === "message" && node.message) {
					lastMessageNode = node;
					if (
						lastAssistantIndex >= 0 &&
						b > lastAssistantIndex &&
						(node.message.role === "user" || node.message.role === "bashExecution")
					) {
						hasInterveningUserMessage = true;
					}
				}
			}

			const hasUnfinishedToolTurn =
				lastMessageNode?.message?.role === "assistant" &&
				Array.isArray(lastMessageNode.message.content) &&
				lastMessageNode.message.content.some((block) => block?.type === "toolCall");

			const physicalProvider = lastAssistantEntry?.message?.provider ?? selectorProvider ?? entry.provider;
			const physicalModelId = lastAssistantEntry?.message?.model ?? selectorModelId ?? entry.model;
			const physicalApi = lastAssistantEntry?.message?.api ?? entry.api;

			const resolvedPhysicalModel = resolveModel(physicalProvider, physicalModelId);
			const resolvedSelectorModel = resolveModel(selectorProvider ?? physicalProvider, selectorModelId ?? physicalModelId);

			const route =
				physicalProvider && physicalModelId
					? computeRouteFingerprint(
							resolvedSelectorModel ??
								resolvedPhysicalModel ??
								buildFallbackModelDescriptor(
									selectorProvider ?? physicalProvider,
									selectorModelId ?? physicalModelId,
									physicalApi,
								),
							resolvedPhysicalModel ?? buildFallbackModelDescriptor(physicalProvider, physicalModelId, physicalApi),
						)
					: undefined;

			let approval;
			let staleApproval = false;
			if (route) {
				if (assumeApproved) {
					approval = {
						approvalId: "assumed-approved",
						routeFingerprint: route.fingerprint,
						routeId: route.routeId,
						provider: route.provider,
						api: route.api,
						selectorId: route.selectorId,
						physicalModelId: route.physicalModelId,
						wireId: route.wireId,
						buildId,
						strategyVersion: CACHED_COMPACTION_STRATEGY_VERSION,
						serializerVersion: CACHED_COMPACTION_SERIALIZER_VERSION,
						triggers: ["manual", "threshold"],
						enabled: true,
					};
				} else {
					const match = matchRouteApproval(approvalsResult.approvals, route, {
						buildId,
						strategyVersion: CACHED_COMPACTION_STRATEGY_VERSION,
						serializerVersion: CACHED_COMPACTION_SERIALIZER_VERSION,
					});
					if (match.matched) {
						approval = match.approval;
					} else if (match.reason === "stale_build_or_serializer") {
						staleApproval = true;
					}
				}
			}

			const nowMs = parseTimestampMs(entry.timestamp) ?? Date.now();
			const lastUsage = lastAssistantEntry?.message?.usage;
			const lastCapturedAtMs = lastAssistantEntry
				? parseTimestampMs(lastAssistantEntry.message?.timestamp) ?? parseTimestampMs(lastAssistantEntry.timestamp)
				: undefined;

			const lastAssistantProvider = lastAssistantEntry?.message?.provider ?? lastAssistantSelectorProvider ?? entry.provider;
			const lastAssistantModelId = lastAssistantEntry?.message?.model ?? lastAssistantSelectorModelId ?? entry.model;
			const lastAssistantApi = lastAssistantEntry?.message?.api ?? entry.api;
			const resolvedLastAssistantPhysical = resolveModel(lastAssistantProvider, lastAssistantModelId);
			const resolvedLastAssistantSelector = resolveModel(
				lastAssistantSelectorProvider ?? lastAssistantProvider,
				lastAssistantSelectorModelId ?? lastAssistantModelId,
			);
			const lastAssistantRoute =
				lastAssistantProvider && lastAssistantModelId
					? computeRouteFingerprint(
							resolvedLastAssistantSelector ??
								resolvedLastAssistantPhysical ??
								buildFallbackModelDescriptor(
									lastAssistantSelectorProvider ?? lastAssistantProvider,
									lastAssistantSelectorModelId ?? lastAssistantModelId,
									lastAssistantApi,
								),
							resolvedLastAssistantPhysical ??
								buildFallbackModelDescriptor(lastAssistantProvider, lastAssistantModelId, lastAssistantApi),
						)
					: undefined;

			const lastRequest =
				lastAssistantEntry && lastAssistantRoute && lastCapturedAtMs !== undefined
					? {
							branchLeafId: lastAssistantEntry.id ?? entry.parentId ?? "",
							routeFingerprint: lastAssistantRoute.fingerprint,
							thinkingLevel: lastAssistantThinkingLevel,
							capturedAtMs: lastCapturedAtMs,
							usage: lastUsage,
						}
					: undefined;

			let warmRefresh;
			if (warmRefreshEntry && warmRefreshEntry.provider && warmRefreshEntry.model) {
				const warmTime = parseTimestampMs(warmRefreshEntry.timestamp);
				if (warmTime !== undefined) {
					const warmModel = resolveModel(warmRefreshEntry.provider, warmRefreshEntry.model);
					const warmRoute = computeRouteFingerprint(
						warmModel ??
							buildFallbackModelDescriptor(warmRefreshEntry.provider, warmRefreshEntry.model, warmRefreshEntry.api),
					);
					warmRefresh = {
						routeFingerprint: warmRoute.fingerprint,
						refreshedAtMs: warmTime,
					};
				}
			}

			const boundaryAnchor = extractBoundaryAnchor(firstKeptEntry, earlierMessages);
			const trailingInstructionTokens = boundaryAnchor
				? Math.ceil(
						buildCachedSummaryInstructionText({
							boundaryAnchor,
							previousSummary,
						}).length / 4,
					)
				: 0;

			const prefixTokens = lastAssistantEntry
				? (lastUsage ? (lastUsage.input ?? 0) + (lastUsage.cacheRead ?? 0) + (lastUsage.cacheWrite ?? 0) : 0) ||
					estimateMessagesTokens(messagesUpToLastAssistant)
				: undefined;

			const physicalContextWindow = resolvedPhysicalModel?.contextWindow ?? 0;
			const workingWindow =
				contextLimit !== null && contextLimit !== undefined
					? physicalContextWindow > 0
						? Math.min(contextLimit, physicalContextWindow)
						: contextLimit
					: resolvedPhysicalModel?.workingContextWindow ?? physicalContextWindow;

			const summaryMaxTokens = Math.min(
				Math.floor(0.8 * DEFAULT_RESERVE_TOKENS),
				resolvedPhysicalModel?.maxTokens > 0 ? resolvedPhysicalModel.maxTokens : Number.POSITIVE_INFINITY,
			);

			const pricing = resolvedPhysicalModel?.cost
				? {
						inputPerMillion: resolvedPhysicalModel.cost.input,
						outputPerMillion: resolvedPhysicalModel.cost.output,
						cacheReadPerMillion: resolvedPhysicalModel.cost.cacheRead,
						cacheWritePerMillion: resolvedPhysicalModel.cost.cacheWrite,
					}
				: undefined;

			const standaloneSummaryPromptTokens = estimateMessagesTokens(earlierMessages) + 500;
			const declaredTtlMs =
				freshnessWindowMs !== undefined
					? freshnessWindowMs
					: resolvedPhysicalModel
						? getPromptCacheTtlMs(resolvedPhysicalModel, undefined)
						: undefined;

			const currentBranchLeafId = entry.parentId ?? lastAssistantEntry?.id ?? undefined;
			const trigger = getCompactionTrigger(entry);

			const plan = staleApproval
				? { eligible: false, skipReason: "stale_build_or_serializer" }
				: planCachedCompaction({
						enabled: true,
						trigger,
						nowMs,
						buildId,
						route,
						approval,
						suspended: false,
						lastRequest,
						warmRefresh,
						declaredTtlMs,
						currentBranchLeafId,
						currentThinkingLevel,
						tailInvalidated: false,
						hasUnfinishedToolTurn,
						hasInterveningUserMessage,
						prefixTokens,
						trailingInstructionTokens,
						summaryMaxTokens,
						workingWindow,
						boundaryAnchor,
						pricing,
						standaloneSummaryPromptTokens,
					});

			const routeId = route?.routeId ?? "unknown/unknown";
			const routeAcc = getOrCreateRouteAcc(routeId);
			routeAcc.compactionPointsTotal += 1;

			if (plan.eligible) {
				eligibleCount += 1;
				routeAcc.eligibleCount += 1;

				const savedTokens = Math.max(0, standaloneSummaryPromptTokens - trailingInstructionTokens);
				const savedMicroDollars =
					(plan.estimatedStandalonePromptMicroDollars ?? 0) - (plan.estimatedCachedPromptMicroDollars ?? 0);

				standalonePromptTokensSum += standaloneSummaryPromptTokens;
				cachedReadTokensSum += prefixTokens ?? 0;
				cachedUncachedInputTokensSum += trailingInstructionTokens;
				estimatedInputTokensSavedSum += savedTokens;
				estimatedStandalonePromptMicroDollarsSum += plan.estimatedStandalonePromptMicroDollars ?? 0;
				estimatedCachedPromptMicroDollarsSum += plan.estimatedCachedPromptMicroDollars ?? 0;

				routeAcc.estimatedInputTokensSaved += savedTokens;
				routeAcc.estimatedSavedMicroDollars += savedMicroDollars;
			} else {
				skippedCount += 1;
				routeAcc.skippedCount += 1;
				const reason = plan.skipReason ?? "unknown";
				incrementMap(skipReasonBreakdown, reason);
				incrementMap(routeAcc.skipReasonBreakdown, reason);
			}
		}

		if (fileHasCompaction) {
			sessionsWithCompactions += 1;
		}
	}

	const routes = {};
	for (const routeId of [...routeAccMap.keys()].sort()) {
		const acc = routeAccMap.get(routeId);
		routes[routeId] = {
			routeId: acc.routeId,
			compactionPointsTotal: acc.compactionPointsTotal,
			eligibleCount: acc.eligibleCount,
			skippedCount: acc.skippedCount,
			eligibilityRate: acc.compactionPointsTotal > 0 ? acc.eligibleCount / acc.compactionPointsTotal : null,
			skipReasonBreakdown: acc.skipReasonBreakdown,
			estimatedInputTokensSaved: acc.estimatedInputTokensSaved,
			estimatedSavedMicroDollars: acc.estimatedSavedMicroDollars,
			estimatedSavedUsd: roundUsd(acc.estimatedSavedMicroDollars),
		};
	}

	const estimatedSavedMicroDollars = estimatedStandalonePromptMicroDollarsSum - estimatedCachedPromptMicroDollarsSum;

	return {
		schemaVersion: 1,
		generatedAtUtc: new Date().toISOString(),
		readOnly: true,
		costLabel: ESTIMATE_DISCLAIMER,
		options: {
			sessionsDirs,
			assumeApproved,
			freshnessWindowMs: freshnessWindowMs ?? null,
			routesPath: assumeApproved ? null : routesPath,
		},
		summary: {
			sessionsScanned: sessionFiles.length,
			sessionsWithCompactions,
			compactionPointsTotal,
			eligibleCount,
			skippedCount,
			eligibilityRate: compactionPointsTotal > 0 ? eligibleCount / compactionPointsTotal : null,
			skipReasonBreakdown,
			malformedLines,
		},
		savings: {
			estimateDisclaimer: ESTIMATE_DISCLAIMER,
			eligiblePointsCount: eligibleCount,
			standalonePromptTokens: standalonePromptTokensSum,
			cachedReadTokens: cachedReadTokensSum,
			cachedUncachedInputTokens: cachedUncachedInputTokensSum,
			estimatedInputTokensSaved: estimatedInputTokensSavedSum,
			estimatedStandalonePromptMicroDollars: estimatedStandalonePromptMicroDollarsSum,
			estimatedCachedPromptMicroDollars: estimatedCachedPromptMicroDollarsSum,
			estimatedSavedMicroDollars,
			estimatedSavedUsd: roundUsd(estimatedSavedMicroDollars),
		},
		routes,
		warnings,
	};
}

function formatRate(rate) {
	return rate === null ? "n/a" : `${(rate * 100).toFixed(2)}%`;
}

export function formatBacktestText(report) {
	const lines = [];
	lines.push("Cached-Compaction Offline Session Backtest");
	lines.push(`Cost notice: ${report.costLabel}`);
	lines.push(
		`Options: sessionsDirs=${report.options.sessionsDirs.join(", ")}, assumeApproved=${report.options.assumeApproved}, freshnessWindowMs=${report.options.freshnessWindowMs ?? "default"}`,
	);
	lines.push("");
	lines.push(
		`Sessions: scanned=${report.summary.sessionsScanned}, withCompactions=${report.summary.sessionsWithCompactions}, malformedLines=${report.summary.malformedLines}`,
	);
	lines.push(
		`Compaction points: total=${report.summary.compactionPointsTotal}, eligible=${report.summary.eligibleCount} (${formatRate(report.summary.eligibilityRate)}), skipped=${report.summary.skippedCount}`,
	);
	lines.push(`Skip reasons: ${JSON.stringify(report.summary.skipReasonBreakdown)}`);
	lines.push("");
	lines.push("Estimated Savings (eligible points, diagnostic estimates only):");
	lines.push(
		`  Input tokens: standalone=${report.savings.standalonePromptTokens}, cachedUncached=${report.savings.cachedUncachedInputTokens}, cacheRead=${report.savings.cachedReadTokens}, saved=${report.savings.estimatedInputTokensSaved}`,
	);
	lines.push(
		`  Prompt cost:  standalone=$${roundUsd(report.savings.estimatedStandalonePromptMicroDollars).toFixed(6)}, cached=$${roundUsd(report.savings.estimatedCachedPromptMicroDollars).toFixed(6)}, saved=$${report.savings.estimatedSavedUsd.toFixed(6)} (${report.savings.estimatedSavedMicroDollars} u$)`,
	);

	const routeIds = Object.keys(report.routes);
	if (routeIds.length > 0) {
		lines.push("");
		lines.push("By Route:");
		for (const routeId of routeIds) {
			const r = report.routes[routeId];
			lines.push(
				`  ${routeId}: total=${r.compactionPointsTotal}, eligible=${r.eligibleCount} (${formatRate(r.eligibilityRate)}), skipped=${r.skippedCount}, savedTokens=${r.estimatedInputTokensSaved}, savedUsd=$${r.estimatedSavedUsd.toFixed(6)}, skips=${JSON.stringify(r.skipReasonBreakdown)}`,
			);
		}
	}

	if (report.warnings.length > 0) {
		lines.push("");
		lines.push("Warnings:");
		for (const w of report.warnings) lines.push(`  - ${w}`);
	}

	return lines.join("\n");
}

function isMainModule() {
	if (!process.argv[1]) return false;
	try {
		return pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url;
	} catch {
		return pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
	}
}

if (isMainModule()) {
	try {
		const args = parseArgs(process.argv.slice(2));
		if (args.help) {
			printHelp();
			process.exit(0);
		}
		const report = await backtestCachedCompaction(args);
		if (args.json) {
			console.log(JSON.stringify(report, null, 2));
		} else {
			console.log(formatBacktestText(report));
		}
	} catch (err) {
		const exitCode = err instanceof UsageError ? 2 : 1;
		console.error(`Error: ${err.message}`);
		process.exit(exitCode);
	}
}
