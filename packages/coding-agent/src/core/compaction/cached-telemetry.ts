// Architecture and invariants: docs/reference/cached-compaction.md
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { lstat, mkdir, open, readdir, unlink } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { performance } from "node:perf_hooks";
import { getAgentDir } from "../../config.ts";
import { runtimeBuildIdentity } from "../runtime-build.ts";
import {
	CACHED_COMPACTION_SERIALIZER_VERSION,
	CACHED_COMPACTION_STRATEGY_VERSION,
} from "./cached-planner.ts";

/** A workspace slug that could escape the work-control family falls back to "default". */
export function sanitizeWorkspaceSlug(value: unknown): string | null {
	return typeof value === "string" &&
		value.length > 0 &&
		value.length <= 64 &&
		/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(value)
		? value
		: null;
}

export const CACHED_TELEMETRY_SCHEMA_VERSION = 1 as const;

const DEFAULT_MAX_QUEUED = 128;
const DEFAULT_MAX_FILE_BYTES = 8 * 1024 * 1024;
const DEFAULT_RETAINED_FILES = 4;
const DEFAULT_EXIT_BUDGET_MS = 250;
const DEFAULT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_LINE_BYTES = 256 * 1024;

export type CachedTelemetryRecordKind = "plan" | "attempt" | "outcome" | "probe";

export interface CachedTelemetryUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	reasoning?: number;
}

export interface CachedSummaryCheckpointDetails {
	strategy: "cached" | "standalone";
	routeId?: string;
	approvalId?: string;
	approvalVersion?: number;
	outcome: "committed_cached" | "committed_standalone" | "fallback_failed" | "skipped" | "aborted";
	fallbackReason?: string;
	correlationOperationId?: string;
	usage?: CachedTelemetryUsage;
}

export interface CachedTelemetryEnvelope {
	schemaVersion: typeof CACHED_TELEMETRY_SCHEMA_VERSION;
	recordKind: CachedTelemetryRecordKind;
	recordId: string;
	processRunId: string;
	bootId: string;
	observedAtUtc: string;
	monotonicMs: number;
	strategyVersion: number;
	serializerVersion: number;
	buildIdentity: typeof runtimeBuildIdentity;
	correlationOperationId: string | null;
}

export interface CachedCompactionPlanTelemetryInput {
	correlationOperationId?: string;
	sessionId?: string;
	routeId?: string;
	trigger?: string;
	approvalId?: string;
	approvalVersion?: number;
	eligible: boolean;
	skipReason?: string;
	prefixTokensEstimate?: number;
	trailingTokensEstimate?: number;
	retainedTailTokensEstimate?: number;
	priorResponseTokens?: number;
	priorResponseCacheReadTokens?: number;
	priorResponseAgeMs?: number;
	ttlMs?: number;
	ttlSource?: string;
	warmRefreshAgeMs?: number;
	pricesSnapshotId?: string;
	predictedCachedTokens?: number;
	predictedStandaloneTokens?: number;
	predictedCachedMicroDollars?: number;
	predictedStandaloneMicroDollars?: number;
	boundaryAnchorPresent?: boolean;
	roomCheckPassed?: boolean;
	prefixCheckResult?: string;
	prefixMismatchCategory?: string;
}

export interface CachedCompactionAttemptInput {
	correlationOperationId?: string;
	attemptId?: string;
	logicalRequestId?: string;
	sdkInvocationId?: string;
	routeId?: string;
	shapeId?: string;
	startedAtUtc?: string;
	endedAtUtc?: string;
	startMonotonicMs?: number;
	endMonotonicMs?: number;
	requestBuildMs?: number;
	headersMs?: number;
	firstContentMs?: number;
	terminalMs?: number;
	transportAttemptCount?: number;
	transportProtocol?: string;
	provider?: string;
	api?: string;
	model?: string;
	stopReason?: string;
	toolCallAttempted?: boolean;
	validationResult?: string;
	summaryChars?: number;
	summaryTokensEstimate?: number;
	usage?: CachedTelemetryUsage;
	cacheReadRatio?: number;
	cacheReadDenominator?: number;
	costSource?: string;
	errorCategory?: string;
}

