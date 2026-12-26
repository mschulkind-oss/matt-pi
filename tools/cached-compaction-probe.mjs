#!/usr/bin/env node
// Architecture and invariants: docs/reference/cached-compaction.md
/**
 * Bounded manual route-probe harness for cache-preserving compaction.
 *
 * Strictly owner-invoked:
 *  - Refuses live execution without explicit `--live --route <provider/selectorId>`.
 *  - Never runs automatically at startup, on a timer, or from routine compaction.
 *  - Never mutates owner approval files (`cached-compaction-routes.json`).
 *  - Emits a content-free `probe` JSONL record via `CachedCompactionTelemetryRecorder`.
 *  - Supports deterministic `--fake` mode and clean `AbortSignal` / `SIGINT` cancellation.
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const SOURCE_CORE = join(REPO_ROOT, "forks/pi/packages/coding-agent/src/core");
// The Pi that a live probe exercises when --pi-root is not given.
export const DEFAULT_PI_ROOT = join(REPO_ROOT, "forks/pi/packages/coding-agent");

export class CompiledPiError extends Error {
	constructor(message) {
		super(message);
		this.name = "CompiledPiError";
	}
}

/**
 * Load the TypeScript source of Pi. Used only by `--fake`, which never needs a build.
 * The resolver helper is imported here, not at module top, so that a compiled live run
 * never redirects its imports to another Pi install.
 */
async function loadSourcePi() {
	await import("../tests/helpers/pi-sdk-resolver.mjs");
	const [planner, executor, route, telemetry] = await Promise.all([
		import(pathToFileURL(join(SOURCE_CORE, "compaction/cached-planner.ts")).href),
		import(pathToFileURL(join(SOURCE_CORE, "compaction/cached-executor.ts")).href),
		import(pathToFileURL(join(SOURCE_CORE, "compaction/cached-route.ts")).href),
		import(pathToFileURL(join(SOURCE_CORE, "compaction/cached-telemetry.ts")).href),
	]);
	return {
		CACHED_COMPACTION_SERIALIZER_VERSION: planner.CACHED_COMPACTION_SERIALIZER_VERSION,
		CACHED_COMPACTION_STRATEGY_VERSION: planner.CACHED_COMPACTION_STRATEGY_VERSION,
		DEFAULT_FRESHNESS_WINDOW_MS: planner.DEFAULT_FRESHNESS_WINDOW_MS,
		attemptCachedCompaction: executor.attemptCachedCompaction,
		LastRequestCapture: executor.LastRequestCapture,
		computeRouteFingerprint: route.computeRouteFingerprint,
		CachedCompactionTelemetryRecorder: telemetry.CachedCompactionTelemetryRecorder,
		resolveCachedCompactionTelemetryDirectory: telemetry.resolveCachedCompactionTelemetryDirectory,
		buildId: executor.resolveRuntimeBuildId(),
	};
}

/**
 * Load a compiled coding-agent package from `<piRoot>/dist/core`. Refuses, with a reason,
 * when the output is missing, has no stamped `buildDigest`, or will not load. It never falls
 * back to TypeScript source, a commit, or a version. The build id is the stamped digest.
 */
export async function loadCompiledPi(piRoot = DEFAULT_PI_ROOT) {
	const packageDir = resolve(piRoot);
	const core = join(packageDir, "dist", "core");
	const url = (name) => pathToFileURL(join(core, name)).href;
	if (!existsSync(join(core, "runtime-build.js"))) {
		throw new CompiledPiError(
			`no compiled output at ${core}; build coding-agent first (the probe never runs TypeScript source live)`,
		);
	}
	let identity;
	try {
		({ runtimeBuildIdentity: identity } = await import(url("runtime-build.js")));
	} catch (error) {
		throw new CompiledPiError(`compiled output at ${core} will not load: ${errorMessage(error)}`);
	}
	const buildDigest = identity?.buildDigest;
	if (typeof buildDigest !== "string" || buildDigest.length === 0) {
		throw new CompiledPiError(`compiled output at ${core} has no buildDigest; re-stamp the build`);
	}
	try {
		const [planner, executor, route, telemetry, sdk, runtime, sessions] = await Promise.all([
			import(url("compaction/cached-planner.js")),
			import(url("compaction/cached-executor.js")),
			import(url("compaction/cached-route.js")),
			import(url("compaction/cached-telemetry.js")),
			import(url("sdk.js")),
			import(url("model-runtime.js")),
			import(url("session-manager.js")),
		]);
		return {
			packageDir,
			buildId: buildDigest,
			CACHED_COMPACTION_SERIALIZER_VERSION: planner.CACHED_COMPACTION_SERIALIZER_VERSION,
			CACHED_COMPACTION_STRATEGY_VERSION: planner.CACHED_COMPACTION_STRATEGY_VERSION,
			DEFAULT_FRESHNESS_WINDOW_MS: planner.DEFAULT_FRESHNESS_WINDOW_MS,
			attemptCachedCompaction: executor.attemptCachedCompaction,
			LastRequestCapture: executor.LastRequestCapture,
			computeRouteFingerprint: route.computeRouteFingerprint,
			CachedCompactionTelemetryRecorder: telemetry.CachedCompactionTelemetryRecorder,
			resolveCachedCompactionTelemetryDirectory: telemetry.resolveCachedCompactionTelemetryDirectory,
			ModelRuntime: runtime.ModelRuntime,
			createAgentSession: sdk.createAgentSession,
			SessionManager: sessions.SessionManager,
		};
	} catch (error) {
		throw new CompiledPiError(`compiled output at ${core} will not load: ${errorMessage(error)}`);
	}
}

