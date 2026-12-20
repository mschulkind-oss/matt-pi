/**
 * api-performance — local, bounded, async JSONL recording of transport attempts
 * behind the H2 `onTransportAttempt` hook, plus `/runtime` transport health reporting.
 *
 * Extracted from `forks/pi/packages/coding-agent/src/core/api-performance-recorder.ts`,
 * `performance-correlation.ts`, and `transport-recording.ts`.
 */
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import type { PerformanceCorrelation, TransportAttemptEvent } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export interface PerformanceRecordingHealth {
	written: number;
	dropped: number;
	droppedOversized: number;
	writeFailures: number;
	missingCorrelation: number;
	queued: number;
	unsupported: Record<string, number>;
}

export interface PerformanceCoverageGap {
	schemaVersion: 1;
	recordKind: "coverage_gap";
	processRunId: string;
	observedAtUtc: string;
	api: string;
	reason: "route_not_instrumented" | "operation_not_instrumented";
	sessionId: string | null;
	operationId: string | null;
	logicalRequestId: string | null;
	sdkInvocationId: string | null;
	orchestrationRetry: number | null;
	purpose: string;
	actualApiHostname: null;
}

export interface TransportHealthQuery {
	transport?: {
		capabilityVersion: 1;
		enabled: boolean;
		coverage: "allowlisted_transports_only";
		observedHealth: PerformanceRecordingHealth | null;
	};
}

export const RUNTIME_HEALTH_QUERY_EVENT = "runtime_inspect:health_query";

const MAX_LINE_BYTES = 256 * 1024;
const DEFAULT_MAX_QUEUED = 128;
const DEFAULT_MAX_FILE_BYTES = 8 * 1024 * 1024;
const DEFAULT_RETAINED_FILES = 4;
const DEFAULT_EXIT_BUDGET_MS = 250;

const PROCESS_RUN_ID = globalThis.crypto.randomUUID();
const recorders = new Set<WeakRef<LocalPerformanceRecorder>>();