export interface CachedCompactionOutcomeInput {
	correlationOperationId?: string;
	sessionId?: string;
	routeId?: string;
	outcome: "committed_cached" | "committed_standalone" | "fallback_failed" | "skipped" | "aborted";
	reason?: string;
	checkpointId?: string;
	tokensBefore?: number;
	tokensAfterEstimate?: number;
	attemptUsage?: CachedTelemetryUsage;
	combinedUsage?: CachedTelemetryUsage;
	committedSummaryChars?: number;
	routeSuspensionChanged?: boolean;
	routeSuspended?: boolean;
}

export interface CachedCompactionProbeInput {
	correlationOperationId?: string;
	probeId?: string;
	routeId?: string;
	routeFingerprint?: string;
	shapeVariant?: string;
	controlKind?: string;
	priorPromptTokens?: number;
	cacheReadTokens?: number;
	cacheReadRatio?: number;
	requestBuildMs?: number;
	headersMs?: number;
	firstContentMs?: number;
	terminalMs?: number;
	totalMs?: number;
	stopReason?: string;
	toolCallAttempted?: boolean;
	emptyOutput?: boolean;
	passClass?: string;
	failReason?: string;
}

export interface CachedCompactionPlanRecord extends CachedTelemetryEnvelope {
	recordKind: "plan";
	sessionId: string | null;
	routeId: string | null;
	trigger: string | null;
	approvalId: string | null;
	approvalVersion: number | null;
	eligible: boolean;
	skipReason: string | null;
	prefixTokensEstimate: number | null;
	trailingTokensEstimate: number | null;
	retainedTailTokensEstimate: number | null;
	priorResponseTokens: number | null;
	priorResponseCacheReadTokens: number | null;
	priorResponseAgeMs: number | null;
	ttlMs: number | null;
	ttlSource: string | null;
	warmRefreshAgeMs: number | null;
	pricesSnapshotId: string | null;
	predictedCachedTokens: number | null;
	predictedStandaloneTokens: number | null;
	predictedCachedMicroDollars: number | null;
	predictedStandaloneMicroDollars: number | null;
	boundaryAnchorPresent: boolean | null;
	roomCheckPassed: boolean | null;
	prefixCheckResult: string | null;
	prefixMismatchCategory: string | null;
}

export interface CachedCompactionAttemptRecord extends CachedTelemetryEnvelope {
	recordKind: "attempt";
	attemptId: string | null;
	logicalRequestId: string | null;
	sdkInvocationId: string | null;
	routeId: string | null;
	shapeId: string | null;
	startedAtUtc: string | null;
	endedAtUtc: string | null;
	startMonotonicMs: number | null;
	endMonotonicMs: number | null;
	requestBuildMs: number | null;
	headersMs: number | null;
	firstContentMs: number | null;
	terminalMs: number | null;
	transportAttemptCount: number | null;
	transportProtocol: string | null;
	provider: string | null;
	api: string | null;
	model: string | null;
	stopReason: string | null;
	toolCallAttempted: boolean | null;
	validationResult: string | null;
	summaryChars: number | null;
	summaryTokensEstimate: number | null;
	usage: CachedTelemetryUsage | null;
	cacheReadRatio: number | null;
	cacheReadDenominator: number | null;
	costSource: string | null;
	errorCategory: string | null;
}

export interface CachedCompactionOutcomeRecord extends CachedTelemetryEnvelope {
	recordKind: "outcome";
	sessionId: string | null;
	routeId: string | null;
	outcome: string | null;
	reason: string | null;
	checkpointId: string | null;
	tokensBefore: number | null;
	tokensAfterEstimate: number | null;
	attemptUsage: CachedTelemetryUsage | null;
	combinedUsage: CachedTelemetryUsage | null;
	committedSummaryChars: number | null;
	routeSuspensionChanged: boolean | null;
	routeSuspended: boolean | null;
}

export interface CachedCompactionProbeRecord extends CachedTelemetryEnvelope {
	recordKind: "probe";
	probeId: string | null;
	routeId: string | null;
	routeFingerprint: string | null;
	shapeVariant: string | null;
	controlKind: string | null;
	priorPromptTokens: number | null;
	cacheReadTokens: number | null;
	cacheReadRatio: number | null;
	requestBuildMs: number | null;
	headersMs: number | null;
	firstContentMs: number | null;
	terminalMs: number | null;
	totalMs: number | null;
	stopReason: string | null;
	toolCallAttempted: boolean | null;
	emptyOutput: boolean | null;
	passClass: string | null;
	failReason: string | null;
}

