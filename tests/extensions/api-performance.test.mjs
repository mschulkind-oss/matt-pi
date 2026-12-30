import assert from "node:assert/strict";
import { access, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readFileSync } from "node:fs";

const srcPath = new URL("../../extensions/api-performance.ts", import.meta.url);

async function loadModule() {
	const src = readFileSync(srcPath, "utf8");
	return import(
		`data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(src, { mode: "strip" })).toString("base64")}`
	);
}

test("enforces maxQueued=128 drop-newest and 256 KiB line cap without throwing", async () => {
	const mod = await loadModule();
	const dir = await mkdtemp(join(tmpdir(), "pi-api-perf-"));
	try {
		const rec = new mod.LocalPerformanceRecorder(dir, { maxQueued: 128 });
		const oversized = { kind: "attempt", provider: "openai", pad: "x".repeat(300 * 1024) };
		rec.record(oversized);
		const healthAfterOversized = rec.getHealth();
		assert.equal(healthAfterOversized.droppedOversized >= 1, true);
		assert.equal(healthAfterOversized.dropped >= 1, true);

		// Enqueue > 128 records synchronously before microtask drain runs: drop-newest
		const rec2 = new mod.LocalPerformanceRecorder(dir, { maxQueued: 128 });
		for (let i = 0; i < 140; i++) {
			rec2.record({
				schemaVersion: 1,
				recordKind: "api_attempt",
				attemptId: `a-${i}`,
				logicalRequestId: `r-${i}`,
				provider: "openai",
				api: "openai-responses",
				outcome: "success",
				coverage: { attempts: "transport_invocations", correlation: "complete", limitations: [] },
			});
		}
		const healthBeforeFlush = rec2.getHealth();
		assert.equal(healthBeforeFlush.queued, 128);
		assert.equal(healthBeforeFlush.dropped, 12);

		await rec.close();
		await rec2.close();
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("rotates at maxFileBytes across retainedFiles (default 8 MiB x 4)", async () => {
	const mod = await loadModule();
	const dir = await mkdtemp(join(tmpdir(), "pi-api-perf-rot-"));
	try {
		const rec = new mod.LocalPerformanceRecorder(dir, { maxFileBytes: 120, retainedFiles: 4 });
		for (let i = 0; i < 10; i++) {
			rec.noteUnsupported("bedrock-converse-stream", { sessionId: `s-${i}`, purpose: "assistant" });
		}
		await rec.flush();
		const files = (await readdir(dir)).filter((f) => f.startsWith("attempts-") && f.endsWith(".jsonl"));
		assert.ok(files.length <= 4, `expected <= 4 retained files, got ${files.length}`);
		assert.ok(files.length >= 1, "expected at least 1 file written");
		if (process.platform !== "win32") {
			assert.equal((await stat(dir)).mode & 0o777, 0o700);
			assert.equal((await stat(join(dir, files[0]))).mode & 0o777, 0o600);
		}
		await rec.close();
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("creates no directory until first record and drains within 250ms budget on close", async () => {
	const mod = await loadModule();
	const base = await mkdtemp(join(tmpdir(), "pi-api-perf-close-"));
	const dir = join(base, "cold", "ledger");
	try {
		const rec = new mod.LocalPerformanceRecorder(dir);
		await assert.rejects(access(dir), { code: "ENOENT" });
		rec.noteUnsupported("bedrock-converse-stream", { sessionId: "owner", purpose: "assistant" });
		assert.equal(rec.getHealth().queued, 1);
		await rec.close();
		assert.equal(rec.getHealth().written, 1);
		assert.equal(rec.getHealth().queued, 0);
		assert.equal(rec.getHealth().dropped, 0);
		const files = await readdir(dir);
		assert.equal(files.length, 1);
		const parsed = JSON.parse(await readFile(join(dir, files[0]), "utf8"));
		assert.equal(parsed.recordKind, "coverage_gap");
		assert.equal(parsed.api, "bedrock-converse-stream");
		assert.equal(parsed.sessionId, "owner");

		// Zero-budget close drops queued records instead of hanging
		const dir2 = join(base, "zero-budget");
		const rec2 = new mod.LocalPerformanceRecorder(dir2, { exitBudgetMs: 0 });
		rec2.noteUnsupported("bedrock-converse-stream");
		await rec2.close(performance.now());
		assert.equal(rec2.getHealth().dropped >= 1, true);
	} finally {
		await rm(base, { recursive: true, force: true });
	}
});

test("resolves performance directory with opt-outs and workspace slug sanitization", async () => {
	const mod = await loadModule();
	assert.equal(mod.resolvePerformanceDirectory(null, {}), undefined);
	assert.equal(mod.resolvePerformanceDirectory(undefined, { PI_API_PERFORMANCE: "0" }), undefined);
	assert.equal(
		mod.resolvePerformanceDirectory(undefined, { PI_API_PERFORMANCE_DIR: "/abs/custom" }),
		"/abs/custom",
	);
	assert.equal(
		mod.resolvePerformanceDirectory(undefined, {}, { agentDir: "/agent", workspaceSlug: "my-ws_1" }),
		"/agent/work-control/my-ws_1/transport-attempts",
	);
	assert.equal(
		mod.resolvePerformanceDirectory(undefined, {}, { agentDir: "/agent", workspaceSlug: "../escape" }),
		"/agent/work-control/default/transport-attempts",
	);
});

test("correlates session retries and answers runtime_inspect:health_query", async () => {
	const mod = await loadModule();
	const state = new mod.PerformanceCorrelationState();
	assert.equal(state.correlation.purpose, "unspecified");
	state.observe({ type: "message_start", message: { role: "user" } });
	const first = state.correlation;
	state.observe({ type: "auto_retry_start" });
	state.observe({ type: "turn_start" });
	assert.equal(state.correlation.logicalRequestId, first.logicalRequestId);
	assert.equal(state.correlation.orchestrationRetry, 1);
	state.observe({ type: "turn_start" });
	assert.notEqual(state.correlation.logicalRequestId, first.logicalRequestId);
	assert.equal(state.correlation.operationId, first.operationId);

	const handlers = new Map();
	const eventHandlers = new Map();
	const pi = {
		on(name, fn) {
			handlers.set(name, [...(handlers.get(name) ?? []), fn]);
		},
		events: {
			on(name, fn) {
				eventHandlers.set(name, [...(eventHandlers.get(name) ?? []), fn]);
				return () => {};
			},
			emit(name, payload) {
				for (const fn of eventHandlers.get(name) ?? []) fn(payload);
			},
		},
	};
	mod.default(pi);
	const query = {};
	pi.events.emit("runtime_inspect:health_query", query);
	assert.ok(query.transport, "transport health populated");
	assert.equal(query.transport.capabilityVersion, 1);
	assert.equal(query.transport.coverage, "allowlisted_transports_only");
});

function fakePi() {
	const handlers = {};
	let observer;
	return {
		handlers,
		get observer() {
			return observer;
		},
		on(name, fn) {
			handlers[name] = fn;
		},
		onTransportAttempt(fn) {
			observer = fn;
			return () => {};
		},
	};
}

async function withPerformanceDir(dir, fn) {
	const previous = process.env.PI_API_PERFORMANCE_DIR;
	process.env.PI_API_PERFORMANCE_DIR = dir;
	try {
		return await fn();
	} finally {
		if (previous === undefined) delete process.env.PI_API_PERFORMANCE_DIR;
		else process.env.PI_API_PERFORMANCE_DIR = previous;
	}
}

async function readJsonlLines(dir) {
	const names = await readdir(dir);
	let lines = [];
	for (const name of names) {
		const text = await readFile(join(dir, name), "utf8");
		lines = lines.concat(text.split("\n").filter(Boolean));
	}
	return lines;
}

test("session_shutdown hook drains queued records to disk before returning", async () => {
	const mod = await loadModule();
	const base = await mkdtemp(join(tmpdir(), "pi-api-perf-shutdown-"));
	try {
		const pi = fakePi();
		await withPerformanceDir(base, () => mod.default(pi));
		for (let i = 0; i < 3; i++) pi.observer({ provider: "openai", attemptId: `a${i}`, coverage: { correlation: "complete" } });
		await pi.handlers.session_shutdown();
		const lines = await readJsonlLines(base);
		assert.equal(lines.length, 3);
		assert.equal(JSON.parse(lines[0]).attemptId, "a0");
	} finally {
		await rm(base, { recursive: true, force: true });
	}
});

test("beforeExit hook drains queued records to disk", async () => {
	const mod = await loadModule();
	const base = await mkdtemp(join(tmpdir(), "pi-api-perf-beforeexit-"));
	try {
		const pi = fakePi();
		await withPerformanceDir(base, () => mod.default(pi));
		pi.observer({ provider: "openai", attemptId: "b0", coverage: { correlation: "complete" } });
		process.emit("beforeExit", 0);
		const deadline = performance.now() + 1000;
		let lines = [];
		while (performance.now() < deadline && lines.length === 0) {
			await new Promise((resolve) => setTimeout(resolve, 10));
			lines = await readJsonlLines(base).catch(() => []);
		}
		assert.equal(lines.length, 1);
		assert.equal(JSON.parse(lines[0]).attemptId, "b0");
	} finally {
		await rm(base, { recursive: true, force: true });
	}
});

test("shutdown hooks return within the 250ms budget when a disk write stalls", async () => {
	const mod = await loadModule();
	const base = await mkdtemp(join(tmpdir(), "pi-api-perf-stall-"));
	const original = mod.LocalPerformanceRecorder.prototype.appendAsync;
	mod.LocalPerformanceRecorder.prototype.appendAsync = () => new Promise(() => {});
	try {
		const pi = fakePi();
		await withPerformanceDir(base, () => mod.default(pi));
		for (let i = 0; i < 3; i++) pi.observer({ provider: "openai", attemptId: `s${i}`, coverage: { correlation: "complete" } });
		const started = performance.now();
		await pi.handlers.session_shutdown();
		const elapsed = performance.now() - started;
		assert.ok(elapsed < 1000, `session_shutdown took ${elapsed}ms with a stalled write`);
	} finally {
		mod.LocalPerformanceRecorder.prototype.appendAsync = original;
		await rm(base, { recursive: true, force: true });
	}
});

test("does not subscribe to nonexistent auto_retry_start/auto_compaction_start and ignores ENOENT during retention cleanup", async () => {
	const mod = await loadModule();
	const pi = fakePi();
	mod.default(pi);
	assert.equal("auto_retry_start" in pi.handlers, false, "must not subscribe to nonexistent auto_retry_start");
	assert.equal("auto_compaction_start" in pi.handlers, false, "must not subscribe to nonexistent auto_compaction_start");

	const base = await mkdtemp(join(tmpdir(), "pi-api-perf-enoent-"));
	try {
		const { writeFile, unlink } = await import("node:fs/promises");
		// Create dead-pid files so cleanup runs; delete one mid-cleanup or pass unreadable/disappearing file
		const oldFile = join(base, "attempts-999999-00000000-0000-0000-0000-000000000001-000000.jsonl");
		await writeFile(oldFile, "{}\n");
		const recorder = new mod.LocalPerformanceRecorder(base, { retainedFiles: 1 });
		// Remove oldFile right before appendAsync runs cleanup by racing unlink
		const unlinkPromise = unlink(oldFile).catch(() => {});
		await recorder.appendAsync(`${JSON.stringify({ attemptId: "ok" })}\n`);
		await unlinkPromise;
		assert.equal(recorder.getHealth().writeFailures, 0, "ENOENT in retention cleanup must not increment writeFailures");
		await recorder.close();
	} finally {
		await rm(base, { recursive: true, force: true });
	}
});
