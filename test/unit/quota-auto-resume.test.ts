import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	claimQuotaAutoResumeRun,
	createQuotaAutoResumeManager,
	findQuotaAutoResumeCandidates,
	quotaAutoResumeMessage,
	recordQuotaAutoResumeFired,
	type QuotaAutoResumeLaunch,
} from "../../src/runs/background/quota-auto-resume.ts";
import { resolveAsyncResumeTarget } from "../../src/runs/background/async-resume.ts";
import { DEFAULT_QUOTA_MAX_WAIT_MS, quotaWaitDecision } from "../../src/runs/shared/quota-failure.ts";
import { acquireSessionLease } from "../../src/runs/shared/session-lease.ts";
import type { Details } from "../../src/shared/types.ts";
import type { SubagentParamsLike } from "../../src/runs/foreground/subagent-executor.ts";
import { readStatus, readStatusAsync } from "../../src/shared/utils.ts";

const NOW = 1_893_456_000_000;

function writeJson(filePath: string, value: object): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, JSON.stringify(value, null, 2), "utf-8");
}

function readJson(filePath: string): Record<string, unknown> {
	return JSON.parse(fs.readFileSync(filePath, "utf-8")) as Record<string, unknown>;
}

function pausedQuotaStatus(runId: string, root: string, quotaPause: object): object {
	const sessionFile = path.join(root, `${runId}.session.jsonl`);
	fs.writeFileSync(sessionFile, '{"type":"message","text":"pre-pause turn"}\n', "utf-8");
	return {
		runId,
		mode: "single",
		state: "paused",
		startedAt: 100,
		lastUpdate: 200,
		cwd: root,
		sessionFile,
		error: "429 Too Many Requests",
		quotaPause: { reason: "429 Too Many Requests", ...quotaPause },
		steps: [{ agent: "worker", status: "paused", sessionFile, description: "Implement item 126", error: "429 Too Many Requests" }],
	};
}

const stubCtx = { sessionManager: { getSessionId: () => "parent", getSessionFile: () => undefined } } as ExtensionContext;

function okLaunch(revivedRunId: string, seen: SubagentParamsLike[]): QuotaAutoResumeLaunch {
	return async (params) => {
		seen.push(params);
		const result: AgentToolResult<Details> = {
			content: [{ type: "text", text: `Revived run: ${revivedRunId}` }],
			details: { mode: "single", results: [], asyncId: revivedRunId, runId: revivedRunId },
		};
		return result;
	};
}

/**
 * Wait for a condition the manager reaches asynchronously. Bounded by wall time, not by a
 * tick count: the scan awaits real filesystem I/O now (item 171), so how many loop turns it
 * takes is the machine's business. A negative assertion passes a short budget, because it is
 * waiting for something that must NOT happen.
 */
async function settleFor(check: () => boolean, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!check() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
}