export type CachedTelemetryRecord =
	| CachedCompactionPlanRecord
	| CachedCompactionAttemptRecord
	| CachedCompactionOutcomeRecord
	| CachedCompactionProbeRecord;

export interface CachedTelemetryHealth {
	written: number;
	dropped: number;
	writeFailures: number;
	queued: number;
}

const PROCESS_RUN_ID = globalThis.crypto.randomUUID();
const BOOT_ID = resolveBootId();

function resolveBootId(): string {
	try {
		const raw = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
		if (raw && raw.length <= 64 && /^[a-zA-Z0-9-]+$/.test(raw)) return raw;
	} catch {
		/* Non-Linux or restricted procfs: fall back to process-scoped ID. */
	}
	return PROCESS_RUN_ID;
}

function safeId(value: unknown): string | null {
	return typeof value === "string" &&
		value.length > 0 &&
		value.length <= 256 &&
		/^[a-zA-Z0-9_.:@-][a-zA-Z0-9_./:@-]*$/.test(value)
		? value
		: null;
}

function safeToken(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 && value.length <= 64 && /^[a-zA-Z0-9_-]+$/.test(value)
		? value
		: null;
}

function safeIsoTimestamp(value: unknown): string | null {
	return typeof value === "string" &&
		value.length >= 20 &&
		value.length <= 32 &&
		/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(value)
		? value
		: null;
}

