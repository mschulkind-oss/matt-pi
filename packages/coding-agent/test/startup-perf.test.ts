import { existsSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
	beginEventLoopTurn,
	endEventLoopTurn,
	perfInit,
	perfLogFile,
	perfMark,
	perfResetForTests,
	perfSetContext,
	perfShutdown,
	pruneOldLogsAsync,
} from "../src/core/startup-perf.ts";

afterEach(() => {
	perfResetForTests();
	vi.unstubAllEnvs();
});

function tempDir(): string {
	return mkdtempSync(join(tmpdir(), "perf-test-"));
}

function lines(dir: string): Array<Record<string, unknown>> {
	const names = readdirSync(dir).filter((name) => name.startsWith("perf-") && name.endsWith(".jsonl"));
	expect(names.length).toBe(1);
	return readFileSync(join(dir, names[0]), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

it("writes a process_start mark with scalar-only detail", () => {
	const dir = tempDir();
	vi.stubEnv("PI_PERF_LOG_DIR", dir);
	vi.stubEnv("YOLO_VERSION", "9.9.9");
	vi.stubEnv("YOLO_FORK_BUILDS", "pi-fork/pi@abc123");
	perfInit({ version: "test", resume: true });
	perfMark("ui_started");
	const rows = lines(dir);
	expect(rows[0].event).toBe("process_start");
	expect(rows[0].v).toBe(1);
	expect(rows[0].pid).toBe(process.pid);
	expect(rows[0].resume).toBe(true);
	expect(rows[0].yoloVersion).toBe("9.9.9");
	expect(rows[0].forkBuilds).toBe("pi-fork/pi@abc123");
	expect(typeof rows[0].t).toBe("string");
	expect(typeof rows[0].monoMs).toBe("number");
	expect(rows[1].event).toBe("ui_started");
	perfShutdown("test_done");
});

it("is a no-op under exact opt-out", () => {
	const dir = tempDir();
	vi.stubEnv("PI_PERF_LOG_DIR", dir);
	vi.stubEnv("PI_PERF_LOG", "0");
	perfInit({ version: "test" });
	perfMark("ui_started");
	expect(perfLogFile()).toBeUndefined();
	expect(readdirSync(dir)).toEqual([]);
});

it("never throws when the log directory is unusable", () => {
	// Missing intermediate directories are created, so point at a file instead.
	const file = join(tempDir(), "not-a-dir");
	writeFileSync(file, "x");
	vi.stubEnv("PI_PERF_LOG_DIR", join(file, "logs"));
	expect(() => {
		perfInit();
		perfMark("ui_started");
		perfSetContext({ session: "abc" });
		perfShutdown("x");
	}).not.toThrow();
	expect(perfLogFile()).toBeUndefined();
});

it("applies session context to later marks only", () => {
	const dir = tempDir();
	vi.stubEnv("PI_PERF_LOG_DIR", dir);
	perfInit();
	perfMark("before");
	perfSetContext({ session: "s1", mode: "interactive" });
	perfMark("after", { entries: 12 }, 34.5);
	const rows = lines(dir);
	expect(rows[1].session).toBeNull();
	expect(rows[2].session).toBe("s1");
	expect(rows[2].mode).toBe("interactive");
	expect(rows[2].entries).toBe(12);
	expect(rows[2].durMs).toBe(34.5);
	perfShutdown("test_done");
});

it("writes event-loop lag marks asynchronously and flushes on shutdown", async () => {
	const dir = tempDir();
	vi.stubEnv("PI_PERF_LOG_DIR", dir);
	perfInit({ version: "test" });
	beginEventLoopTurn();
	await new Promise((resolve) => setTimeout(resolve, 60));
	endEventLoopTurn();
	// Wait for async appendFile drain to land the turn summary without calling perfShutdown yet.
	await new Promise((resolve) => setTimeout(resolve, 50));
	const beforeShutdown = lines(dir);
	expect(beforeShutdown.some((row) => row.event === "event_loop_turn")).toBe(true);
	perfShutdown("test_done");
	const afterShutdown = lines(dir);
	expect(afterShutdown[afterShutdown.length - 1].event).toBe("shutdown");
});

it("prunes expired perf logs asynchronously without blocking perfInit", async () => {
	const dir = tempDir();
	const stale = join(dir, "perf-2020-01-01T00-00-00-000Z-1.jsonl");
	const fresh = join(dir, "perf-2099-01-01T00-00-00-000Z-2.jsonl");
	const other = join(dir, "unrelated.jsonl");
	writeFileSync(stale, "{}\n");
	writeFileSync(fresh, "{}\n");
	writeFileSync(other, "{}\n");
	const oldDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
	utimesSync(stale, oldDate, oldDate);
	utimesSync(other, oldDate, oldDate);

	await pruneOldLogsAsync(dir);

	expect(existsSync(stale)).toBe(false);
	expect(existsSync(fresh)).toBe(true);
	expect(existsSync(other)).toBe(true);
});
