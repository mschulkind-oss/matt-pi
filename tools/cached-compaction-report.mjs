#!/usr/bin/env node
// Architecture and invariants: docs/reference/cached-compaction.md
/**
 * Offline read-only telemetry and route-health report CLI for cache-preserving compaction.
 *
 * Joins:
 *  - cached-compaction JSONL files/directories (`plan`, `attempt`, `outcome`, `probe`)
 *  - optional `LocalPerformanceRecorder` transport-attempt directories (`coverage_gap` + timings/cost)
 *  - optional Pi session JSONL files/directories (`details.cachedSummary`)
 *
 * Never mutates approval state, never invents timings for unsupported transports,
 * and labels all cost figures as diagnostic estimates (not invoices).
 */
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULT_MIN_PERCENTILE_SAMPLES = 5;
const ESTIMATE_DISCLAIMER = "Diagnostic estimates only — not invoices";
const UNSUPPORTED_TRANSPORT_APIS = new Set([
	"bedrock-converse-stream",
	"google-generative-ai",
	"google-vertex",
	"anthropic-messages",
	"mistral-conversations",
	"openrouter-images",
	"llama-cpp-classify",
	"typesafe-system-one",
	"cloudflare-workers-ai-system-one",
	"deferred_operation",
]);

export function printHelp() {
	console.log(`Usage: node tools/cached-compaction-report.mjs [options] <path>...

Offline read-only report for cached-compaction telemetry, transport timings, and session checkpoints.

Arguments:
  <path>...                     One or more cached-compaction JSONL files or directories.

Options:
  --transport-dir <dir>         LocalPerformanceRecorder directory or JSONL file (repeatable).
  --sessions-dir <dir>          Session JSONL directory or file for details.cachedSummary (repeatable).
  --min-percentile-samples <n>  Minimum sample count before computing p50/p90/p99 (default: ${DEFAULT_MIN_PERCENTILE_SAMPLES}).
  --json                        Emit machine-readable JSON instead of formatted text.
  -h, --help                    Show this help message and exit.

Notes:
  - Cross-jail records are deduplicated by (processRunId, bootId, recordId).
  - Cache-read ratio cacheRead / (input + cacheRead + cacheWrite) is computed over
    warm-eligible attempts only, never conflated with skips or cold starts.
  - Cost figures are diagnostic estimates only, never invoices.
  - Unsupported transports surface coverage_gap without invented timings.

Examples:
  node tools/cached-compaction-report.mjs ~/.pi/agent/work-control/default/cached-compaction
  node tools/cached-compaction-report.mjs --json --transport-dir ./perf --sessions-dir ./sessions ./telemetry
`);
}

export function parseArgs(argv) {
	const transportDirs = [];
	const sessionsDirs = [];
	const inputs = [];
	let json = false;
	let help = false;
	let minPercentileSamples = DEFAULT_MIN_PERCENTILE_SAMPLES;

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--help" || arg === "-h") {
			help = true;
		} else if (arg === "--json") {
			json = true;
		} else if (arg === "--transport-dir") {
			const val = argv[++i];
			if (!val) throw new Error("--transport-dir requires a path");
			transportDirs.push(val);
		} else if (arg.startsWith("--transport-dir=")) {
			const val = arg.slice("--transport-dir=".length);
			if (!val) throw new Error("--transport-dir requires a path");
			transportDirs.push(val);
		} else if (arg === "--sessions-dir") {
			const val = argv[++i];
			if (!val) throw new Error("--sessions-dir requires a path");
			sessionsDirs.push(val);
		} else if (arg.startsWith("--sessions-dir=")) {
			const val = arg.slice("--sessions-dir=".length);
			if (!val) throw new Error("--sessions-dir requires a path");
			sessionsDirs.push(val);
		} else if (arg === "--min-percentile-samples") {
			const val = Number(argv[++i]);
			if (!Number.isInteger(val) || val < 1) {
				throw new Error("--min-percentile-samples requires a positive integer");
			}
			minPercentileSamples = val;
		} else if (arg.startsWith("--min-percentile-samples=")) {
			const val = Number(arg.slice("--min-percentile-samples=".length));
			if (!Number.isInteger(val) || val < 1) {
				throw new Error("--min-percentile-samples requires a positive integer");
			}
			minPercentileSamples = val;
		} else if (arg.startsWith("-")) {
			throw new Error(`Unknown argument: ${arg}`);
		} else {
			inputs.push(arg);
		}
	}

	return { help, json, transportDirs, sessionsDirs, inputs, minPercentileSamples };
}

