/**
 * Quota auto-resume — wake TEMPORAL quota-paused runs when their reset passes.
 *
 * A provider quota/rate-limit block pauses a run with `quotaPause` plus a reset
 * instant instead of failing it. Nobody wakes the paused run when that instant
 * passes: the parent quota oracle (`Symbol.for("pi.quota-resume.blocked.v1")`)
 * arms only for the parent session's own provider calls and wakes the parent,
 * never a detached child run — and the fork loads as a separate extension, so
 * there is no parent-side quota event to hook. The wake therefore lives here,
 * parent-side: a level-triggered scan of paused runs (startup, turn boundary,
 * idle heartbeat — the patch-0086 notify-redelivery pattern), dispatching
 * `subagent({ action: "resume" })` through the same scheduled-launch boundary
 * as every other timer-driven launch, which routes to the same revive path as
 * a manual resume. Nothing runs in the detached child runner, so no timer can
 * outlive the parent that owns it; a parent closed at reset time resumes the
 * run on its next start via the startup scan.
 *
 * Exactly-once is claim-first: the scan persists `quotaPause.autoResume` on
 * the source status before dispatching, under a file lease, so a second scan —
 * same process, restarted parent, or another process sharing the async root —
 * sees the marker and skips. A crash between claim and dispatch leaves a bare
 * claim: the run never auto-fires again, and manual resume stays available (a
 * lost resume is recoverable by hand; a duplicated one would corrupt the lane
 * by reviving the same child session twice). Only a dispatch that names its
 * revival records `revivedRunId`, and only that record refuses a later manual
 * resume. ACTION-REQUIRED pauses carry no `resetAt` and never fire.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { writeAtomicJson } from "../../shared/atomic-json.ts";
import { withFileLease } from "../../shared/file-lease.ts";
import { DIRS, type AsyncStatus, type Details } from "../../shared/types.ts";
import { validateAsyncStatusLaneMetadata } from "../../runs/shared/lane-metadata.ts";
import type { SubagentParamsLike } from "../../runs/foreground/subagent-executor.ts";
import { SESSION_LEASES_DIR, inspectSessionLease } from "../../runs/shared/session-lease.ts";

/** Heartbeat cadence mirrors the completion-notify re-scan: quota windows are minute-scale, so seconds of latency are free. */
export const QUOTA_AUTO_RESUME_HEARTBEAT_MS = 15_000;

/**
 * Minimum gap between auto-resume scans (item 210 S123: SA-3). Turn-boundary scans used to run
 * unboundedly — every assistant turn paid a full synchronous directory scan plus one status read
 * per run on the interactive thread. Scans closer together than this collapse into the previous
 * one and report zero resumptions; the startup scan always runs. A due reset therefore waits at
 * most this long beyond its reset instant, which is noise next to the 15 s heartbeat and the
 * minute-scale quota windows. Override with `minScanIntervalMs` (0 disables the bound).
 */
export const QUOTA_AUTO_RESUME_MIN_SCAN_INTERVAL_MS = 5_000;

/**
 * Cap on run directories examined per scan (item 210 S123: SA-3). An unbounded async root meant
 * unbounded work per scan. Entries past the cap wait for a later scan (readdir order); resets are
 * minute-scale, so the deferral is cheap. Override with `maxScanEntries`.
 */
export const QUOTA_AUTO_RESUME_MAX_SCAN_ENTRIES = 500;

/**
 * Entries between event-loop yields (item 171). The scan awaits real I/O per entry, so it already
 * yields; this bounds the loop even if a read is answered without I/O (a future in-memory cache),
 * because one timer callback must never own the loop for a whole sweep.
 */
export const QUOTA_AUTO_RESUME_YIELD_EVERY_ENTRIES = 25;

export type QuotaAutoResumeTrigger = "startup" | "turn-boundary" | "heartbeat";

export interface QuotaAutoResumeCandidate {
	runId: string;
	asyncDir: string;
	resetAt: number;
	reason: string;
	sessionFile?: string;
}

export type QuotaAutoResumeLaunch = (
	params: SubagentParamsLike,
	ctx: ExtensionContext,
	signal: AbortSignal,
) => Promise<AgentToolResult<Details>>;

export interface QuotaAutoResumeManagerDeps {
	launch: QuotaAutoResumeLaunch;
	asyncDirRoot?: string;
	sessionLeaseRoot?: string;
	now?: () => number;
	timers?: Pick<typeof globalThis, "setTimeout" | "clearTimeout" | "setInterval" | "clearInterval" | "setImmediate">;
	heartbeatIntervalMs?: number;
	/** Collapse scans closer together than this (default `QUOTA_AUTO_RESUME_MIN_SCAN_INTERVAL_MS`). */
	minScanIntervalMs?: number;
	/** Stop examining run directories after this many (default `QUOTA_AUTO_RESUME_MAX_SCAN_ENTRIES`). */
	maxScanEntries?: number;
	onError?: (message: string) => void;
}

