import assert from "node:assert/strict";
import childProcess from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import { executeAsyncSingle } from "../../src/runs/background/async-execution.ts";
import { readAsyncRecoveryDescriptor } from "../../src/runs/background/async-resume.ts";
import { buildRunnerChildLaunch } from "../../src/runs/background/runner-child-launch.ts";
import { validateSubagentRunConfig } from "../../src/runs/background/subagent-runner-bootstrap.ts";
import { createDefaultChildSessionFactory, type PiCodingAgentModule } from "../../src/runs/shared/child-session.ts";
import { DIRS, getAsyncConfigPath } from "../../src/shared/types.ts";
import type { SessionModelSettingsV1 } from "../../src/shared/session-model-settings.ts";
import { makeAgent } from "../support/helpers.ts";

/* oxlint-disable anti-slop/no-unknown-returns -- The fake SDK stream return is intentionally not consumed. */
/* oxlint-disable anti-slop/no-chained-type-assertions -- The offline fake crosses the external Pi SDK type boundary. */
/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- The fake SDK boundary is validated by the exercised session and dispatch assertions. */

const modelSettings: SessionModelSettingsV1 = {
	version: 1,
	defaultProvider: "openai-codex",
	defaultModel: "openai-codex/worker",
	roles: {},
	modelScope: { enforce: true, strict: true, allow: ["openai-codex/worker"], agents: {} },
};

test("detached recovery policy reaches the runner SDK and guards every stream dispatch", async (t) => {
	const root = fs.mkdtempSync(path.join(process.env.PI_SUBAGENTS_TEMP_ROOT ?? os.tmpdir(), "session-model-settings-integration-"));
	const runId = `session-model-settings-${Date.now().toString(36)}`;
	const asyncDir = path.join(DIRS.async, runId);
	const configPath = getAsyncConfigPath(runId);
	let fanoutDirectory: string | undefined;
	let capturedModel: { provider: string; id: string } | undefined;
	let activeSession: { agent: { streamFunction: (model: { provider: string; id: string }) => unknown } } | undefined;
	const dispatched: string[] = [];
	const spawn = t.mock.method(childProcess, "spawn", () => { throw new Error("bounded fake-runner failure after durable config write"); });
	syncBuiltinESMExports();
	try {
		const result = executeAsyncSingle(runId, {
			agent: "worker",
			task: "Run under the session-local profile",
			agentConfig: makeAgent("worker", { model: "openai-codex/worker" }),
			ctx: { pi: { events: { emit() {} } }, cwd: root, currentSessionId: "integration-model-policy", modelSettings },
			availableModels: [{ provider: "openai-codex", id: "worker", fullId: "openai-codex/worker", contextWindow: 32_000 }],
			artifactConfig: { enabled: false, includeInput: false, includeOutput: false, includeJsonl: false, includeMetadata: false, cleanupDays: 7 },
			shareEnabled: false,
			sessionRoot: path.join(root, "sessions"),
			maxSubagentDepth: 2,
			acceptance: false,
		});
		assert.equal(result.isError, true);
		assert.equal(spawn.mock.callCount(), 1, `runner spawn is bounded at a mocked boundary: ${result.content[0]?.text ?? "no error detail"}`);
		const config: unknown = JSON.parse(fs.readFileSync(configPath, "utf8"));
		validateSubagentRunConfig(config);
		fanoutDirectory = config.runFanoutBudget?.directory;
		assert.equal(JSON.stringify(config.inheritedChildRuntime?.modelSettings), JSON.stringify(modelSettings));
		const recovery = readAsyncRecoveryDescriptor(DIRS.async, runId);
		assert.equal(recovery?.modelSettingsPresent, true);
		assert.equal(JSON.stringify(recovery?.modelSettings), JSON.stringify(modelSettings));

		const runnerLaunch = buildRunnerChildLaunch(config.steps[0]!, {
			cwd: config.cwd,
			id: config.id,
			flatIndex: 0,
			inheritedChildRuntime: config.inheritedChildRuntime,
		}, { model: "openai-codex/worker", sessionEnabled: false, watchdogStatus() {} });
		const fakeSdk = {
			ModelRuntime: { create: async () => ({ async refresh() {}, registerProvider() {}, registerNativeProvider() {} }) },
			SettingsManager: { create: () => ({ getTheme: () => ({}) }) },
			DefaultResourceLoader: class { async reload() {} getExtensions() { return { errors: [], extensions: [], runtime: { pendingProviderRegistrations: [], pendingNativeProviderRegistrations: [], pendingVirtualModelRegistrations: [] } }; } },
			SessionManager: { inMemory: () => ({}) },
			initTheme() {},
			resolveCliModel({ cliModel }: { cliModel: string }) {
				const [provider, id] = cliModel.split("/");
				return { model: { provider, id } };
			},
			async createAgentSession(options: { model?: { provider: string; id: string } }) {
				capturedModel = options.model;
				const session = {
					model: options.model,
					agent: { streamFunction(model: { provider: string; id: string }) { dispatched.push(`${model.provider}/${model.id}`); return { kind: "stream" }; } },
					extensionRunner: { hasHandlers: () => false },
					async bindExtensions() {},
					dispose() {},
					subscribe() { return () => {}; },
					async prompt() {}, async steer() {}, async followUp() {}, async abort() {},
					messages: [], sessionFile: undefined, sessionId: "runner-policy-session",
				};
				activeSession = session;
				return { session };
			},
		} as unknown as PiCodingAgentModule;
		const factory = createDefaultChildSessionFactory({ loadPiCodingAgent: async () => fakeSdk });
		const child = await factory.create(runnerLaunch.session);
		assert.deepEqual(capturedModel, { provider: "openai-codex", id: "worker" });
		assert.ok(activeSession);
		activeSession!.agent.streamFunction({ provider: "openai-codex", id: "worker" });
		assert.throws(() => activeSession!.agent.streamFunction({ provider: "openai-codex", id: "outside-scope" }), /outside the configured subagent model scope/u);
		assert.deepEqual(dispatched, ["openai-codex/worker"]);
		await child.dispose();
		await factory.dispose();
	} finally {
		t.mock.restoreAll();
		syncBuiltinESMExports();
		fs.rmSync(root, { recursive: true, force: true });
		fs.rmSync(asyncDir, { recursive: true, force: true });
		fs.rmSync(configPath, { force: true });
		if (fanoutDirectory) fs.rmSync(fanoutDirectory, { recursive: true, force: true });
	}
});
