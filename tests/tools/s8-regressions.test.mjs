import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { frameToSvg } from "../../tools/storybook/frame-to-svg.mjs";
import { resolveWatchTargets, createDevServer } from "../../tools/storybook/dev-server.mjs";
import { maskFrame } from "../../tools/storybook/lockstep/normalize-diff.mjs";
import { createCaptureBarrier } from "../../tools/storybook/lockstep-parity.mjs";
import { checkLifecycleParity } from "../../tools/storybook/lifecycle-parity.mjs";
import { buildCachedCompactionReport } from "../../tools/cached-compaction-report.mjs";
import { backtestCachedCompaction } from "../../tools/cached-compaction-backtest.mjs";
import { assertLocalForkClean, materializeLocalForkCommit } from "../../tools/sync-fork-upstream.mjs";
import { runMutationSuite } from "../../tools/native-tui-mutation-check.mjs";
import { buildHubCards } from "../../tools/storybook/build.mjs";
import { PtyHandle } from "../../tools/storybook/pty-bridge.mjs";
import { tokenFg } from "../../tools/storybook/full-session-parity.mjs";
import { startSseServer, message, textBlock, gate } from "../../tools/storybook/lockstep/sse-server.mjs";
import { compactFrame } from "../../tools/native-tui-qa.mjs";

test("maskFrame handles wide glyphs and combining marks without TypeError or offset corruption", () => {
	const frame = {
		id: "wide-mask",
		width: 14,
		height: 1,
		rows: [
			{
				cells: [
					{ ch: "中", w: 2 },
					{ ch: "", w: 0 },
					{ ch: "a\u0301" },
					{ ch: " " },
					{ ch: "1" },
					{ ch: "2" },
					{ ch: ":" },
					{ ch: "3" },
					{ ch: "4" },
				],
			},
		],
	};
	const masked = maskFrame(frame);
	const chars = masked.rows[0].cells.map((c) => c.ch);
	assert.equal(chars[0], "中");
	assert.equal(chars[1], "");
	assert.equal(chars[2], "a\u0301");
	assert.equal(chars.slice(4, 9).join(""), "\x01\x01\x01\x01\x01");
});

test("createCaptureBarrier.abort unblocks surviving side immediately", async () => {
	const barrier = createCaptureBarrier({ timeoutMs: 20_000 });
	const start = Date.now();
	const waiter = barrier.arrive("working", "native");
	barrier.abort(new Error("pi crashed"));
	await assert.rejects(waiter, /pi crashed/);
	assert.ok(Date.now() - start < 1000);
});

test("resolveWatchTargets ignores generated pty-frames.json files", () => {
	const targets = resolveWatchTargets();
	const sb = targets.find((t) => t.dir.endsWith("tools/storybook"));
	assert.ok(sb && typeof sb.filter === "function");
	assert.equal(sb.filter("pty-frames.json"), false);
	assert.equal(sb.filter("pi-pty-frames.json"), false);
	assert.equal(sb.filter("build.mjs"), true);
});

