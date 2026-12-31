import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { stampRuntimeBuild } from "../../forks/pi/scripts/stamp-runtime-build.mjs";
import "../helpers/pi-sdk-resolver.mjs";

const REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const PROBE = join(REPO_ROOT, "tools/cached-compaction-probe.mjs");
const RESOLVER = pathToFileURL(join(REPO_ROOT, "tests/helpers/pi-sdk-resolver.mjs")).href;
const SRC_CORE = join(REPO_ROOT, "forks/pi/packages/coding-agent/src/core");

const { matchRouteApproval } = await import(pathToFileURL(join(SRC_CORE, "compaction/cached-route.ts")).href);

// An in-process stand-in for a provider: no socket is ever opened. Each prompt writes REQUEST to
// stderr and creates REQUEST_SENT, so a test can prove what happened before the first request.
const STUB_SDK = `
import { writeFileSync } from "node:fs";
import { LastRequestCapture } from "./compaction/cached-executor.js";
import { computeRouteFingerprint } from "./compaction/cached-route.js";
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
export async function createAgentSession({ model, customTools }) {
	const tools = customTools.map(({ name, description, parameters }) => ({ name, description, parameters }));
	const systemPrompt = "stub";
	const base = { role: "assistant", api: model.api, provider: model.provider, model: model.id };
	const usage = { input: 200, output: 40, cacheRead: 2200, cacheWrite: 0, totalTokens: 2440, cost };
	const messages = [
		{ role: "user", content: [{ type: "text", text: "Call the probe_echo tool" }], timestamp: 1 },
		{ ...base, content: [{ type: "toolCall", id: "c1", name: "probe_echo", arguments: { value: "a" } }], usage, stopReason: "toolUse", timestamp: 2 },
		{ role: "toolResult", toolCallId: "c1", toolName: "probe_echo", content: [{ type: "text", text: "echo:a" }], isError: false, timestamp: 3 },
		{ ...base, content: [{ type: "text", text: "OK" }], usage, stopReason: "stop", timestamp: 4 },
	];
	const capture = new LastRequestCapture();
	capture.recordPendingPayload({
		serializedPayload: { model: model.id, system: systemPrompt, tools, messages: messages.map(({ role, content }) => ({ role, content })) },
		model, systemPrompt, tools, messages,
	});
	capture.commitPendingLiveSuccess({ branchLeafId: "leaf", routeFingerprint: computeRouteFingerprint(model).fingerprint, thinkingLevel: "off", usage });
	const summary = { ...base, content: [{ type: "text", text: "## Goal\\nStub summary." }], usage: { ...usage, input: 80, cacheRead: 2400 }, stopReason: "stop", timestamp: 5 };
	return { session: {
		messages, _lastRequestCapture: capture,
		agent: { state: { systemPrompt, tools }, streamFunction: () => ({
			async *[Symbol.asyncIterator]() { yield { type: "done", reason: "stop", message: summary }; },
			result: async () => summary,
		}) },
		async prompt() { writeFileSync(process.env.REQUEST_SENT, "x"); process.stderr.write("REQUEST\\n"); },
		async abort() {}, dispose() {},
	} };
}
`;

const STUB_RUNTIME = `
export const ModelRuntime = { create: async () => ({
	getModel: (provider, id) => ({ id, wireId: id, name: id, provider, api: "openai-completions", baseUrl: "https://probe.invalid/v1", reasoning: true, input: ["text"], cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1 }, contextWindow: 128000, maxTokens: 4096 }),
	hasConfiguredAuth: () => true,
}) };
`;

