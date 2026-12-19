import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { acquireRunnerLease, observeRunnerLease, runnerLeasePath } from "../../src/runs/background/runner-lease.ts";

const skipNoFifo = process.platform === "win32" ? "a FIFO needs mkfifo" : undefined;

function tempDir(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "runner-lease-"));
}

describe("runner lease", () => {
	it("acquires without blocking: acquireRunnerLease is asynchronous", () => {
		assert.equal(acquireRunnerLease.constructor.name, "AsyncFunction", "the launch path must await the lease, never block on a spawn");
		const source = fs.readFileSync(new URL("../../src/runs/background/runner-lease.ts", import.meta.url), "utf-8");
		for (const banned of ["execFileSync", "spawnSync", "execSync"]) {
			assert.ok(!new RegExp(`\\b${banned}\\b`).test(source), `runner-lease must not call ${banned} on the launch path (audit SA-5)`);
		}
		const childImport = source.match(/from "node:child_process"/);
		assert.ok(childImport && !/Sync/.test(source.slice(0, childImport.index)), "runner-lease must not import a synchronous spawn");
	});

	it("is held while the runner holds it and free once it lets go", { skip: skipNoFifo }, async () => {
		const asyncDir = tempDir();
		try {
			assert.equal(observeRunnerLease(asyncDir), "absent", "a run that predates the lease has no lease file");
			const lease = await acquireRunnerLease(asyncDir);
			assert.equal(lease.state, "held");
			assert.ok(fs.statSync(runnerLeasePath(asyncDir)).isFIFO());
			assert.equal(observeRunnerLease(asyncDir), "held");
			// Observing is repeatable and never consumes the lease: each probe opens and closes a
			// writer, which the holder ignores.
			assert.equal(observeRunnerLease(asyncDir), "held");
			lease.release();
			assert.equal(observeRunnerLease(asyncDir), "free", "a released lease proves no holder is left");
		} finally {
			fs.rmSync(asyncDir, { recursive: true, force: true });
		}
	});

	it("answers free for a lease whose holder died", { skip: skipNoFifo }, async () => {
		const asyncDir = tempDir();
		try {
			const holder = await acquireRunnerLease(asyncDir);
			assert.equal(holder.state, "held");
			// Closing the descriptor without removing the FIFO is exactly what a killed process
			// leaves behind: the kernel closes the read end, the file stays.
			holder.release();
			assert.equal(observeRunnerLease(asyncDir), "free");
		} finally {
			fs.rmSync(asyncDir, { recursive: true, force: true });
		}
	});

	it("reports unavailable rather than free when the lease path is not a FIFO", async () => {
		const asyncDir = tempDir();
		try {
			fs.writeFileSync(runnerLeasePath(asyncDir), "not a fifo");
			assert.equal(observeRunnerLease(asyncDir), "unavailable");
			assert.equal((await acquireRunnerLease(asyncDir)).state, "unavailable");
		} finally {
			fs.rmSync(asyncDir, { recursive: true, force: true });
		}
	});
});