const unsupportedApis = new Set([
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

function safeId(value: string | undefined): string | null {
	return value && value.length <= 256 && /^[a-zA-Z0-9_./:-]+$/.test(value) ? value : null;
}

/** A workspace slug that could escape the work-control family falls back to "default". */
export function sanitizeWorkspaceSlug(value: unknown): string | null {
	return typeof value === "string" &&
		value.length > 0 &&
		value.length <= 64 &&
		/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(value)
		? value
		: null;
}

/** Explicit null and environment opt-out win; an environment directory wins over API defaults. */
export function resolvePerformanceDirectory(
	directory: string | null | undefined,
	env: Readonly<Record<string, string | undefined>> = process.env,
	options: { agentDir?: string; workspaceSlug?: string } = {},
): string | undefined {
	if (directory === null || env.PI_API_PERFORMANCE === "0") return undefined;
	if (env.PI_API_PERFORMANCE_DIR !== undefined) {
		return env.PI_API_PERFORMANCE_DIR && isAbsolute(env.PI_API_PERFORMANCE_DIR)
			? env.PI_API_PERFORMANCE_DIR
			: undefined;
	}
	if (directory !== undefined) return directory && isAbsolute(directory) ? directory : undefined;
	const defaultAgentDir =
		env.PI_CODING_AGENT_DIR && isAbsolute(env.PI_CODING_AGENT_DIR)
			? env.PI_CODING_AGENT_DIR
			: join(homedir(), ".pi", "agent");
	const agentDir = options.agentDir && isAbsolute(options.agentDir) ? options.agentDir : defaultAgentDir;
	const slug = sanitizeWorkspaceSlug(options.workspaceSlug) ?? "default";
	return join(agentDir, "work-control", slug, "transport-attempts");
}

/** Session event state, not message timestamps. One request id survives explicit agent retries. */
export class PerformanceCorrelationState {
	private operationId: string | undefined;
	private logicalRequestId: string | undefined;
	private retryPending = false;
	private orchestrationRetry = 0;

	observe(event: { type: string; message?: { role?: string }; reason?: string }): void {
		if (event.type === "message_start" && event.message?.role === "user") {
			this.operationId = globalThis.crypto.randomUUID();
			this.logicalRequestId = globalThis.crypto.randomUUID();
			this.orchestrationRetry = 0;
		}
		if (
			event.type === "auto_retry_start" ||
			(event.type === "auto_compaction_start" && event.reason === "overflow")
		) {
			this.retryPending = true;
			this.orchestrationRetry++;
		}
		if (event.type === "turn_start") {
			this.operationId ??= globalThis.crypto.randomUUID();
			if (!this.retryPending) {
				this.logicalRequestId = globalThis.crypto.randomUUID();
				this.orchestrationRetry = 0;
			}
			this.retryPending = false;
		}
		if (event.type === "auto_compaction_start" && event.reason === "manual") {
			this.operationId = globalThis.crypto.randomUUID();
		}
	}

	get correlation(): PerformanceCorrelation {
		return {
			operationId: this.operationId,
			logicalRequestId: this.logicalRequestId,
			orchestrationRetry: this.orchestrationRetry,
			purpose: this.logicalRequestId ? "assistant" : "unspecified",
		};
	}
}

/** Async-only bounded JSONL writer with 8 MiB x 4 rotation and 250 ms shutdown drain budget. */
export class LocalPerformanceRecorder {
	private readonly directory: string;
	private readonly runId = globalThis.crypto.randomUUID();
	private readonly maxQueued: number;
	private readonly maxFileBytes: number;
	private readonly retainedFiles: number;
	private readonly exitBudgetMs: number;
	private sequence = 0;
	private lastCleanupSequence = -1;
	private bytes = 0;
	private queue: string[] = [];
	private scheduled: Promise<void> | undefined;
	private draining: Promise<void> | undefined;
	private closed = false;
	private warnedFailure = false;
	private readonly reference = new WeakRef(this);
	private readonly state: PerformanceRecordingHealth = {
		written: 0,
		dropped: 0,
		droppedOversized: 0,
		writeFailures: 0,
		missingCorrelation: 0,
		queued: 0,
		unsupported: {},
	};

	constructor(
		directory: string,
		limits: { maxQueued?: number; maxFileBytes?: number; retainedFiles?: number; exitBudgetMs?: number } = {},
	) {
		this.directory = directory;
		this.maxQueued = Math.max(1, limits.maxQueued ?? DEFAULT_MAX_QUEUED);
		this.maxFileBytes = Math.max(1, limits.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES);
		this.retainedFiles = Math.max(1, limits.retainedFiles ?? DEFAULT_RETAINED_FILES);
		this.exitBudgetMs = Math.max(0, limits.exitBudgetMs ?? DEFAULT_EXIT_BUDGET_MS);
		recorders.add(this.reference);
	}

	get health(): PerformanceRecordingHealth {
		return this.getHealth();
	}

	getHealth(): PerformanceRecordingHealth {
		return { ...this.state, queued: this.queue.length, unsupported: { ...this.state.unsupported } };
	}

	noteUnsupported(
		api: string,
		correlation?: {
			sessionId?: string;
			operationId?: string;
			logicalRequestId?: string;
			sdkInvocationId?: string;
			orchestrationRetry?: number;
			purpose?: string;
		},
		reason: PerformanceCoverageGap["reason"] = "route_not_instrumented",
	): void {
		const key = unsupportedApis.has(api) ? api : "custom_or_auxiliary";
		this.state.unsupported[key] = (this.state.unsupported[key] ?? 0) + 1;
		const gap: PerformanceCoverageGap = {
			schemaVersion: 1,
			recordKind: "coverage_gap",
			processRunId: PROCESS_RUN_ID,
			observedAtUtc: new Date().toISOString(),
			api: key,
			reason,
			sessionId: safeId(correlation?.sessionId),
			operationId: safeId(correlation?.operationId),
			logicalRequestId: safeId(correlation?.logicalRequestId),
			sdkInvocationId: safeId(correlation?.sdkInvocationId),
			orchestrationRetry:
				typeof correlation?.orchestrationRetry === "number" &&
				Number.isSafeInteger(correlation.orchestrationRetry) &&
				correlation.orchestrationRetry >= 0
					? correlation.orchestrationRetry
					: null,
			purpose: correlation?.purpose ?? "unknown",
			actualApiHostname: null,
		};
		this.enqueue(`${JSON.stringify(gap)}\n`);
	}

	readonly record = (event: TransportAttemptEvent | Record<string, unknown>): void => {
		const coverage = (event as { coverage?: { correlation?: string } })?.coverage;
		if (coverage && coverage.correlation !== "complete") this.state.missingCorrelation++;
		try {
			this.enqueue(`${JSON.stringify(event)}\n`);
		} catch {
			this.state.writeFailures++;
			this.warnFailure();
		}
	};

	private enqueue(line: string): void {
		if (this.closed) {
			this.state.dropped++;
			return;
		}
		if (Buffer.byteLength(line) > MAX_LINE_BYTES) {
			this.state.dropped++;
			this.state.droppedOversized++;
			this.warnFailure();
			return;
		}
		if (this.queue.length >= this.maxQueued) {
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

	private closing: Promise<void> | undefined;

	flush(): Promise<void> {
		return this.scheduled ?? this.draining ?? Promise.resolve();
	}

	async close(shutdownDeadline = Number.POSITIVE_INFINITY): Promise<void> {
		const deadline = Math.min(shutdownDeadline, performance.now() + this.exitBudgetMs);
		if (this.closed) {
			const wait = this.closing ?? this.flush();
			await new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, Math.max(0, deadline - performance.now()));
				wait.catch(() => {}).finally(() => {
					clearTimeout(timer);
					resolve();
				});
			});
			return;
		}
		this.closed = true;
		const runClose = (async () => {
			// The budget bounds the whole drain, including a write that stalls: shutdown never waits past it.
			await new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, Math.max(0, deadline - performance.now()));
				const work = (async () => {
					if (this.scheduled) await this.scheduled;
					await this.drainAsync(deadline, true);
				})();
				work.catch(() => {}).finally(() => {
					clearTimeout(timer);
					resolve();
				});
			});
			if (this.queue.length) {
				this.state.dropped += this.queue.length;
				this.queue = [];
			}
			recorders.delete(this.reference);
			if (this.state.dropped || this.state.writeFailures) {
				this.warn(`shutdown: dropped=${this.state.dropped} writeFailures=${this.state.writeFailures}`);
			}
		})();
		this.closing = runClose;
		await runClose;
	}

	private drainAsync(deadline = Number.POSITIVE_INFINITY, allowClosed = false): Promise<void> {
		if (this.draining) return this.draining;
		this.draining = (async () => {
			while (this.queue.length && (!this.closed || allowClosed) && performance.now() < deadline) {
				const line = this.queue.shift()!;
				try {
					await this.appendAsync(line);
					this.state.written++;
				} catch {
					this.state.writeFailures++;
					this.warnFailure();
				}
			}
		})().finally(() => {
			this.draining = undefined;
		});
		return this.draining;
	}

	private warnFailure(): void {
		if (!this.warnedFailure) {
			this.warnedFailure = true;
			this.warn("recording loss or disk failure; inspect transport recording health counters");
		}
	}

	private warn(message: string): void {
		try {
			process.stderr.write(`[pi API performance] ${message}\n`);
		} catch {
			/* Never fail model calls. */
		}
	}

	private async appendAsync(line: string): Promise<void> {
		if (!isAbsolute(this.directory)) throw new Error("Performance directory must be absolute");
		await mkdir(this.directory, { recursive: true, mode: 0o700 });
		const directoryStat = await lstat(this.directory);
		if (
			!directoryStat.isDirectory() ||
			directoryStat.isSymbolicLink() ||
			(process.platform !== "win32" &&
				((directoryStat.mode & 0o077) !== 0 || directoryStat.uid !== process.getuid?.()))
		) {
			throw new Error("Performance directory must be owned and private");
		}
		const size = Buffer.byteLength(line);
		if (this.bytes > 0 && this.bytes + size > this.maxFileBytes) {
			this.sequence++;
			this.bytes = 0;
		}
		const name = `attempts-${process.pid}-${this.runId}-${String(this.sequence).padStart(6, "0")}.jsonl`;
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
				throw new Error("Performance file must be owned and private");
			}
			await file.writeFile(line);
			this.bytes += size;
		} finally {
			await file.close();
		}
		if (this.lastCleanupSequence === this.sequence) return;
		this.lastCleanupSequence = this.sequence;
		const eligible: { name: string; modified: number }[] = [];
		for (const candidate of await readdir(this.directory)) {
			if (candidate === name) continue;
			const match = /^attempts-(\d+)-([a-f0-9-]{36})-\d{6}\.jsonl$/.exec(candidate);
			if (!match) continue;
			const pid = Number(match[1]);
			if (pid !== process.pid) {
				try {
					process.kill(pid, 0);
					continue;
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue;
				}
			} else if (
				match[2] !== this.runId &&
				[...recorders].some((reference) => reference.deref()?.runId === match[2])
			) {
				continue;
			}
			const entry = await lstat(join(this.directory, candidate));
			if (entry.isFile() && (process.platform === "win32" || entry.uid === process.getuid?.())) {
				eligible.push({ name: candidate, modified: entry.mtimeMs });
			}
		}
		eligible.sort((a, b) => b.modified - a.modified || b.name.localeCompare(a.name));
		for (const entry of eligible.slice(this.retainedFiles - 1)) {
			await unlink(join(this.directory, entry.name));
		}
	}
}

