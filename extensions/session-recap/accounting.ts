import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, type Stats, writeFileSync } from "node:fs";
import { type Api, type AssistantMessage, calculateCost, type Model, type Usage } from "@earendil-works/pi-ai";

export const MAX_RECEIPT_BYTES = 8 * 1024 * 1024;
const pricedKeys = ["input", "output", "cacheRead", "cacheWrite"] as const;
const countKeys = [...pricedKeys, "totalTokens", "reasoning", "cacheWrite1h"] as const;
type PricedKey = (typeof pricedKeys)[number];
const providerCounterNames = new Set([
	...countKeys,
	"cachedTokens",
	"cacheWriteTokens",
	"inputTokens",
	"outputTokens",
	"cacheReadInputTokens",
	"cacheWriteInputTokens",
	"input_tokens",
	"output_tokens",
	"prompt_tokens",
	"completion_tokens",
	"total_tokens",
	"cached_tokens",
	"reasoning_tokens",
	"cache_read_input_tokens",
	"cache_creation_input_tokens",
	"ephemeral_5m_input_tokens",
	"ephemeral_1h_input_tokens",
	"prompt_tokens_details",
	"completion_tokens_details",
	"input_tokens_details",
	"output_tokens_details",
	"cache_creation",
	"usage",
]);
const numeric = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
// Only bounded allowlisted numeric usage data, never response bodies/errors/credentials.
function counters(raw: unknown, depth = 0): Record<string, unknown> | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw) || depth > 3) return undefined;
	const result: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(raw).slice(0, 64)) {
		if (!providerCounterNames.has(key)) continue;
		if (numeric(value)) result[key] = value;
		else {
			const child = counters(value, depth + 1);
			if (child && Object.keys(child).length) result[key] = child;
		}
	}
	return result;
}
// A zero is proven only by an explicit provider-owned counter, not an adapter's
// normalized default. Do not infer cache absence from total/prompt/output usage.
function reportedZero(
	key: PricedKey,
	provider: Record<string, unknown> | undefined,
	raw: Record<string, unknown> | undefined,
): boolean {
	const aliases: Record<PricedKey, string[]> = {
		input: ["inputTokens", "input_tokens", "prompt_tokens"],
		output: ["outputTokens", "output_tokens", "completion_tokens"],
		cacheRead: ["cacheReadInputTokens", "cache_read_input_tokens", "cached_tokens"],
		cacheWrite: ["cacheWriteInputTokens", "cache_creation_input_tokens"],
	};
	if (key === "cacheRead" && provider?.cachedTokens === 0) return true;
	if (key === "cacheWrite" && provider?.cacheWriteTokens === 0) return true;
	if (aliases[key].some((alias) => raw?.[alias] === 0 || provider?.[alias] === 0)) return true;
	if (key === "cacheRead") {
		for (const name of ["prompt_tokens_details", "input_tokens_details"]) {
			const details = raw?.[name];
			if (details && typeof details === "object" && "cached_tokens" in details && details.cached_tokens === 0)
				return true;
		}
	}
	return false;
}
export function usageRecord({
	attemptId,
	sessionId,
	model,
	outcome,
	response,
}: {
	attemptId: string;
	sessionId: string;
	model: Model<Api>;
	outcome: string;
	response?: AssistantMessage;
}) {
	const source = response?.usage;
	const usage: Record<string, unknown> = {};
	const provider = counters(source?.provider),
		raw = counters(source?.provider?.raw);
	const mirrored = source?.provider && "source" in source.provider && source.provider.source === "mirror";
	const providerEvidence = mirrored ? undefined : provider;
	const rawEvidence = mirrored ? undefined : raw;
	if (source) for (const key of countKeys) if (numeric(source[key])) usage[key] = source[key];
	if (provider && Object.keys(provider).length) usage.provider = provider;
	if (raw && Object.keys(raw).length) usage.providerRaw = raw;
	const counterCoverage = Object.fromEntries(
		pricedKeys.map((key) => [
			key,
			numeric(source?.[key]) && source[key] > 0
				? "normalized-positive"
				: source?.[key] === 0 && reportedZero(key, providerEvidence, rawEvidence)
					? "provider-proven-zero"
					: "unknown",
		]),
	);
	const unknownCounters = pricedKeys.filter((key) => counterCoverage[key] === "unknown");
	const availableUsage =
		countKeys.some((key) => numeric(source?.[key]) && (source?.[key] ?? 0) > 0) ||
		!!(provider && Object.keys(provider).length) ||
		!!(raw && Object.keys(raw).length);
	const coverage =
		unknownCounters.length === 0
			? "complete"
			: unknownCounters.length === pricedKeys.length
				? "unknown"
				: "partial";
	const rates = model.cost ? structuredClone(model.cost) : null;
	const ratesValid =
		rates &&
		[rates, ...(rates.tiers ?? [])].every((rate) => pricedKeys.every((key) => numeric(rate[key]))) &&
		(rates.tiers ?? []).every((tier) => numeric(tier.inputTokensAbove));
	const sameModel = !response || (response.provider === model.provider && response.model === model.id);
	const cacheWrite1h = source?.cacheWrite1h ?? 0;
	const longWriteValid =
		numeric(cacheWrite1h) &&
		(cacheWrite1h === 0 || (numeric(source?.cacheWrite) && cacheWrite1h <= source.cacheWrite));
	let calculated: number | null = null;
	if (coverage !== "unknown" && ratesValid && sameModel && longWriteValid) {
		const copy: Usage = {
			input: numeric(source?.input) ? source.input : 0,
			output: numeric(source?.output) ? source.output : 0,
			cacheRead: numeric(source?.cacheRead) ? source.cacheRead : 0,
			cacheWrite: numeric(source?.cacheWrite) ? source.cacheWrite : 0,
			cacheWrite1h,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		// SDK selects request-wide tiers (strict > threshold) and prices the 1h-write
		// subset at 2x selected input rate. Copy prevents mutation/double reasoning.
		calculated = calculateCost({ ...model, cost: rates }, copy).total;
	}
	const repricedUsd = coverage === "complete" ? calculated : null;
	const adapterEstimate =
		numeric(source?.cost?.total) &&
		(source.cost.total > 0 ||
			(coverage === "complete" &&
				(pricedKeys.every((key) => source[key] === 0) ||
					(ratesValid && pricedKeys.every((key) => rates[key] === 0)))))
			? source.cost.total
			: null;
	const estimatedUsd = coverage === "complete" ? adapterEstimate : null;
	return {
		version: 2,
		kind: "recap_auxiliary",
		attemptId,
		sessionId,
		timestamp: new Date().toISOString(),
		phase: "settled",
		outcome,
		provider: response?.provider ?? model.provider,
		model: response?.model ?? model.id,
		api: response?.api ?? model.api,
		coverage,
		counterCoverage,
		unknownCounters,
		usage: availableUsage ? usage : null,
		estimatedUsd,
		repricedUsd,
		partialEstimatedUsd: coverage === "partial" ? adapterEstimate : null,
		knownContributionUsd: coverage === "partial" ? calculated : null,
		pricingCoverage:
			coverage === "complete" && numeric(repricedUsd)
				? "complete"
				: coverage === "partial" && numeric(calculated)
					? "partial"
					: "unknown",
		pricingMethod: "pi-ai.calculateCost/copied-usage",
		contributionScope:
			"partial estimate of available counters; observed-token tier only, not full price or guaranteed invoice lower bound",
		rates,
		rateProvenance: "active-model-catalog-snapshot",
		rateUnits: "USD per million tokens",
		costUnits: "USD estimate, not invoice",
	};
}

type FileIdentity = { dev: number; ino: number };
function validateReceipt(stat: Stats, additionalBytes = 0): void {
	if (
		!stat.isFile() ||
		stat.nlink !== 1 ||
		(stat.mode & 0o777) !== 0o600 ||
		(process.getuid && stat.uid !== process.getuid())
	)
		throw new Error("Unsafe recap receipt file");
	if (stat.size < 0 || stat.size + additionalBytes > MAX_RECEIPT_BYTES)
		throw new Error("Recap receipt size limit exceeded");
}
function appendReceipt(path: string, line: string, expected?: FileIdentity): FileIdentity {
	// NONBLOCK prevents an unsafe FIFO open from hanging before descriptor checks.
	const fd = openSync(
		path,
		constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		0o600,
	);
	try {
		const stat = fstatSync(fd);
		validateReceipt(stat, Buffer.byteLength(line));
		if (expected && (stat.dev !== expected.dev || stat.ino !== expected.ino))
			throw new Error("Replaced recap receipt file");
		writeFileSync(fd, line);
		return { dev: stat.dev, ino: stat.ino };
	} finally {
		closeSync(fd);
	}
}
export type RecapUsageRecord = ReturnType<typeof usageRecord>;
export function beginUsage(file: string | undefined, sessionId: string, model: Model<Api>, transcriptHash: string) {
	if (!file) throw new Error("Recap accounting requires a persistent session file");
	readUsage(file); // Same safe reader for restoration, inspection and pre-append validation.
	const path = `${file}.recap-usage.jsonl`,
		attemptId = randomUUID();
	const identity = appendReceipt(
		path,
		`${JSON.stringify({ version: 2, kind: "recap_auxiliary", phase: "started", attemptId, sessionId, transcriptHash, timestamp: new Date().toISOString(), provider: model.provider, model: model.id, coverage: "unknown", estimatedUsd: null, repricedUsd: null })}\n`,
	);
	return {
		attemptId,
		path,
		settle(record: RecapUsageRecord) {
			appendReceipt(path, `${JSON.stringify({ ...record, transcriptHash })}\n`, identity);
		},
	};
}
interface UsageRow {
	kind?: unknown;
	attemptId?: unknown;
	phase?: unknown;
	coverage?: unknown;
	estimatedUsd?: unknown;
	repricedUsd?: unknown;
	transcriptHash?: unknown;
	knownContributionUsd?: unknown;
	partialEstimatedUsd?: unknown;
}
export function summarizeUsage(rows: UsageRow[]) {
	const attempts = new Map<string, UsageRow>();
	for (const row of rows)
		if (row.kind === "recap_auxiliary" && typeof row.attemptId === "string") attempts.set(row.attemptId, row);
	let estimatedUsd = 0,
		repricedUsd = 0,
		knownContributionUsd = 0,
		partialEstimatedUsd = 0,
		unknown = 0,
		partial = 0,
		unknownPricing = 0;
	for (const row of attempts.values()) {
		const complete = row.phase === "settled" && row.coverage === "complete";
		if (complete && numeric(row.estimatedUsd)) estimatedUsd += row.estimatedUsd;
		if (complete && numeric(row.repricedUsd)) repricedUsd += row.repricedUsd;
		if (!complete) unknown++;
		if (row.phase === "settled" && row.coverage === "partial") {
			partial++;
			if (numeric(row.knownContributionUsd)) knownContributionUsd += row.knownContributionUsd;
			if (numeric(row.partialEstimatedUsd)) partialEstimatedUsd += row.partialEstimatedUsd;
		}
		if (!complete || !numeric(row.estimatedUsd) || !numeric(row.repricedUsd)) unknownPricing++;
	}
	return {
		attempts: attempts.size,
		unknown,
		partial,
		unknownPricing,
		estimatedUsd,
		repricedUsd,
		knownContributionUsd,
		partialEstimatedUsd,
	};
}
export function readUsage(file: string | undefined): UsageRow[] {
	if (!file) return [];
	let fd: number;
	try {
		fd = openSync(`${file}.recap-usage.jsonl`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	} catch (error) {
		if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return [];
		throw error;
	}
	try {
		validateReceipt(fstatSync(fd)); // Before reading even one byte, including special files.
		const chunks: Buffer[] = [];
		let bytes = 0;
		for (;;) {
			const chunk = Buffer.alloc(Math.min(65536, MAX_RECEIPT_BYTES + 1 - bytes));
			const count = readSync(fd, chunk, 0, chunk.length, null);
			if (count === 0) break;
			bytes += count;
			if (bytes > MAX_RECEIPT_BYTES) throw new Error("Recap receipt grew beyond size limit");
			chunks.push(chunk.subarray(0, count));
		}
		const text = Buffer.concat(chunks, bytes).toString("utf8");
		if (text && !text.endsWith("\n")) throw new Error("Incomplete recap receipt tail");
		return text
			.split("\n")
			.filter(Boolean)
			.map((line) => {
				const row = JSON.parse(line);
				if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error("Invalid recap receipt");
				return row as UsageRow;
			});
	} finally {
		closeSync(fd);
	}
}