function errorMessage(error) {
	return error instanceof Error ? error.message : String(error);
}

const MIN_CACHE_READ_RATIO = 0.9;
const PRODUCTION_SHAPE_VARIANT = "trailing_user_message_v1";
const FAKE_SCENARIOS = new Set([
	"pass",
	"low_cache_ratio",
	"prefix_mismatch",
	"tool_call",
	"unreported_usage",
	"length_stop",
	"empty_output",
	"summary_too_large",
	"missing_tool_result_history",
]);

export function printHelp() {
	console.log(`Usage: node tools/cached-compaction-probe.mjs [options]

Bounded manual route-probe harness for cache-preserving compaction.
Never mutates owner approval files.

Mode (exactly one required):
  --fake                        Run deterministic offline probe (no network requests).
  --live --route <prov/sel>     Run live probe on the exact pinned route <provider/selectorId>.

Options:
  --route <provider/selectorId> Exact route to probe (required with --live).
  --pi-root <dir>               Compiled coding-agent package a live probe exercises (with --live
                                only). Default: forks/pi/packages/coding-agent in this checkout.
                                The package must be built and stamped; the probe refuses, before
                                any request, when dist/ is missing, has no buildDigest, or will
                                not load. Each approval it prints is tied to that build id.
  --fake-scenario <name>        Fake scenario: pass (default), low_cache_ratio,
                                prefix_mismatch, tool_call, unreported_usage,
                                length_stop, empty_output, summary_too_large,
                                missing_tool_result_history.
  --thinking <level>            Thinking level for probe (default: medium).
  --telemetry-dir <dir>         Directory for content-free probe JSONL telemetry.
  --json                        Emit machine-readable JSON output.
  -h, --help                    Show this help message and exit.
`);
}

export function parseRouteSelector(route) {
	if (typeof route !== "string") {
		throw new Error("--route must be in <provider/selectorId> format");
	}
	const slash = route.indexOf("/");
	if (slash <= 0 || slash >= route.length - 1) {
		throw new Error("--route must be in <provider/selectorId> format");
	}
	return {
		provider: route.slice(0, slash),
		selectorId: route.slice(slash + 1),
	};
}