test("dev-server HEAD /events does not leak a client into broadcast", async () => {
	const tmp = mkdtempSync(join(tmpdir(), "sb-dev-head-"));
	const pagePath = join(tmp, "index.html");
	writeFileSync(pagePath, "<html><body>ok</body></html>");
	const srv = createDevServer({ pagePath, port: 0, watchPaths: [] });
	const addr = await srv.start();
	try {
		await new Promise((resolve, reject) => {
			const req = http.request({ host: addr.address, port: addr.port, path: "/events", method: "HEAD" }, (res) => {
				res.resume();
				res.on("end", resolve);
			});
			req.on("error", reject);
			req.end();
		});
		// broadcast should not throw on a closed HEAD response
		srv.broadcast("reload", {});
	} finally {
		await srv.stop();
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("frameToSvg renders cell.inverse by swapping fg/bg and skips w=0 underline continuation cells", () => {
	const frame = {
		id: "inv",
		width: 4,
		height: 1,
		rows: [
			{
				cells: [
					{ ch: " ", inverse: true, fg: "#ff0000" },
					{ ch: "中", w: 2, underline: true },
					{ ch: "", w: 0, underline: true },
				],
			},
		],
	};
	const svg = frameToSvg(frame);
	assert.match(svg, /fill="#ff0000"/);
	// Only one underline tspan (the wide lead cell), not a second shifted continuation tspan
	const underlineMatches = svg.match(/text-decoration="underline"/g) ?? [];
	assert.equal(underlineMatches.length, 1);
});

test("checkLifecycleParity fails when one side has compacting and the other omits it", () => {
	const mk = (lines) => ({ rows: lines.map((l) => ({ cells: [...l].map((ch) => ({ ch })) })) });
	const RULE = "─".repeat(40);
	const base = {
		resumed: mk(["Resumed at x", " Prompt 1", "", " Prompt 2", "", " warning", RULE, "", RULE]),
		"after-submit": mk(["Resumed at x", " Prompt", RULE, "", RULE]),
		"history-up": mk(["Resumed at x", " Prompt", RULE, " Prompt", RULE]),
		"ctrl-enter": mk(["Resumed at x", " ack", " notice", " ctrl", RULE, "", RULE]),
	};
	const withCompacting = { ...base, compacting: mk(["── ⠧ Compacting... ──", "", RULE]) };
	const failures = checkLifecycleParity(withCompacting, base);
	assert.ok(failures.some((f) => f.includes("compaction: native")));
});

test("buildCachedCompactionReport does not misattribute compaction_cached transport cost and counts suspensionEvents once", () => {
	const tmp = mkdtempSync(join(tmpdir(), "cc-report-s8-"));
	const telemetryDir = join(tmp, "telemetry");
	const transportDir = join(tmp, "transport");
	mkdirSync(telemetryDir, { recursive: true });
	mkdirSync(transportDir, { recursive: true });
	const records = [
		{
			schemaVersion: 1,
			recordKind: "outcome",
			recordId: "out-1",
			processRunId: "p1",
			bootId: "b1",
			routeId: "r1",
			correlationOperationId: "op1",
			outcome: "committed_standalone",
			routeSuspended: true,
			routeSuspensionChanged: false,
			timestamp: "2026-12-31T00:00:02Z",
		},
		{
			schemaVersion: 1,
			recordKind: "attempt",
			recordId: "att-rec-1",
			processRunId: "p1",
			bootId: "b1",
			routeId: "r1",
			correlationOperationId: "op1",
			attemptId: "att1",
			timestamp: "2026-12-31T00:00:01Z",
		},
	];
	const transportRecords = [
		{
			schemaVersion: 1,
			purpose: "compaction_cached",
			operationId: "op1",
			attemptId: "att1",
			cost: { usd: 0.42 },
		},
	];
	writeFileSync(join(telemetryDir, "events.jsonl"), records.map((r) => JSON.stringify(r)).join("\n") + "\n");
	writeFileSync(join(transportDir, "transport.jsonl"), transportRecords.map((r) => JSON.stringify(r)).join("\n") + "\n");
	try {
		const res = buildCachedCompactionReport({ inputs: [telemetryDir], transportDirs: [transportDir], sessionsDirs: [join(tmp, "sessions")] });
		assert.equal(res.routes.r1.costs.fallbackObservedUsd, null);
		assert.equal(res.routes.r1.costs.observedCachedUsd, 0.42);
		assert.equal(res.routes.r1.suspensionEvents, 0);
		assert.equal(res.routes.r1.suspended, true);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("backtestCachedCompaction detects post-assistant thinking_level_change instead of masking it", async () => {
	const tmp = mkdtempSync(join(tmpdir(), "bt-post-assistant-"));
	const sessDir = join(tmp, "sessions");
	mkdirSync(sessDir, { recursive: true });
	const lines = [
		JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: "2026-12-31T00:00:00Z" }),
		JSON.stringify({ type: "model_change", id: "m1", parentId: null, timestamp: "2026-12-31T00:00:01Z", provider: "anthropic", modelId: "claude-sonnet-4-6" }),
		JSON.stringify({ type: "thinking_level_change", id: "t1", parentId: "m1", timestamp: "2026-12-31T00:00:02Z", thinkingLevel: "medium" }),
		JSON.stringify({ type: "message", id: "u1", parentId: "t1", timestamp: "2026-12-31T00:00:03Z", message: { role: "user", content: "hi" } }),
		JSON.stringify({
			type: "message",
			id: "a1",
			parentId: "u1",
			timestamp: "2026-12-31T00:00:04Z",
			message: {
				role: "assistant",
				provider: "anthropic",
				model: "claude-sonnet-4-6",
				api: "anthropic-messages",
				stopReason: "stop",
				content: [{ type: "text", text: "hello" }],
				usage: { input: 1000, cacheRead: 0, cacheWrite: 0, output: 10 },
			},
		}),
		JSON.stringify({ type: "thinking_level_change", id: "t2", parentId: "a1", timestamp: "2026-12-31T00:00:05Z", thinkingLevel: "high" }),
		JSON.stringify({ type: "compaction", id: "c1", parentId: "t2", timestamp: "2026-12-31T00:00:06Z", firstKeptEntryId: "u1", summary: "s", tokensBefore: 50000 }),
	];
	writeFileSync(join(sessDir, "s1.jsonl"), lines.join("\n") + "\n");
	try {
		const res = await backtestCachedCompaction({ sessionsDirs: [sessDir], assumeApproved: true });
		assert.equal(res.summary.compactionPointsTotal, 1);
		assert.equal(res.summary.skippedCount, 1);
		assert.ok(Object.keys(res.summary.skipReasonBreakdown).some((k) => k.includes("thinking")));
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("assertLocalForkClean refuses dirty fork tree and materializeLocalForkCommit creates snapshot commit", () => {
	const tmp = mkdtempSync(join(tmpdir(), "sync-fork-s8-"));
	const repoRoot = join(tmp, "repo");
	const scratchDir = join(tmp, "scratch");
	mkdirSync(join(repoRoot, "forks", "pi"), { recursive: true });
	mkdirSync(scratchDir, { recursive: true });

	const runGit = (cwd, args) => {
		const res = spawnSync("git", args, { cwd, encoding: "utf8" });
		assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
		return res.stdout.trim();
	};

	try {
		runGit(repoRoot, ["init", "-b", "main"]);
		runGit(repoRoot, ["config", "user.name", "Test"]);
		runGit(repoRoot, ["config", "user.email", "test@example.com"]);
		writeFileSync(join(repoRoot, "forks", "pi", "hello.txt"), "local fork v1\n");
		writeFileSync(join(repoRoot, "forks", "pi", ".gitignore"), "*.ignored\n");
		runGit(repoRoot, ["add", "."]);
		runGit(repoRoot, ["commit", "-m", "initial fork"]);

		// Clean tree passes
		assertLocalForkClean(repoRoot, "pi");

		// Dirty/untracked file in forks/pi is refused
		writeFileSync(join(repoRoot, "forks", "pi", "dirty.txt"), "uncommitted\n");
		assert.throws(() => assertLocalForkClean(repoRoot, "pi"), /Refusing to overwrite forks\/pi/);
		rmSync(join(repoRoot, "forks", "pi", "dirty.txt"));

		// Initialize scratchDir with a base commit and materialize HEAD:forks/pi onto it
		runGit(scratchDir, ["init", "-b", "main"]);
		runGit(scratchDir, ["config", "user.name", "Test"]);
		runGit(scratchDir, ["config", "user.email", "test@example.com"]);
		writeFileSync(join(scratchDir, "hello.txt"), "upstream base\n");
		runGit(scratchDir, ["add", "."]);
		runGit(scratchDir, ["commit", "-m", "base"]);
		const baseSha = runGit(scratchDir, ["rev-parse", "HEAD"]);

		const snapshotSha = materializeLocalForkCommit(repoRoot, scratchDir, "pi", baseSha);
		assert.match(snapshotSha, /^[0-9a-f]{40}$/);
		assert.equal(runGit(scratchDir, ["rev-parse", `${snapshotSha}^`]), baseSha);
		assert.equal(runGit(scratchDir, ["show", `${snapshotSha}:hello.txt`]), "local fork v1");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("runMutationSuite classifies signal-killed go test as outcome error rather than killed", () => {
	const tmp = mkdtempSync(join(tmpdir(), "mut-signal-s8-"));
	const srcDir = join(tmp, "src");
	const binDir = join(tmp, "bin");
	const workRoot = join(tmp, "work");
	mkdirSync(srcDir, { recursive: true });
	mkdirSync(binDir, { recursive: true });
	writeFileSync(join(srcDir, "demo.go"), "package demo\nfunc val() string { return \"alpha\" }\n");
	const fakeGo = join(binDir, "go");
	writeFileSync(fakeGo, "#!/usr/bin/env sh\nkill -KILL $$\n");
	chmodSync(fakeGo, 0o755);

	try {
		const res = runMutationSuite({
			srcDir,
			workRoot,
			env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` },
			mutants: [
				{
					id: "sigkill-mutant",
					file: "demo.go",
					description: "signal kill test",
					find: "\"alpha\"",
					replace: "\"beta\"",
					testPattern: "TestDemo",
					packages: ["./..."],
				},
			],
		});
		assert.equal(res.total, 1);
		assert.equal(res.killed, 0);
		assert.equal(res.errored, 1);
		assert.equal(res.results[0].outcome, "error");
		assert.match(res.results[0].detail, /signal SIGKILL/);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("buildHubCards emits both compare and ours cards for paired Go/TS semantic stories", () => {
	const mkFrame = (id, runtime, text) => ({
		id,
		runtime,
		title: `Story ${id}`,
		width: 40,
		height: 1,
		rows: [{ cells: [...text].map((ch) => ({ ch })) }],
	});
	const cards = buildHubCards({
		transcript: [],
		stories: [mkFrame("sem-1", "ts", "hello"), mkFrame("sem-1", "go", "hello")],
		ptyFrames: [],
		piPtyFrames: [],
		rules: [],
	});
	assert.ok(cards.some((c) => c.tab === "compare" && c.id === "compare-sem-1"));
	assert.ok(cards.some((c) => c.tab === "ours" && c.id === "story-sem-1"));
	assert.ok(cards.some((c) => c.tab === "original" && c.id === "story-sem-1"));
});

test("PtyHandle flushes all stdout bytes before close resolves and handles early exit cleanly", async () => {
	const handle = new PtyHandle({
		binary: process.execPath,
		args: ["-e", "process.stdout.write('flushed-日本語-ok')"],
		cols: 80,
		rows: 10,
	});
	await handle.exitPromise;
	assert.equal(handle.exited, true);
	assert.equal(handle.exitCode, 0);
	assert.ok(handle.raw.includes("flushed-日本語-ok"));
	assert.ok(handle.text().includes("flushed-日本語-ok"));
});

test("tokenFg maps offset accurately past wide glyphs and combining marks", () => {
	const row = {
		cells: [
			{ ch: "中", w: 2, fg: "#111111" },
			{ ch: "", w: 0, fg: "#111111" },
			{ ch: "a\u0301", fg: "#222222" },
			{ ch: " ", fg: "#333333" },
			{ ch: "s", fg: "#44aa55" },
			{ ch: "h", fg: "#44aa55" },
			{ ch: "e", fg: "#44aa55" },
			{ ch: "l", fg: "#44aa55" },
			{ ch: "l", fg: "#44aa55" },
		],
	};
	assert.equal(tokenFg(row, "shell"), "#44aa55");
	assert.equal(tokenFg(row, "missing"), null);
});

test("startSseServer handles client socket destroy mid-stream and awaitHold timeout", async () => {
	const srv = await startSseServer();
	try {
		srv.enqueue("pi", message([textBlock("hi"), gate("mid"), textBlock("there")]));
		const req = http.request(`${srv.baseUrl("pi")}/v1/messages`, {
			method: "POST",
			headers: { "content-type": "application/json" },
		});
		req.on("error", () => {});
		req.end(JSON.stringify({ model: "claude-sonnet-4-6", messages: [] }));
		await srv.awaitHold("pi", "mid", { timeoutMs: 2000 });
		req.destroy();
		srv.release("pi", "mid");
		await assert.rejects(srv.awaitHold("native", "never", { timeoutMs: 30 }), /never reached hold "never"/);
	} finally {
		await srv.close();
	}
});

test("compactFrame preserves trailing inverse, bg, or underline spaces while trimming plain trailing blanks", () => {
	const frame = {
		id: "c1",
		title: "t",
		surface: "s",
		width: 5,
		height: 2,
		rows: [
			{ cells: [{ ch: "A" }, { ch: " ", inverse: true }, { ch: " " }, { ch: " " }] },
			{ cells: [{ ch: " " }, { ch: " " }] },
		],
	};
	const compacted = compactFrame(frame, { extra: 1 });
	assert.equal(compacted.extra, 1);
	assert.equal(compacted.rows[0].cells.length, 2);
	assert.equal(compacted.rows[0].cells[1].inverse, true);
	assert.equal(compacted.rows[1].cells.length, 0);
});
