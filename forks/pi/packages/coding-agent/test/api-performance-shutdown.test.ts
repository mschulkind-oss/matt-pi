import { type ChildProcess, fork, spawnSync } from "node:child_process";
import { once } from "node:events";
import { access, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { LocalPerformanceRecorder } from "../src/core/api-performance-recorder.ts";

const directories: string[] = [];
afterEach(async () => {
	for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function directory() {
	const dir = await mkdtemp(join(tmpdir(), "pi-performance-exit-"));
	directories.push(dir);
	return dir;
}
function child(dir: string, budget = 250) {
	return spawnSync(
		process.execPath,
		[
			"--import",
			fileURLToPath(new URL("./fixtures/performance-source-resolver.mjs", import.meta.url)),
			fileURLToPath(new URL("./fixtures/performance-exit.ts", import.meta.url)),
			dir,
			String(budget),
		],
		{ timeout: 10000, encoding: "utf8", env: { PATH: process.env.PATH, PI_OFFLINE: "1", PI_TELEMETRY: "0" } },
	);
}
async function writer(dir: string): Promise<ChildProcess> {
	const process = fork(fileURLToPath(new URL("./fixtures/performance-writer.ts", import.meta.url)), [dir], {
		execArgv: ["--import", fileURLToPath(new URL("./fixtures/performance-source-resolver.mjs", import.meta.url))],
		stdio: ["ignore", "ignore", "inherit", "ipc"],
		env: { PATH: globalThis.process.env.PATH, PI_OFFLINE: "1", PI_TELEMETRY: "0" },
	});
	expect((await once(process, "message"))[0]).toBe("ready");
	return process;
}
async function write(process: ChildProcess): Promise<void> {
	const written = once(process, "message");
	process.send("write");
	expect((await written)[0]).toBe("written");
}
async function close(process: ChildProcess): Promise<void> {
	const exited = once(process, "exit");
	process.send("close");
	expect(await exited).toEqual([0, null]);
}
describe("performance production shutdown and retention", () => {
	it("creates no directory until the first record and synchronously drains on close", async () => {
		const dir = join(await directory(), "cold", "ledger");
		const recorder = new LocalPerformanceRecorder(dir);
		await expect(access(dir)).rejects.toMatchObject({ code: "ENOENT" });
		recorder.noteUnsupported("bedrock-converse-stream");
		expect(recorder.health).toMatchObject({ written: 0, queued: 1 });
		recorder.close();
		expect(recorder.health).toMatchObject({ written: 1, queued: 0, dropped: 0, writeFailures: 0 });
		await recorder.flush();
		recorder.close();
		const files = await readdir(dir);
		expect(files).toHaveLength(1);
		expect(JSON.parse(await readFile(join(dir, files[0]), "utf8"))).toMatchObject({ recordKind: "coverage_gap" });
		if (process.platform !== "win32") {
			expect((await stat(dir)).mode & 0o777).toBe(0o700);
			expect((await stat(join(dir, files[0]))).mode & 0o777).toBe(0o600);
		}
	});
	it("isolates concurrent child writers and prunes only dead-writer files after relaunch", async () => {
		const dir = join(await directory(), "cold-ledger");
		const children: ChildProcess[] = await Promise.all([writer(dir), writer(dir)]);
		try {
			await expect(access(dir)).rejects.toMatchObject({ code: "ENOENT" });
			await Promise.all(children.map(write));
			const first = await readdir(dir);
			expect(first).toHaveLength(2);
			for (const child of children)
				expect(first.some((file) => file.startsWith(`attempts-${child.pid}-`))).toBe(true);
			await writeFile(join(dir, "unrelated.jsonl"), "synthetic\n");
			await Promise.all(children.map(write));
			const active = await readdir(dir);
			expect(active.filter((file) => file.startsWith("attempts-"))).toHaveLength(2);
			await Promise.all(children.map(close));
			children.length = 0;
			const relaunched = await writer(dir);
			children.push(relaunched);
			await write(relaunched);
			const retained = await readdir(dir);
			expect(retained.filter((file) => file.startsWith("attempts-"))).toHaveLength(1);
			expect(retained.some((file) => active.includes(file) && file.startsWith("attempts-"))).toBe(false);
			expect(await readFile(join(dir, "unrelated.jsonl"), "utf8")).toBe("synthetic\n");
			const records = await Promise.all(
				retained
					.filter((file) => file.startsWith("attempts-"))
					.map(async (file) => JSON.parse(await readFile(join(dir, file), "utf8"))),
			);
			expect(records[0]).toMatchObject({ recordKind: "coverage_gap", sessionId: `synthetic-${relaunched.pid}` });
		} finally {
			await Promise.all(children.map(close));
		}
	});
	it("drains queued records on explicit process.exit without caller flush", async () => {
		const dir = await directory();
		const result = child(dir);
		expect(result.status, result.stderr).toBe(0);
		const files = await readdir(dir);
		expect(files).toHaveLength(2);
		const records = await Promise.all(files.map(async (file) => JSON.parse(await readFile(join(dir, file), "utf8"))));
		expect(records.every((record) => record.recordKind === "coverage_gap" && record.actualApiHostname === null)).toBe(
			true,
		);
		expect(records.find((record) => record.api === "bedrock-converse-stream")).toMatchObject({
			sessionId: "session",
			logicalRequestId: "request",
			purpose: "assistant",
		});
	});
	it("reports records lost at the bounded shutdown deadline instead of silently losing them", async () => {
		const dir = await directory();
		const result = child(dir, 0);
		expect(result.status, result.stderr).toBe(0);
		expect(await readdir(dir)).toEqual([]);
		expect(result.stderr).toContain("shutdown: dropped=2 writeFailures=0");
	});
	it("retains a bounded set across dead-process runs", async () => {
		const dir = await directory();
		expect(child(dir).status).toBe(0);
		const first = await readdir(dir);
		expect(child(dir).status).toBe(0);
		const second = await readdir(dir);
		expect(second).toHaveLength(2);
		expect(second.every((file) => !first.includes(file))).toBe(true);
	});
	it("does not prune another active recorder's files", async () => {
		const dir = await directory();
		const first = new LocalPerformanceRecorder(dir, { maxFileBytes: 1, retainedFiles: 1 });
		first.noteUnsupported("bedrock-converse-stream");
		await first.flush();
		const previous = await readdir(dir);
		const second = new LocalPerformanceRecorder(dir, { maxFileBytes: 1, retainedFiles: 1 });
		second.noteUnsupported("google-generative-ai");
		await second.flush();
		expect(await readdir(dir)).toEqual(expect.arrayContaining(previous));
		first.close();
		second.close();
	});
});
