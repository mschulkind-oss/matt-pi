import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { writeAsyncResultFile, writePendingAsyncResultFile } from "../../src/runs/background/result-files.ts";
import { finalizeProcessTerminal, initializeProcessTerminal, processTerminalPath, readProcessTerminal, writeProcessTerminalCandidate } from "../../src/runs/background/process-terminal.ts";
import { checkPidLiveness, checkRecordedPidLiveness, checkRunnerLiveness, reconcileAsyncRun, reconcileOrphanedAsyncRuns } from "../../src/runs/background/stale-run-reconciler.ts";
import { deliverInterruptRequest, deliverStopRequest, deliverTimeoutRequest, interruptRequestPath, timeoutRequestPath, stopRequestsDir } from "../../src/runs/background/control-channel.ts";
import { summarizeAsyncStatus } from "../../src/runs/background/async-status.ts";

function tempRoot(prefix: string): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function readStatusState(asyncDir: string): string {
	return (JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8")) as { state: string }).state;
}

function writeStatus(asyncDir: string, status: Record<string, unknown>): void {
	fs.mkdirSync(asyncDir, { recursive: true });
	fs.writeFileSync(path.join(asyncDir, "status.json"), JSON.stringify(status, null, 2), "utf-8");
}

function errno(code: string): NodeJS.ErrnoException {
	const error = new Error(code) as NodeJS.ErrnoException;
	error.code = code;
	return error;
}

describe("async stale-run reconciliation", () => {
	it("never signals a recycled PID while reconciling or controlling a retained stale record", () => {
		const root = tempRoot("pi-retained-recycled-pid-");
		try {
			const asyncDir = path.join(root, "retained-run");
			const resultsDir = path.join(root, "results");
			writeStatus(asyncDir, {
				lifecycleArtifactVersion: 3, runId: "retained-run", sessionId: "retained-session",
				mode: "single", state: "running", pid: 4242, startedAt: 1000, lastUpdate: 1000,
				processTerminal: { version: 1, state: "pending", runId: "retained-run", runnerProcessInstanceId: "old-runner" },
				steps: [{ agent: "worker", status: "running" }],
			});
			const calls: Array<{ pid: number; signal?: NodeJS.Signals | 0 }> = [];
			const kill = (pid: number, signal?: NodeJS.Signals | 0) => { calls.push({ pid, signal }); return true; };
			const repaired = reconcileAsyncRun(asyncDir, { resultsDir, now: () => 1000 + 25 * 60 * 60 * 1000, kill });
			assert.equal(repaired.status?.state, "failed");
			assert.equal(repaired.status?.processTerminal?.state, "unknown");
			assert.match(repaired.message ?? "", /PID ownership is unverified/);
			const input = { asyncDir, pid: 4242, signal: "SIGTERM" as const, kill };
			deliverInterruptRequest(input);
			deliverTimeoutRequest(input);
			deliverStopRequest(input);
			assert.deepEqual(calls, [{ pid: 4242, signal: 0 }]);
			assert.ok(fs.existsSync(interruptRequestPath(asyncDir)));
			assert.ok(fs.existsSync(timeoutRequestPath(asyncDir)));
			assert.equal(fs.readdirSync(stopRequestsDir(asyncDir)).length, 1);
			// Terminal retained status no longer even probes the recycled PID.
			reconcileAsyncRun(asyncDir, { resultsDir, kill });
			assert.deepEqual(calls, [{ pid: 4242, signal: 0 }]);
		} finally { fs.rmSync(root, { recursive: true, force: true }); }
	});

	it("classifies pid liveness without treating EPERM as dead", () => {
		assert.equal(checkPidLiveness(process.pid), "alive");
		assert.equal(checkPidLiveness(2_147_483_647, () => true), "alive");
		assert.equal(checkPidLiveness(123, () => { throw errno("ESRCH"); }), "dead");
		assert.equal(checkPidLiveness(123, () => { throw errno("EPERM"); }), "unknown");
		assert.equal(checkPidLiveness(123, () => { throw new Error("boom"); }), "unknown");
	});

	it("treats a pid saved under another boot as dead without probing, only when the pid namespaces are comparable", () => {
		const noProbe = () => { throw new Error("the pid must not be probed"); };
		const alive = () => true;
		const cases = [
			{ name: "other boot, same scope", recorded: { pidNamespaceScope: "pid:[1]", bootId: "boot-a" }, observed: { observedScope: "pid:[1]", observedBootId: "boot-b" }, kill: noProbe, expected: "dead" },
			{ name: "other boot, neither has a scope", recorded: { bootId: "boot-a" }, observed: { observedScope: undefined, observedBootId: "boot-b" }, kill: noProbe, expected: "dead" },
			{ name: "other boot, record scope differs", recorded: { pidNamespaceScope: "pid:[1]", bootId: "boot-a" }, observed: { observedScope: "pid:[2]", observedBootId: "boot-b" }, kill: () => { throw errno("ESRCH"); }, expected: "unknown" },
			{ name: "other boot, only the observer has a scope", recorded: { bootId: "boot-a" }, observed: { observedScope: "pid:[1]", observedBootId: "boot-b" }, kill: alive, expected: "alive" },
			{ name: "same boot, live pid", recorded: { pidNamespaceScope: "pid:[1]", bootId: "boot-a" }, observed: { observedScope: "pid:[1]", observedBootId: "boot-a" }, kill: alive, expected: "alive" },
			{ name: "record has no boot id", recorded: { pidNamespaceScope: "pid:[1]" }, observed: { observedScope: "pid:[1]", observedBootId: "boot-b" }, kill: alive, expected: "alive" },
			{ name: "observer has no boot id", recorded: { pidNamespaceScope: "pid:[1]", bootId: "boot-a" }, observed: { observedScope: "pid:[1]", observedBootId: undefined }, kill: alive, expected: "alive" },
		];
		for (const testCase of cases) {
			assert.equal(checkRecordedPidLiveness({ pid: 4242, ...testCase.recorded }, { ...testCase.observed, kill: testCase.kill }), testCase.expected, testCase.name);
		}
	});

	it("marks a workflow whose Pi process is dead owner-exited, and no other repair", () => {
		const root = tempRoot("pi-stale-run-owner-exited-");
		try {
			const resultsDir = path.join(root, "results");
			const workflowStatus = (runId: string, extra: Record<string, unknown> = {}) => ({
				runId,
				sessionId: "session-owner",
				mode: "workflow",
				state: "running",
				pid: 4242,
				pidNamespaceScope: "pid:[same]",
				bootId: "boot-now",
				startedAt: 1000,
				lastUpdate: 1000,
				steps: [{ agent: "echo", status: "running", startedAt: 1000, workflowKey: "stage2" }],
				workflow: { trace: [], emits: [], console: [], scriptDigest: "digest" },
				...extra,
			});
			const reconcile = (runId: string, status: Record<string, unknown>, options: Parameters<typeof reconcileAsyncRun>[1]) => {
				const asyncDir = path.join(root, runId);
				writeStatus(asyncDir, status);
				const result = reconcileAsyncRun(asyncDir, { resultsDir, pidNamespaceScope: () => "pid:[same]", bootId: () => "boot-now", now: () => 2000, ...options });
				return { result, status: JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8")) };
			};
			const ownerExitedMessage = (runId: string) => `The Pi process (PID 4242) that ran workflow ${runId} exited before the workflow finished. Marked run failed by stale-run reconciliation. Its finished children are kept.`;

			const dead = reconcile("wf-dead", workflowStatus("wf-dead"), { kill: () => { throw errno("ESRCH"); } });
			assert.equal(dead.result.repaired, true);
			assert.equal(dead.status.state, "failed");
			assert.equal(dead.status.workflow.stopCause, "owner-exited");
			assert.equal(dead.status.workflow.scriptDigest, "digest");
			// When the dead owner last updated it, not the repair time, and the stop cause in the result.
			assert.equal(dead.status.workflow.ownerExitedAt, 1000);
			assert.equal(dead.status.endedAt, 2000);
			assert.deepEqual(JSON.parse(fs.readFileSync(path.join(resultsDir, "wf-dead.json"), "utf-8")).workflow, { stopCause: "owner-exited" });
			const neverUpdated = reconcile("wf-never-updated", workflowStatus("wf-never-updated", { lastUpdate: undefined, startedAt: 900 }), { kill: () => { throw errno("ESRCH"); } });
			assert.equal(neverUpdated.status.workflow.ownerExitedAt, 900);
			assert.equal(JSON.parse(fs.readFileSync(path.join(resultsDir, "wf-dead.json"), "utf-8")).summary, ownerExitedMessage("wf-dead"));

			const rebooted = reconcile("wf-rebooted", workflowStatus("wf-rebooted", { bootId: "boot-before" }), { kill: () => { throw new Error("the pid must not be probed"); } });
			assert.equal(rebooted.status.workflow.stopCause, "owner-exited");

			const alive = reconcile("wf-alive", workflowStatus("wf-alive"), { kill: () => true });
			assert.equal(alive.result.repaired, false);
			assert.equal(alive.status.workflow.stopCause, undefined);

			const staleAlive = reconcile("wf-stale-alive", workflowStatus("wf-stale-alive"), { kill: () => true, staleAlivePidMs: 500 });
			assert.equal(staleAlive.status.state, "failed");
			assert.equal(staleAlive.status.workflow.stopCause, undefined);
			assert.match(staleAlive.result.message ?? "", /^Async runner PID 4242 is still live; status has not updated/);

			// A record from another PID namespace is not condemned by silence: its pid cannot be probed
			// here, and only a free runner lease proves the holder gone (see the lease verdicts below).
			const staleUnknown = reconcile("wf-stale-unknown", workflowStatus("wf-stale-unknown", { pidNamespaceScope: "pid:[container]" }), { kill: () => { throw errno("ESRCH"); }, staleAlivePidMs: 500 });
			assert.equal(staleUnknown.result.repaired, false);
			assert.equal(staleUnknown.status.workflow.stopCause, undefined);

			const { workflow: _workflow, ...singleStatus } = workflowStatus("single-dead", { mode: "single" });
			const single = reconcile("single-dead", singleStatus, { kill: () => { throw errno("ESRCH"); } });
			assert.equal(single.status.workflow, undefined);
			assert.equal(single.result.message, "Async runner process 4242 exited or disappeared before writing a result. Marked run failed by stale-run reconciliation.");

			// An owning session's repair adopts its completion owner, so it can deliver the notice; only an owner-exited workflow does.
			const deadPid = () => { throw errno("ESRCH"); };
			const resultOwner = (runId: string) => JSON.parse(fs.readFileSync(path.join(resultsDir, `${runId}.json`), "utf-8")).completionOwnerId;
			const adopted = reconcile("wf-adopted", workflowStatus("wf-adopted", { completionOwnerId: "dead-process" }), { kill: deadPid, adoptCompletionOwnerId: "this-process" });
			assert.equal(adopted.status.completionOwnerId, "this-process");
			assert.equal(resultOwner("wf-adopted"), "this-process");
			// A repair where no owning session adopts it leaves its notice to whichever session owns the run.
			const elsewhere = reconcile("wf-elsewhere", workflowStatus("wf-elsewhere", { completionOwnerId: "dead-process" }), { kill: deadPid });
			assert.equal(elsewhere.status.completionOwnerId, "owning-session");
			assert.equal(resultOwner("wf-elsewhere"), "owning-session");
			const singleKept = reconcile("single-kept", { ...singleStatus, runId: "single-kept", completionOwnerId: "dead-process" }, { kill: deadPid, adoptCompletionOwnerId: "this-process" });
			assert.equal(singleKept.status.completionOwnerId, "dead-process");
			assert.equal(resultOwner("single-kept"), "dead-process");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("repairs a recent Linux zombie only with a verified PID namespace", { skip: process.platform !== "linux", timeout: 10_000 }, async () => {
		const root = tempRoot("pi-stale-run-zombie-");
		const script = String.raw`
			const { spawn } = require("node:child_process");
			const fs = require("node:fs");
			const child = spawn(process.execPath, ["-e", 'process.title = "pi) zombie"; process.exit(0);'], { stdio: "ignore" });
			process.stdout.write(String(child.pid) + "\n");
			// Keep libuv from reaping the child until the test releases stdin.
			fs.readSync(0, Buffer.alloc(1), 0, 1, null);
		`;
		const parent = spawn(process.execPath, ["--eval", script], { stdio: ["pipe", "pipe", "pipe"] });
		const closed = once(parent, "close");
		parent.stdin.on("error", () => {});
		try {
			const [output] = await once(parent.stdout, "data", { signal: AbortSignal.timeout(5_000) });
			const pid = Number(String(output).trim());
			assert.ok(Number.isSafeInteger(pid) && pid > 0);
			let stat = "";
			const deadline = Date.now() + 5_000;
			while (Date.now() < deadline) {
				stat = fs.readFileSync(`/proc/${pid}/stat`, "utf-8");
				if (stat[stat.lastIndexOf(") ") + 2] === "Z") break;
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			assert.match(stat, /\(pi\) zombie\) Z /);
			assert.equal(process.kill(pid, 0), true);
			assert.equal(checkPidLiveness(pid, process.kill, true), "dead");
			const scope = fs.readlinkSync("/proc/self/ns/pid", "utf-8").trim();
			const now = Date.now();
			const resultsDir = path.join(root, "results");
			for (const scenario of [
				{ name: "matching", recorded: scope, observed: scope, immediate: true },
				{ name: "missing-recorded", recorded: undefined, observed: scope, immediate: false },
				{ name: "different", recorded: "pid:[other]", observed: scope, immediate: false },
				{ name: "missing-observed", recorded: scope, observed: undefined, immediate: false },
				{ name: "both-missing", recorded: undefined, observed: undefined, immediate: false },
			]) {
				const runId = `run-zombie-${scenario.name}`;
				const asyncDir = path.join(root, runId);
				writeStatus(asyncDir, {
					runId, sessionId: "zombie-session", mode: "single", state: "running", pid,
					...(scenario.recorded !== undefined ? { pidNamespaceScope: scenario.recorded } : {}),
					startedAt: now - 100, lastUpdate: now - 100,
					steps: [{ agent: "worker", status: "running", startedAt: now - 100 }],
				});
				const options = { resultsDir, pidNamespaceScope: () => scenario.observed, now: () => now };
				const repaired = reconcileAsyncRun(asyncDir, options);
				assert.equal(repaired.repaired, scenario.immediate, scenario.name);
				assert.equal(repaired.status?.state, scenario.immediate ? "failed" : "running", scenario.name);
				const resultPath = path.join(resultsDir, `${runId}.json`);
				assert.equal(fs.existsSync(resultPath), scenario.immediate, scenario.name);
				if (!scenario.immediate) {
					// A differing recorded scope names a namespace this process is not in, so its
					// silence proves nothing: only a free lease (no process holds it) may condemn it.
					// Every other case keeps the unverified-PID wording and its own stale window.
					const stale = reconcileAsyncRun(asyncDir, {
						...options,
						...(scenario.name === "different" ? { runnerLease: () => "free" as const } : {}),
						staleAlivePidMs: 1000,
						staleMismatchedPidMs: 1000,
						now: () => now + 2000,
					});
					assert.equal(stale.repaired, true, scenario.name);
					assert.equal(stale.status?.state, "failed", scenario.name);
					assert.match(stale.message ?? "", scenario.name === "different"
						? /lease is free, so no process holds it.*status has not updated for 2100ms/
						: /status has not updated for 2100ms.*PID ownership is unverified/);
				}
				const receipt = fs.readFileSync(resultPath, "utf-8");
				assert.equal(JSON.parse(receipt).state, "failed");
				assert.equal(reconcileAsyncRun(asyncDir, options).repaired, false);
				assert.equal(fs.readFileSync(resultPath, "utf-8"), receipt);
			}
			assert.equal(checkPidLiveness(pid), "alive", "unscoped callers retain signal-only probing");
		} finally {
			parent.stdin.end("reap");
			await closed;
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("keeps a run whose runner holds the lease while its recorded PID namespace differs", () => {
		const root = tempRoot("pi-stale-run-pid-namespace-");
		try {
			const asyncDir = path.join(root, "run-live");
			writeStatus(asyncDir, {
				runId: "run-live",
				mode: "single",
				state: "running",
				pid: 1404,
				pidNamespaceScope: "pid:[4026533243]",
				startedAt: 1000,
				lastUpdate: 1000,
				steps: [{ agent: "reviewer", status: "running", startedAt: 1000 }],
			});

			// The record was written in one jail launch, this observer runs in the next: the pid is
			// invisible here, but the runner still holds its lease, so it is alive and must stay so
			// however long its status has been quiet.
			const stale = reconcileAsyncRun(asyncDir, {
				kill: () => { throw errno("ESRCH"); },
				pidNamespaceScope: () => "pid:[4026532691]",
				runnerLease: () => "held",
				staleMismatchedPidMs: 5000,
				now: () => 7000,
			});

			assert.equal(stale.repaired, false);
			assert.equal(stale.status?.state, "running");
			assert.equal(JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8")).state, "running");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("never condemns a namespace-mismatched run on silence alone", () => {
		const root = tempRoot("pi-stale-run-pid-namespace-restart-");
		try {
			const resultsDir = path.join(root, "results");
			const asyncDir = path.join(root, "run-orphaned");
			const lastUpdate = 1791649328799;
			writeStatus(asyncDir, {
				lifecycleArtifactVersion: 3,
				runId: "run-orphaned",
				sessionId: "session-current",
				mode: "single",
				state: "running",
				pid: 372726,
				pidNamespaceScope: "pid:[4026532661]",
				startedAt: lastUpdate - 600_000,
				lastUpdate,
				processTerminal: { version: 1, state: "pending", runId: "run-orphaned", runnerProcessInstanceId: "old-runner" },
				steps: [{ agent: "worker", status: "running", startedAt: lastUpdate - 600_000 }],
			});

			// No lease, a pid in a namespace this process is not in, and two minutes of silence:
			// none of that proves the runner dead, so the run stays in flight. A pid that cannot be
			// probed is not a corpse, and silence is not a proof of death.
			for (const now of [lastUpdate + 5_000, lastUpdate + 120_000, lastUpdate + 86_400_000]) {
				const result = reconcileAsyncRun(asyncDir, {
					resultsDir,
					kill: () => { throw errno("ESRCH"); },
					pidNamespaceScope: () => "pid:[4026532647]",
					now: () => now,
				});
				assert.equal(result.repaired, false, `cannot prove dead at +${now - lastUpdate}ms`);
				assert.equal(result.status?.state, "running");
			}
			assert.equal(fs.existsSync(path.join(resultsDir, "run-orphaned.json")), false);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("repairs a namespace-mismatched run once its lease is free and it has been silent past the window", () => {
		const root = tempRoot("pi-stale-run-lease-free-");
		try {
			const resultsDir = path.join(root, "results");
			const asyncDir = path.join(root, "run-gone");
			const lastUpdate = 1791649328799;
			writeStatus(asyncDir, {
				lifecycleArtifactVersion: 3,
				runId: "run-gone",
				sessionId: "session-current",
				mode: "single",
				state: "running",
				pid: 372726,
				pidNamespaceScope: "pid:[4026532661]",
				startedAt: lastUpdate - 600_000,
				lastUpdate,
				processTerminal: { version: 1, state: "pending", runId: "run-gone", runnerProcessInstanceId: "old-runner" },
				steps: [{ agent: "worker", status: "running", startedAt: lastUpdate - 600_000 }],
			});

			const recent = reconcileAsyncRun(asyncDir, {
				resultsDir,
				kill: () => { throw errno("ESRCH"); },
				pidNamespaceScope: () => "pid:[4026532647]",
				runnerLease: () => "free",
				now: () => lastUpdate + 5_000,
			});
			assert.equal(recent.repaired, false, "a lease freed 5 s ago gets the same grace as a quiet run");

			const orphaned = reconcileAsyncRun(asyncDir, {
				resultsDir,
				kill: () => { throw errno("ESRCH"); },
				pidNamespaceScope: () => "pid:[4026532647]",
				runnerLease: () => "free",
				now: () => lastUpdate + 120_000,
			});
			assert.equal(orphaned.repaired, true);
			assert.equal(orphaned.status?.state, "failed");
			assert.equal(orphaned.status?.endedAt, lastUpdate + 120_000);
			assert.match(orphaned.message ?? "", /runner lease .*is free, so no process holds it/);
			assert.ok(fs.existsSync(path.join(resultsDir, "run-gone.json")), "the parent can be woken by the recovered failure");
			assert.equal(reconcileAsyncRun(asyncDir, { resultsDir, pidNamespaceScope: () => "pid:[4026532647]", now: () => lastUpdate + 180_000 }).repaired, false);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("treats a live pid that started after the record's last write as a recycled pid", { skip: process.platform !== "linux" ? "the process start identity needs /proc" : undefined }, () => {
		const root = tempRoot("pi-stale-run-recycled-pid-");
		try {
			const resultsDir = path.join(root, "results");
			const asyncDir = path.join(root, "run-recycled");
			const lastWrite = Date.now() - 30 * 60_000;
			// This test process is alive and in the same namespace, so a pid-existence probe answers
			// "alive": only the identity proves the runner that wrote this record is gone.
			const recorded = {
				runId: "run-recycled",
				pid: process.pid,
				pidNamespaceScope: "pid:[same]",
				startedAt: lastWrite - 60_000,
				lastUpdate: lastWrite,
				processTerminal: { version: 1 as const, state: "pending" as const, runId: "run-recycled", runnerProcessInstanceId: "runner-from-previous-boot" },
			};
			writeStatus(asyncDir, {
				lifecycleArtifactVersion: 3,
				sessionId: "session-current",
				completionOwnerId: "owner-current",
				mode: "single",
				state: "running",
				steps: [{ agent: "worker", status: "running", startedAt: lastWrite - 60_000 }],
				...recorded,
			});
			const options = { resultsDir, pidNamespaceScope: () => "pid:[same]" };
			assert.equal(checkRunnerLiveness(recorded, { observedScope: "pid:[same]" }), "recycled");

			const repaired = reconcileAsyncRun(asyncDir, options);
			assert.equal(repaired.repaired, true);
			assert.equal(repaired.status?.state, "failed");
			assert.equal(repaired.status?.processTerminal?.state, "unknown");
			assert.equal(repaired.status?.processTerminal?.reason, "stale-repair");
			assert.match(repaired.message ?? "", /pid was recycled/);
			assert.match(repaired.message ?? "", /runner instance runner-from-previous-boot is not observable/);
			assert.equal(repaired.status?.endedAt !== undefined, true);
			assert.equal(repaired.status?.steps?.[0]?.status, "failed", "the step clock stops with the run");
			assert.equal(repaired.status?.steps?.[0]?.activityState, undefined);
			assert.ok(fs.existsSync(path.join(resultsDir, "run-recycled.json")), "the parent can be woken by the recovered failure");
			assert.equal(reconcileAsyncRun(asyncDir, options).repaired, false, "the repair is idempotent");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("keeps a live runner that wrote recently running", { skip: process.platform !== "linux" ? "the process start identity needs /proc" : undefined }, () => {
		const root = tempRoot("pi-stale-run-live-identity-");
		try {
			const asyncDir = path.join(root, "run-live-identity");
			writeStatus(asyncDir, {
				runId: "run-live-identity",
				mode: "single",
				state: "running",
				pid: process.pid,
				pidNamespaceScope: "pid:[same]",
				startedAt: Date.now() - 60_000,
				lastUpdate: Date.now(),
				steps: [{ agent: "worker", status: "running", startedAt: Date.now() - 60_000 }],
			});
			const result = reconcileAsyncRun(asyncDir, { pidNamespaceScope: () => "pid:[same]" });
			assert.equal(result.repaired, false);
			assert.equal(result.status?.state, "running");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("sweeps every non-terminal record once and repairs nothing twice", { skip: process.platform !== "linux" ? "the process start identity needs /proc" : undefined }, async () => {
		const root = tempRoot("pi-stale-run-sweep-");
		try {
			const resultsDir = path.join(root, "results");
			const stale = Date.now() - 30 * 60_000;
			writeStatus(path.join(root, "run-corpse"), {
				lifecycleArtifactVersion: 3, runId: "run-corpse", sessionId: "session-previous", mode: "single", state: "running",
				pid: process.pid, pidNamespaceScope: "pid:[same]", startedAt: stale - 60_000, lastUpdate: stale,
				processTerminal: { version: 1, state: "pending", runId: "run-corpse", runnerProcessInstanceId: "runner-from-previous-boot" },
				steps: [{ agent: "worker", status: "running", startedAt: stale - 60_000 }],
			});
			writeStatus(path.join(root, "run-live"), {
				runId: "run-live", sessionId: "session-current", mode: "single", state: "running",
				pid: process.pid, pidNamespaceScope: "pid:[same]", startedAt: Date.now() - 1_000, lastUpdate: Date.now(),
				steps: [{ agent: "worker", status: "running", startedAt: Date.now() - 1_000 }],
			});
			writeStatus(path.join(root, "run-finished"), { runId: "run-finished", sessionId: "session-current", mode: "single", state: "complete", startedAt: 1, endedAt: 2, steps: [] });
			fs.mkdirSync(path.join(root, ".active-runs"), { recursive: true });
			fs.mkdirSync(path.join(root, "no-status"), { recursive: true });
			const options = { resultsDir, pidNamespaceScope: () => "pid:[same]" };
			assert.deepEqual(await reconcileOrphanedAsyncRuns(root, options), { scanned: 2, repaired: 1 });
			assert.equal(readStatusState(path.join(root, "run-corpse")), "failed");
			assert.equal(readStatusState(path.join(root, "run-live")), "running");
			assert.equal(readStatusState(path.join(root, "run-finished")), "complete", "a terminal record is not scanned");
			assert.deepEqual(await reconcileOrphanedAsyncRuns(root, options), { scanned: 1, repaired: 0 }, "the second sweep repairs nothing");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("keeps a namespaced run live while its own heartbeat is fresh", () => {
		const root = tempRoot("pi-stale-run-pid-namespace-heartbeat-");
		try {
			const asyncDir = path.join(root, "run-beating");
			writeStatus(asyncDir, {
				runId: "run-beating",
				mode: "single",
				state: "running",
				pid: 1404,
				pidNamespaceScope: "pid:[runner]",
				startedAt: 1000,
				lastUpdate: 1000,
				heartbeatAt: 599_000,
				steps: [{ agent: "reviewer", status: "running", startedAt: 1000 }],
			});

			const result = reconcileAsyncRun(asyncDir, {
				kill: () => { throw errno("ESRCH"); },
				pidNamespaceScope: () => "pid:[observer]",
				now: () => 600_000,
			});

			assert.equal(result.repaired, false);
			assert.equal(result.status?.state, "running");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("does not repair a recent namespaced run from an observer without a PID namespace", () => {
		const root = tempRoot("pi-stale-run-pid-namespace-unknown-");
		try {
			const asyncDir = path.join(root, "run-dead");
			writeStatus(asyncDir, {
				runId: "run-dead",
				mode: "single",
				state: "running",
				pid: 1404,
				pidNamespaceScope: "pid:[runner]",
				startedAt: 1000,
				lastUpdate: 1000,
				steps: [{ agent: "reviewer", status: "running", startedAt: 1000 }],
			});

			const result = reconcileAsyncRun(asyncDir, {
				kill: () => { throw errno("ESRCH"); },
				pidNamespaceScope: () => undefined,
				now: () => 2000,
			});

			assert.equal(result.repaired, false);
			assert.equal(result.status?.state, "running");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("marks a dead runner failed and writes exactly one completion result", () => {
		const root = tempRoot("pi-stale-run-");
		try {
			const asyncDir = path.join(root, "run-dead");
			const resultsDir = path.join(root, "results");
			writeStatus(asyncDir, {
				lifecycleArtifactVersion: 3,
				runId: "run-dead",
				sessionId: "session-current",
				completionOwnerId: "owner-current",
				completionOwnerProcess: { pid: 4321, bootId: "boot-a" },
				mode: "single",
				state: "running",
				pid: 12345,
				pidNamespaceScope: "pid:[same]",
				processTerminal: { version: 1, state: "pending", runId: "run-dead", runnerProcessInstanceId: "runner-dead" },
				startedAt: 1000,
				lastUpdate: 1000,
				currentStep: 0,
				steps: [{ agent: "scout", status: "running", startedAt: 1000, contextOverflow: true }],
			});

			const result = reconcileAsyncRun(asyncDir, {
				resultsDir,
				kill: () => { throw errno("ESRCH"); },
				pidNamespaceScope: () => "pid:[same]",
				now: () => 2000,
			});

			assert.equal(result.repaired, true);
			assert.equal(result.status?.state, "failed");
			assert.match(result.message ?? "", /process 12345 exited or disappeared/);
			const status = JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8"));
			assert.equal(status.state, "failed");
			assert.equal(status.sessionId, "session-current");
			assert.equal(status.completionOwnerId, "owner-current");
			assert.equal(status.steps[0].status, "failed");
			assert.match(status.steps[0].error, /process 12345 exited or disappeared/);
			const resultJson = JSON.parse(fs.readFileSync(path.join(resultsDir, "run-dead.json"), "utf-8"));
			assert.equal(resultJson.success, false);
			assert.equal(resultJson.sessionId, "session-current");
			assert.equal(resultJson.completionOwnerId, "owner-current");
			assert.deepEqual(resultJson.completionOwnerProcess, { pid: 4321, bootId: "boot-a" });
			assert.equal(resultJson.state, "failed");
			assert.equal(resultJson.exitCode, 1);
			assert.equal(resultJson.results[0].contextOverflow, true);
			assert.match(resultJson.summary, /process 12345 exited or disappeared/);
			assert.match(fs.readFileSync(path.join(asyncDir, "events.jsonl"), "utf-8"), /subagent\.run\.repaired_stale/);

			const resultText = fs.readFileSync(path.join(resultsDir, "run-dead.json"), "utf-8");
			const second = reconcileAsyncRun(asyncDir, {
				resultsDir,
				kill: () => { throw errno("ESRCH"); },
				now: () => 3000,
			});
			assert.equal(second.repaired, false);
			assert.equal(fs.readFileSync(path.join(resultsDir, "run-dead.json"), "utf-8"), resultText);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("keeps a dead workflow child's workflow identity in its repaired result", () => {
		const root = tempRoot("pi-stale-run-");
		try {
			const asyncDir = path.join(root, "run-child");
			const resultsDir = path.join(root, "results");
			writeStatus(asyncDir, {
				runId: "run-child",
				sessionId: "session-current",
				parentWorkflowRunId: "workflow-1",
				workflowKey: "memory",
				mode: "single",
				state: "running",
				pid: 12345,
				startedAt: 1000,
				lastUpdate: 1000,
				steps: [{ agent: "worker", status: "running", startedAt: 1000 }],
			});

			reconcileAsyncRun(asyncDir, { resultsDir, kill: () => { throw errno("ESRCH"); }, now: () => 2000 });

			const resultJson = JSON.parse(fs.readFileSync(path.join(resultsDir, "run-child.json"), "utf-8"));
			assert.equal(resultJson.state, "failed");
			assert.equal(resultJson.parentWorkflowRunId, "workflow-1");
			assert.equal(resultJson.workflowKey, "memory");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("reports the observed runner exit code and signal when a killed runner left no result", () => {
		const root = tempRoot("pi-stale-run-killed-");
		try {
			const asyncDir = path.join(root, "run-killed");
			const resultsDir = path.join(root, "results");
			writeStatus(asyncDir, {
				lifecycleArtifactVersion: 3,
				runId: "run-killed",
				sessionId: "session-current",
				mode: "single",
				state: "running",
				pid: 4242,
				startedAt: 1000,
				lastUpdate: 1000,
				currentStep: 0,
				steps: [{ agent: "worker", status: "running", startedAt: 1000 }],
			});
			initializeProcessTerminal(asyncDir, "run-killed", "runner-killed");
			const proof = finalizeProcessTerminal(asyncDir, "run-killed", { processInstanceId: "runner-killed", closeObservedAt: 1500, exitCode: null, signal: "SIGKILL" });
			assert.equal(proof.state, "unknown");

			reconcileAsyncRun(asyncDir, { resultsDir, kill: () => { throw errno("ESRCH"); }, now: () => 2000 });

			const resultJson = JSON.parse(fs.readFileSync(path.join(resultsDir, "run-killed.json"), "utf-8"));
			assert.equal(resultJson.state, "failed");
			assert.match(resultJson.summary, /Async runner process 4242 exited with code none \(signal SIGKILL\) before writing a result/);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("records a finished run's pending proof as unknown once its unwatched runner is dead, without hiding a close the launching Pi observes", () => {
		const root = tempRoot("pi-stale-run-unobserved-exit-");
		try {
			const resultsDir = path.join(root, "results");
			const finishedRun = (runId: string) => {
				const asyncDir = path.join(root, runId);
				writeStatus(asyncDir, {
					lifecycleArtifactVersion: 3,
					runId,
					mode: "single",
					state: "complete",
					pid: 4242,
					startedAt: 1000,
					lastUpdate: 1500,
					endedAt: 1500,
					processTerminal: { version: 1, state: "pending", runId, runnerProcessInstanceId: `${runId}-runner` },
					steps: [{ agent: "worker", status: "complete" }],
				});
				initializeProcessTerminal(asyncDir, runId, `${runId}-runner`);
				writeProcessTerminalCandidate(asyncDir, {
					version: 1,
					runId,
					runnerProcessInstanceId: `${runId}-runner`,
					expectedWriters: { "0": 1 },
					writers: { "0": [{ processInstanceId: "writer-1", kind: "pi-writer", attempt: 0, closeObservedAt: 1400, exitCode: 0, signal: null, processTree: { state: "observed", mechanism: "posix-process-group", processGroupId: 123, verifiedAt: 1450 } }] },
				});
				return asyncDir;
			};
			const close = (asyncDir: string) => finalizeProcessTerminal(asyncDir, path.basename(asyncDir), { processInstanceId: `${path.basename(asyncDir)}-runner`, closeObservedAt: 1600, exitCode: 0, signal: null });
			const options = { resultsDir, pidNamespaceScope: () => undefined, now: () => 2000 };
			const deadPid = () => { throw errno("ESRCH"); };

			const live = finishedRun("run-live");
			reconcileAsyncRun(live, { ...options, kill: () => true });
			assert.equal(readProcessTerminal(live)?.state, "pending");

			const settledFirst = finishedRun("run-settled-first");
			reconcileAsyncRun(settledFirst, { ...options, kill: deadPid });
			const settled = readProcessTerminal(settledFirst);
			assert.equal(settled?.state, "unknown");
			assert.equal(settled?.reason, "observer-unavailable");
			assert.equal(JSON.parse(fs.readFileSync(processTerminalPath(settledFirst), "utf-8")).state, "pending");
			assert.equal(close(settledFirst).state, "observed");
			assert.equal(readProcessTerminal(settledFirst)?.state, "observed");

			// The launching Pi sees the close between the reconciler's pending read and its write.
			const racing = finishedRun("run-racing");
			reconcileAsyncRun(racing, { ...options, kill: () => { close(racing); return deadPid(); } });
			assert.equal(readProcessTerminal(racing)?.state, "observed");

			const closedFirst = finishedRun("run-closed-first");
			assert.equal(close(closedFirst).state, "observed");
			reconcileAsyncRun(closedFirst, { ...options, kill: deadPid });
			assert.equal(readProcessTerminal(closedFirst)?.state, "observed");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("repairs sessionless stale status without writing an unindexed result", () => {
		const root = tempRoot("pi-stale-run-sessionless-");
		try {
			const asyncDir = path.join(root, "run-sessionless");
			const resultsDir = path.join(root, "results");
			writeStatus(asyncDir, {
				runId: "run-sessionless",
				mode: "single",
				state: "running",
				pid: 12345,
				startedAt: 1000,
				lastUpdate: 1000,
				currentStep: 0,
				steps: [{ agent: "scout", status: "running", startedAt: 1000 }],
			});

			const result = reconcileAsyncRun(asyncDir, {
				resultsDir,
				kill: () => { throw errno("ESRCH"); },
				now: () => 2000,
			});

			assert.equal(result.repaired, true);
			assert.equal(result.resultPath, undefined);
			assert.equal(JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8")).state, "failed");
			assert.equal(fs.existsSync(path.join(resultsDir, "run-sessionless.json")), false);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("includes runner stderr diagnostics when repairing a stale startup crash", () => {
		const root = tempRoot("pi-stale-run-stderr-");
		try {
			const asyncDir = path.join(root, "run-dead-stderr");
			const resultsDir = path.join(root, "results");
			writeStatus(asyncDir, {
				runId: "run-dead-stderr",
				sessionId: "session-current",
				mode: "single",
				state: "running",
				pid: 12345,
				startedAt: 1000,
				lastUpdate: 1000,
				currentStep: 0,
				steps: [{ agent: "scout", status: "running", startedAt: 1000 }],
			});
			fs.writeFileSync(path.join(asyncDir, "runner.stderr.log"), "startup failed\nmissing peer package\n", "utf-8");

			const result = reconcileAsyncRun(asyncDir, {
				resultsDir,
				kill: () => { throw errno("ESRCH"); },
				now: () => 2000,
			});

			assert.equal(result.repaired, true);
			assert.match(result.message ?? "", /Runner stderr tail:/);
			assert.match(result.message ?? "", /missing peer package/);
			const status = JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8"));
			assert.match(status.steps[0].error, /missing peer package/);
			const resultJson = JSON.parse(fs.readFileSync(path.join(resultsDir, "run-dead-stderr.json"), "utf-8"));
			assert.match(resultJson.summary, /missing peer package/);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("keeps stale repair successful when the event log cannot be appended", () => {
		const root = tempRoot("pi-stale-event-log-collision-");
		try {
			const asyncDir = path.join(root, "run-dead-events-dir");
			const resultsDir = path.join(root, "results");
			writeStatus(asyncDir, {
				runId: "run-dead-events-dir",
				sessionId: "session-current",
				mode: "single",
				state: "running",
				pid: 12345,
				startedAt: 1000,
				lastUpdate: 1000,
				currentStep: 0,
				steps: [{ agent: "worker", status: "running", startedAt: 1000 }],
			});
			fs.mkdirSync(path.join(asyncDir, "events.jsonl"));

			const result = reconcileAsyncRun(asyncDir, {
				resultsDir,
				kill: () => { throw errno("ESRCH"); },
				now: () => 2000,
			});

			assert.equal(result.repaired, true);
			assert.equal(result.status?.state, "failed");
			assert.equal(JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8")).state, "failed");
			assert.equal(JSON.parse(fs.readFileSync(path.join(resultsDir, "run-dead-events-dir.json"), "utf-8")).success, false);
			assert.equal(fs.statSync(path.join(asyncDir, "events.jsonl")).isDirectory(), true);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("repairs stale status with per-child result outcomes", () => {
		const root = tempRoot("pi-stale-mixed-result-");
		try {
			const asyncDir = path.join(root, "run-mixed");
			const resultsDir = path.join(root, "results");
			fs.mkdirSync(resultsDir, { recursive: true });
			writeStatus(asyncDir, {
				runId: "run-mixed",
				mode: "chain",
				state: "running",
				pid: 12345,
				startedAt: 1000,
				lastUpdate: 1000,
				steps: [
					{ agent: "scout", status: "running", startedAt: 1000, model: "planned-scout" },
					{ agent: "worker", status: "running", startedAt: 1100, model: "planned-worker" },
				],
			});
			const scoutSession = path.join(root, "scout.jsonl");
			const workerSession = path.join(root, "worker.jsonl");
			fs.writeFileSync(path.join(resultsDir, "run-mixed.json"), JSON.stringify({
				id: "run-mixed",
				success: false,
				state: "failed",
				results: [
					{ agent: "scout", success: true, sessionFile: scoutSession, model: "fast" },
					{ agent: "worker", success: false, error: "boom", sessionFile: workerSession, model: "careful", contextOverflow: true },
				],
			}, null, 2), "utf-8");

			const result = reconcileAsyncRun(asyncDir, {
				resultsDir,
				kill: () => { throw errno("ESRCH"); },
				now: () => 2000,
			});

			assert.equal(result.repaired, true);
			assert.equal(result.status?.state, "failed");
			assert.equal(result.status?.steps?.[0]?.status, "complete");
			assert.equal(result.status?.steps?.[0]?.exitCode, 0);
			assert.equal(result.status?.steps?.[0]?.model, "fast");
			assert.equal(result.status?.steps?.[0]?.sessionFile, scoutSession);
			assert.equal(result.status?.steps?.[1]?.status, "failed");
			assert.equal(result.status?.steps?.[1]?.exitCode, 1);
			assert.equal(result.status?.steps?.[1]?.error, "boom");
			assert.equal(result.status?.steps?.[1]?.model, "careful");
			assert.equal(result.status?.steps?.[1]?.contextOverflow, true);
			assert.equal(result.status?.steps?.[1]?.sessionFile, workerSession);
			assert.equal(result.status?.error, "boom");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("keeps the outcome of workflow children that settled before their owner died", () => {
		const root = tempRoot("pi-stale-workflow-children-");
		try {
			const asyncDir = path.join(root, "wf");
			const step = (key: string, runId: string) => ({ agent: "worker", status: "running", startedAt: 1000, workflowKey: key, parentWorkflowRunId: "wf", runId, async: true });
			writeStatus(asyncDir, {
				runId: "wf",
				mode: "workflow",
				state: "running",
				pid: 12345,
				startedAt: 1000,
				lastUpdate: 1000,
				steps: [
					{ ...step("done", "child-done"), error: "stale host progress error" },
					step("bad", "child-bad"),
					step("live", "child-live"),
					step("gone", "child-gone"),
					step("corrupt", "child-corrupt"),
					step("halted", "child-halted"),
					step("cut", "child-cut"),
					step("foreign", "child-foreign"),
				],
			});
			const child = (runId: string, key: string, state: string, endedAt: number | undefined, childStep: Record<string, unknown>, parentWorkflowRunId = "wf") =>
				writeStatus(path.join(root, runId), { runId, mode: "single", state, startedAt: 1000, ...(endedAt !== undefined ? { endedAt } : {}), parentWorkflowRunId, workflowKey: key, steps: [{ agent: "worker", ...childStep }] });
			child("child-done", "done", "complete", 1500, { status: "complete", exitCode: 0 });
			child("child-bad", "bad", "failed", 1600, { status: "failed", exitCode: 1, error: "child boom" });
			child("child-halted", "halted", "stopped", undefined, { status: "stopped", exitCode: 1, error: "stopped by bg_stop" });
			child("child-cut", "cut", "partial", 1700, { status: "partial", exitCode: 1, error: "turn budget exhausted" });
			// Owned by another workflow: its outcome must not be borrowed.
			child("child-foreign", "foreign", "complete", 1500, { status: "complete", exitCode: 0 }, "other-wf");
			fs.mkdirSync(path.join(root, "child-corrupt"), { recursive: true });
			fs.writeFileSync(path.join(root, "child-corrupt", "status.json"), "{not json", "utf-8");
			writeStatus(path.join(root, "child-live"), { runId: "child-live", mode: "single", state: "running", startedAt: 1000, steps: [{ agent: "worker", status: "running" }] });

			const result = reconcileAsyncRun(asyncDir, {
				resultsDir: path.join(root, "results"),
				kill: () => { throw errno("ESRCH"); },
				now: () => 2000,
			});

			assert.equal(result.status?.state, "failed");
			const steps = result.status?.steps ?? [];
			assert.equal(steps[0]?.status, "complete");
			assert.equal(steps[0]?.exitCode, 0);
			assert.equal(steps[0]?.endedAt, 1500);
			assert.equal(steps[0]?.error, undefined);
			assert.equal(steps[1]?.status, "failed");
			assert.equal(steps[1]?.error, "child boom");
			// Unsettled or unreadable children still inherit the owner failure.
			assert.equal(steps[2]?.status, "failed");
			assert.match(steps[2]?.error ?? "", /stale-run reconciliation/);
			assert.equal(steps[3]?.status, "failed");
			// A corrupt child status keeps the owner repair going and stays visible in the error.
			assert.equal(result.repaired, true);
			assert.equal(steps[4]?.status, "failed");
			assert.match(steps[4]?.error ?? "", /child status unreadable/);
			// Every terminal child state is kept, not only complete and failed.
			assert.equal(steps[5]?.status, "stopped");
			assert.equal(steps[5]?.stopped, true);
			assert.equal(steps[5]?.error, "stopped by bg_stop");
			assert.equal(steps[5]?.endedAt, 2000);
			assert.equal(steps[6]?.status, "partial");
			assert.equal(steps[6]?.error, "turn budget exhausted");
			assert.equal(steps[6]?.endedAt, 1700);
			assert.equal(steps[7]?.status, "failed");
			assert.match(steps[7]?.error ?? "", /stale-run reconciliation/);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("retains a root failure a concurrent write added while the repair was deciding", () => {
		const root = tempRoot("pi-stale-result-race-");
		try {
			const runId = "run-result-race";
			const staleRunnerProcessInstanceId = "runner-stale-result-race";
			const finalRunnerProcessInstanceId = "runner-final-result-race";
			const asyncDir = path.join(root, runId);
			const resultsDir = path.join(root, "results");
			initializeProcessTerminal(asyncDir, runId, staleRunnerProcessInstanceId);
			const staleStatus = {
				lifecycleArtifactVersion: 3,
				runId,
				mode: "chain",
				state: "running",
				pid: 12345,
				startedAt: 1000,
				lastUpdate: 1500,
				processTerminal: { version: 1, state: "pending", runId, runnerProcessInstanceId: staleRunnerProcessInstanceId },
				steps: [
					{ agent: "scout", status: "complete", startedAt: 1000, endedAt: 1200, exitCode: 0, processTerminal: { version: 1, state: "pending", runId, childIndex: 0, runnerProcessInstanceId: "runner-stale-step-0" } },
					{ agent: "worker", status: "failed", startedAt: 1000, endedAt: 1400, exitCode: 1, error: "child diagnostic", processTerminal: { version: 1, state: "not-started", runId, childIndex: 1, runnerProcessInstanceId: "runner-stale-step-1" } },
				],
			};
			writeStatus(asyncDir, staleStatus);
			fs.mkdirSync(resultsDir, { recursive: true });
			const resultPath = path.join(resultsDir, `${runId}.json`);
			fs.writeFileSync(resultPath, JSON.stringify({
				id: runId,
				success: false,
				state: "failed",
				results: [
					{ agent: "scout", success: true },
					{ agent: "worker", success: false, error: "child diagnostic" },
				],
			}, null, 2), "utf-8");

			const observedTerminal = {
				version: 1,
				state: "observed",
				runId,
				runnerProcessInstanceId: finalRunnerProcessInstanceId,
				observedAt: 1900,
				instances: [{ kind: "runner", processInstanceId: finalRunnerProcessInstanceId, closeObservedAt: 1900, exitCode: 0, signal: null }],
			} as const;
			const observedStepTerminal = {
				version: 1, state: "observed", runId, childIndex: 0,
				runnerProcessInstanceId: "runner-current-step-0",
				observedAt: 1901, resumeDisposition: "non-resumable",
				instances: [{ kind: "runner", processInstanceId: "runner-current-step-0", closeObservedAt: 1901, exitCode: 0, signal: null }],
			} as const;
			const unknownStepTerminal = {
				version: 1, state: "unknown", runId, childIndex: 1,
				runnerProcessInstanceId: "runner-current-step-1",
				reason: "process-tree-unverified", resumeDisposition: "non-resumable",
			} as const;
			// The runner's close is proved and a root failure is recorded, but the status is still
			// running: the repair is still the thing that makes this record terminal, so it writes,
			// and it keeps the facts this concurrent write added.
			const repaired = reconcileAsyncRun(asyncDir, { resultsDir, kill: () => { throw errno("ESRCH"); }, now: () => 2000 }, () => {
				fs.writeFileSync(path.join(asyncDir, "process-terminal.json"), JSON.stringify(observedTerminal), "utf-8");
				writeStatus(asyncDir, {
					...staleStatus,
					error: "ROOT DIAGNOSTIC",
					processTerminal: observedTerminal,
					steps: [
						{ ...staleStatus.steps[0], processTerminal: observedStepTerminal },
						{ ...staleStatus.steps[1], processTerminal: unknownStepTerminal },
					],
					lastUpdate: 1900,
					endedAt: 1900,
				});
			});

			assert.equal(repaired.repaired, true);
			assert.equal(repaired.status?.state, "failed");
			assert.equal(repaired.status?.error, "ROOT DIAGNOSTIC");
			assert.equal(repaired.status?.steps?.[0]?.status, "complete");
			assert.equal(repaired.status?.steps?.[1]?.status, "failed");
			assert.equal(repaired.status?.steps?.[1]?.error, "child diagnostic");
			assert.deepEqual(repaired.status?.processTerminal, observedTerminal);
			assert.deepEqual(repaired.status?.steps?.[0]?.processTerminal, observedStepTerminal);
			assert.deepEqual(repaired.status?.steps?.[1]?.processTerminal, unknownStepTerminal);
			const persistedStatus = JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8"));
			assert.equal(persistedStatus.error, "ROOT DIAGNOSTIC");
			assert.deepEqual(persistedStatus.processTerminal, observedTerminal);
			assert.deepEqual(persistedStatus.steps[0].processTerminal, observedStepTerminal);
			assert.deepEqual(persistedStatus.steps[1].processTerminal, unknownStepTerminal);
			const publicStatus = summarizeAsyncStatus(asyncDir, persistedStatus);
			assert.deepEqual(publicStatus.processTerminal, observedTerminal);
			assert.deepEqual(publicStatus.steps[0]?.processTerminal, observedStepTerminal);
			assert.deepEqual(publicStatus.steps[1]?.processTerminal, unknownStepTerminal);
			assert.deepEqual(readProcessTerminal(asyncDir, { runId, runnerProcessInstanceId: finalRunnerProcessInstanceId }), observedTerminal);
			const staleLookup = readProcessTerminal(asyncDir, { runId, runnerProcessInstanceId: staleRunnerProcessInstanceId });
			assert.equal(staleLookup?.state, "unknown");
			assert.equal(staleLookup?.reason, "proof-write-failed");

			const proof = finalizeProcessTerminal(asyncDir, runId, {
				processInstanceId: finalRunnerProcessInstanceId,
				closeObservedAt: 2100,
				exitCode: 0,
				signal: null,
			});
			const finalStatus = JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8"));
			assert.deepEqual(proof, observedTerminal);
			assert.deepEqual(finalStatus.processTerminal, proof);
			assert.deepEqual(finalStatus.steps[0].processTerminal, observedStepTerminal);
			assert.deepEqual(finalStatus.steps[1].processTerminal, unknownStepTerminal);
			assert.equal(finalStatus.state, "failed");
			assert.equal(finalStatus.error, "ROOT DIAGNOSTIC");
			assert.equal(JSON.parse(fs.readFileSync(resultPath, "utf-8")).results[1].error, "child diagnostic");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("preserves explicit root failure precedence during result repair", () => {
		const root = tempRoot("pi-stale-result-error-precedence-");
		try {
			const resultsDir = path.join(root, "results");
			fs.mkdirSync(resultsDir, { recursive: true });
			for (const [index, fixture] of [
				{ statusError: "status failure", resultError: "result failure", expected: "status failure" },
				{ statusError: undefined, resultError: "result failure", expected: "result failure" },
			].entries()) {
				const runId = `run-error-precedence-${index}`;
				const asyncDir = path.join(root, runId);
				writeStatus(asyncDir, {
					runId,
					mode: "single",
					state: "running",
					pid: 12345,
					startedAt: 1000,
					lastUpdate: 1000,
					...(fixture.statusError ? { error: fixture.statusError } : {}),
					steps: [{ agent: "worker", status: "running", startedAt: 1000 }],
				});
				fs.writeFileSync(path.join(resultsDir, `${runId}.json`), JSON.stringify({
					id: runId,
					success: false,
					state: "failed",
					error: fixture.resultError,
					results: [{ agent: "worker", success: false, error: "child failure" }],
				}), "utf-8");

				const repaired = reconcileAsyncRun(asyncDir, { resultsDir, kill: () => { throw errno("ESRCH"); }, now: () => 2000 });
				assert.equal(repaired.status?.error, fixture.expected);
			}
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("repairs stale running status from an indexed pending result", () => {
		const root = tempRoot("pi-stale-indexed-pending-result-");
		const originalError = console.error;
		try {
			console.error = () => {};
			const asyncDir = path.join(root, "run-pending-result");
			const resultsDir = path.join(root, "results");
			writeStatus(asyncDir, {
				runId: "run-pending-result",
				sessionId: "session-current",
				mode: "single",
				state: "running",
				pid: 12345,
				startedAt: 1000,
				lastUpdate: 1000,
				currentStep: 0,
				steps: [{ agent: "worker", status: "running", startedAt: 1000 }],
			});
			const publicResultPath = path.join(resultsDir, "run-pending-result.json");
			fs.mkdirSync(publicResultPath, { recursive: true });
			assert.deepEqual(writeAsyncResultFile(publicResultPath, {
				id: "run-pending-result",
				runId: "run-pending-result",
				sessionId: "session-current",
				success: true,
				state: "complete",
				summary: "already done",
			}), { state: "pending" });

			const result = reconcileAsyncRun(asyncDir, {
				resultsDir,
				kill: () => { throw errno("ESRCH"); },
				now: () => 2000,
			});

			assert.equal(result.repaired, true);
			assert.equal(result.status?.state, "complete");
			assert.equal(result.status?.steps?.[0]?.status, "complete");
			assert.equal(JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8")).state, "complete");
			assert.equal(fs.statSync(publicResultPath).isDirectory(), true);
			assert.match(fs.readFileSync(result.resultPath!, "utf-8"), /already done/);
		} finally {
			console.error = originalError;
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("repairs stale rejected status from an indexed pending status snapshot", () => {
		const root = tempRoot("pi-stale-rejected-pending-result-");
		const originalError = console.error;
		try {
			console.error = () => {};
			const asyncDir = path.join(root, "run-rejected");
			const resultsDir = path.join(root, "results");
			writeStatus(asyncDir, {
				runId: "run-rejected",
				sessionId: "session-current",
				mode: "chain",
				state: "rejected",
				pid: 12345,
				startedAt: 1000,
				lastUpdate: 1000,
				currentStep: 0,
				steps: [{ agent: "worker", status: "rejected", startedAt: 1000, error: "Run rejected." }],
			});
			const publicResultPath = path.join(resultsDir, "run-rejected.json");
			fs.mkdirSync(publicResultPath, { recursive: true });
			writePendingAsyncResultFile(publicResultPath, {
				id: "run-rejected",
				runId: "run-rejected",
				sessionId: "session-current",
				success: false,
				state: "rejected",
				summary: "Run rejected.",
				results: [{ agent: "worker", success: false, error: "Run rejected." }],
			});

			const result = reconcileAsyncRun(asyncDir, {
				resultsDir,
				kill: () => { throw errno("ESRCH"); },
				now: () => 2000,
			});

			assert.equal(result.repaired, false);
			assert.equal(result.status?.state, "rejected");
			assert.equal(result.status?.steps?.[0]?.status, "rejected");
			assert.match(fs.readFileSync(result.resultPath!, "utf-8"), /Run rejected/);
		} finally {
			console.error = originalError;
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("fails a stale run when a live pid has not updated beyond the stale threshold", () => {
		const root = tempRoot("pi-stale-live-pid-");
		try {
			const asyncDir = path.join(root, "run-reused-pid");
			const resultsDir = path.join(root, "results");
			writeStatus(asyncDir, {
				runId: "run-reused-pid",
				mode: "single",
				state: "running",
				pid: 12345,
				startedAt: 1000,
				lastUpdate: 1000,
				steps: [{ agent: "worker", status: "running", startedAt: 1000 }],
			});

			const result = reconcileAsyncRun(asyncDir, {
				resultsDir,
				kill: () => true,
				now: () => 5000,
				staleAlivePidMs: 1000,
			});

			assert.equal(result.repaired, true);
			assert.equal(result.status?.state, "failed");
			assert.match(result.message ?? "", /PID .* is still live; status has not updated/);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("publishes the attention a repaired partial outcome carries, and only for a partial one", () => {
		const root = tempRoot("pi-stale-repair-attention-");
		try {
			// A runner writes its result file first and its terminal status second, so a crash -- or a
			// tracker refresh landing in that window -- leaves a running record beside a result. The
			// repair is then the only writer of the outcome, and it must publish what the outcome means:
			// the runner marks a partial-with-evidence settlement `needs_attention` on the record and on
			// every failed or partial step, and the board draws the run's row from exactly that. A repair
			// that writes `partial` with no activity state makes the run read as a finished one nobody has
			// to look at, and its row is dropped instead of retained.
			const repairOf = (runId: string, result: Record<string, unknown>, steps: Array<Record<string, unknown>>) => {
				const asyncDir = path.join(root, runId);
				const resultsDir = path.join(root, `${runId}-results`);
				fs.mkdirSync(resultsDir, { recursive: true });
				writeStatus(asyncDir, {
					runId,
					mode: "single",
					state: "running",
					pid: 12345,
					startedAt: 1000,
					lastUpdate: 1500,
					activityState: "active_long_running",
					steps: steps.map((step) => ({ startedAt: 1000, activityState: "active_long_running", ...step })),
				});
				fs.writeFileSync(path.join(resultsDir, `${runId}.json`), JSON.stringify({ id: runId, ...result }), "utf-8");
				const repaired = reconcileAsyncRun(asyncDir, { resultsDir, now: () => 2000 });
				assert.equal(repaired.repaired, true);
				return JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8"));
			};

			const partial = repairOf("run-repaired-partial", {
				success: false,
				state: "partial",
				error: "useful mutation without required handoff",
				results: [{ agent: "worker", success: false, error: "useful mutation without required handoff" }],
			}, [{ agent: "worker", status: "running" }]);
			assert.equal(partial.state, "partial");
			assert.equal(partial.activityState, "needs_attention", "a repaired partial outcome is attention, as the runner publishes it");
			assert.equal(partial.steps[0].status, "failed");
			assert.equal(partial.steps[0].activityState, "needs_attention", "the step that ended carries the attention too");

			// The same repair for an outcome that is not attention must not invent one.
			for (const [runId, result] of [
				["run-repaired-complete", { success: true, state: "complete", results: [{ agent: "worker", success: true }] }],
				["run-repaired-failed", { success: false, state: "failed", error: "boom", results: [{ agent: "worker", success: false, error: "boom" }] }],
			] as const) {
				const repaired = repairOf(runId, result, [{ agent: "worker", status: "running" }]);
				assert.equal(repaired.state, result.state);
				assert.equal(repaired.activityState, undefined, `${result.state} is not attention`);
				assert.notEqual(repaired.steps[0].activityState, "needs_attention", `${result.state} does not invent step attention`);
			}
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("leaves a run that settled while the repair was deciding the attention it published", () => {
		const root = tempRoot("pi-stale-settled-attention-");
		try {
			const runId = "run-settled-attention";
			const asyncDir = path.join(root, runId);
			const resultsDir = path.join(root, "results");
			fs.mkdirSync(resultsDir, { recursive: true });
			const runningStatus = {
				runId,
				mode: "single",
				state: "running",
				pid: 12345,
				startedAt: 1000,
				lastUpdate: 1500,
				activityState: "active_long_running",
				steps: [{ agent: "worker", status: "running", startedAt: 1000, activityState: "active_long_running" }],
			};
			writeStatus(asyncDir, runningStatus);
			// The result file a run writes as it settles. Its presence is what puts this record on the
			// repair path, and the repair it earns is built from the record read BEFORE the settlement.
			fs.writeFileSync(path.join(resultsDir, `${runId}.json`), JSON.stringify({
				id: runId,
				success: false,
				state: "partial",
				results: [{ agent: "worker", success: false, error: "useful mutation without required handoff" }],
			}), "utf-8");
			// The run ended partial with evidence: the runner published `needs_attention`, on the root
			// and on the step that ended. The board row for it is drawn from exactly this.
			const settledStatus = {
				...runningStatus,
				state: "partial",
				activityState: "needs_attention",
				lastUpdate: 1900,
				endedAt: 1900,
				steps: [{ ...runningStatus.steps[0], status: "failed", activityState: "needs_attention", endedAt: 1900 }],
			};
			// The observer runs between this reconciliation's read and its decision, which is the window
			// a real runner's settlement lands in: the repair's snapshot still says running.
			const repaired = reconcileAsyncRun(asyncDir, { resultsDir, now: () => 2000 }, () => writeStatus(asyncDir, settledStatus));

			assert.equal(repaired.repaired, false, "a settlement is not repaired over");
			assert.equal(repaired.status?.state, "partial");
			assert.equal(repaired.status?.activityState, "needs_attention");
			assert.deepEqual(JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8")), settledStatus, "the record the runner wrote is the record on disk");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("does not repair a launch that wrote its record while the repair was deciding", () => {
		const root = tempRoot("pi-stale-record-appeared-");
		try {
			const runId = "run-record-appeared";
			const asyncDir = path.join(root, runId);
			const launched = {
				runId,
				mode: "single",
				state: "running",
				pid: 4321,
				startedAt: 1000,
				lastUpdate: 1500,
				steps: [{ agent: "worker", status: "running", startedAt: 1000 }],
			};
			// A launch whose record never appeared is repaired from the launch metadata; a record that
			// appears while it decides is the runner writing its own, and that one wins.
			const repaired = reconcileAsyncRun(asyncDir, {
				startedRun: { runId, pid: 4321, startedAt: 1000 },
				missingStatusGraceMs: 0,
				kill: () => { throw errno("ESRCH"); },
				now: () => 2000,
			}, () => writeStatus(asyncDir, launched));

			assert.equal(repaired.repaired, false, "the record that appeared is not repaired over");
			assert.equal(repaired.status?.state, "running");
			assert.deepEqual(JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8")), launched);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("preserves an existing result instead of overwriting it with stale-run failure", () => {
		const root = tempRoot("pi-stale-existing-result-");
		try {
			const asyncDir = path.join(root, "run-result");
			const resultsDir = path.join(root, "results");
			fs.mkdirSync(resultsDir, { recursive: true });
			writeStatus(asyncDir, {
				runId: "run-result",
				mode: "single",
				state: "running",
				pid: 12345,
				startedAt: 1000,
				lastUpdate: 1000,
				steps: [{ agent: "worker", status: "running", startedAt: 1000 }],
			});
			const resultPath = path.join(resultsDir, "run-result.json");
			fs.writeFileSync(resultPath, JSON.stringify({ id: "run-result", success: true, state: "complete", summary: "already done" }, null, 2), "utf-8");

			const result = reconcileAsyncRun(asyncDir, {
				resultsDir,
				kill: () => { throw errno("ESRCH"); },
				now: () => 2000,
			});

			assert.equal(result.repaired, true);
			assert.equal(result.status?.state, "complete");
			assert.equal(JSON.parse(fs.readFileSync(resultPath, "utf-8")).summary, "already done");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("leaves a live runner's status alone between its result write and its final status write", () => {
		const root = tempRoot("pi-stale-live-runner-result-");
		try {
			const runId = "run-live-runner-result";
			const asyncDir = path.join(root, runId);
			const resultsDir = path.join(root, "results");
			const pendingProof = { version: 1, state: "pending", runId, runnerProcessInstanceId: "runner-live" };
			initializeProcessTerminal(asyncDir, runId, "runner-live");
			writeStatus(asyncDir, {
				lifecycleArtifactVersion: 3,
				runId,
				mode: "single",
				state: "running",
				pid: 12345,
				startedAt: 1000,
				lastUpdate: 1500,
				processTerminal: pendingProof,
				steps: [{ agent: "worker", status: "running", startedAt: 1000 }],
			});
			fs.mkdirSync(resultsDir, { recursive: true });
			fs.writeFileSync(path.join(resultsDir, `${runId}.json`), JSON.stringify({ id: runId, success: true, state: "complete" }), "utf-8");

			const live = reconcileAsyncRun(asyncDir, { resultsDir, kill: () => true, pidNamespaceScope: () => undefined, now: () => 2000 });
			assert.equal(live.repaired, false);
			assert.equal(live.status?.state, "running");
			const persisted = JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8"));
			assert.equal(persisted.state, "running");
			assert.deepEqual(persisted.processTerminal, pendingProof);
			assert.equal(readProcessTerminal(asyncDir, { runId, runnerProcessInstanceId: "runner-live" })?.state, "pending");

			// The same pid alive in another pid namespace is not this runner.
			const otherNamespace = reconcileAsyncRun(asyncDir, { resultsDir, kill: () => true, pidNamespaceScope: () => "linux-pidns:4026531836", now: () => 2000 });
			assert.equal(otherNamespace.repaired, true);
			assert.equal(otherNamespace.status?.state, "complete");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