describe("quota auto-resume", () => {
	it("bindSession schedules the startup scan instead of running it in the bind's turn", async () => {
		// The scan's first turn is a capped walk of run directories with a status read
		// each. Running it inside session_start put that walk on the bind path (107 ms
		// measured on an idle machine), so bindSession schedules it for the next turn.
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-quota-deferred-"));
		let manager: { stop(): void } | undefined;
		try {
			const asyncRoot = path.join(root, "runs");
			writeJson(path.join(asyncRoot, "run-quota", "status.json"), pausedQuotaStatus("run-quota", root, { resetAt: NOW - 60_000 }));
			const seen: SubagentParamsLike[] = [];
			const scheduled: Array<() => void> = [];
			manager = createQuotaAutoResumeManager({
				launch: okLaunch("run-revived", seen),
				asyncDirRoot: asyncRoot,
				now: () => NOW,
				heartbeatIntervalMs: 0,
				timers: {
					setTimeout, clearTimeout, setInterval, clearInterval,
					setImmediate: ((fn: () => void) => {
						scheduled.push(fn);
						return 0 as unknown as NodeJS.Immediate;
					}) as typeof setImmediate,
				},
			});
			manager.bindSession(stubCtx);
			assert.equal(scheduled.length, 1, "the startup scan was scheduled");
			assert.equal(seen.length, 0, "and nothing launched inside the bind's own turn");
			scheduled[0]!();
			await settleFor(() => seen.length === 1);
			assert.equal(seen.length, 1, "the scheduled scan still resumes the due run");
		} finally {
			manager?.stop();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("auto-resumes a temporal pause at reset through the resume action, exactly once", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-quota-auto-resume-"));
		const managers: Array<{ stop(): void }> = [];
		try {
			const asyncRoot = path.join(root, "runs");
			writeJson(path.join(asyncRoot, "run-quota", "status.json"), pausedQuotaStatus("run-quota", root, { resetAt: NOW - 60_000 }));
			const seen: SubagentParamsLike[] = [];
			const errors: string[] = [];
			const manager = createQuotaAutoResumeManager({
				launch: okLaunch("run-revived", seen),
				asyncDirRoot: asyncRoot,
				now: () => NOW,
				heartbeatIntervalMs: 0,
				onError: (message) => { errors.push(message); },
			});
			managers.push(manager);
			manager.bindSession(stubCtx);
			await settleFor(() => seen.length === 1);
			assert.equal(seen.length, 1);
			assert.equal(seen[0]?.action, "resume");
			assert.equal(seen[0]?.id, "run-quota");
			assert.match(String(seen[0]?.message ?? ""), /quota window has reset/);
			await settleFor(() => {
				try {
					return (readJson(path.join(asyncRoot, "run-quota", "status.json")).quotaPause as Record<string, unknown>)?.autoResume !== undefined
						&& ((readJson(path.join(asyncRoot, "run-quota", "status.json")).quotaPause as Record<string, unknown>).autoResume as Record<string, unknown>).revivedRunId !== undefined;
				} catch { return false; }
			});
			const pause = readJson(path.join(asyncRoot, "run-quota", "status.json")).quotaPause as Record<string, unknown>;
			const marker = pause.autoResume as Record<string, unknown>;
			assert.equal(marker.claimedAt, NOW);
			assert.equal(marker.revivedRunId, "run-revived");
			assert.equal(typeof marker.firedAt, "number");
			assert.deepEqual(errors, []);
			// A restart scan sees the fired marker and never dispatches again.
			const seenAfterRestart: SubagentParamsLike[] = [];
			const restarted = createQuotaAutoResumeManager({
				launch: okLaunch("run-revived-again", seenAfterRestart),
				asyncDirRoot: asyncRoot,
				now: () => NOW + 600_000,
				heartbeatIntervalMs: 0,
				onError: (message) => { errors.push(message); },
			});
			managers.push(restarted);
			restarted.bindSession(stubCtx);
			assert.equal(await restarted.scanRuns("heartbeat"), 0);
			await settleFor(() => seenAfterRestart.length > 0, 250);
			assert.equal(seenAfterRestart.length, 0);
		} finally {
			for (const manager of managers) manager.stop();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("resumes a run paused by OpenRouter's relative retry_after_seconds, and leaves an unpinned pause alone", async () => {
		// End to end through the shape that broke: OpenRouter's 429 names no epoch, so the
		// parser alone decides whether this run ever fires. The second run is the same
		// failure as the old parser recorded it — no resetAt — and must never fire, which is
		// the negative control for the first.
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-quota-auto-resume-relative-"));
		let manager: { stop(): void } | undefined;
		try {
			const asyncRoot = path.join(root, "runs");
			const openRouter429 = '429 Too Many Requests: {"error":{"message":"Rate limit exceeded","code":429,"retry_after_seconds":2}}',
				decision = quotaWaitDecision(openRouter429, DEFAULT_QUOTA_MAX_WAIT_MS, NOW);
			assert.equal(decision.action, "pause");
			assert.equal(decision.action === "pause" ? decision.resetAt : undefined, NOW + 2_000, "the relative wait becomes a reset instant");
			writeJson(path.join(asyncRoot, "run-relative", "status.json"), pausedQuotaStatus("run-relative", root, { resetAt: decision.action === "pause" ? decision.resetAt : 0 }));
			writeJson(path.join(asyncRoot, "run-unpinned", "status.json"), pausedQuotaStatus("run-unpinned", root, {}));
			// Before the reset instant nothing is due, so the heartbeat has nothing to fire.
			assert.deepEqual((await findQuotaAutoResumeCandidates(asyncRoot, NOW)).candidates.map((candidate) => candidate.runId), []);
			const seen: SubagentParamsLike[] = [];
			manager = createQuotaAutoResumeManager({
				launch: okLaunch("run-revived", seen),
				asyncDirRoot: asyncRoot,
				now: () => NOW + 2_000,
				heartbeatIntervalMs: 0,
				onError: () => {},
			});
			manager.bindSession(stubCtx);
			await settleFor(() => seen.length === 1);
			assert.equal(seen.length, 1);
			assert.equal(seen[0]?.id, "run-relative", "the relatively-pinned run is the one revived");
			assert.equal(seen[0]?.action, "resume");
			const unpinned = (readJson(path.join(asyncRoot, "run-unpinned", "status.json")).quotaPause as Record<string, unknown>);
			assert.equal(unpinned.autoResume, undefined, "a pause with no reset is never auto-resumed");
			assert.deepEqual((await findQuotaAutoResumeCandidates(asyncRoot, NOW + 3_600_000)).candidates.map((candidate) => candidate.runId), [], "the claimed run and the unpinned run are both done here");
		} finally {
			manager?.stop();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("never fires action-required pauses or future resets", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-quota-auto-resume-never-"));
		let manager: { stop(): void } | undefined;
		try {
			const asyncRoot = path.join(root, "runs");
			writeJson(path.join(asyncRoot, "run-action", "status.json"), pausedQuotaStatus("run-action", root, {}));
			writeJson(path.join(asyncRoot, "run-future", "status.json"), pausedQuotaStatus("run-future", root, { resetAt: NOW + 3_600_000 }));
			writeJson(path.join(asyncRoot, "run-running", "status.json"), {
				...(pausedQuotaStatus("run-running", root, { resetAt: NOW - 1 }) as Record<string, unknown>),
				state: "running",
			});
			const seen: SubagentParamsLike[] = [];
			manager = createQuotaAutoResumeManager({
				launch: okLaunch("run-revived", seen),
				asyncDirRoot: asyncRoot,
				now: () => NOW,
				heartbeatIntervalMs: 0,
				onError: () => {},
			});
			manager.bindSession(stubCtx);
			assert.equal(await manager.scanRuns("heartbeat"), 0);
			await settleFor(() => seen.length > 0, 250);
			assert.equal(seen.length, 0);
			for (const runId of ["run-action", "run-future", "run-running"]) {
				const pause = readJson(path.join(asyncRoot, runId, "status.json")).quotaPause as Record<string, unknown>;
				assert.equal(pause.autoResume, undefined, runId);
			}
			assert.deepEqual((await findQuotaAutoResumeCandidates(asyncRoot, NOW)).candidates, []);
		} finally {
			manager?.stop();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("keeps the claim without a fired record when dispatch is refused, and never retries", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-quota-auto-resume-refused-"));
		let manager: { stop(): void } | undefined;
		try {
			const asyncRoot = path.join(root, "runs");
			writeJson(path.join(asyncRoot, "run-quota", "status.json"), pausedQuotaStatus("run-quota", root, { resetAt: NOW - 1 }));
			const seen: SubagentParamsLike[] = [];
			const errors: string[] = [];
			const refused: QuotaAutoResumeLaunch = async (params) => {
				seen.push(params);
				return { content: [{ type: "text", text: "Missing session file." }], isError: true, details: { mode: "management", results: [] } };
			};
			manager = createQuotaAutoResumeManager({
				launch: refused,
				asyncDirRoot: asyncRoot,
				now: () => NOW,
				heartbeatIntervalMs: 0,
				onError: (message) => { errors.push(message); },
			});
			manager.bindSession(stubCtx);
			await settleFor(() => seen.length === 1);
			assert.equal(seen.length, 1);
			await settleFor(() => {
				try {
					return (readJson(path.join(asyncRoot, "run-quota", "status.json")).quotaPause as Record<string, unknown>)?.autoResume !== undefined;
				} catch { return false; }
			});
			const marker = (readJson(path.join(asyncRoot, "run-quota", "status.json")).quotaPause as Record<string, unknown>).autoResume as Record<string, unknown>;
			assert.equal(marker.claimedAt, NOW);
			assert.equal(marker.revivedRunId, undefined);
			assert.equal(marker.firedAt, undefined);
			assert.equal(errors.length, 1);
			assert.equal(await manager.scanRuns("turn-boundary"), 0);
			assert.equal(seen.length, 1);
		} finally {
			manager?.stop();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("defers to a live session lease instead of double-launching", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-quota-auto-resume-lease-"));
		let manager: { stop(): void } | undefined;
		try {
			const asyncRoot = path.join(root, "runs");
			const leaseRoot = path.join(root, "leases");
			writeJson(path.join(asyncRoot, "run-quota", "status.json"), pausedQuotaStatus("run-quota", root, { resetAt: NOW - 1 }));
			const sessionFile = path.join(root, "run-quota.session.jsonl");
			const lease = acquireSessionLease({ sessionFile, runId: "run-manual-revival", sourceRunId: "run-quota" }, { rootDir: leaseRoot });
			try {
				const seen: SubagentParamsLike[] = [];
				const errors: string[] = [];
				manager = createQuotaAutoResumeManager({
					launch: okLaunch("run-auto", seen),
					asyncDirRoot: asyncRoot,
					sessionLeaseRoot: leaseRoot,
					now: () => NOW,
					heartbeatIntervalMs: 0,
					onError: (message) => { errors.push(message); },
				});
				manager.bindSession(stubCtx);
				await settleFor(() => errors.length > 0);
				assert.equal(seen.length, 0);
				const marker = (readJson(path.join(asyncRoot, "run-quota", "status.json")).quotaPause as Record<string, unknown>).autoResume as Record<string, unknown>;
				assert.equal(marker.deferredToLeaseOwner, "run-manual-revival");
				assert.equal(marker.revivedRunId, undefined);
				assert.match(errors[0] ?? "", /already revived by run 'run-manual-revival'/);
			} finally {
				lease.release();
			}
		} finally {
			manager?.stop();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("refuses manual resume of an already-auto-resumed run but allows it on a bare claim", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-quota-auto-resume-guard-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const resultsDir = path.join(root, "results");
			writeJson(path.join(asyncRoot, "run-fired", "status.json"), {
				...(pausedQuotaStatus("run-fired", root, { resetAt: NOW - 1 }) as Record<string, unknown>),
				quotaPause: { reason: "429 Too Many Requests", resetAt: NOW - 1, autoResume: { claimedAt: NOW - 2, firedAt: NOW - 1, revivedRunId: "run-revived" } },
			});
			assert.throws(
				() => resolveAsyncResumeTarget({ id: "run-fired" }, { asyncDirRoot: asyncRoot, resultsDir }),
				/already auto-resumed after the quota reset as run 'run-revived'/,
			);
			writeJson(path.join(asyncRoot, "run-claimed", "status.json"), {
				...(pausedQuotaStatus("run-claimed", root, { resetAt: NOW - 1 }) as Record<string, unknown>),
				quotaPause: { reason: "429 Too Many Requests", resetAt: NOW - 1, autoResume: { claimedAt: NOW - 1 } },
			});
			const target = resolveAsyncResumeTarget({ id: "run-claimed" }, { asyncDirRoot: asyncRoot, resultsDir });
			assert.equal(target.kind, "revive");
			assert.equal(target.runId, "run-claimed");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("claims exactly once under a repeated claim", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-quota-auto-resume-claim-"));
		try {
			const asyncDir = path.join(root, "runs", "run-quota");
			writeJson(path.join(asyncDir, "status.json"), pausedQuotaStatus("run-quota", root, { resetAt: NOW - 1 }));
			assert.equal(claimQuotaAutoResumeRun(asyncDir, NOW), true);
			assert.equal(claimQuotaAutoResumeRun(asyncDir, NOW + 1), false);
			recordQuotaAutoResumeFired(asyncDir, "run-revived", NOW + 2);
			const marker = (readJson(path.join(asyncDir, "status.json")).quotaPause as Record<string, unknown>).autoResume as Record<string, unknown>;
			assert.deepEqual(marker, { claimedAt: NOW, firedAt: NOW + 2, revivedRunId: "run-revived" });
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("names the quota cause in the resume follow-up", () => {
		assert.match(quotaAutoResumeMessage("429 Too Many Requests"), /429 Too Many Requests/);
		assert.match(quotaAutoResumeMessage("429 Too Many Requests"), /quota window has reset/);
	});

	it("stops the candidate scan at the entry cap", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-quota-auto-resume-cap-"));
		try {
			const asyncRoot = path.join(root, "runs");
			for (const runId of ["run-a", "run-b", "run-c"]) {
				writeJson(path.join(asyncRoot, runId, "status.json"), pausedQuotaStatus(runId, root, { resetAt: NOW - 1 }));
			}
			assert.equal((await findQuotaAutoResumeCandidates(asyncRoot, NOW)).candidates.length, 3);
			assert.equal((await findQuotaAutoResumeCandidates(asyncRoot, NOW, { maxEntries: 2 })).candidates.length, 2, "the scan stops at the cap");
			assert.equal((await findQuotaAutoResumeCandidates(asyncRoot, NOW, { maxEntries: 0 })).candidates.length, 0);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("keeps the event loop running while it scans a large async root", async () => {
		// The heartbeat sweep is a timer callback on the interactive thread: a synchronous
		// sweep of a real async root freezes the interface for the whole scan (item 171).
		// A 1 ms timer counts how often the loop got a turn while the scan ran.
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-quota-auto-resume-yield-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const padding = "x".repeat(20_000);
			const runs = 120;
			for (let i = 0; i < runs; i += 1) {
				const runId = `run-${String(i).padStart(4, "0")}`;
				writeJson(path.join(asyncRoot, runId, "status.json"), {
					...(pausedQuotaStatus(runId, root, { resetAt: NOW + 3_600_000 }) as Record<string, unknown>),
					padding,
				});
			}
			let ticks = 0;
			const ticker = setInterval(() => { ticks += 1; }, 1);
			let scanned: number;
			try {
				scanned = (await findQuotaAutoResumeCandidates(asyncRoot, NOW)).skipped;
			} finally {
				clearInterval(ticker);
			}
			assert.equal(scanned, 0, "the fixture records all parse cleanly");
			// A synchronous sweep blocks the whole scan: the timer ran zero times. This counts
			// turns of the loop, not wall-clock gaps, so a busy machine cannot fail it.
			assert.ok(ticks >= 3, `a 1 ms timer ran only ${ticks} time(s) during the scan, so the scan held the loop`);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("answers the same status record through the non-blocking reader", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-quota-auto-resume-reader-"));
		try {
			const asyncDir = path.join(root, "runs", "run-read");
			writeJson(path.join(asyncDir, "status.json"), pausedQuotaStatus("run-read", root, { resetAt: NOW - 1 }));
			assert.deepEqual(await readStatusAsync(asyncDir), readStatus(asyncDir));
			// A rewritten record is read again, not served from the cache: the size changes,
			// so the cached stat can no longer describe the file.
			writeJson(path.join(asyncDir, "status.json"), {
				...(pausedQuotaStatus("run-read", root, { resetAt: NOW - 1 }) as Record<string, unknown>),
				state: "complete",
				quotaPause: undefined,
			});
			assert.equal(readStatus(asyncDir)?.state, "complete");
			assert.equal((await readStatusAsync(asyncDir))?.state, "complete");
			assert.equal(await readStatusAsync(path.join(root, "runs", "absent")), null);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("collapses turn-boundary scans inside the minimum interval", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-quota-auto-resume-interval-"));
		let manager: { stop(): void } | undefined;
		let nowValue = NOW;
		try {
			const asyncRoot = path.join(root, "runs");
			writeJson(path.join(asyncRoot, "run-due-a", "status.json"), pausedQuotaStatus("run-due-a", root, { resetAt: NOW - 1 }));
			const seen: SubagentParamsLike[] = [];
			manager = createQuotaAutoResumeManager({
				launch: okLaunch("run-revived", seen),
				asyncDirRoot: asyncRoot,
				now: () => nowValue,
				heartbeatIntervalMs: 0,
				minScanIntervalMs: 60_000,
				onError: () => {},
			});
			manager.bindSession(stubCtx);
			await settleFor(() => seen.length === 1);
			assert.equal(seen[0]?.id, "run-due-a");
			// A second run becomes due, but a turn-boundary scan inside the interval collapses.
			writeJson(path.join(asyncRoot, "run-due-b", "status.json"), pausedQuotaStatus("run-due-b", root, { resetAt: NOW - 1 }));
			assert.equal(await manager.scanRuns("turn-boundary"), 0);
			await new Promise((resolve) => setTimeout(resolve, 50));
			assert.equal(seen.length, 1, "the collapsed scan dispatches nothing");
			// Past the interval the next scan picks the due run up.
			nowValue = NOW + 61_000;
			assert.equal(await manager.scanRuns("turn-boundary"), 1);
			await settleFor(() => seen.length === 2);
			assert.equal(seen[1]?.id, "run-due-b");
		} finally {
			manager?.stop();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("caps the runs examined per manager scan", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-quota-auto-resume-manager-cap-"));
		let manager: { stop(): void } | undefined;
		try {
			const asyncRoot = path.join(root, "runs");
			writeJson(path.join(asyncRoot, "run-due-a", "status.json"), pausedQuotaStatus("run-due-a", root, { resetAt: NOW - 1 }));
			writeJson(path.join(asyncRoot, "run-due-b", "status.json"), pausedQuotaStatus("run-due-b", root, { resetAt: NOW - 1 }));
			const seen: SubagentParamsLike[] = [];
			manager = createQuotaAutoResumeManager({
				launch: okLaunch("run-revived", seen),
				asyncDirRoot: asyncRoot,
				now: () => NOW,
				heartbeatIntervalMs: 0,
				minScanIntervalMs: 0,
				maxScanEntries: 1,
				onError: () => {},
			});
			manager.bindSession(stubCtx);
			await settleFor(() => seen.length === 1);
			await new Promise((resolve) => setTimeout(resolve, 100));
			assert.equal(seen.length, 1, "the startup scan examines only the first entry");
		} finally {
			manager?.stop();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