export function parseArgs(argv) {
	let help = false;
	let fake = false;
	let live = false;
	let route;
	let fakeScenario = "pass";
	let thinkingLevel = "medium";
	let telemetryDir;
	let json = false;
	let piRoot;

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--help" || arg === "-h") {
			help = true;
		} else if (arg === "--fake") {
			fake = true;
		} else if (arg === "--live") {
			live = true;
		} else if (arg === "--json") {
			json = true;
		} else if (arg === "--pi-root") {
			piRoot = argv[++i];
			if (!piRoot) throw new Error("--pi-root requires a directory path");
		} else if (arg.startsWith("--pi-root=")) {
			piRoot = arg.slice("--pi-root=".length);
			if (!piRoot) throw new Error("--pi-root requires a directory path");
		} else if (arg === "--route") {
			route = argv[++i];
			if (!route) throw new Error("--route requires <provider/selectorId>");
		} else if (arg.startsWith("--route=")) {
			route = arg.slice("--route=".length);
			if (!route) throw new Error("--route requires <provider/selectorId>");
		} else if (arg === "--fake-scenario") {
			fakeScenario = argv[++i];
			if (!fakeScenario) throw new Error("--fake-scenario requires a scenario name");
		} else if (arg.startsWith("--fake-scenario=")) {
			fakeScenario = arg.slice("--fake-scenario=".length);
			if (!fakeScenario) throw new Error("--fake-scenario requires a scenario name");
		} else if (arg === "--thinking") {
			thinkingLevel = argv[++i];
			if (!thinkingLevel) throw new Error("--thinking requires a level");
		} else if (arg.startsWith("--thinking=")) {
			thinkingLevel = arg.slice("--thinking=".length);
			if (!thinkingLevel) throw new Error("--thinking requires a level");
		} else if (arg === "--telemetry-dir") {
			telemetryDir = argv[++i];
			if (!telemetryDir) throw new Error("--telemetry-dir requires a directory path");
		} else if (arg.startsWith("--telemetry-dir=")) {
			telemetryDir = arg.slice("--telemetry-dir=".length);
			if (!telemetryDir) throw new Error("--telemetry-dir requires a directory path");
		} else {
			throw new Error(`Unknown argument: ${arg}`);
		}
	}

	if (help) {
		return { help: true, mode: undefined, route, fakeScenario, thinkingLevel, telemetryDir, json, piRoot };
	}

	if (fake && live) {
		throw new Error("--fake and --live are mutually exclusive; choose one mode");
	}
	if (!fake && !live) {
		throw new Error("Must specify either --fake or --live --route <provider/selectorId>");
	}
	if (live && !route) {
		throw new Error("--live requires --route <provider/selectorId>");
	}
	if (fake && piRoot !== undefined) {
		throw new Error("--pi-root applies only to --live; --fake runs from source and needs no build");
	}
	if (route !== undefined) {
		parseRouteSelector(route);
	}
	if (fake && !FAKE_SCENARIOS.has(fakeScenario)) {
		throw new Error(`Unknown --fake-scenario: ${fakeScenario}`);
	}

	return {
		help: false,
		mode: fake ? "fake" : "live",
		route,
		fakeScenario,
		thinkingLevel,
		telemetryDir,
		json,
		piRoot,
	};
}

function buildFakeModel(route) {
	const parsed = route ? parseRouteSelector(route) : { provider: "openrouter", selectorId: "fake-probe-route" };
	return {
		id: parsed.selectorId,
		name: `Fake Probe (${parsed.selectorId})`,
		wireId: parsed.selectorId,
		api: "openai-completions",
		provider: parsed.provider,
		baseUrl: "https://probe.invalid/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1.25 },
		contextWindow: 128000,
		maxTokens: 4096,
		compat: { supportsCacheControl: true },
	};
}

function buildFakeDisposableSession({ model, thinkingLevel, includeToolResult }) {
	const tools = [
		{
			name: "probe_echo",
			description: "Deterministic probe tool that echoes a token.",
			parameters: {
				type: "object",
				properties: { value: { type: "string" } },
				required: ["value"],
			},
		},
	];
	const systemPrompt = "You are a helpful assistant in a bounded cache-compaction route probe.";
	const padding = "Context calibration block. ".repeat(120);
	const messages = [
		{
			role: "user",
			content: [{ type: "text", text: `Run probe_echo with value "alpha".\n\n${padding}` }],
			timestamp: 1000,
		},
		{
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "Calling probe_echo first to establish tool-result history." },
				...(includeToolResult
					? [{ type: "toolCall", id: "call_probe_1", name: "probe_echo", arguments: { value: "alpha" } }]
					: [{ type: "text", text: "Probe baseline response without tool call." }]),
			],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 1200,
				output: 64,
				cacheRead: 0,
				cacheWrite: 1200,
				totalTokens: 2464,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: includeToolResult ? "toolUse" : "stop",
			timestamp: 1100,
		},
	];

	if (includeToolResult) {
		messages.push(
			{
				role: "toolResult",
				toolCallId: "call_probe_1",
				toolName: "probe_echo",
				content: [{ type: "text", text: "echo:alpha" }],
				isError: false,
				timestamp: 1200,
			},
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "Tool result received; answering user concisely." },
					{ type: "text", text: "probe_echo returned echo:alpha." },
				],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 200,
					output: 40,
					cacheRead: 2200,
					cacheWrite: 0,
					totalTokens: 2440,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 1300,
			},
		);
	}

	const serializedPayload = {
		model: model.wireId ?? model.id,
		system: systemPrompt,
		tools: tools.map((t) => ({ type: "function", function: t })),
		reasoning: thinkingLevel,
		messages: messages.map((m) => ({ role: m.role, content: m.content })),
	};

	const priorUsage = messages[messages.length - 1].usage;
	const priorPromptTokens = priorUsage.input + priorUsage.cacheRead + priorUsage.cacheWrite;

	return {
		systemPrompt,
		tools,
		messages,
		serializedPayload,
		priorUsage,
		priorPromptTokens,
	};
}