export interface QuotaAutoResumeManager {
	bindSession(ctx: ExtensionContext): void;
	scanRuns(trigger: QuotaAutoResumeTrigger): Promise<number>;
	stop(): void;
}

/** The follow-up a reset delivers: the revive path prepends the run record's remaining work, so the message only names the cause. */
export function quotaAutoResumeMessage(reason: string): string {
	return `The provider quota window has reset (${reason}). Continue the remaining work recorded for this run.`;
}

function statusFile(asyncDir: string): string {
	return path.join(asyncDir, "status.json");
}

function candidateSessionFile(status: AsyncStatus): string | undefined {
	const stepFile = status.steps?.find((step) => typeof step.sessionFile === "string")?.sessionFile;
	const file = stepFile ?? status.sessionFile;
	return typeof file === "string" && file.length > 0 ? file : undefined;
}

/**
 * One entry's verdict: the candidate to resume, `"skipped"` when the record is there but
 * unusable, or undefined for every record the scan simply does not care about. Split out of
 * the sweep so the sweep is only I/O and the predicate is testable on its own.
 */
function quotaCandidateFromStatus(status: AsyncStatus | null, asyncDir: string, now: number): QuotaAutoResumeCandidate | "skipped" | undefined {
	if (!status || status.state !== "paused") return undefined;
	const pause = status.quotaPause;
	if (!pause || pause.autoResume !== undefined) return undefined;
	// ACTION-REQUIRED pauses name no reset instant and never timer-resume.
	if (pause.resetAt === undefined || !Number.isFinite(pause.resetAt) || pause.resetAt > now) return undefined;
	if (typeof status.runId !== "string" || status.runId.length === 0) return "skipped";
	const sessionFile = candidateSessionFile(status);
	return {
		runId: status.runId,
		asyncDir,
		resetAt: pause.resetAt,
		reason: pause.reason,
		...(sessionFile ? { sessionFile } : {}),
	};
}

function yieldToEventLoop(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

async function readStatusAsync(asyncDir: string): Promise<AsyncStatus | null> {
	if (Buffer.byteLength(path.basename(asyncDir), "utf-8") > 255) {
		return null;
	}
	const file = statusFile(asyncDir);
	let content: string;
	try {
		content = await fs.promises.readFile(file, "utf-8");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return null;
		throw error;
	}
	const status = JSON.parse(content) as AsyncStatus;
	validateAsyncStatusLaneMetadata(status, `Invalid async status '${file}'`);
	return status;
}

/**
 * Paused runs whose named reset instant has passed and no scan has claimed.
 * Read-only: claiming happens under a file lease per run, so concurrent scans
 * (heartbeat racing turn-boundary, or two parents sharing an async root) agree
 * on the first writer. Unreadable entries are skipped, never fatal.
 *
 * Asynchronous on purpose (item 171). This runs on the interactive thread from a 15 s
 * timer, and a blocking sweep of a real async root — thousands of directories, tens of
 * megabytes of status records — froze the interface for seconds at a time. Every
 * filesystem step is awaited, so the loop keeps running while the sweep proceeds; a
 * caller must await the whole scan before it reports a count.
 */
export async function findQuotaAutoResumeCandidates(
	asyncDirRoot: string,
	now: number,
	options: { maxEntries?: number; cursor?: string } = {},
): Promise<{ candidates: QuotaAutoResumeCandidate[]; skipped: number; nextCursor?: string }> {
	const maxEntries = options.maxEntries === undefined ? QUOTA_AUTO_RESUME_MAX_SCAN_ENTRIES : Math.max(0, Math.floor(options.maxEntries));
	let entries: string[];
	try {
		entries = await fs.promises.readdir(asyncDirRoot);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") {
			return { candidates: [], skipped: 0 };
		}
		throw error;
	}
	entries.sort();
	const total = entries.length;
	let startIndex = 0;
	if (options.cursor && total > maxEntries) {
		const nextIdx = entries.findIndex((entry) => entry > options.cursor!);
		startIndex = nextIdx >= 0 ? nextIdx : 0;
	}
	const endIndex = Math.min(total, startIndex + maxEntries);
	const nextCursor = total > maxEntries && endIndex < total && endIndex > startIndex
		? entries[endIndex - 1]
		: undefined;
	const candidates: QuotaAutoResumeCandidate[] = [];
	let skipped = 0;
	let examined = 0;
	for (let i = startIndex; i < endIndex; i++) {
		const entry = entries[i]!;
		if (examined > 0 && examined % QUOTA_AUTO_RESUME_YIELD_EVERY_ENTRIES === 0) await yieldToEventLoop();
		examined += 1;
		const asyncDir = path.join(asyncDirRoot, entry);
		let status: AsyncStatus | null;
		try {
			status = await readStatusAsync(asyncDir);
		} catch {
			skipped += 1;
			continue;
		}
		const verdict = quotaCandidateFromStatus(status, asyncDir, now);
		if (verdict === "skipped") skipped += 1;
		else if (verdict) candidates.push(verdict);
	}
	return { candidates, skipped, ...(nextCursor ? { nextCursor } : {}) };
}

