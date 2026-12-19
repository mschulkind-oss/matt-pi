import * as fs from "node:fs";

/**
 * True while `pid` is a running process. An exited process that nothing has reaped yet (a
 * zombie, as under a subreaper that never calls wait) still answers `kill(pid, 0)`, so a bare
 * signal-zero probe reports it alive forever; on Linux its state in /proc says otherwise.
 */
export function isProcessRunning(pid: number): boolean {
	try {
		process.kill(pid, 0);
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
	if (process.platform !== "linux") return true;
	try {
		const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf-8");
		return !stat.slice(stat.lastIndexOf(")") + 1).trim().startsWith("Z");
	} catch {
		return false;
	}
}