function makeAssistantStream(assistantMessage) {
	return {
		async *[Symbol.asyncIterator]() {
			yield { type: "start", partial: assistantMessage };
			yield {
				type: assistantMessage.stopReason === "error" || assistantMessage.stopReason === "aborted" ? "error" : "done",
				reason: assistantMessage.stopReason,
				message: assistantMessage,
				error: assistantMessage,
			};
		},
		result: async () => assistantMessage,
	};
}

function createFakeStreamFn({ model, scenario, signal }) {
	return (_reqModel, _context, options) => {
		const activeSignal = options?.signal ?? signal;
		if (activeSignal?.aborted) {
			return makeAssistantStream({
				role: "assistant",
				content: [],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "aborted",
				timestamp: Date.now(),
			});
		}

		const baseUsage = {
			input: 80,
			output: 140,
			cacheRead: 2400,
			cacheWrite: 0,
			totalTokens: 2620,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};

		if (scenario === "low_cache_ratio") {
			return makeAssistantStream({
				role: "assistant",
				content: [{ type: "text", text: "## Goal\nLow cache ratio probe summary." }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: { ...baseUsage, input: 1500, cacheRead: 980 },
				stopReason: "stop",
				timestamp: Date.now(),
			});
		}

		if (scenario === "tool_call") {
			return makeAssistantStream({
				role: "assistant",
				content: [{ type: "toolCall", id: "call_bad", name: "probe_echo", arguments: { value: "oops" } }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: baseUsage,
				stopReason: "toolUse",
				timestamp: Date.now(),
			});
		}

		if (scenario === "unreported_usage") {
			return makeAssistantStream({
				role: "assistant",
				content: [{ type: "text", text: "## Goal\nSummary without reported usage." }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: Date.now(),
			});
		}

		if (scenario === "length_stop") {
			return makeAssistantStream({
				role: "assistant",
				content: [{ type: "text", text: "## Goal\nTruncated" }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: baseUsage,
				stopReason: "length",
				timestamp: Date.now(),
			});
		}

		if (scenario === "empty_output") {
			return makeAssistantStream({
				role: "assistant",
				content: [{ type: "text", text: "   " }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: baseUsage,
				stopReason: "stop",
				timestamp: Date.now(),
			});
		}

		if (scenario === "summary_too_large") {
			return makeAssistantStream({
				role: "assistant",
				content: [{ type: "text", text: "Over-budget summary line. ".repeat(300) }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: baseUsage,
				stopReason: "stop",
				timestamp: Date.now(),
			});
		}

		return makeAssistantStream({
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "Summarizing only messages before the kept boundary." },
				{ type: "text", text: "## Goal\nVerify route cache preservation.\n## Progress\nTool call completed." },
			],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: baseUsage,
			stopReason: "stop",
			timestamp: Date.now(),
		});
	};
}

function createValidateFits(maxTokens, contextWindow) {
	const fitLimitTokens =
		typeof contextWindow === "number" && contextWindow > 0 ? Math.min(maxTokens, contextWindow) : maxTokens;
	return (summary) => {
		const estimatedTokens = Math.ceil(summary.length / 4);
		if (estimatedTokens > fitLimitTokens) {
			throw new Error(`Summary (${estimatedTokens} est. tokens) exceeds fit limit (${fitLimitTokens} tokens)`);
		}
		return estimatedTokens;
	};
}

function hasToolResultInHistory(messages) {
	return Array.isArray(messages) && messages.some((m) => m && m.role === "toolResult");
}

function hasNativeReasoning(messages, thinkingLevel) {
	if (!thinkingLevel || thinkingLevel === "off") return false;
	return (
		Array.isArray(messages) &&
		messages.some(
			(m) =>
				m &&
				m.role === "assistant" &&
				Array.isArray(m.content) &&
				m.content.some((block) => block && block.type === "thinking"),
		)
	);
}

function mapFallbackStopReason(reason) {
	if (reason === "tool_call_returned") return "toolUse";
	if (reason === "length_stop") return "length";
	if (reason === "abort") return "aborted";
	if (reason === "provider_error" || reason === "timeout") return "error";
	return "stop";
}

function evaluateCompactionOutcome({ result, postToolResult }) {
	if (result.outcome === "skipped") {
		return {
			prefixMatched: result.reason !== "prefix_mismatch",
			prefixMismatchCategory: result.mismatchCategory,
			usageReported: false,
			cacheReadTokens: 0,
			cacheReadRatio: undefined,
			toolCallAttempted: false,
			emptyOutput: false,
			stopReason: undefined,
			failClass: result.reason,
			failReason: result.mismatchCategory ?? result.reason,
		};
	}

	if (result.outcome === "fallback") {
		return {
			prefixMatched: true,
			prefixMismatchCategory: undefined,
			usageReported: result.usageReported,
			cacheReadTokens: result.usage?.cacheRead ?? 0,
			cacheReadRatio: result.cacheReadRatio,
			toolCallAttempted: result.reason === "tool_call_returned",
			emptyOutput: result.reason === "empty_output",
			stopReason: mapFallbackStopReason(result.reason),
			failClass: result.reason,
			failReason: result.reason,
		};
	}

	// outcome === "committed_cached"
	const usageReported = result.usageReported;
	const cacheReadTokens = result.cachedDetails.usage?.cacheRead ?? 0;
	const cacheReadRatio = result.cacheReadRatio;
	let failClass;
	let failReason;
	if (!postToolResult) {
		failClass = "missing_tool_result_history";
		failReason = "missing_tool_result_history";
	} else if (!usageReported) {
		failClass = "usage_unreported";
		failReason = "usage_unreported";
	} else if (cacheReadRatio === undefined || cacheReadRatio < MIN_CACHE_READ_RATIO) {
		failClass = "cache_ratio_below_threshold";
		failReason = "cache_ratio_below_threshold";
	}

	return {
		prefixMatched: true,
		prefixMismatchCategory: undefined,
		usageReported,
		cacheReadTokens,
		cacheReadRatio,
		toolCallAttempted: false,
		emptyOutput: false,
		stopReason: "stop",
		failClass,
		failReason,
	};
}

function buildApprovalSnippet({ pi, routeDescriptor, maxContextTested, cacheReadRatio, probeId }) {
	return {
		approvalId: `cc-approval-${probeId.slice(0, 8)}`,
		routeFingerprint: routeDescriptor.fingerprint,
		routeId: routeDescriptor.routeId,
		provider: routeDescriptor.provider,
		api: routeDescriptor.api,
		selectorId: routeDescriptor.selectorId,
		physicalModelId: routeDescriptor.physicalModelId,
		wireId: routeDescriptor.wireId,
		buildId: pi.buildId,
		strategyVersion: pi.CACHED_COMPACTION_STRATEGY_VERSION,
		serializerVersion: pi.CACHED_COMPACTION_SERIALIZER_VERSION,
		triggers: ["manual", "threshold"],
		ttlMs: pi.DEFAULT_FRESHNESS_WINDOW_MS,
		ttlSource: "default_5m",
		maxContextTested,
		minObservedCacheReadRatio: cacheReadRatio,
		evidenceId: probeId,
		verifiedAt: new Date().toISOString(),
		approvedBy: "owner_review_required",
		enabled: true,
	};
}

async function runLiveDisposableSession({ pi, route, thinkingLevel, agentDir, signal, maxTokens }) {
	const { provider, selectorId } = parseRouteSelector(route);
	const { ModelRuntime, createAgentSession, SessionManager } = pi;

	const authPath = agentDir ? join(agentDir, "auth.json") : undefined;
	const modelsPath = agentDir ? join(agentDir, "models.json") : undefined;
	const modelRuntime = await ModelRuntime.create({ authPath, modelsPath });
	const model = modelRuntime.getModel(provider, selectorId);
	if (!model) {
		throw new Error(`Route not found in ModelRuntime: ${provider}/${selectorId}`);
	}

	const hasAuth = modelRuntime.hasConfiguredAuth(model.provider) || (await modelRuntime.checkAuth(model.provider, { signal }));
	if (!hasAuth) {
		throw new Error(`No API key/auth available for route: ${provider}/${selectorId}`);
	}

	const routeDescriptor = pi.computeRouteFingerprint(model);

	const probeEchoTool = {
		name: "probe_echo",
		label: "Probe Echo",
		description: "Deterministic probe tool that echoes a string value.",
		parameters: {
			type: "object",
			properties: { value: { type: "string" } },
			required: ["value"],
		},
		execute: async (_toolCallId, params) => ({
			content: [{ type: "text", text: `echo:${String(params?.value ?? "")}` }],
			details: {},
		}),
	};

	const { session } = await createAgentSession({
		agentDir,
		modelRuntime,
		model,
		thinkingLevel,
		noTools: "builtin",
		customTools: [probeEchoTool],
		sessionManager: SessionManager.inMemory(),
	});

	const onAbort = () => {
		void session.abort();
	};
	if (signal) {
		if (signal.aborted) {
			session.dispose();
			throw new Error("Probe aborted");
		}
		signal.addEventListener("abort", onAbort, { once: true });
	}

	try {
		const padding = "Context calibration block for prompt cache warming. ".repeat(140);
		await session.prompt(
			`Call the probe_echo tool with value "route-probe" and then confirm the result in one sentence.\n\n${padding}`,
		);
		if (signal?.aborted) {
			throw new Error("Probe aborted");
		}

		// Run a warm continuation turn so the session's LastRequestCapture records the live payload + warm usage
		await session.prompt("Reply with OK to confirm warm cache state.");
		if (signal?.aborted) {
			throw new Error("Probe aborted");
		}

		const messages = session.messages;
		const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant");
		const priorUsage = lastAssistant?.usage;
		const priorPromptTokens = priorUsage
			? (priorUsage.input ?? 0) + (priorUsage.cacheRead ?? 0) + (priorUsage.cacheWrite ?? 0)
			: 0;

		const capture = session._lastRequestCapture;
		const compactionResult = await pi.attemptCachedCompaction({
			capture,
			streamFn: session.agent.streamFunction,
			model,
			signal,
			maxTokens,
			boundaryAnchor: "Call the probe_echo tool",
			route: routeDescriptor,
			validateFits: createValidateFits(maxTokens, model.contextWindow),
			currentContextOverrides: {
				model: model.wireId ?? model.id,
				systemPrompt: session.agent.state.systemPrompt,
				tools: session.agent.state.tools.map(({ name, description, parameters }) => ({
					name,
					description,
					parameters,
				})),
				...(thinkingLevel !== "off" ? { reasoning: thinkingLevel } : {}),
			},
		});

		return {
			model,
			routeDescriptor,
			messages,
			priorPromptTokens,
			compactionResult,
		};
	} finally {
		signal?.removeEventListener("abort", onAbort);
		session.dispose();
	}
}

/**
 * Execute a bounded manual route probe in either `fake` or `live` mode.
 * Evaluates all docs/reference/cached-compaction.md probe pass gates and emits a content-free
 * `probe` telemetry record without ever mutating owner approval files.
 */
export async function runRouteProbe(options = {}) {
	const mode = options.mode;
	if (mode !== "fake" && mode !== "live") {
		throw new Error('runRouteProbe requires mode: "fake" or "live"');
	}
	if (mode === "live" && !options.route) {
		throw new Error('runRouteProbe mode "live" requires explicit route "<provider/selectorId>"');
	}

	// Load before any recorder exists, so a refusal here writes no telemetry and sends no request.
	const pi = mode === "fake" ? await loadSourcePi() : await loadCompiledPi(options.piRoot ?? DEFAULT_PI_ROOT);
	if (mode === "live") {
		options.onCompiledPi?.({ packageDir: pi.packageDir, buildId: pi.buildId });
	}

	const probeId = randomUUID();
	const startMs = performance.now();
	const thinkingLevel = options.thinkingLevel ?? "medium";
	const fakeScenario = options.fakeScenario ?? "pass";
	const telemetryDir = options.telemetryDir ?? pi.resolveCachedCompactionTelemetryDirectory();
	const maxTokens = options.maxTokens ?? 1024;
	const ownsRecorder = !options.recorder;
	const recorder = options.recorder ?? new pi.CachedCompactionTelemetryRecorder(telemetryDir);

	let routeDescriptor;
	let postToolResult = false;
	let nativeReasoning = false;
	let prefixMatched = false;
	let prefixMismatchCategory;
	let usageReported = false;
	let priorPromptTokens = 0;
	let cacheReadTokens = 0;
	let cacheReadRatio;
	let stopReason;
	let toolCallAttempted = false;
	let emptyOutput = false;
	let failClass;
	let failReason;
	let requestBuildMs;
	let maxContextTested = 0;

	try {
		if (options.signal?.aborted) {
			stopReason = "aborted";
			failClass = "abort";
			failReason = "aborted_before_start";
			if (mode === "fake") {
				const model = buildFakeModel(options.route);
				routeDescriptor = pi.computeRouteFingerprint(model);
			} else {
				const parsed = parseRouteSelector(options.route);
				routeDescriptor = {
					fingerprint: "aborted",
					routeId: `${parsed.provider}/${parsed.selectorId}`,
					provider: parsed.provider,
					api: "unknown",
					selectorId: parsed.selectorId,
					physicalModelId: parsed.selectorId,
					wireId: parsed.selectorId,
					baseUrl: "",
					compat: {},
				};
			}
		} else if (mode === "fake") {
			const model = buildFakeModel(options.route);
			routeDescriptor = pi.computeRouteFingerprint(model);
			const includeToolResult = fakeScenario !== "missing_tool_result_history";
			const session = buildFakeDisposableSession({
				model,
				thinkingLevel,
				includeToolResult,
			});

			postToolResult = hasToolResultInHistory(session.messages);
			nativeReasoning = hasNativeReasoning(session.messages, thinkingLevel);
			priorPromptTokens = session.priorPromptTokens;
			maxContextTested = priorPromptTokens;

			const capture = new pi.LastRequestCapture();
			capture.recordPendingPayload({
				serializedPayload: session.serializedPayload,
				model,
				systemPrompt: session.systemPrompt,
				tools: session.tools,
				messages: session.messages,
			});
			capture.commitPendingLiveSuccess({
				branchLeafId: "probe-leaf-1",
				routeFingerprint: routeDescriptor.fingerprint,
				thinkingLevel,
				usage: session.priorUsage,
			});

			const streamFn = createFakeStreamFn({
				model,
				scenario: fakeScenario,
				signal: options.signal,
			});

			const buildStart = performance.now();
			const result = await pi.attemptCachedCompaction({
				capture,
				streamFn,
				model,
				signal: options.signal,
				maxTokens,
				boundaryAnchor: "Run probe_echo",
				route: routeDescriptor,
				validateFits: createValidateFits(maxTokens, model.contextWindow),
				candidatePayloadMutator:
					fakeScenario === "prefix_mismatch"
						? (payload) => ({ ...payload, system: "MUTATED_SYSTEM_PROMPT" })
						: undefined,
			});
			requestBuildMs = Math.round(performance.now() - buildStart);

			const evaluated = evaluateCompactionOutcome({ result, postToolResult });
			prefixMatched = evaluated.prefixMatched;
			prefixMismatchCategory = evaluated.prefixMismatchCategory;
			usageReported = evaluated.usageReported;
			cacheReadTokens = evaluated.cacheReadTokens;
			cacheReadRatio = evaluated.cacheReadRatio;
			toolCallAttempted = evaluated.toolCallAttempted;
			emptyOutput = evaluated.emptyOutput;
			stopReason = evaluated.stopReason;
			failClass = evaluated.failClass;
			failReason = evaluated.failReason;
		} else {
			const live = await runLiveDisposableSession({
				pi,
				route: options.route,
				thinkingLevel,
				agentDir: options.agentDir,
				signal: options.signal,
				maxTokens,
			});
			routeDescriptor = live.routeDescriptor;
			postToolResult = hasToolResultInHistory(live.messages);
			nativeReasoning = hasNativeReasoning(live.messages, thinkingLevel);
			priorPromptTokens = live.priorPromptTokens;
			maxContextTested = priorPromptTokens;

			const evaluated = evaluateCompactionOutcome({
				result: live.compactionResult,
				postToolResult,
			});
			prefixMatched = evaluated.prefixMatched;
			prefixMismatchCategory = evaluated.prefixMismatchCategory;
			usageReported = evaluated.usageReported;
			cacheReadTokens = evaluated.cacheReadTokens;
			cacheReadRatio = evaluated.cacheReadRatio;
			toolCallAttempted = evaluated.toolCallAttempted;
			emptyOutput = evaluated.emptyOutput;
			stopReason = evaluated.stopReason;
			failClass = evaluated.failClass;
			failReason = evaluated.failReason;
		}
	} catch (error) {
		if (options.signal?.aborted) {
			stopReason = "aborted";
			failClass = "abort";
			failReason = "aborted";
		} else {
			failClass = "provider_error";
			failReason = error instanceof Error ? error.name : "error";
		}
	}

	const totalMs = Math.round(performance.now() - startMs);
	const passed = failClass === undefined;
	const passClass = passed ? "pass" : failClass;

	recorder.recordProbe({
		probeId,
		routeId: routeDescriptor?.routeId,
		routeFingerprint: routeDescriptor?.fingerprint,
		shapeVariant: PRODUCTION_SHAPE_VARIANT,
		controlKind: mode === "fake" ? `fake_${fakeScenario}` : "live",
		priorPromptTokens,
		cacheReadTokens,
		cacheReadRatio,
		requestBuildMs,
		totalMs,
		stopReason,
		toolCallAttempted,
		emptyOutput,
		passClass,
		failReason,
	});
	await recorder.flush();
	if (ownsRecorder) {
		recorder.close();
	}

	const approvalSnippet = passed
		? buildApprovalSnippet({
				pi,
				routeDescriptor,
				maxContextTested,
				cacheReadRatio,
				probeId,
			})
		: undefined;

	return {
		probeId,
		mode,
		passed,
		passClass,
		failClass,
		failReason,
		routeId: routeDescriptor?.routeId,
		routeFingerprint: routeDescriptor?.fingerprint,
		shapeVariant: PRODUCTION_SHAPE_VARIANT,
		postToolResult,
		nativeReasoning,
		prefixMatched,
		prefixMismatchCategory,
		usageReported,
		priorPromptTokens,
		cacheReadTokens,
		cacheReadRatio,
		stopReason,
		toolCallAttempted,
		emptyOutput,
		totalMs,
		telemetryDir,
		approvalSnippet,
	};
}

function formatTextReport(result) {
	const lines = [
		`Cached Compaction Route Probe (${result.mode})`,
		`  Probe ID:          ${result.probeId}`,
		`  Route:             ${result.routeId} (${result.routeFingerprint})`,
		`  Result:            ${result.passed ? "PASS" : `FAIL (${result.failClass})`}`,
		`  Post-tool-result:  ${result.postToolResult}`,
		`  Native reasoning:  ${result.nativeReasoning}`,
		`  Prefix matched:    ${result.prefixMatched}${result.prefixMismatchCategory ? ` (${result.prefixMismatchCategory})` : ""}`,
		`  Usage reported:    ${result.usageReported}`,
		`  Cache-read ratio:  ${result.cacheReadRatio !== undefined ? `${(result.cacheReadRatio * 100).toFixed(1)}%` : "n/a"}`,
		`  Stop reason:       ${result.stopReason ?? "n/a"}`,
		`  Telemetry dir:     ${result.telemetryDir}`,
	];
	if (result.approvalSnippet) {
		lines.push(
			"",
			"Owner-reviewable approval snippet (NOT auto-written):",
			JSON.stringify(result.approvalSnippet, null, 2),
		);
	}
	return lines.join("\n");
}

async function main() {
	let parsed;
	try {
		parsed = parseArgs(process.argv.slice(2));
	} catch (error) {
		console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 2;
		return;
	}

	if (parsed.help) {
		printHelp();
		return;
	}

	const controller = new AbortController();
	const onSignal = () => controller.abort();
	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);

	try {
		const result = await runRouteProbe({
			mode: parsed.mode,
			route: parsed.route,
			fakeScenario: parsed.fakeScenario,
			thinkingLevel: parsed.thinkingLevel,
			telemetryDir: parsed.telemetryDir,
			piRoot: parsed.piRoot,
			signal: controller.signal,
			// stderr, so that --json stdout stays one JSON document.
			onCompiledPi: ({ packageDir, buildId }) => {
				console.error(`Compiled Pi package: ${packageDir}`);
				console.error(`Compiled Pi build id: ${buildId}`);
			},
		});
		if (parsed.json) {
			console.log(JSON.stringify(result, null, 2));
		} else {
			console.log(formatTextReport(result));
		}
		if (!result.passed) {
			process.exitCode = 1;
		}
	} catch (error) {
		// A refusal (missing, unstamped or unloadable build) happens before any request.
		console.error(`Error: ${errorMessage(error)}`);
		process.exitCode = 1;
	} finally {
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	await main();
}