function readRawStatus(asyncDir: string): Record<string, unknown> | null {
	let content: string;
	try {
		content = fs.readFileSync(statusFile(asyncDir), "utf-8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
	return JSON.parse(content) as Record<string, unknown>;
}

/**
 * Claim-first marker: persist `quotaPause.autoResume` before dispatching.
 * Returns false when another scan claimed first — the exactly-once gate.
 * Reads raw JSON (never the shared status cache object) so the claim cannot
 * mutate a cached status in place.
 */
export function claimQuotaAutoResumeRun(asyncDir: string, now: number, marker: Record<string, unknown> = {}): boolean {
	return withFileLease(statusFile(asyncDir), () => {
		const raw = readRawStatus(asyncDir);
		if (!raw) return false;
		const pause = (raw.quotaPause ?? null) as Record<string, unknown> | null;
		if (!pause || typeof pause !== "object" || Array.isArray(pause)) return false;
		if (pause.autoResume !== undefined) return false;
		pause.autoResume = { claimedAt: now, ...marker };
		raw.quotaPause = pause;
		writeAtomicJson(statusFile(asyncDir), raw);
		return true;
	});
}

/** Record a successful auto-resume dispatch on the source run. Only this record refuses a later manual resume. */
export function recordQuotaAutoResumeFired(asyncDir: string, revivedRunId: string, now: number): void {
	withFileLease(statusFile(asyncDir), () => {
		const raw = readRawStatus(asyncDir);
		if (!raw) return;
		const pause = (raw.quotaPause ?? null) as Record<string, unknown> | null;
		if (!pause || typeof pause !== "object" || Array.isArray(pause)) return;
		const autoResume = ((pause.autoResume ?? {}) as Record<string, unknown>);
		pause.autoResume = { ...autoResume, claimedAt: typeof autoResume.claimedAt === "number" ? autoResume.claimedAt : now, firedAt: now, revivedRunId };
		raw.quotaPause = pause;
		writeAtomicJson(statusFile(asyncDir), raw);
	});
}

function revivedRunIdFrom(result: AgentToolResult<Details>): string | undefined {
	if (result.isError) return undefined;
	const details = result.details as Details & { asyncId?: string };
	if (typeof details.asyncId === "string" && details.asyncId.length > 0) return details.asyncId;
	if (typeof details.runId === "string" && details.runId.length > 0) return details.runId;
	return undefined;
}

export function createQuotaAutoResumeManager(deps: QuotaAutoResumeManagerDeps): QuotaAutoResumeManager {
	const asyncDirRoot = deps.asyncDirRoot ?? DIRS.async;
	const sessionLeaseRoot = deps.sessionLeaseRoot ?? SESSION_LEASES_DIR;
	const now = deps.now ?? Date.now;
	const timers = deps.timers ?? globalThis;
	const heartbeatIntervalMs = deps.heartbeatIntervalMs ?? QUOTA_AUTO_RESUME_HEARTBEAT_MS;
	const minScanIntervalMs = deps.minScanIntervalMs ?? QUOTA_AUTO_RESUME_MIN_SCAN_INTERVAL_MS;
	const maxScanEntries = deps.maxScanEntries ?? QUOTA_AUTO_RESUME_MAX_SCAN_ENTRIES;
	const reportError = deps.onError ?? ((message: string) => console.error(message));
	let ctx: ExtensionContext | undefined;
	let disposed = false;
	let scanInFlight = false;
	let lastScanAt = Number.NEGATIVE_INFINITY;
	let scanCursor: string | undefined;
	// Idle heartbeat re-scan: the reset instant usually passes while the parent
	// sits idle with no turn boundary to trigger on, so due pauses are polled
	// until one fires. The scan is level-triggered and claim-guarded, so a
	// heartbeat that races a turn-boundary scan still resumes each run once.
	let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
	if (heartbeatIntervalMs > 0) {
		heartbeatTimer = timers.setInterval(() => { void scanOnce("heartbeat"); }, heartbeatIntervalMs);
		heartbeatTimer.unref?.();
	}

	const scanOnce = async (trigger: QuotaAutoResumeTrigger): Promise<number> => {
		const bound = ctx;
		if (disposed || !bound) return 0;
		if (scanInFlight) return 0;
		const at = now();
		// Collapse bursts of turn-boundary/heartbeat scans into the previous scan; the startup scan
		// always runs. A skipped scan resumes nothing — a later scan picks the due runs up.
		if (trigger !== "startup" && at - lastScanAt < minScanIntervalMs) return 0;
		lastScanAt = at;
		scanInFlight = true;
		try {
			let candidates: QuotaAutoResumeCandidate[];
			let skipped: number;
			let nextCursor: string | undefined;
			try {
				({ candidates, skipped, nextCursor } = await findQuotaAutoResumeCandidates(asyncDirRoot, at, {
					maxEntries: maxScanEntries,
					cursor: scanCursor,
				}));
				scanCursor = nextCursor;
			} catch (error) {
				reportError(`Quota auto-resume scan (${trigger}) failed to list paused runs: ${error instanceof Error ? error.message : String(error)}`);
				return 0;
			}
			if (skipped > 0) {
				reportError(`Quota auto-resume scan (${trigger}) skipped ${skipped} unreadable run director${skipped === 1 ? "y" : "ies"} (expected a status.json).`);
			}
			let resumed = 0;
			for (const candidate of candidates) {
				if (disposed) return resumed;
				// A live lease means a revival (manual or otherwise) already owns
				// this child session: defer to it instead of double-launching.
				// The deferral claims the run, so a later scan never fires it —
				// the revival in flight owns the lane now.
				if (candidate.sessionFile) {
					let leaseOwner: string | undefined;
					try {
						const lease = inspectSessionLease(candidate.sessionFile, sessionLeaseRoot);
						if (lease.state === "owned") leaseOwner = lease.owner.runId;
					} catch {
						leaseOwner = undefined;
					}
					if (leaseOwner) {
						try {
							if (claimQuotaAutoResumeRun(candidate.asyncDir, at, { deferredToLeaseOwner: leaseOwner })) {
								reportError(`Quota auto-resume deferred run '${candidate.runId}': session already revived by run '${leaseOwner}'.`);
							}
						} catch (error) {
							reportError(`Quota auto-resume failed to record deferral for run '${candidate.runId}': ${error instanceof Error ? error.message : String(error)}`);
						}
						continue;
					}
				}
				let claimed: boolean;
				try {
					claimed = claimQuotaAutoResumeRun(candidate.asyncDir, at);
				} catch (error) {
					reportError(`Quota auto-resume failed to claim run '${candidate.runId}': ${error instanceof Error ? error.message : String(error)}`);
					continue;
				}
				if (!claimed) continue;
				let result: AgentToolResult<Details>;
				try {
					result = await deps.launch(
						{ action: "resume", id: candidate.runId, message: quotaAutoResumeMessage(candidate.reason) },
						bound,
						new AbortController().signal,
					);
				} catch (error) {
					// Bare claim stands: no re-fire, manual resume stays available.
					reportError(`Quota auto-resume dispatch for run '${candidate.runId}' threw: ${error instanceof Error ? error.message : String(error)}`);
					continue;
				}
				if (result.isError) {
					const text = result.content.map((part) => (part.type === "text" ? part.text : "")).filter(Boolean).join("\n");
					reportError(`Quota auto-resume dispatch for run '${candidate.runId}' was refused: ${text || "unknown error"}`);
					continue;
				}
				const revivedRunId = revivedRunIdFrom(result);
				if (!revivedRunId) {
					reportError(`Quota auto-resume dispatch for run '${candidate.runId}' succeeded without naming a revival; leaving the claim without a fired record.`);
					continue;
				}
				try {
					recordQuotaAutoResumeFired(candidate.asyncDir, revivedRunId, now());
					resumed += 1;
				} catch (error) {
					reportError(`Quota auto-resume of run '${candidate.runId}' launched revival '${revivedRunId}' but failed to record it: ${error instanceof Error ? error.message : String(error)}`);
				}
			}
			return resumed;
		} finally {
			scanInFlight = false;
		}
	};

	return {
		bindSession(next: ExtensionContext): void {
			ctx = next;
			// Startup scan: the parent may have been closed when resets passed.
			// Deferred by a tick: the scan's first turn is a capped walk of run
			// directories with one status read each, and running it inline put that
			// walk on session_start's bind path (107 ms measured on an idle machine).
			timers.setImmediate(() => {
				if (!disposed) void scanOnce("startup");
			});
		},
		scanRuns(trigger: QuotaAutoResumeTrigger): Promise<number> {
			return scanOnce(trigger);
		},
		stop(): void {
			disposed = true;
			ctx = undefined;
			if (heartbeatTimer !== undefined) {
				timers.clearInterval(heartbeatTimer);
				heartbeatTimer = undefined;
			}
		},
	};
}