export default function apiPerformanceExtension(pi: ExtensionAPI): void {
	const workspaceSlug = sanitizeWorkspaceSlug(basename(process.cwd())) ?? "default";
	const directory = resolvePerformanceDirectory(undefined, process.env, { workspaceSlug });
	const recorder = directory ? new LocalPerformanceRecorder(directory) : undefined;
	const correlation = new PerformanceCorrelationState();

	if (recorder && typeof pi.onTransportAttempt === "function") {
		pi.onTransportAttempt((event) => {
			recorder.record(event);
		});
	}

	pi.on("message_start", (event) => {
		correlation.observe(event as { type: string; message?: { role?: string } });
	});
	pi.on("turn_start", (event) => {
		correlation.observe(event as { type: string });
	});
	pi.on("auto_retry_start", (event) => {
		correlation.observe(event as { type: string });
	});
	pi.on("auto_compaction_start", (event) => {
		correlation.observe(event as { type: string; reason?: string });
	});

	pi.events?.on(RUNTIME_HEALTH_QUERY_EVENT, (query: unknown) => {
		if (!query || typeof query !== "object") return;
		(query as TransportHealthQuery).transport = {
			capabilityVersion: 1,
			enabled: !!recorder,
			coverage: "allowlisted_transports_only",
			observedHealth: recorder ? recorder.getHealth() : null,
		};
	});

	if (recorder) {
		const drainOnExit = () => {
			void recorder.close();
		};
		process.once("beforeExit", drainOnExit);
		pi.on("session_shutdown", async () => {
			process.removeListener("beforeExit", drainOnExit);
			await recorder.close();
		});
	}
}
