import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import "../helpers/pi-sdk-resolver.mjs";
import { parseArgs, runRouteProbe } from "../../tools/cached-compaction-probe.mjs";

const REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const CLI_PATH = join(REPO_ROOT, "tools", "cached-compaction-probe.mjs");
// The telemetry class is loaded from source here, not re-exported by the probe, so that the
// probe itself loads no TypeScript until a mode needs it.
const { CachedCompactionTelemetryRecorder } = await import(
	pathToFileURL(join(REPO_ROOT, "forks/pi/packages/coding-agent/src/core/compaction/cached-telemetry.ts")).href
);

function makeTempDir(prefix) {
	return mkdtempSync(join(process.cwd(), prefix));
}

describe("cached-compaction-probe", () => {
	it("passes on fake cached provider meeting >=90% cache read after tool result and emits approval snippet without mutating files", async () => {
		const dir = makeTempDir(".tmp-cc-probe-");
		const routesFile = join(dir, "cached-compaction-routes.json");
		const originalRoutes = JSON.stringify({ routes: [] });
		writeFileSync(routesFile, originalRoutes, "utf8");

		try {
			const pass = await runRouteProbe({
				mode: "fake",
				fakeScenario: "pass",
				telemetryDir: dir,
			});
			assert.equal(pass.passed, true);
			assert.equal(pass.passClass, "pass");
			assert.equal(pass.failClass, undefined);
			assert.ok(pass.cacheReadRatio >= 0.9);
			assert.equal(pass.postToolResult, true);
			assert.equal(pass.nativeReasoning, true);
			assert.equal(pass.prefixMatched, true);
			assert.equal(pass.usageReported, true);
			assert.ok(pass.priorPromptTokens > 0);
			assert.ok(pass.approvalSnippet);
			assert.equal(pass.approvalSnippet.routeFingerprint, pass.routeFingerprint);
			assert.equal(pass.approvalSnippet.routeId, pass.routeId);
			assert.equal(pass.approvalSnippet.evidenceId, pass.probeId);
			assert.equal(pass.approvalSnippet.maxContextTested, pass.priorPromptTokens);

			// Must never mutate owner approval files
			assert.equal(readFileSync(routesFile, "utf8"), originalRoutes);

			// Must emit a content-free probe JSONL record
			const jsonlFiles = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
			assert.equal(jsonlFiles.length, 1);
			const lines = readFileSync(join(dir, jsonlFiles[0]), "utf8").trim().split("\n");
			assert.equal(lines.length, 1);
			const rec = JSON.parse(lines[0]);
			assert.equal(rec.recordKind, "probe");
			assert.equal(rec.passClass, "pass");
			assert.equal(rec.routeFingerprint, pass.routeFingerprint);
			assert.ok(rec.priorPromptTokens > 0);
			assert.ok(rec.cacheReadRatio >= 0.9);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("fails on low cache ratio, prefix mismatch, tool call, unreported usage, length stop, empty output, summary too large, missing tool result, and abort without emitting approvalSnippet", async () => {
		const dir = makeTempDir(".tmp-cc-probe-fail-");
		const recorder = new CachedCompactionTelemetryRecorder(dir);
		try {
			const low = await runRouteProbe({
				mode: "fake",
				fakeScenario: "low_cache_ratio",
				telemetryDir: dir,
				recorder,
			});
			assert.equal(low.passed, false);
			assert.equal(low.failClass, "cache_ratio_below_threshold");
			assert.equal(low.approvalSnippet, undefined);

			const mismatch = await runRouteProbe({
				mode: "fake",
				fakeScenario: "prefix_mismatch",
				telemetryDir: dir,
				recorder,
			});
			assert.equal(mismatch.passed, false);
			assert.equal(mismatch.failClass, "prefix_mismatch");
			assert.equal(mismatch.prefixMatched, false);
			assert.equal(mismatch.approvalSnippet, undefined);

			const toolCall = await runRouteProbe({
				mode: "fake",
				fakeScenario: "tool_call",
				telemetryDir: dir,
				recorder,
			});
			assert.equal(toolCall.passed, false);
			assert.equal(toolCall.failClass, "tool_call_returned");
			assert.equal(toolCall.toolCallAttempted, true);
			assert.equal(toolCall.stopReason, "toolUse");
			assert.equal(toolCall.approvalSnippet, undefined);

			const unreported = await runRouteProbe({
				mode: "fake",
				fakeScenario: "unreported_usage",
				telemetryDir: dir,
				recorder,
			});
			assert.equal(unreported.passed, false);
			assert.equal(unreported.failClass, "usage_unreported");
			assert.equal(unreported.usageReported, false);
			assert.equal(unreported.approvalSnippet, undefined);

			const lengthStop = await runRouteProbe({
				mode: "fake",
				fakeScenario: "length_stop",
				telemetryDir: dir,
				recorder,
			});
			assert.equal(lengthStop.passed, false);
			assert.equal(lengthStop.failClass, "length_stop");
			assert.equal(lengthStop.stopReason, "length");
			assert.equal(lengthStop.approvalSnippet, undefined);

			const emptyOutput = await runRouteProbe({
				mode: "fake",
				fakeScenario: "empty_output",
				telemetryDir: dir,
				recorder,
			});
			assert.equal(emptyOutput.passed, false);
			assert.equal(emptyOutput.failClass, "empty_output");
			assert.equal(emptyOutput.emptyOutput, true);
			assert.equal(emptyOutput.approvalSnippet, undefined);

			const tooLarge = await runRouteProbe({
				mode: "fake",
				fakeScenario: "summary_too_large",
				telemetryDir: dir,
				recorder,
			});
			assert.equal(tooLarge.passed, false);
			assert.equal(tooLarge.failClass, "summary_too_large");
			assert.equal(tooLarge.approvalSnippet, undefined);

			const missingToolResult = await runRouteProbe({
				mode: "fake",
				fakeScenario: "missing_tool_result_history",
				telemetryDir: dir,
				recorder,
			});
			assert.equal(missingToolResult.passed, false);
			assert.equal(missingToolResult.failClass, "missing_tool_result_history");
			assert.equal(missingToolResult.postToolResult, false);
			assert.equal(missingToolResult.approvalSnippet, undefined);

			const controller = new AbortController();
			controller.abort();
			const aborted = await runRouteProbe({
				mode: "fake",
				fakeScenario: "pass",
				telemetryDir: dir,
				recorder,
				signal: controller.signal,
			});
			assert.equal(aborted.passed, false);
			assert.equal(aborted.failClass, "abort");
			assert.equal(aborted.approvalSnippet, undefined);

			recorder.close();

			// All 9 failed probes should be recorded in telemetry without content
			const jsonlFiles = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
			assert.equal(jsonlFiles.length, 1);
			const raw = readFileSync(join(dir, jsonlFiles[0]), "utf8");
			assert.equal(raw.includes("probe_echo"), false);
			assert.equal(raw.includes("Context calibration block"), false);
			const lines = raw.trim().split("\n").filter(Boolean);
			assert.equal(lines.length, 9);
			const classes = lines.map((l) => JSON.parse(l).passClass);
			assert.deepEqual(classes, [
				"cache_ratio_below_threshold",
				"prefix_mismatch",
				"tool_call_returned",
				"usage_unreported",
				"length_stop",
				"empty_output",
				"summary_too_large",
				"missing_tool_result_history",
				"abort",
			]);
		} finally {
			recorder.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("refuses live execution without --route and requires explicit mode", async () => {
		assert.throws(() => parseArgs(["--live"]), /--route/);
		assert.throws(() => parseArgs([]), /--fake|--live/);
		assert.throws(() => parseArgs(["--fake", "--live", "--route", "openrouter/test"]), /mutually exclusive|both/i);
		assert.throws(() => parseArgs(["--live", "--route", "invalid-no-slash"]), /provider\/selectorId/);
		await assert.rejects(() => runRouteProbe({ mode: "live" }), /route/);
	});

	it("CLI supports --help, refuses --live without --route, and runs --fake --json cleanly", () => {
		const helpRes = spawnSync(process.execPath, [CLI_PATH, "--help"], { encoding: "utf8" });
		assert.equal(helpRes.status, 0);
		assert.match(helpRes.stdout, /--fake/);
		assert.match(helpRes.stdout, /--live/);
		assert.match(helpRes.stdout, /--route/);

		const refuseRes = spawnSync(process.execPath, [CLI_PATH, "--live"], { encoding: "utf8" });
		assert.notEqual(refuseRes.status, 0);
		assert.match(refuseRes.stderr, /--route/);

		const dir = makeTempDir(".tmp-cc-probe-cli-");
		try {
			const fakeRes = spawnSync(
				process.execPath,
				[CLI_PATH, "--fake", "--json", "--telemetry-dir", dir],
				{ encoding: "utf8" },
			);
			assert.equal(fakeRes.status, 0, fakeRes.stderr);
			const parsed = JSON.parse(fakeRes.stdout);
			assert.equal(parsed.passed, true);
			assert.equal(parsed.mode, "fake");
			assert.ok(parsed.approvalSnippet);
			const jsonlFiles = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
			assert.equal(jsonlFiles.length, 1);
			assert.equal(existsSync(join(dir, "cached-compaction-routes.json")), false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