function safeNumber(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function safeBoolean(value: unknown): boolean | null {
	return typeof value === "boolean" ? value : null;
}

function sanitizeUsage(value: unknown): CachedTelemetryUsage | null {
	if (!value || typeof value !== "object") return null;
	const raw = value as Record<string, unknown>;
	const input = safeNumber(raw.input);
	const output = safeNumber(raw.output);
	const cacheRead = safeNumber(raw.cacheRead);
	const cacheWrite = safeNumber(raw.cacheWrite);
	const totalTokens = safeNumber(raw.totalTokens);
	if (input === null || output === null || cacheRead === null || cacheWrite === null || totalTokens === null) {
		return null;
	}
	const reasoning = safeNumber(raw.reasoning);
	return reasoning !== null
		? { input, output, cacheRead, cacheWrite, totalTokens, reasoning }
		: { input, output, cacheRead, cacheWrite, totalTokens };
}

/**
 * Project only strictly allowlisted content-free fields for the given record family.
 * Never preserves prompts, message content, summary text, paths, headers, or raw errors.
 */
export function sanitizeTelemetryRecord(
	recordKind: "plan",
	input: CachedCompactionPlanTelemetryInput,
	processRunId?: string,
): CachedCompactionPlanRecord;
export function sanitizeTelemetryRecord(
	recordKind: "attempt",
	input: CachedCompactionAttemptInput,
	processRunId?: string,
): CachedCompactionAttemptRecord;
export function sanitizeTelemetryRecord(
	recordKind: "outcome",
	input: CachedCompactionOutcomeInput,
	processRunId?: string,
): CachedCompactionOutcomeRecord;
export function sanitizeTelemetryRecord(
	recordKind: "probe",
	input: CachedCompactionProbeInput,
	processRunId?: string,
): CachedCompactionProbeRecord;
export function sanitizeTelemetryRecord(
	recordKind: CachedTelemetryRecordKind,
	input:
		| CachedCompactionPlanTelemetryInput
		| CachedCompactionAttemptInput
		| CachedCompactionOutcomeInput
		| CachedCompactionProbeInput,
	processRunId: string = PROCESS_RUN_ID,
): CachedTelemetryRecord {
	const raw = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
	const envelope: CachedTelemetryEnvelope = {
		schemaVersion: CACHED_TELEMETRY_SCHEMA_VERSION,
		recordKind,
		recordId: globalThis.crypto.randomUUID(),
		processRunId,
		bootId: BOOT_ID,
		observedAtUtc: new Date().toISOString(),
		monotonicMs: Math.round(performance.now() * 1000) / 1000,
		strategyVersion: CACHED_COMPACTION_STRATEGY_VERSION,
		serializerVersion: CACHED_COMPACTION_SERIALIZER_VERSION,
		buildIdentity: runtimeBuildIdentity,
		correlationOperationId: safeId(raw.correlationOperationId),
	};

	switch (recordKind) {
		case "plan":
			return {
				...envelope,
				recordKind: "plan",
				sessionId: safeId(raw.sessionId),
				routeId: safeId(raw.routeId),
				trigger: safeToken(raw.trigger),
				approvalId: safeId(raw.approvalId),
				approvalVersion: safeNumber(raw.approvalVersion),
				eligible: Boolean(raw.eligible),
				skipReason: safeToken(raw.skipReason),
				prefixTokensEstimate: safeNumber(raw.prefixTokensEstimate),
				trailingTokensEstimate: safeNumber(raw.trailingTokensEstimate),
				retainedTailTokensEstimate: safeNumber(raw.retainedTailTokensEstimate),
				priorResponseTokens: safeNumber(raw.priorResponseTokens),
				priorResponseCacheReadTokens: safeNumber(raw.priorResponseCacheReadTokens),
				priorResponseAgeMs: safeNumber(raw.priorResponseAgeMs),
				ttlMs: safeNumber(raw.ttlMs),
				ttlSource: safeToken(raw.ttlSource),
				warmRefreshAgeMs: safeNumber(raw.warmRefreshAgeMs),
				pricesSnapshotId: safeId(raw.pricesSnapshotId),
				predictedCachedTokens: safeNumber(raw.predictedCachedTokens),
				predictedStandaloneTokens: safeNumber(raw.predictedStandaloneTokens),
				predictedCachedMicroDollars: safeNumber(raw.predictedCachedMicroDollars),
				predictedStandaloneMicroDollars: safeNumber(raw.predictedStandaloneMicroDollars),
				boundaryAnchorPresent: safeBoolean(raw.boundaryAnchorPresent),
				roomCheckPassed: safeBoolean(raw.roomCheckPassed),
				prefixCheckResult: safeToken(raw.prefixCheckResult),
				prefixMismatchCategory: safeToken(raw.prefixMismatchCategory),
			};
		case "attempt":
			return {
				...envelope,
				recordKind: "attempt",
				attemptId: safeId(raw.attemptId),
				logicalRequestId: safeId(raw.logicalRequestId),
				sdkInvocationId: safeId(raw.sdkInvocationId),
				routeId: safeId(raw.routeId),
				shapeId: safeToken(raw.shapeId),
				startedAtUtc: safeIsoTimestamp(raw.startedAtUtc),
				endedAtUtc: safeIsoTimestamp(raw.endedAtUtc),
				startMonotonicMs: safeNumber(raw.startMonotonicMs),
				endMonotonicMs: safeNumber(raw.endMonotonicMs),
				requestBuildMs: safeNumber(raw.requestBuildMs),
				headersMs: safeNumber(raw.headersMs),
				firstContentMs: safeNumber(raw.firstContentMs),
				terminalMs: safeNumber(raw.terminalMs),
				transportAttemptCount: safeNumber(raw.transportAttemptCount),
				transportProtocol: safeToken(raw.transportProtocol),
				provider: safeId(raw.provider),
				api: safeToken(raw.api),
				model: safeId(raw.model),
				stopReason: safeToken(raw.stopReason),
				toolCallAttempted: safeBoolean(raw.toolCallAttempted),
				validationResult: safeToken(raw.validationResult),
				summaryChars: safeNumber(raw.summaryChars),
				summaryTokensEstimate: safeNumber(raw.summaryTokensEstimate),
				usage: sanitizeUsage(raw.usage),
				cacheReadRatio: safeNumber(raw.cacheReadRatio),
				cacheReadDenominator: safeNumber(raw.cacheReadDenominator),
				costSource: safeToken(raw.costSource),
				errorCategory: safeToken(raw.errorCategory),
			};
		case "outcome":
			return {
				...envelope,
				recordKind: "outcome",
				sessionId: safeId(raw.sessionId),
				routeId: safeId(raw.routeId),
				outcome: safeToken(raw.outcome),
				reason: safeToken(raw.reason),
				checkpointId: safeId(raw.checkpointId),
				tokensBefore: safeNumber(raw.tokensBefore),
				tokensAfterEstimate: safeNumber(raw.tokensAfterEstimate),
				attemptUsage: sanitizeUsage(raw.attemptUsage),
				combinedUsage: sanitizeUsage(raw.combinedUsage),
				committedSummaryChars: safeNumber(raw.committedSummaryChars),
				routeSuspensionChanged: safeBoolean(raw.routeSuspensionChanged),
				routeSuspended: safeBoolean(raw.routeSuspended),
			};
		case "probe":
			return {
				...envelope,
				recordKind: "probe",
				probeId: safeId(raw.probeId),
				routeId: safeId(raw.routeId),
				routeFingerprint: safeId(raw.routeFingerprint),
				shapeVariant: safeToken(raw.shapeVariant),
				controlKind: safeToken(raw.controlKind),
				priorPromptTokens: safeNumber(raw.priorPromptTokens),
				cacheReadTokens: safeNumber(raw.cacheReadTokens),
				cacheReadRatio: safeNumber(raw.cacheReadRatio),
				requestBuildMs: safeNumber(raw.requestBuildMs),
				headersMs: safeNumber(raw.headersMs),
				firstContentMs: safeNumber(raw.firstContentMs),
				terminalMs: safeNumber(raw.terminalMs),
				totalMs: safeNumber(raw.totalMs),
				stopReason: safeToken(raw.stopReason),
				toolCallAttempted: safeBoolean(raw.toolCallAttempted),
				emptyOutput: safeBoolean(raw.emptyOutput),
				passClass: safeToken(raw.passClass),
				failReason: safeToken(raw.failReason),
			};
	}
}

export function resolveCachedCompactionTelemetryDirectory(
	directory: string | null | undefined,
	env: Readonly<Record<string, string | undefined>> = process.env,
	options: { agentDir?: string; workspaceSlug?: string } = {},
): string | undefined {
	if (directory === null || env.PI_CACHED_COMPACTION_TELEMETRY === "0") return undefined;
	if (env.PI_CACHED_COMPACTION_TELEMETRY_DIR !== undefined) {
		return env.PI_CACHED_COMPACTION_TELEMETRY_DIR && isAbsolute(env.PI_CACHED_COMPACTION_TELEMETRY_DIR)
			? env.PI_CACHED_COMPACTION_TELEMETRY_DIR
			: undefined;
	}
	if (directory !== undefined) return directory && isAbsolute(directory) ? directory : undefined;
	const agentDir = options.agentDir && isAbsolute(options.agentDir) ? options.agentDir : getAgentDir();
	const slug = sanitizeWorkspaceSlug(options.workspaceSlug) ?? "default";
	return join(agentDir, "work-control", slug, "cached-compaction");
}

const recorders = new Set<WeakRef<CachedCompactionTelemetryRecorder>>();
process.once("exit", () => {
	const deadline = performance.now() + DEFAULT_EXIT_BUDGET_MS;
	for (const reference of recorders) reference.deref()?.close(deadline);
});

const FILE_NAME_PATTERN = /^cached-compaction-(\d+)-([a-f0-9-]{36})-\d{6}\.jsonl$/;

/**
 * Append-only, fail-open JSONL writer for content-free cached-compaction telemetry.
 * Bounded async queue with byte-capped rotation, 7-day age pruning, and sync exit drain.
 */
export class CachedCompactionTelemetryRecorder {
	private readonly directory: string;
	private readonly runId = globalThis.crypto.randomUUID();
	private readonly maxQueued: number;
	private readonly maxFileBytes: number;
	private readonly retainedFiles: number;
	private readonly exitBudgetMs: number;
	private readonly maxAgeMs: number;
	private sequence = 0;
	private lastCleanupSequence = -1;
	private bytes = 0;
	private queue: string[] = [];
	private scheduled: Promise<void> | undefined;
	private closed = false;
	private warnedFailure = false;
	private readonly reference = new WeakRef(this);
	private readonly state: CachedTelemetryHealth = {
		written: 0,
		dropped: 0,
		writeFailures: 0,
		queued: 0,
	};

	constructor(
		directory: string,
		limits: {
			maxQueued?: number;
			maxFileBytes?: number;
			retainedFiles?: number;
			exitBudgetMs?: number;
			maxAgeMs?: number;
		} = {},
	) {
		this.directory = directory;
		this.maxQueued = Math.max(1, limits.maxQueued ?? DEFAULT_MAX_QUEUED);
		this.maxFileBytes = Math.max(1, limits.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES);
		this.retainedFiles = Math.max(1, limits.retainedFiles ?? DEFAULT_RETAINED_FILES);
		this.exitBudgetMs = Math.max(0, limits.exitBudgetMs ?? DEFAULT_EXIT_BUDGET_MS);
		this.maxAgeMs = Math.max(1, limits.maxAgeMs ?? DEFAULT_MAX_AGE_MS);
		recorders.add(this.reference);
	}

	get health(): CachedTelemetryHealth {
		return { ...this.state, queued: this.queue.length };
	}

	recordPlan(input: CachedCompactionPlanTelemetryInput): void {
		this.recordSanitized("plan", input);
	}

	recordAttempt(input: CachedCompactionAttemptInput): void {
		this.recordSanitized("attempt", input);
	}

	recordOutcome(input: CachedCompactionOutcomeInput): void {
		this.recordSanitized("outcome", input);
	}

	recordProbe(input: CachedCompactionProbeInput): void {
		this.recordSanitized("probe", input);
	}

	private recordSanitized(
		kind: CachedTelemetryRecordKind,
		input:
			| CachedCompactionPlanTelemetryInput
			| CachedCompactionAttemptInput
			| CachedCompactionOutcomeInput
			| CachedCompactionProbeInput,
	): void {
		try {
			const record = sanitizeTelemetryRecord(kind as never, input as never, PROCESS_RUN_ID);
			this.enqueue(`${JSON.stringify(record)}\n`);
		} catch {
			this.state.writeFailures++;
			this.warnFailure();
		}
	}

	private enqueue(line: string): void {
		if (this.closed || this.queue.length >= this.maxQueued || Buffer.byteLength(line) > MAX_LINE_BYTES) {
			this.state.dropped++;
			this.warnFailure();
			return;
		}
		this.queue.push(line);
		if (!this.scheduled) {
			this.scheduled = (async () => {
				await Promise.resolve();
				await this.drainAsync();
				this.scheduled = undefined;
			})();
		}
	}

	flush(): Promise<void> {
		return this.scheduled ?? Promise.resolve();
	}

	close(shutdownDeadline = Number.POSITIVE_INFINITY): void {
		if (this.closed) return;
		this.closed = true;
		this.drain(Math.min(shutdownDeadline, performance.now() + this.exitBudgetMs));
		if (this.queue.length) {
			this.state.dropped += this.queue.length;
			this.queue = [];
		}
		recorders.delete(this.reference);
		if (this.state.dropped || this.state.writeFailures) {
			this.warn(`shutdown: dropped=${this.state.dropped} writeFailures=${this.state.writeFailures}`);
		}
	}

	private async drainAsync(): Promise<void> {
		while (this.queue.length && !this.closed) {
			const line = this.queue.shift()!;
			try {
				await this.appendAsync(line);
				this.state.written++;
			} catch {
				this.state.writeFailures++;
				this.warnFailure();
			}
		}
	}

	private drain(deadline = Number.POSITIVE_INFINITY): void {
		while (this.queue.length && performance.now() < deadline) {
			const line = this.queue.shift()!;
			try {
				this.appendSync(line);
				this.state.written++;
			} catch {
				this.state.writeFailures++;
				this.warnFailure();
			}
		}
	}

	private warnFailure(): void {
		if (!this.warnedFailure) {
			this.warnedFailure = true;
			this.warn("cached-compaction telemetry write failed; compaction continues fail-open");
		}
	}

	private warn(message: string): void {
		try {
			process.stderr.write(`[pi cached-compaction telemetry] ${message}\n`);
		} catch {
			/* Fail-open: never throw from telemetry warnings. */
		}
	}

	private nextFileName(size: number): string {
		if (this.bytes > 0 && this.bytes + size > this.maxFileBytes) {
			this.sequence++;
			this.bytes = 0;
		}
		return `cached-compaction-${process.pid}-${this.runId}-${String(this.sequence).padStart(6, "0")}.jsonl`;
	}

	private isCandidateInactive(candidate: string, currentName: string): boolean {
		if (candidate === currentName) return false;
		const match = FILE_NAME_PATTERN.exec(candidate);
		if (!match) return false;
		const pid = Number(match[1]);
		if (pid !== process.pid) {
			try {
				process.kill(pid, 0);
				return false;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ESRCH") return false;
			}
		} else if (
			match[2] !== this.runId &&
			[...recorders].some((reference) => reference.deref()?.runId === match[2])
		) {
			return false;
		}
		return true;
	}

	private appendSync(line: string): void {
		if (!isAbsolute(this.directory)) throw new Error("Telemetry directory must be absolute");
		mkdirSync(this.directory, { recursive: true, mode: 0o700 });
		const directoryStat = lstatSync(this.directory);
		if (
			!directoryStat.isDirectory() ||
			directoryStat.isSymbolicLink() ||
			(process.platform !== "win32" &&
				((directoryStat.mode & 0o077) !== 0 || directoryStat.uid !== process.getuid?.()))
		) {
			throw new Error("Telemetry directory must be owned and private");
		}
		const size = Buffer.byteLength(line);
		const name = this.nextFileName(size);
		const path = join(this.directory, name);
		const file = openSync(
			path,
			constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW,
			0o600,
		);
		try {
			const fileStat = fstatSync(file);
			if (
				!fileStat.isFile() ||
				(process.platform !== "win32" && ((fileStat.mode & 0o077) !== 0 || fileStat.uid !== process.getuid?.()))
			) {
				throw new Error("Telemetry file must be owned and private");
			}
			writeFileSync(file, line);
			this.bytes += size;
		} finally {
			closeSync(file);
		}
		if (this.lastCleanupSequence === this.sequence) return;
		this.lastCleanupSequence = this.sequence;
		const now = Date.now();
		const eligible: { name: string; modified: number }[] = [];
		for (const candidate of readdirSync(this.directory)) {
			if (!this.isCandidateInactive(candidate, name)) continue;
			const entryPath = join(this.directory, candidate);
			const entry = lstatSync(entryPath);
			if (!entry.isFile() || (process.platform !== "win32" && entry.uid !== process.getuid?.())) continue;
			if (now - entry.mtimeMs > this.maxAgeMs) {
				unlinkSync(entryPath);
				continue;
			}
			eligible.push({ name: candidate, modified: entry.mtimeMs });
		}
		eligible.sort((a, b) => b.modified - a.modified || b.name.localeCompare(a.name));
		for (const entry of eligible.slice(this.retainedFiles - 1)) unlinkSync(join(this.directory, entry.name));
	}

	private async appendAsync(line: string): Promise<void> {
		if (!isAbsolute(this.directory)) throw new Error("Telemetry directory must be absolute");
		await mkdir(this.directory, { recursive: true, mode: 0o700 });
		const directoryStat = await lstat(this.directory);
		if (
			!directoryStat.isDirectory() ||
			directoryStat.isSymbolicLink() ||
			(process.platform !== "win32" &&
				((directoryStat.mode & 0o077) !== 0 || directoryStat.uid !== process.getuid?.()))
		) {
			throw new Error("Telemetry directory must be owned and private");
		}
		const size = Buffer.byteLength(line);
		const name = this.nextFileName(size);
		const path = join(this.directory, name);
		const file = await open(
			path,
			constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW,
			0o600,
		);
		try {
			const fileStat = await file.stat();
			if (
				!fileStat.isFile() ||
				(process.platform !== "win32" && ((fileStat.mode & 0o077) !== 0 || fileStat.uid !== process.getuid?.()))
			) {
				throw new Error("Telemetry file must be owned and private");
			}
			await file.writeFile(line);
			this.bytes += size;
		} finally {
			await file.close();
		}
		if (this.lastCleanupSequence === this.sequence) return;
		this.lastCleanupSequence = this.sequence;
		const now = Date.now();
		const eligible: { name: string; modified: number }[] = [];
		for (const candidate of await readdir(this.directory)) {
			if (!this.isCandidateInactive(candidate, name)) continue;
			const entryPath = join(this.directory, candidate);
			const entry = await lstat(entryPath);
			if (!entry.isFile() || (process.platform !== "win32" && entry.uid !== process.getuid?.())) continue;
			if (now - entry.mtimeMs > this.maxAgeMs) {
				await unlink(entryPath);
				continue;
			}
			eligible.push({ name: candidate, modified: entry.mtimeMs });
		}
		eligible.sort((a, b) => b.modified - a.modified || b.name.localeCompare(a.name));
		for (const entry of eligible.slice(this.retainedFiles - 1)) await unlink(join(this.directory, entry.name));
	}
}