function collectJsonlFiles(paths, warnings) {
	const files = [];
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
			files.push(targetPath);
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
					files.push(full);
				}
			}
		}
	};
	for (const p of paths) visit(p);
	return files;
}

function readJsonlFile(filePath, warnings) {
	let content;
	try {
		content = readFileSync(filePath, "utf8");
	} catch (err) {
		warnings.push(`Cannot read ${filePath}: ${err.message}`);
		return { records: [], malformedLines: 0, totalLines: 0 };
	}
	const records = [];
	let malformedLines = 0;
	let totalLines = 0;
	for (const rawLine of content.split(/\r?\n/)) {
		const trimmed = rawLine.trim();
		if (!trimmed) continue;
		totalLines += 1;
		try {
			const parsed = JSON.parse(trimmed);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				records.push(parsed);
			} else {
				malformedLines += 1;
			}
		} catch {
			malformedLines += 1;
		}
	}
	return { records, malformedLines, totalLines };
}

function finiteNumber(value) {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function nonNegNumber(value) {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function computePercentile(sorted, q) {
	if (sorted.length === 0) return null;
	if (sorted.length === 1) return sorted[0];
	const idx = Math.ceil(q * sorted.length) - 1;
	const clamped = Math.max(0, Math.min(sorted.length - 1, idx));
	return sorted[clamped];
}

function summarizeLatency(values, minPercentileSamples) {
	const clean = values.filter((v) => typeof v === "number" && Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
	const count = clean.length;
	if (count === 0) {
		return {
			count: 0,
			min: null,
			max: null,
			mean: null,
			p50: null,
			p90: null,
			p99: null,
			percentilesSuppressedReason: "no_samples",
		};
	}
	const sum = clean.reduce((acc, v) => acc + v, 0);
	const mean = Math.round((sum / count) * 1000) / 1000;
	if (count < minPercentileSamples) {
		return {
			count,
			min: clean[0],
			max: clean[count - 1],
			mean,
			p50: null,
			p90: null,
			p99: null,
			percentilesSuppressedReason: `insufficient_samples (<${minPercentileSamples})`,
		};
	}
	return {
		count,
		min: clean[0],
		max: clean[count - 1],
		mean,
		p50: computePercentile(clean, 0.5),
		p90: computePercentile(clean, 0.9),
		p99: computePercentile(clean, 0.99),
		percentilesSuppressedReason: null,
	};
}

function createRouteAccumulator(routeId) {
	return {
		routeId,
		plansCount: 0,
		eligiblePlansCount: 0,
		skippedPlansCount: 0,
		skipsByReason: {},
		warmEligibleAttempts: 0,
		coldOrIneligibleAttempts: 0,
		totalAttempts: 0,
		unexpectedWarmMisses: 0,
		warmUsage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, totalTokens: 0 },
		validationFailuresTotal: 0,
		validationFailuresByResult: {},
		outcomesByType: {},
		suspended: false,
		suspensionEvents: 0,
		probes: { total: 0, byPassClass: {} },
		triggers: {},
		latencies: {
			elapsedMs: [],
			requestBuildMs: [],
			headersMs: [],
			firstContentMs: [],
			terminalMs: [],
		},
		predictedStandaloneMicroDollarsSum: 0,
		predictedStandaloneCount: 0,
		predictedCachedMicroDollarsSum: 0,
		predictedCachedCount: 0,
		observedCachedUsdSum: 0,
		observedCachedUsdCount: 0,
		fallbackObservedUsdSum: 0,
		fallbackObservedUsdCount: 0,
		fallbackTokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, totalTokens: 0 },
	};
}

function ensureTrigger(routeAcc, trigger) {
	const key = typeof trigger === "string" && trigger.length > 0 ? trigger : "unknown";
	if (!routeAcc.triggers[key]) {
		routeAcc.triggers[key] = { attempts: 0, skips: 0, outcomes: 0 };
	}
	return routeAcc.triggers[key];
}

function incrementMap(map, key, delta = 1) {
	map[key] = (map[key] ?? 0) + delta;
}

function roundUsd(value) {
	return Math.round(value * 1e9) / 1e9;
}

export function buildCachedCompactionReport(options = {}) {
	const inputs = options.inputs ?? [];
	const transportDirs = options.transportDirs ?? [];
	const sessionsDirs = options.sessionsDirs ?? [];
	const minPercentileSamples = options.minPercentileSamples ?? DEFAULT_MIN_PERCENTILE_SAMPLES;

	const warnings = [];
	const seenTelemetryKeys = new Set();
	const seenTransportAttemptKeys = new Set();

	let totalLinesRead = 0;
	let duplicatesDropped = 0;
	let malformedLines = 0;

	const telemetryRecords = [];
	const telemetryFiles = collectJsonlFiles(inputs, warnings);
	for (const file of telemetryFiles) {
		const res = readJsonlFile(file, warnings);
		totalLinesRead += res.totalLines;
		malformedLines += res.malformedLines;
		for (const rec of res.records) {
			if (
				typeof rec.processRunId === "string" &&
				rec.processRunId.length > 0 &&
				typeof rec.bootId === "string" &&
				rec.bootId.length > 0 &&
				typeof rec.recordId === "string" &&
				rec.recordId.length > 0
			) {
				const key = `${rec.processRunId}\0${rec.bootId}\0${rec.recordId}`;
				if (seenTelemetryKeys.has(key)) {
					duplicatesDropped += 1;
					continue;
				}
				seenTelemetryKeys.add(key);
			}
			telemetryRecords.push(rec);
		}
	}

	// Read LocalPerformanceRecorder transport directories
	const transportFiles = collectJsonlFiles(transportDirs, warnings);
	const transportByAttemptId = new Map();
	const transportByOperationId = new Map();
	const coverageGaps = { total: 0, byApi: {} };

	for (const file of transportFiles) {
		const res = readJsonlFile(file, warnings);
		malformedLines += res.malformedLines;
		for (const rec of res.records) {
			if (rec.recordKind === "coverage_gap") {
				coverageGaps.total += 1;
				const api = typeof rec.api === "string" && rec.api ? rec.api : "unknown";
				const reason = typeof rec.reason === "string" && rec.reason ? rec.reason : "unknown";
				if (!coverageGaps.byApi[api]) coverageGaps.byApi[api] = {};
				incrementMap(coverageGaps.byApi[api], reason);
				continue;
			}
			if (typeof rec.attemptId === "string" && rec.attemptId.length > 0) {
				const tKey = `${rec.processRunId ?? ""}\0${rec.attemptId}`;
				if (seenTransportAttemptKeys.has(tKey)) continue;
				seenTransportAttemptKeys.add(tKey);
				transportByAttemptId.set(rec.attemptId, rec);
			}
			if (typeof rec.operationId === "string" && rec.operationId.length > 0) {
				const list = transportByOperationId.get(rec.operationId) ?? [];
				list.push(rec);
				transportByOperationId.set(rec.operationId, list);
			}
		}
	}

	// Read session JSONL files (content-free details.cachedSummary only)
	const sessionFiles = collectJsonlFiles(sessionsDirs, warnings);
	const sessionsSummary = {
		filesRead: sessionFiles.length,
		checkpointsWithCachedSummary: 0,
		byOutcome: {},
		byStrategy: {},
	};
	for (const file of sessionFiles) {
		const res = readJsonlFile(file, warnings);
		malformedLines += res.malformedLines;
		for (const entry of res.records) {
			if (entry.type !== "compaction") continue;
			const cs = entry.details?.cachedSummary;
			if (!cs || typeof cs !== "object") continue;
			sessionsSummary.checkpointsWithCachedSummary += 1;
			if (typeof cs.outcome === "string" && cs.outcome) {
				incrementMap(sessionsSummary.byOutcome, cs.outcome);
			}
			if (typeof cs.strategy === "string" && cs.strategy) {
				incrementMap(sessionsSummary.byStrategy, cs.strategy);
			}
		}
	}

	// Index plans by correlationOperationId so attempts/outcomes can join plan metadata
	const plansByOperationId = new Map();
	for (const rec of telemetryRecords) {
		if (rec.recordKind === "plan" && typeof rec.correlationOperationId === "string" && rec.correlationOperationId) {
			plansByOperationId.set(rec.correlationOperationId, rec);
		}
	}

	const routeMap = new Map();
	const getRoute = (routeIdRaw) => {
		const routeId = typeof routeIdRaw === "string" && routeIdRaw.length > 0 ? routeIdRaw : "unknown";
		let acc = routeMap.get(routeId);
		if (!acc) {
			acc = createRouteAccumulator(routeId);
			routeMap.set(routeId, acc);
		}
		return acc;
	};

	const consumedTransportAttemptIds = new Set();

	const RECORD_KIND_ORDER = { plan: 0, attempt: 1, outcome: 2, probe: 3 };
	const sortedTelemetry = [...telemetryRecords].sort((a, b) => {
		const ta = Date.parse(a.timestamp ?? "") || 0;
		const tb = Date.parse(b.timestamp ?? "") || 0;
		if (ta !== tb) return ta - tb;
		return (RECORD_KIND_ORDER[a.recordKind] ?? 9) - (RECORD_KIND_ORDER[b.recordKind] ?? 9);
	});

	for (const rec of sortedTelemetry) {
		const acc = getRoute(rec.routeId);
		switch (rec.recordKind) {
			case "plan": {
				acc.plansCount += 1;
				const trig = ensureTrigger(acc, rec.trigger);
				if (rec.eligible === true) {
					acc.eligiblePlansCount += 1;
				} else {
					acc.skippedPlansCount += 1;
					trig.skips += 1;
					const reason = typeof rec.skipReason === "string" && rec.skipReason ? rec.skipReason : "unspecified";
					incrementMap(acc.skipsByReason, reason);
				}
				const predStandalone = nonNegNumber(rec.predictedStandaloneMicroDollars);
				if (predStandalone !== null) {
					acc.predictedStandaloneMicroDollarsSum += predStandalone;
					acc.predictedStandaloneCount += 1;
				}
				const predCached = nonNegNumber(rec.predictedCachedMicroDollars);
				if (predCached !== null) {
					acc.predictedCachedMicroDollarsSum += predCached;
					acc.predictedCachedCount += 1;
				}
				break;
			}
			case "attempt": {
				const linkedPlan =
					typeof rec.correlationOperationId === "string" && rec.correlationOperationId
						? plansByOperationId.get(rec.correlationOperationId)
						: undefined;
				const triggerName = rec.trigger ?? linkedPlan?.trigger;
				ensureTrigger(acc, triggerName).attempts += 1;

				let isWarmEligible;
				if (typeof rec.warmEligible === "boolean") {
					isWarmEligible = rec.warmEligible;
				} else if (linkedPlan && typeof linkedPlan.eligible === "boolean") {
					isWarmEligible = linkedPlan.eligible;
				} else {
					isWarmEligible = true;
				}

				acc.totalAttempts += 1;
				if (isWarmEligible) {
					acc.warmEligibleAttempts += 1;
				} else {
					acc.coldOrIneligibleAttempts += 1;
				}

				if (typeof rec.validationResult === "string" && rec.validationResult && rec.validationResult !== "accepted") {
					acc.validationFailuresTotal += 1;
					incrementMap(acc.validationFailuresByResult, rec.validationResult);
				}

				if (rec.usage && typeof rec.usage === "object") {
					const input = nonNegNumber(rec.usage.input) ?? 0;
					const cacheRead = nonNegNumber(rec.usage.cacheRead) ?? 0;
					const cacheWrite = nonNegNumber(rec.usage.cacheWrite) ?? 0;
					const output = nonNegNumber(rec.usage.output) ?? 0;
					const totalTokens = nonNegNumber(rec.usage.totalTokens) ?? input + cacheRead + cacheWrite + output;
					if (isWarmEligible) {
						acc.warmUsage.input += input;
						acc.warmUsage.cacheRead += cacheRead;
						acc.warmUsage.cacheWrite += cacheWrite;
						acc.warmUsage.output += output;
						acc.warmUsage.totalTokens += totalTokens;
						if (cacheRead === 0) {
							acc.unexpectedWarmMisses += 1;
						}
					}
				}

				// Join transport record if available
				let transportRec;
				if (typeof rec.attemptId === "string" && rec.attemptId) {
					transportRec = transportByAttemptId.get(rec.attemptId);
				} else if (typeof rec.correlationOperationId === "string" && rec.correlationOperationId) {
					const candidates = transportByOperationId.get(rec.correlationOperationId) ?? [];
					transportRec = candidates.find((c) => c.purpose === "compaction_cached") ?? candidates[0];
				}
				if (transportRec?.attemptId) {
					consumedTransportAttemptIds.add(transportRec.attemptId);
				}

				const isUnsupportedApi =
					typeof rec.api === "string" && UNSUPPORTED_TRANSPORT_APIS.has(rec.api);

				const elapsed =
					nonNegNumber(rec.elapsedMs) ??
					(finiteNumber(rec.endMonotonicMs) !== null && finiteNumber(rec.startMonotonicMs) !== null
						? nonNegNumber(rec.endMonotonicMs - rec.startMonotonicMs)
						: null) ??
					nonNegNumber(rec.terminalMs) ??
					(!isUnsupportedApi ? nonNegNumber(transportRec?.timing?.observationClosedOffsetMs) : null);
				if (elapsed !== null) acc.latencies.elapsedMs.push(elapsed);

				const reqBuild = nonNegNumber(rec.requestBuildMs);
				if (reqBuild !== null) acc.latencies.requestBuildMs.push(reqBuild);

				const headers =
					nonNegNumber(rec.headersMs) ??
					(!isUnsupportedApi ? nonNegNumber(transportRec?.timing?.headersOffsetMs) : null);
				if (headers !== null) acc.latencies.headersMs.push(headers);

				const firstContent =
					nonNegNumber(rec.firstContentMs) ??
					(!isUnsupportedApi ? nonNegNumber(transportRec?.timing?.firstContentOffsetMs) : null);
				if (firstContent !== null) acc.latencies.firstContentMs.push(firstContent);

				const terminal =
					nonNegNumber(rec.terminalMs) ??
					(!isUnsupportedApi ? nonNegNumber(transportRec?.timing?.providerTerminalOffsetMs) : null);
				if (terminal !== null) acc.latencies.terminalMs.push(terminal);

				const observedUsd = nonNegNumber(rec.costUsd) ?? nonNegNumber(transportRec?.cost?.usd);
				if (observedUsd !== null) {
					acc.observedCachedUsdSum += observedUsd;
					acc.observedCachedUsdCount += 1;
				}
				break;
			}
			case "outcome": {
				const linkedPlan =
					typeof rec.correlationOperationId === "string" && rec.correlationOperationId
						? plansByOperationId.get(rec.correlationOperationId)
						: undefined;
				ensureTrigger(acc, linkedPlan?.trigger).outcomes += 1;

				const outcomeName = typeof rec.outcome === "string" && rec.outcome ? rec.outcome : "unknown";
				incrementMap(acc.outcomesByType, outcomeName);

				if (
					rec.routeSuspensionChanged === true ||
					(rec.routeSuspensionChanged === undefined && rec.routeSuspended === true && !acc.suspended)
				) {
					acc.suspensionEvents += 1;
				}
				if (typeof rec.routeSuspended === "boolean") {
					acc.suspended = rec.routeSuspended;
				}

				if (
					(outcomeName === "committed_standalone" || outcomeName === "fallback_failed") &&
					rec.combinedUsage &&
					typeof rec.combinedUsage === "object"
				) {
					const att = rec.attemptUsage && typeof rec.attemptUsage === "object" ? rec.attemptUsage : null;
					const cIn = nonNegNumber(rec.combinedUsage.input) ?? 0;
					const cCr = nonNegNumber(rec.combinedUsage.cacheRead) ?? 0;
					const cCw = nonNegNumber(rec.combinedUsage.cacheWrite) ?? 0;
					const cOut = nonNegNumber(rec.combinedUsage.output) ?? 0;
					const cTot = nonNegNumber(rec.combinedUsage.totalTokens) ?? cIn + cCr + cCw + cOut;
					const aIn = att ? (nonNegNumber(att.input) ?? 0) : 0;
					const aCr = att ? (nonNegNumber(att.cacheRead) ?? 0) : 0;
					const aCw = att ? (nonNegNumber(att.cacheWrite) ?? 0) : 0;
					const aOut = att ? (nonNegNumber(att.output) ?? 0) : 0;
					const aTot = att ? (nonNegNumber(att.totalTokens) ?? aIn + aCr + aCw + aOut) : 0;

					acc.fallbackTokens.input += Math.max(0, cIn - aIn);
					acc.fallbackTokens.cacheRead += Math.max(0, cCr - aCr);
					acc.fallbackTokens.cacheWrite += Math.max(0, cCw - aCw);
					acc.fallbackTokens.output += Math.max(0, cOut - aOut);
					acc.fallbackTokens.totalTokens += Math.max(0, cTot - aTot);
				}

				// Join fallback transport records sharing correlationOperationId
				if (
					(outcomeName === "committed_standalone" || outcomeName === "fallback_failed") &&
					typeof rec.correlationOperationId === "string" &&
					rec.correlationOperationId
				) {
					const candidates = transportByOperationId.get(rec.correlationOperationId) ?? [];
					for (const t of candidates) {
						if (t.purpose === "compaction_cached") continue;
						if (t.attemptId && consumedTransportAttemptIds.has(t.attemptId)) continue;
						const usd = nonNegNumber(t.cost?.usd);
						if (usd !== null) {
							acc.fallbackObservedUsdSum += usd;
							acc.fallbackObservedUsdCount += 1;
							if (t.attemptId) consumedTransportAttemptIds.add(t.attemptId);
						}
					}
				}
				break;
			}
			case "probe": {
				acc.probes.total += 1;
				const passClass = typeof rec.passClass === "string" && rec.passClass ? rec.passClass : "unknown";
				incrementMap(acc.probes.byPassClass, passClass);
				break;
			}
		}
	}

	const routes = {};
	for (const routeId of [...routeMap.keys()].sort()) {
		const acc = routeMap.get(routeId);
		const denom = acc.warmUsage.input + acc.warmUsage.cacheRead + acc.warmUsage.cacheWrite;
		const warmCacheReadRatio = denom > 0 ? acc.warmUsage.cacheRead / denom : null;

		routes[routeId] = {
			routeId: acc.routeId,
			plansCount: acc.plansCount,
			eligiblePlansCount: acc.eligiblePlansCount,
			skippedPlansCount: acc.skippedPlansCount,
			skipsByReason: acc.skipsByReason,
			warmEligibleAttempts: acc.warmEligibleAttempts,
			coldOrIneligibleAttempts: acc.coldOrIneligibleAttempts,
			totalAttempts: acc.totalAttempts,
			unexpectedWarmMisses: acc.unexpectedWarmMisses,
			warmEligibleUsage: {
				...acc.warmUsage,
				denominator: denom,
			},
			warmCacheReadRatio,
			validationFailuresTotal: acc.validationFailuresTotal,
			validationFailuresByResult: acc.validationFailuresByResult,
			outcomesByType: acc.outcomesByType,
			suspended: acc.suspended,
			suspensionEvents: acc.suspensionEvents,
			triggers: acc.triggers,
			probes: acc.probes,
			latency: {
				elapsedMs: summarizeLatency(acc.latencies.elapsedMs, minPercentileSamples),
				requestBuildMs: summarizeLatency(acc.latencies.requestBuildMs, minPercentileSamples),
				headersMs: summarizeLatency(acc.latencies.headersMs, minPercentileSamples),
				firstContentMs: summarizeLatency(acc.latencies.firstContentMs, minPercentileSamples),
				terminalMs: summarizeLatency(acc.latencies.terminalMs, minPercentileSamples),
			},
			costs: {
				estimateDisclaimer: ESTIMATE_DISCLAIMER,
				predictedStandaloneMicroDollars:
					acc.predictedStandaloneCount > 0 ? acc.predictedStandaloneMicroDollarsSum : null,
				predictedCachedMicroDollars:
					acc.predictedCachedCount > 0 ? acc.predictedCachedMicroDollarsSum : null,
				observedCachedUsd:
					acc.observedCachedUsdCount > 0 ? roundUsd(acc.observedCachedUsdSum) : null,
				fallbackObservedUsd:
					acc.fallbackObservedUsdCount > 0 ? roundUsd(acc.fallbackObservedUsdSum) : null,
				fallbackTokens: acc.fallbackTokens,
			},
		};
	}

	return {
		schemaVersion: 1,
		generatedAtUtc: new Date().toISOString(),
		readOnly: true,
		costLabel: ESTIMATE_DISCLAIMER,
		deduplication: {
			keyFields: ["processRunId", "bootId", "recordId"],
			totalLinesRead,
			uniqueTelemetryRecords: telemetryRecords.length,
			duplicatesDropped,
			malformedLines,
		},
		routes,
		coverageGaps,
		sessions: sessionsSummary,
		warnings,
	};
}

function formatLatencyLine(label, stats) {
	if (stats.count === 0) {
		return `    ${label}: count=0 (no samples)`;
	}
	const base = `    ${label}: count=${stats.count} min=${stats.min}ms max=${stats.max}ms mean=${stats.mean}ms`;
	if (stats.p50 === null) {
		return `${base} [percentiles suppressed: ${stats.percentilesSuppressedReason}]`;
	}
	return `${base} p50=${stats.p50}ms p90=${stats.p90}ms p99=${stats.p99}ms`;
}

function formatUsdOrNull(usd) {
	return usd === null ? "n/a" : `$${usd.toFixed(6)}`;
}

function formatMicroDollarsOrNull(micro) {
	return micro === null ? "n/a" : `$${(micro / 1_000_000).toFixed(6)} (${micro} u$)`;
}

export function formatReportText(report) {
	const lines = [];
	lines.push("Cached-Compaction Telemetry & Route-Health Report");
	lines.push(`Cost notice: ${report.costLabel}`);
	lines.push(
		`Deduplication (processRunId, bootId, recordId): read=${report.deduplication.totalLinesRead} unique=${report.deduplication.uniqueTelemetryRecords} dropped=${report.deduplication.duplicatesDropped} malformed=${report.deduplication.malformedLines}`,
	);
	lines.push("");

	const routeIds = Object.keys(report.routes);
	if (routeIds.length === 0) {
		lines.push("Routes: none");
	} else {
		for (const routeId of routeIds) {
			const r = report.routes[routeId];
			const statusFlag = r.suspended ? " [SUSPENDED]" : "";
			lines.push(`Route: ${routeId}${statusFlag}`);
			const ratioStr =
				r.warmCacheReadRatio === null ? "n/a" : `${(r.warmCacheReadRatio * 100).toFixed(2)}% (${r.warmCacheReadRatio.toFixed(4)})`;
			lines.push(
				`  Attempts: warmEligible=${r.warmEligibleAttempts}, coldOrIneligible=${r.coldOrIneligibleAttempts}, total=${r.totalAttempts}, unexpectedWarmMisses=${r.unexpectedWarmMisses}`,
			);
			lines.push(`  Warm-eligible cacheRead ratio: ${ratioStr}`);
			lines.push(
				`  Plans: total=${r.plansCount}, eligible=${r.eligiblePlansCount}, skipped=${r.skippedPlansCount}, skipsByReason=${JSON.stringify(r.skipsByReason)}`,
			);
			lines.push(
				`  Validation failures: total=${r.validationFailuresTotal}, byResult=${JSON.stringify(r.validationFailuresByResult)}`,
			);
			lines.push(`  Outcomes: ${JSON.stringify(r.outcomesByType)}, suspensionEvents=${r.suspensionEvents}`);
			lines.push("  Latency (counts before percentiles):");
			lines.push(formatLatencyLine("elapsedMs", r.latency.elapsedMs));
			lines.push(formatLatencyLine("requestBuildMs", r.latency.requestBuildMs));
			lines.push(formatLatencyLine("headersMs", r.latency.headersMs));
			lines.push(formatLatencyLine("firstContentMs", r.latency.firstContentMs));
			lines.push(formatLatencyLine("terminalMs", r.latency.terminalMs));
			lines.push(`  Cost Estimates (not invoices):`);
			lines.push(`    predicted standalone estimate: ${formatMicroDollarsOrNull(r.costs.predictedStandaloneMicroDollars)}`);
			lines.push(`    predicted cached estimate:     ${formatMicroDollarsOrNull(r.costs.predictedCachedMicroDollars)}`);
			lines.push(`    observed cached estimate:      ${formatUsdOrNull(r.costs.observedCachedUsd)}`);
			lines.push(
				`    fallback estimate:             ${formatUsdOrNull(r.costs.fallbackObservedUsd)} (tokens: input=${r.costs.fallbackTokens.input}, output=${r.costs.fallbackTokens.output})`,
			);
			lines.push("");
		}
	}

	lines.push(`Transport coverage_gap records: total=${report.coverageGaps.total}`);
	for (const [api, reasons] of Object.entries(report.coverageGaps.byApi)) {
		lines.push(`  ${api}: ${JSON.stringify(reasons)}`);
	}

	if (report.sessions.filesRead > 0 || report.sessions.checkpointsWithCachedSummary > 0) {
		lines.push("");
		lines.push(
			`Sessions: files=${report.sessions.filesRead}, cachedSummaryCheckpoints=${report.sessions.checkpointsWithCachedSummary}, byOutcome=${JSON.stringify(report.sessions.byOutcome)}`,
		);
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
		if (args.inputs.length === 0 && args.transportDirs.length === 0 && args.sessionsDirs.length === 0) {
			console.error("Error: at least one telemetry path, --transport-dir, or --sessions-dir is required.\n");
			printHelp();
			process.exit(1);
		}
		const report = buildCachedCompactionReport(args);
		if (args.json) {
			console.log(JSON.stringify(report, null, 2));
		} else {
			console.log(formatReportText(report));
		}
	} catch (err) {
		console.error(`Error: ${err.message}`);
		process.exit(1);
	}
}