describe("cached-compaction-probe --live against a compiled Pi", () => {
	let dir;
	let piRoot;
	let marker;

	beforeEach(() => {
		dir = mkdtempSync(join(REPO_ROOT, ".tmp-cc-probe-live-"));
		piRoot = join(dir, "packages/coding-agent");
		marker = join(dir, "request-sent");
		const core = join(piRoot, "dist/core");
		mkdirSync(join(core, "compaction"), { recursive: true });
		writeFileSync(join(piRoot, "package.json"), '{"name":"@earendil-works/pi-coding-agent","version":"9.9.9","type":"module"}');
		for (const name of ["cached-planner", "cached-executor", "cached-route", "cached-telemetry"]) {
			const source = pathToFileURL(join(SRC_CORE, "compaction", `${name}.ts`)).href;
			writeFileSync(join(core, "compaction", `${name}.js`), `export * from ${JSON.stringify(source)};\n`);
		}
		writeFileSync(join(core, "sdk.js"), STUB_SDK);
		writeFileSync(join(core, "model-runtime.js"), STUB_RUNTIME);
		writeFileSync(join(core, "session-manager.js"), "export const SessionManager = { inMemory: () => ({}) };\n");
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	function probe(...extra) {
		return spawnSync(
			process.execPath,
			["--import", RESOLVER, PROBE, "--live", "--route", "stub/route", "--thinking", "off", "--telemetry-dir", join(dir, "telemetry"), ...extra],
			{ encoding: "utf8", timeout: 60_000, env: { ...process.env, REQUEST_SENT: marker, PI_CODING_AGENT_DIR: join(dir, "agent") } },
		);
	}

	function assertRefused(res, reason) {
		assert.notEqual(res.status, 0);
		assert.match(res.stderr, reason);
		assert.equal(existsSync(marker), false, "no request may be sent");
		assert.equal(existsSync(join(dir, "telemetry")), false, "a refused run records no probe");
	}

	it("prints a record that matches the stamped build it exercised and no other build", () => {
		const { buildDigest } = stampRuntimeBuild(dir);
		const res = probe("--pi-root", piRoot, "--json");
		assert.equal(res.status, 0, res.stderr);
		const { approvalSnippet } = JSON.parse(res.stdout);
		assert.equal(approvalSnippet.buildId, buildDigest);

		// approvalSnippet carries every descriptor field except baseUrl and compat.
		const route = { ...approvalSnippet, fingerprint: approvalSnippet.routeFingerprint };
		const { strategyVersion, serializerVersion } = approvalSnippet;
		const runtime = { buildId: buildDigest, strategyVersion, serializerVersion };
		assert.equal(matchRouteApproval([approvalSnippet], route, runtime).matched, true);
		assert.deepEqual(matchRouteApproval([approvalSnippet], route, { ...runtime, buildId: "0".repeat(64) }), {
			matched: false,
			reason: "stale_build_or_serializer",
		});
	});

	it("names the package directory and build id on stderr before the first request", () => {
		const { buildDigest } = stampRuntimeBuild(dir);
		const { stderr } = probe("--pi-root", piRoot, "--json");
		const request = stderr.indexOf("REQUEST");
		assert.ok(request > 0, stderr);
		for (const text of [piRoot, buildDigest]) {
			const at = stderr.indexOf(text);
			assert.ok(at >= 0 && at < request, `${text} must be printed before the first request:\n${stderr}`);
		}
	});

	it("refuses a missing build before any request", () => {
		rmSync(join(piRoot, "dist"), { recursive: true });
		assertRefused(probe("--pi-root", piRoot), /compiled output/i);
	});

	it("refuses a build without a digest instead of falling back to its commit or version", () => {
		writeFileSync(
			join(piRoot, "dist/core/runtime-build.js"),
			'export const runtimeBuildIdentity = { version: "9.9.9", forkCommit: "abc123", buildDigest: null };\n',
		);
		assertRefused(probe("--pi-root", piRoot), /buildDigest/);
	});

	it("refuses a build that will not load", () => {
		writeFileSync(join(piRoot, "dist/core/sdk.js"), 'throw new Error("broken build");\n');
		stampRuntimeBuild(dir);
		assertRefused(probe("--pi-root", piRoot), /broken build/);
	});

	it("needs a value for --pi-root and rejects it with --fake", () => {
		assert.match(probe("--pi-root").stderr, /--pi-root requires/);
		const fake = spawnSync(process.execPath, [PROBE, "--fake", "--pi-root", piRoot], { encoding: "utf8" });
		assert.equal(fake.status, 2);
		assert.match(fake.stderr, /--pi-root .*--live/);
		assert.deepEqual(readdirSync(dir), ["packages"]);
	});

	it("preserves error.message in failReason when a live probe fails", () => {
		writeFileSync(
			join(piRoot, "dist/core/sdk.js"),
			'export async function createAgentSession() { throw new Error("upstream 502 bad gateway"); }\n',
		);
		stampRuntimeBuild(dir);
		const res = probe("--pi-root", piRoot, "--json");
		assert.equal(res.status, 1, res.stderr);
		const report = JSON.parse(res.stdout);
		assert.equal(report.passed, false);
		assert.equal(report.failClass, "provider_error");
		assert.match(report.failReason, /upstream 502 bad gateway/);
		assert.notEqual(report.failReason, "Error");
	});
});
