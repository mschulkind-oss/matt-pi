import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const openAsync = promisify(fs.open);

/**
 * A runner's liveness lease: a FIFO in the run's own async directory whose reader is the runner.
 *
 * The runner opens the read end with `O_NONBLOCK` and holds it until it exits, so opening the
 * write end with `O_NONBLOCK` succeeds exactly while a process still holds the read end, and the
 * kernel closes that end when the holder dies. The answer names no process: it is a fact about a
 * file both the runner and any observer can reach. That is why it survives the failure a pid
 * check cannot — a new jail launch gets a new PID namespace, `kill(recordedPid, 0)` answers ESRCH
 * for a runner that is alive in the namespace the record was written in, and a bare pid is not an
 * identity to begin with (pids are recycled).
 */
export const RUNNER_LEASE_FILE = "runner.lease";

/** `held` is a live holder; `free` is none; `absent` predates the lease; `unavailable` cannot tell. */
export type RunnerLeaseState = "held" | "free" | "absent" | "unavailable";

export function runnerLeasePath(asyncDir: string): string {
	return path.join(asyncDir, RUNNER_LEASE_FILE);
}

function errnoCode(error: unknown): string | undefined {
	return typeof error === "object" && error !== null && "code" in error
		? (error as NodeJS.ErrnoException).code
		: undefined;
}

/**
 * mkfifo(1), spawned without blocking: node exposes no mkfifo, one spawn per run is cheaper than
 * a native dependency, and the launch path must never block the event loop on a child process.
 */
async function createLeaseFifo(leasePath: string): Promise<boolean> {
	try {
		await execFileAsync("mkfifo", ["-m", "600", leasePath]);
		return true;
	} catch {
		// Another runner or a previous attempt may have created it; either way the file decides.
		try {
			return (await fs.promises.stat(leasePath)).isFIFO();
		} catch {
			return false;
		}
	}
}

export interface RunnerLease {
	readonly state: "held" | "unavailable";
	release(): void;
}

/**
 * Take the lease for this process's lifetime. Best effort: a platform without FIFOs, or a
 * directory that cannot hold one, leaves `unavailable` and every observer falls back to the pid
 * evidence it had before — never to a verdict the lease would have contradicted.
 *
 * Fully asynchronous: the launch path awaits this, so no spawn and no filesystem call here may
 * block the event loop. The rendezvous is unchanged — the FIFO still exists before the read end
 * is opened, and only the open descriptor keeps the write end openable for an observer — but an
 * observer probing between the mkfifo and the open sees `free`, exactly as before. That window
 * cannot condemn the run: every consumer pairs `free` with a silence window measured from a
 * fresh process start, so a lease acquired at launch is never old enough to release.
 */
export async function acquireRunnerLease(asyncDir: string): Promise<RunnerLease> {
	const leasePath = runnerLeasePath(asyncDir);
	try {
		await fs.promises.mkdir(asyncDir, { recursive: true });
		let isFifo = false;
		try {
			isFifo = (await fs.promises.stat(leasePath)).isFIFO();
		} catch (error) {
			if (errnoCode(error) !== "ENOENT") return { state: "unavailable", release: () => {} };
		}
		if (!isFifo && !(await createLeaseFifo(leasePath))) return { state: "unavailable", release: () => {} };
		// A read-only, non-blocking open of a FIFO returns at once whether or not a writer exists,
		// and the descriptor it returns is what keeps the write end openable for an observer.
		const fd = await openAsync(leasePath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
		let held = true;
		return {
			state: "held",
			release() {
				if (!held) return;
				held = false;
				try {
					fs.closeSync(fd);
				} catch {
					// Closing a descriptor the process is about to exit with is not a failure path.
				}
			},
		};
	} catch {
		return { state: "unavailable", release: () => {} };
	}
}

/**
 * Observe the lease without holding it. Only `free` is evidence that no process holds it; every
 * other answer means "cannot prove the holder is gone", which callers must read as alive.
 */
export function observeRunnerLease(asyncDir: string): RunnerLeaseState {
	const leasePath = runnerLeasePath(asyncDir);
	try {
		if (!fs.statSync(leasePath).isFIFO()) return "unavailable";
	} catch (error) {
		return errnoCode(error) === "ENOENT" ? "absent" : "unavailable";
	}
	try {
		// ENXIO is the kernel saying no reader has the FIFO open: the holder is gone.
		fs.closeSync(fs.openSync(leasePath, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK));
		return "held";
	} catch (error) {
		const code = errnoCode(error);
		if (code === "ENXIO") return "free";
		if (code === "ENOENT") return "absent";
		return "unavailable";
	}
}
