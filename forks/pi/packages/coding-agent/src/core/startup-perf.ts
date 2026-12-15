/**
 * Process-lifetime performance event log for startup and runtime tuning.
 *
 * Upstream `PI_TIMING=1` prints delta timings to stderr and stops at mode
 * start. That vanishes with the terminal and never covers session load sizes,
 * extension binding, the footer swap, initial transcript render, or UI-thread
 * stalls. This module mirrors those marks (and the phases `PI_TIMING` misses)
 * as JSONL events in one bounded per-process file, so a slow start or a
 * resume that never finishes leaves a trail ending at the stuck phase.
 *
 * The same file carries the continuous event-loop lag measurement (20 ms
 * timer drift): one aggregate per five-second window, one per turn, and the
 * warning a turn raises when its average or worst lag crosses the declared
 * thresholds. Sampling itself is arithmetic in memory; only those aggregates
 * reach the log.
 *
 * Design constraints:
 * - Sync appends at rare startup/shutdown phase boundaries so a startup hang
 *   keeps every mark written before it; periodic lag-window marks use a
 *   serialized async append queue (flushed synchronously on shutdown) so
 *   background telemetry never stalls the interactive UI thread.
 * - Scalar-only bounded details. No prompt text, no message content, no argv.
 * - Exact opt-out only (`PI_PERF_LOG=0`), matching core-telemetry. Every
 *   entry point is guarded and never throws.
 */

import { appendFileSync, mkdirSync } from "node:fs";
import { appendFile, readdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { getAgentDir } from "../config.ts";
import {
	EVENT_LOOP_LAG_AVG_THRESHOLD_MS,
	EVENT_LOOP_LAG_SAMPLE_MS,
	EVENT_LOOP_LAG_WORST_THRESHOLD_MS,
	EventLoopLagMonitor,
	type EventLoopLagSummary,
	formatEventLoopLagWarning,
} from "./event-loop-lag.ts";

export const PERF_LOG_SCHEMA = 1;
const MAX_DETAIL_STRING = 256;
const MAX_LOG_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export type PerfDetail = string | number | boolean | null;
export type PerfDetailMap = Record<string, PerfDetail>;

interface PerfContext {
	session?: string;
	mode?: string;
}

let logFile: string | undefined;
let context: PerfContext = {};
/** Build identity for the process_start mark: which launcher and fork builds rendered this pi. */
let perfBuildKeys: { yoloVersion: string | null; forkBuilds: string | null } = {
	yoloVersion: null,
	forkBuilds: null,
};
let sampler: NodeJS.Timeout | undefined;
let asyncQueue: string[] = [];
let asyncDraining = false;
let flushingSync = false;
const lagMonitor = new EventLoopLagMonitor(
	() => performance.now(),
	(event, detail) => (flushingSync ? writeMark(event, detail) : writeMarkAsync(event, detail)),
);
const processStart = performance.now();
const pid = process.pid;

function enabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env.PI_PERF_LOG !== "0";
}

function logDir(env: NodeJS.ProcessEnv = process.env): string {
	const override = env.PI_PERF_LOG_DIR?.trim();
	if (override) return override;
	return join(getAgentDir(), "logs");
}

function sanitizeDetail(detail: PerfDetailMap | undefined): PerfDetailMap {
	if (!detail) return {};
	const out: PerfDetailMap = {};
	for (const [key, value] of Object.entries(detail)) {
		if (typeof value === "string") out[key] = value.slice(0, MAX_DETAIL_STRING);
		else if (typeof value === "number") out[key] = Number.isFinite(value) ? Math.round(value * 1000) / 1000 : null;
		else if (typeof value === "boolean" || value === null) out[key] = value;
	}
	return out;
}

let pruneTimer: ReturnType<typeof setTimeout> | undefined;

export async function pruneOldLogsAsync(dir: string): Promise<void> {
	try {
		const now = Date.now();
		const names = await readdir(dir);
		for (const name of names) {
			if (!name.startsWith("perf-") || !name.endsWith(".jsonl")) continue;
			const path = join(dir, name);
			try {
				if (now - (await stat(path)).mtimeMs > MAX_LOG_AGE_MS) {
					await unlink(path);
				}
			} catch {}
		}
	} catch {}
}

function schedulePruneOldLogs(dir: string): void {
	if (pruneTimer) clearTimeout(pruneTimer);
	pruneTimer = setTimeout(() => {
		pruneTimer = undefined;
		void pruneOldLogsAsync(dir).catch(() => {});
	}, 0);
	pruneTimer.unref?.();
}

/** Start the log and the stall sampler. Idempotent; safe to call twice. */
export function perfInit(
	init: { version?: string; resume?: boolean; hasSessionArg?: boolean } = {},
	env: NodeJS.ProcessEnv = process.env,
): void {
	perfBuildKeys = {
		yoloVersion: env.YOLO_VERSION?.trim() || null,
		forkBuilds: env.YOLO_FORK_BUILDS?.trim() || null,
	};
	// Lag is measured even with the log opted out: the turn warning is a
	// diagnostic, not a log record, and it must still name the numbers.
	if (!sampler) {
		sampler = setInterval(() => {
			try {
				lagMonitor.sample();
			} catch {}
		}, EVENT_LOOP_LAG_SAMPLE_MS);
		sampler.unref?.();
	}
	if (!enabled(env) || logFile) return;
	try {
		const dir = logDir(env);
		mkdirSync(dir, { recursive: true });
		schedulePruneOldLogs(dir);
		const stamp = new Date().toISOString().replace(/[:.]/g, "-");
		logFile = join(dir, `perf-${stamp}-${pid}.jsonl`);
		// Touch the file so a crash before the first mark still leaves evidence.
		appendFileSync(logFile, "");
		writeMark("process_start", {
			version: init.version ?? null,
			yoloVersion: perfBuildKeys.yoloVersion,
			forkBuilds: perfBuildKeys.forkBuilds,
			resume: init.resume ?? null,
			hasSessionArg: init.hasSessionArg ?? null,
		});
	} catch {
		logFile = undefined;
	}
}

/** Attach session/mode once known. Applies to later marks only. */
export function perfSetContext(patch: PerfContext): void {
	if (patch.session !== undefined) context.session = patch.session;
	if (patch.mode !== undefined) context.mode = patch.mode;
}

/** One sync-appended JSONL event. Never throws; no-op when disabled. */
export function perfMark(event: string, detail?: PerfDetailMap, durMs?: number): void {
	if (!logFile) return;
	writeMark(event, detail, durMs);
}

function formatMarkLine(event: string, detail?: PerfDetailMap, durMs?: number): string {
	// Envelope wins: detail keys never override the fixed fields.
	return `${JSON.stringify({
		...sanitizeDetail(detail),
		v: PERF_LOG_SCHEMA,
		t: new Date().toISOString(),
		monoMs: Math.round((performance.now() - processStart) * 1000) / 1000,
		pid,
		session: context.session ?? null,
		mode: context.mode ?? null,
		event,
		...(durMs !== undefined && Number.isFinite(durMs) ? { durMs: Math.round(durMs * 1000) / 1000 } : null),
	})}\n`;
}

function drainAsyncQueue(): void {
	if (asyncDraining || asyncQueue.length === 0) return;
	const target = logFile;
	if (!target) {
		asyncQueue = [];
		return;
	}
	asyncDraining = true;
	const batch = asyncQueue.join("");
	asyncQueue = [];
	void appendFile(target, batch)
		.catch(() => {})
		.finally(() => {
			asyncDraining = false;
			if (asyncQueue.length > 0 && logFile === target) {
				drainAsyncQueue();
			}
		});
}

function flushAsyncQueueSync(): void {
	if (asyncQueue.length === 0 || !logFile) {
		asyncQueue = [];
		return;
	}
	const batch = asyncQueue.join("");
	asyncQueue = [];
	try {
		appendFileSync(logFile, batch);
	} catch {}
}

function writeMarkAsync(event: string, detail?: PerfDetailMap, durMs?: number): void {
	try {
		if (!logFile) return;
		asyncQueue.push(formatMarkLine(event, detail, durMs));
		drainAsyncQueue();
	} catch {}
}

function writeMark(event: string, detail?: PerfDetailMap, durMs?: number): void {
	try {
		if (!logFile) return;
		flushAsyncQueueSync();
		appendFileSync(logFile, formatMarkLine(event, detail, durMs));
	} catch {}
}

/** Final mark and sampler stop. Best-effort; process may exit without it. */
export function perfShutdown(reason: string): void {
	flushingSync = true;
	try {
		lagMonitor.flush();
		flushAsyncQueueSync();
		writeMark("shutdown", { reason });
	} finally {
		flushingSync = false;
		try {
			clearInterval(sampler);
		} catch {}
		sampler = undefined;
		if (pruneTimer) {
			clearTimeout(pruneTimer);
			pruneTimer = undefined;
		}
	}
}

/** For tests: which file the current process is logging to, if any. */
export function perfLogFile(): string | undefined {
	return logFile;
}

/** Test-only: drop log file, context and sampler so tests isolate from each other. */
export function perfResetForTests(): void {
	try {
		clearInterval(sampler);
	} catch {}
	sampler = undefined;
	if (pruneTimer) {
		clearTimeout(pruneTimer);
		pruneTimer = undefined;
	}
	asyncQueue = [];
	asyncDraining = false;
	lagMonitor.resetForTests();
	logFile = undefined;
	context = {};
	perfBuildKeys = { yoloVersion: null, forkBuilds: null };
}

/** Start a turn: the agent run whose lag is summarized and warned about. */
export function beginEventLoopTurn(): void {
	lagMonitor.beginTurn();
}

/** Finish a turn, recording its summary and warning if the thresholds were crossed. */
export function endEventLoopTurn(): EventLoopLagSummary | undefined {
	return lagMonitor.endTurn();
}

/** Subscribe to the at-most-once-per-turn lag warning. Returns the unsubscribe. */
export function onEventLoopLagWarning(listener: (summary: EventLoopLagSummary) => void): () => void {
	return lagMonitor.onWarning(listener);
}

export { EVENT_LOOP_LAG_AVG_THRESHOLD_MS, EVENT_LOOP_LAG_WORST_THRESHOLD_MS, formatEventLoopLagWarning };
export type { EventLoopLagSummary };
