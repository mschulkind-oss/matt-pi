import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { createSubagentExtension, registerSessionModelSettingsFlag, resolveSessionModelSettings } from "../../src/api/model-settings.ts";
import { runSync } from "../../src/runs/foreground/execution.ts";
import { buildRunnerChildLaunch } from "../../src/runs/background/runner-child-launch.ts";
import { validateSubagentRunConfig } from "../../src/runs/background/subagent-runner-bootstrap.ts";
import { buildInProcessChildLaunch } from "../../src/runs/shared/child-launch.ts";
import { createDefaultChildSessionFactory, setChildSessionFactory, type PiCodingAgentModule, type ChildSessionFactory, type ChildSession } from "../../src/runs/shared/child-session.ts";
import { createPlacementAwareChildSessionFactory } from "../../src/runs/shared/herdr-placed-run.ts";
import { createChildHooks, isReadonlyChildHookProfile } from "../../src/runs/shared/child-hooks.ts";
import type { ChildRuntimeConfig } from "../../src/runs/shared/child-runtime-config.ts";
import { createSubagentExecutor, type SubagentParamsLike } from "../../src/runs/foreground/subagent-executor.ts";
import { createChildSafeState } from "../../src/extension/fanout-child.ts";
import { readAsyncRecoveryDescriptor } from "../../src/runs/background/async-resume.ts";
import { createRunFanoutBudget, getRunFanoutBudgetSnapshot, readRunFanoutBudgetDescriptor } from "../../src/runs/shared/run-fanout-budget.ts";
import { DIRS, TEMP_ROOT_DIR, getAsyncConfigPath } from "../../src/shared/types.ts";
import { recoveryDescriptorPath } from "../../src/runs/shared/run-launch-folder.ts";
import type { SessionModelSettingsV1 } from "../../src/shared/session-model-settings.ts";
import { createEventBus, makeAgent, makeMinimalCtx, writeFileCreatingDir } from "../support/helpers.ts";
import { readStatus } from "../../src/shared/utils.ts";

/* oxlint-disable anti-slop/no-chained-type-assertions -- The offline SDK fake intentionally crosses one structural test-double boundary. */
/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- Minimal API/SDK doubles implement only the production methods these tests exercise. */
/* oxlint-disable anti-slop/no-runtime-typeof -- The flag tests deliberately submit a boolean to prove the typed SDK boundary rejects it. */
/* oxlint-disable anti-slop/no-unknown-parameters -- Fake extension and SDK handlers accept only the calls exercised by the production path. */
/* oxlint-disable anti-slop/no-unknown-returns -- Fake handlers return only values consumed by the production path under test. */

const modelSettings: SessionModelSettingsV1 = {
	version: 1 as const,
	defaultProvider: "openai-codex",
	defaultModel: null,
	roles: { "fixture-worker": "openai-codex/worker" },
	modelScope: { enforce: true as const, strict: true as const, allow: ["openai-codex/*"], agents: { "fixture-worker": { enforce: true as const, strict: true as const, allow: ["openai-codex/worker"] } } },
};

const modelRestriction: SessionModelSettingsV1 = {
	version: 1 as const,
	defaultProvider: "openai-codex",
	defaultModel: "openai-codex/worker",
	roles: {},
	modelScope: { enforce: true as const, strict: true as const, allow: ["openai-codex/worker"], agents: {} },
};

type RetainedModelPolicyFields = { modelSettingsPresent?: true; modelSettings?: SessionModelSettingsV1 };
type WorkflowModelPolicyDeps = { getModelSettings?: () => SessionModelSettingsV1; childRuntime?: ChildRuntimeConfig };

function retainedModelPolicyFields(settings?: SessionModelSettingsV1): RetainedModelPolicyFields {
	const fields: RetainedModelPolicyFields = {};
	if (settings) {
		fields.modelSettingsPresent = true;
		fields.modelSettings = settings;
	}
	return fields;
}

function workflowModelPolicyDeps(active?: SessionModelSettingsV1, additional?: SessionModelSettingsV1): WorkflowModelPolicyDeps {
	const deps: WorkflowModelPolicyDeps = {};
	if (active) deps.getModelSettings = () => active;
	if (additional) {
		const childRuntime: ChildRuntimeConfig = { depth: 1, fanoutChild: true, waitTool: { enabled: true }, fast: false };
		if (active) childRuntime.modelSettings = active;
		childRuntime.additionalModelSettings = additional;
		deps.childRuntime = childRuntime;
	}
	return deps;
}

function cleanupOwnedResumeArtifacts(...artifacts: Array<string | undefined>): void {
	for (const artifact of new Set(artifacts.filter((value): value is string => Boolean(value)))) {
		fs.rmSync(artifact, { recursive: true, force: true });
	}
}

type CleanupNeighbor = { directory: string; sentinel: string };

function createCleanupNeighbor(directory: string): CleanupNeighbor {
	const neighbor = path.join(directory, `owned-cleanup-neighbor-${randomUUID()}`);
	const sentinel = path.join(neighbor, "neighbor.sentinel");
	fs.mkdirSync(neighbor, { recursive: true });
	fs.writeFileSync(sentinel, "another fixture owns this artifact\n", "utf8");
	return { directory: neighbor, sentinel };
}

function assertAndRemoveCleanupNeighbor(neighbor: CleanupNeighbor): void {
	assert.equal(fs.readFileSync(neighbor.sentinel, "utf8"), "another fixture owns this artifact\n", "fixture teardown preserves the neighboring fixture's artifact");
	fs.rmSync(neighbor.directory, { recursive: true, force: true });
}

test("nested foreground child launch preserves its in-process parent's model policy", () => {
	const runtime: ChildRuntimeConfig = { depth: 1, fanoutChild: false, waitTool: { enabled: false }, fast: false, modelSettings, additionalModelSettings: modelRestriction };
	const input = {
		cwd: "/tmp/model-settings-transport",
		childAgentName: "fixture-worker",
		childIndex: 0,
		sessionEnabled: false,
		inheritProjectContext: false,
		inheritGlobalContext: false,
		inheritSkills: false,
		waitToolEnabled: false,
		host: "parent" as const,
		inherited: runtime,
	};
	const launch = buildInProcessChildLaunch(input);
	assert.deepEqual(launch.config.modelSettings, modelSettings);
	assert.deepEqual(launch.session.runtime.modelSettings, modelSettings);
	assert.deepEqual(launch.session.runtime.additionalModelSettings, modelRestriction);
	assert.deepEqual(launch.config.additionalModelSettings, modelRestriction);
	assert.throws(() => buildInProcessChildLaunch({ ...input, modelSettings: { ...modelSettings, defaultModel: "openai-codex/other" } }), /cannot replace its inherited session model policy/u);
});

test("pane-native placement refuses active model policy before provisioning while legacy placement still runs", async () => {
	let remoteCalls = 0;
	let localCalls = 0;
	const remoteChild = {
		subscribe() { return () => {}; },
		async prompt() {}, async steer() {}, async followUp() {}, async abort() {}, async dispose() {},
		messages: [], sessionId: "remote-fixture", modelId: undefined,
	} as never;
	const local: ChildSessionFactory = {
		async create() { localCalls++; return remoteChild; },
		async dispose() {},
	};
	const factory = createPlacementAwareChildSessionFactory(local, async () => { remoteCalls++; return remoteChild; });
	const machine = { provider: "herdr" as const, id: "remote-fixture", target: "host", cwd: "/remote/workspace" };
	const base = {
		cwd: "/tmp/model-settings-remote",
		childAgentName: "fixture-worker",
		childIndex: 0,
		sessionEnabled: false,
		inheritProjectContext: false,
		inheritGlobalContext: false,
		inheritSkills: false,
		waitToolEnabled: false,
		host: "parent" as const,
		inherited: { depth: 1, modelSettings },
		machine,
	};
	for (const input of [
		base,
		{ ...base, nestedRoute: { rootRunId: "root-run", eventSink: "/tmp/events", controlInbox: "/tmp/inbox", capabilityToken: "token" } },
		{ ...base, inherited: { depth: 1, modelSettings, additionalModelSettings: modelRestriction } },
	]) {
		const launch = buildInProcessChildLaunch(input).session;
		await assert.rejects(() => factory.create(launch as never), /remote model enforcement is not available/u);
	}
	assert.equal(remoteCalls, 0, "active policy reaches neither remote factory nor its provisioning/RPC path");
	assert.equal(localCalls, 0, "a placed child is never silently rerouted to local execution");
	const legacyLaunch = buildInProcessChildLaunch({ ...base, inherited: undefined }).session;
	await factory.create(legacyLaunch as never);
	assert.equal(remoteCalls, 1, "a no-input placed route preserves the existing remote path");
	await factory.dispose();
});
test("readonly child-hook evidence includes the validated model policy snapshot", () => {
	const config: ChildRuntimeConfig = { fanoutChild: false, depth: 1, waitTool: { enabled: false }, fast: false, modelSettings, additionalModelSettings: modelRestriction };
	const hooks = createChildHooks(config);
	assert.equal(isReadonlyChildHookProfile(hooks, config), true);
	Object.assign(config, { modelSettings: { ...modelSettings, roles: { "fixture-worker": "openai-codex/changed" }, modelScope: { ...modelSettings.modelScope, agents: { "fixture-worker": { enforce: true, strict: true, allow: ["openai-codex/changed"] } } } } });
	assert.equal(isReadonlyChildHookProfile(hooks, config), false);
});

test("executePublic carries the captured model policy through a workflow child route", async () => {
	const root = fs.mkdtempSync(path.join(process.env.PI_SUBAGENTS_TEMP_ROOT ?? os.tmpdir(), "model-settings-workflow-route-"));
	const workflowSettings: SessionModelSettingsV1 = {
		...modelSettings,
		roles: { worker: "openai-codex/worker" },
		modelScope: { ...modelSettings.modelScope, agents: { worker: { enforce: true, strict: true, allow: ["openai-codex/worker"] } } },
	};
	const state = createChildSafeState();
	state.baseCwd = root;
	let seenPolicy: SessionModelSettingsV1 | undefined;
	let childLaunch: Parameters<ChildSessionFactory["create"]>[0] | undefined;
	let listener: ((event: { type: string; message?: unknown }) => void) | undefined;
	const messages: unknown[] = [];
	const child: ChildSession = {
		subscribe(handler) { listener = handler; return () => {}; },
		async prompt() {
			const message = { ...fauxAssistantMessage("workflow child completed"), provider: "openai-codex", model: "worker" };
			messages.push(message);
			listener?.({ type: "message_end", message });
			listener?.({ type: "agent_end", message });
			listener?.({ type: "agent_settled" });
		},
		async steer() {}, async followUp() {}, async abort() {}, async dispose() {},
		messages: messages as ChildSession["messages"], sessionId: "model-settings-workflow-child", modelId: "openai-codex/worker",
	};
	const factory: ChildSessionFactory = { async create(launch) { childLaunch = launch; return child; }, async dispose() {} };
	setChildSessionFactory(factory);
	const executor = createSubagentExecutor({
		pi: { events: createEventBus(), getSessionName: () => "model-settings-workflow" } as never,
		state: state as never,
		config: { maxSubagentDepth: 2, control: {}, intercomBridge: {} } as never,
		asyncByDefault: true,
		tempArtifactsDir: root,
		getSubagentSessionRoot: () => root,
		expandTilde: (value) => value,
		discoverAgents: (_cwd, _scope, _provider, options) => {
			seenPolicy = options?.modelSettings;
			return { agents: [makeAgent("worker", { model: options?.modelSettings?.roles.worker })], modelScope: options?.modelSettings?.modelScope as never };
		},
		getModelSettings: () => workflowSettings,
	} as never);
	try {
		const ctx = makeMinimalCtx(root) as never;
		const result = await executor.executePublic("model-settings-workflow", {
			workflowScript: 'return await runs.run("worker", { agent: "worker", task: "Use the selected profile", async: false, acceptance: false });',
			async: false,
		}, new AbortController().signal, undefined, ctx);
		assert.equal(result.isError, undefined, result.content[0]?.text);
		assert.deepEqual(seenPolicy, workflowSettings);
		assert.deepEqual(childLaunch?.runtime.modelSettings, workflowSettings);
	} finally {
		setChildSessionFactory(undefined);
		fs.rmSync(root, { recursive: true, force: true });
	}
});
test("workflow child admission intersects primary and additional model scopes before fanout", async () => {
	const root = fs.mkdtempSync(path.join(process.env.PI_SUBAGENTS_TEMP_ROOT ?? os.tmpdir(), "model-settings-workflow-admission-"));
	const additionalRestriction: SessionModelSettingsV1 = {
		version: 1, defaultProvider: "openai-codex", defaultModel: "openai-codex/restricted", roles: {},
		modelScope: { enforce: true, strict: true, allow: ["openai-codex/restricted"], agents: {} },
	};
	const state = createChildSafeState();
	state.baseCwd = root;
	let childCreates = 0;
	setChildSessionFactory({ async create() { childCreates++; throw new Error("workflow child must not open a session"); }, async dispose() {} });
	const executor = createSubagentExecutor({
		pi: { events: createEventBus(), getSessionName: () => "model-settings-workflow-admission" } as never,
		state: state as never,
		config: { maxSubagentDepth: 2, control: {}, intercomBridge: {} } as never,
		asyncByDefault: false,
		tempArtifactsDir: root,
		getSubagentSessionRoot: () => root,
		expandTilde: (value) => value,
		discoverAgents: (_cwd, _scope, _provider, options) => ({
			agents: [makeAgent("worker", { model: options?.modelSettings?.roles.worker ?? "openai-codex/worker" })],
			modelScope: options?.modelSettings?.modelScope as never,
		}),
		getModelSettings: () => modelSettings,
		childRuntime: { depth: 1, fanoutChild: true, waitTool: { enabled: true }, fast: false, modelSettings, additionalModelSettings: additionalRestriction },
	} as never);
	try {
		const ctx = {
			...makeMinimalCtx(root),
			model: { provider: "openai-codex", id: "parent" },
			modelRegistry: { getAvailable: () => [{ provider: "openai-codex", id: "worker", contextWindow: 32_000 }] },
		};
		const result = await executor.executePublic("model-settings-workflow-admission", {
			workflowScript: 'return await runs.run("worker", { agent: "worker", task: "Must not be admitted", async: false, acceptance: false });',
			async: false,
		}, new AbortController().signal, undefined, ctx as never);
		assert.equal(result.isError, true, result.content[0]?.text);
		assert.match(result.content[0]?.text ?? "", /outside the configured subagent model scope/u);
		assert.equal(childCreates, 0, "workflow scope rejection precedes SDK session creation");
		assert.equal(state.asyncJobs.size, 0);
	} finally {
		setChildSessionFactory(undefined);
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("workflow refuses an additional-only model policy before workflow storage or child admission", async () => {
	const root = fs.mkdtempSync(path.join(process.env.PI_SUBAGENTS_TEMP_ROOT ?? os.tmpdir(), "model-settings-workflow-additional-only-"));
	const state = createChildSafeState();
	state.baseCwd = root;
	const executor = createSubagentExecutor({
		pi: { events: createEventBus(), getSessionName: () => "model-settings-workflow-additional-only" } as never,
		state: state as never,
		config: { maxSubagentDepth: 2, control: {}, intercomBridge: {} } as never,
		asyncByDefault: false,
		tempArtifactsDir: root,
		getSubagentSessionRoot: () => root,
		expandTilde: (value) => value,
		childRuntime: { depth: 1, fanoutChild: true, waitTool: { enabled: true }, fast: false, additionalModelSettings: modelSettings } as never,
	} as never);
	try {
		const result = await executor.executePublic("model-settings-workflow-additional-only", {
			workflowScript: "return [];", async: false,
		}, new AbortController().signal, undefined, makeMinimalCtx(root) as never);
		assert.equal(result.isError, true, result.content[0]?.text);
		assert.match(result.content[0]?.text ?? "", /requires a captured primary session model policy/u);
		assert.equal(state.asyncJobs.size, 0);
		assert.equal(state.activeAsyncCapacity, undefined);
		assert.deepEqual(fs.readdirSync(root), [], "invalid policy provenance does not create workflow storage");
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("public append-step remains refused before admission, spawn, or storage", async (t) => {
	const root = fs.mkdtempSync(path.join(process.env.PI_SUBAGENTS_TEMP_ROOT ?? os.tmpdir(), "model-settings-chain-append-boundary-"));
	const state = createChildSafeState();
	state.baseCwd = root;
	let spawnCalls = 0;
	const executor = createSubagentExecutor({
		pi: { events: createEventBus(), getSessionName: () => "model-settings-chain-append-boundary" } as never,
		state: state as never,
		config: { maxSubagentDepth: 2, control: {}, intercomBridge: {} } as never,
		asyncByDefault: true,
		tempArtifactsDir: root,
		getSubagentSessionRoot: () => root,
		expandTilde: (value) => value,
	} as never);
	try {
		t.mock.method(childProcess, "spawn", () => { spawnCalls++; throw new Error("public append must not spawn"); });
		syncBuiltinESMExports();
		const result = await executor.executePublic("model-settings-chain-append-boundary", {
			action: "append-step", id: "must-not-be-resolved", step: { agent: "fixture-worker", task: "Must remain refused" },
		}, new AbortController().signal, undefined, makeMinimalCtx(root) as never);
		assert.equal(result.isError, true);
		assert.match(result.content[0]?.text ?? "", /Legacy append-step control was removed from the public subagent tool/u);
		assert.equal(spawnCalls, 0);
		assert.equal(state.asyncJobs.size, 0);
		assert.equal(state.activeAsyncCapacity, undefined);
		assert.deepEqual(fs.readdirSync(root), [], "the unavailable public action creates no run storage");
	} finally {
		t.mock.restoreAll();
		syncBuiltinESMExports();
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("executePublic refuses a model outside the additional scope before async admission", async (t) => {
	const root = fs.mkdtempSync(path.join(process.env.PI_SUBAGENTS_TEMP_ROOT ?? os.tmpdir(), "model-settings-additional-admission-"));
	const additionalRestriction: SessionModelSettingsV1 = {
		version: 1,
		defaultProvider: "openai-codex",
		defaultModel: "openai-codex/restricted",
		roles: {},
		modelScope: { enforce: true, strict: true, allow: ["openai-codex/restricted"], agents: {} },
	};
	const state = createChildSafeState();
	state.baseCwd = root;
	let spawnCalls = 0;
	const executor = createSubagentExecutor({
		pi: { events: createEventBus(), getSessionName: () => "model-settings-additional-admission" } as never,
		state: state as never,
		config: { maxSubagentDepth: 2, control: {}, intercomBridge: {} } as never,
		asyncByDefault: true,
		tempArtifactsDir: root,
		getSubagentSessionRoot: () => root,
		expandTilde: (value) => value,
		discoverAgents: () => ({ agents: [makeAgent("fixture-worker", { model: "openai-codex/worker" })], modelScope: modelSettings.modelScope as never }),
		getModelSettings: () => modelSettings,
		childRuntime: { depth: 1, fanoutChild: true, waitTool: { enabled: true }, fast: false, modelSettings, additionalModelSettings: additionalRestriction },
	} as never);
	try {
		t.mock.method(childProcess, "spawn", () => { spawnCalls++; throw new Error("runner must not spawn"); });
		syncBuiltinESMExports();
		const ctx = {
			...makeMinimalCtx(root),
			model: { provider: "openai-codex", id: "parent" },
			modelRegistry: { getAvailable: () => [{ provider: "openai-codex", id: "worker", contextWindow: 32_000 }] },
		};
		const result = await executor.executePublic("model-settings-additional-admission", {
			agent: "fixture-worker", task: "Must reject before admission", async: true,
		}, new AbortController().signal, undefined, ctx as never);
		assert.equal(result.isError, true, result.content[0]?.text);
		assert.match(result.content[0]?.text ?? "", /outside the configured subagent model scope/u);
		assert.equal(spawnCalls, 0, "model resolution refuses before runner creation");
		assert.equal(state.asyncJobs.size, 0);
		assert.equal(state.activeAsyncCapacity, undefined, "policy refusal happens before capacity admission");
		assert.deepEqual(fs.readdirSync(root), [], "policy refusal creates no child-run storage");
	} finally {
		t.mock.restoreAll();
		syncBuiltinESMExports();
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("executePublic rejects policy-bearing external and placed routes before admission", async () => {	for (const remoteAgent of [
		makeAgent("external", { runner: { type: "external-cli", command: process.execPath, args: ["not-launched.mjs"] } }),
		makeAgent("placed", { machine: "remote-machine" }),
	]) {
		const root = fs.mkdtempSync(path.join(process.env.PI_SUBAGENTS_TEMP_ROOT ?? os.tmpdir(), "model-settings-remote-admission-"));
		const state = createChildSafeState();
		state.baseCwd = root;
		const executor = createSubagentExecutor({
			pi: { events: createEventBus(), getSessionName: () => "model-settings-remote" } as never,
			state: state as never,
			config: { maxSubagentDepth: 2, control: {}, intercomBridge: {} } as never,
			asyncByDefault: true,
			tempArtifactsDir: root,
			getSubagentSessionRoot: () => root,
			expandTilde: (value) => value,
			discoverAgents: () => ({ agents: [remoteAgent] }),
			getModelSettings: () => modelSettings,
		} as never);
		try {
			const params: SubagentParamsLike = { agent: remoteAgent.name, task: "Must refuse before remote setup", async: true };
			if (remoteAgent.machine) params.machine = remoteAgent.machine;
			const result = await executor.executePublic("model-settings-remote", params, new AbortController().signal, undefined, makeMinimalCtx(root) as never);
			assert.equal(result.isError, true);
			assert.match(result.content[0]?.text ?? "", /remote model enforcement is unavailable/u);
			assert.equal(state.asyncJobs.size, 0);
			assert.equal(state.activeAsyncCapacity, undefined);
			assert.deepEqual(fs.readdirSync(root), [], "refusal precedes async status, runner config, and capacity-storage creation");
			const workflowResult = await executor.executePublic("model-settings-workflow-remote", {
				workflowScript: `return await runs.run("remote-child", { agent: "${remoteAgent.name}", task: "Must fail at workflow admission", async: true });`,
				async: false,
			}, new AbortController().signal, undefined, makeMinimalCtx(root) as never);
			assert.match(workflowResult.content[0]?.text ?? "", /remote model enforcement is unavailable/u);
			assert.equal(state.asyncJobs.size, 0, "a remote workflow child is rejected before child admission");
			assert.deepEqual(fs.readdirSync(root), [], "workflow remote refusal does not create child-run storage");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	}
});

test("steer refuses retained runs when the active session policy cannot be applied to their live session", async () => {
	const runId = `model-settings-steer-${Date.now().toString(36)}`;
	const asyncDir = path.join(DIRS.async, runId);
	fs.mkdirSync(asyncDir, { recursive: true });
	fs.writeFileSync(path.join(asyncDir, "status.json"), JSON.stringify({
		runId, mode: "single", state: "running", startedAt: Date.now(), lastUpdate: Date.now(), cwd: process.cwd(),
		modelSettingsPresent: true, modelSettings,
		steps: [{ agent: "fixture-worker", status: "running" }],
	}), "utf8");
	const state = createChildSafeState();
	const executor = createSubagentExecutor({
		pi: { events: createEventBus(), getSessionName: () => "model-settings-steer" } as never,
		state: state as never,
		config: { maxSubagentDepth: 2, control: {}, intercomBridge: {} } as never,
		asyncByDefault: true,
		tempArtifactsDir: process.cwd(),
		getSubagentSessionRoot: () => process.cwd(),
		expandTilde: (value) => value,
		discoverAgents: () => ({ agents: [] }),
		getModelSettings: () => modelRestriction,
	} as never);
	try {
		const result = await executor.executePublic("model-settings-steer", { action: "steer", dir: asyncDir, message: "continue" }, new AbortController().signal, undefined, makeMinimalCtx(process.cwd()) as never);
		assert.equal(result.isError, true);
		assert.match(result.content[0]?.text ?? "", /captured under a different session model policy/u);
		assert.deepEqual(fs.readdirSync(asyncDir), ["status.json"], "mismatched retained state is refused before control inbox delivery");
	} finally {
		fs.rmSync(asyncDir, { recursive: true, force: true });
	}
});

test("resume restores the retained policy and adds a changed active policy to the runner transport", async (t) => {
	const root = fs.mkdtempSync(path.join(process.env.PI_SUBAGENTS_TEMP_ROOT ?? os.tmpdir(), "model-settings-resume-route-"));
	const runId = `model-settings-resume-${Date.now().toString(36)}`;
	const asyncDir = path.join(DIRS.async, runId);
	const sessionFile = path.join(root, "child-session.jsonl");
	const runFanoutBudget = createRunFanoutBudget(runId, 64);
	fs.mkdirSync(asyncDir, { recursive: true });
	fs.writeFileSync(sessionFile, "", "utf8");
	fs.writeFileSync(path.join(asyncDir, "status.json"), JSON.stringify({
		runId, mode: "single", state: "complete", startedAt: Date.now(), endedAt: Date.now(), lastUpdate: Date.now(), cwd: root, sessionId: "session-123",
		modelSettingsPresent: true, modelSettings,
		steps: [{ agent: "fixture-worker", status: "complete", model: "openai-codex/worker", sessionFile }],
	}), "utf8");
	writeFileCreatingDir(recoveryDescriptorPath(DIRS.async, runId), JSON.stringify({
		version: 1, runFanoutBudget, sourceRunId: runId, sessionId: "session-123", agent: "fixture-worker", sessionFile, cwd: root,
		model: "openai-codex/worker", modelProvider: "openai-codex", modelSettingsPresent: true, modelSettings,
		systemPromptMode: "replace", inheritProjectContext: false, inheritGlobalContext: false, inheritSkills: false,
		outputMode: "inline", maxSubagentDepth: 2, share: false,
	}));
	const state = createChildSafeState();
	state.baseCwd = root;
	const executor = createSubagentExecutor({
		pi: { events: createEventBus(), getSessionName: () => "model-settings-resume" } as never,
		state: state as never,
		config: { maxSubagentDepth: 2, control: {}, intercomBridge: {} } as never,
		asyncByDefault: true,
		tempArtifactsDir: root,
		getSubagentSessionRoot: () => root,
		expandTilde: (value) => value,
		discoverAgents: () => ({ agents: [makeAgent("fixture-worker", { model: "openai-codex/worker" })] }),
		getModelSettings: () => modelRestriction,
	} as never);
	try {
		t.mock.method(childProcess, "spawn", () => { throw new Error("stop after resumed runner config is persisted"); });
		syncBuiltinESMExports();
		const result = await executor.executePublic("model-settings-resume", { action: "resume", id: runId, message: "Continue within both policies" }, new AbortController().signal, undefined, makeMinimalCtx(root) as never);
		assert.equal(result.isError, true);
		const resumedId = result.content[0]?.text.match(/Failed to start async run '([^']+)'/u)?.[1];
		assert.ok(resumedId, result.content[0]?.text);
		const config: unknown = JSON.parse(fs.readFileSync(getAsyncConfigPath(resumedId), "utf8"));
		validateSubagentRunConfig(config);
		assert.equal(JSON.stringify(config.inheritedChildRuntime?.modelSettings), JSON.stringify(modelSettings));
		assert.equal(JSON.stringify(config.inheritedChildRuntime?.additionalModelSettings), JSON.stringify(modelRestriction));
		const resumedLaunch = buildRunnerChildLaunch(config.steps[0]!, {
			cwd: config.cwd,
			id: config.id,
			flatIndex: 0,
			inheritedChildRuntime: config.inheritedChildRuntime,
		}, { sessionEnabled: false, watchdogStatus() {} });
		assert.equal(JSON.stringify(resumedLaunch.session.runtime.modelSettings), JSON.stringify(modelSettings));
		assert.equal(JSON.stringify(resumedLaunch.session.runtime.additionalModelSettings), JSON.stringify(modelRestriction));
	} finally {
		t.mock.restoreAll();
		syncBuiltinESMExports();
		fs.rmSync(root, { recursive: true, force: true });
		fs.rmSync(asyncDir, { recursive: true, force: true });
		fs.rmSync(runFanoutBudget.directory, { recursive: true, force: true });
	}
});

test("workflow runs.run and runs.all validate retained resume policies before admission claims", async (t) => {
	const deniedSettings: SessionModelSettingsV1 = {
		...modelSettings,
		roles: {},
		modelScope: { enforce: true, strict: true, allow: ["openai-codex/denied"], agents: { "fixture-worker": { enforce: true, strict: true, allow: ["openai-codex/denied"] } } },
	};
	const malformedSettings = { ...modelSettings, version: 2 } as unknown as SessionModelSettingsV1;
	const scenarios: Array<{ name: string; retained?: SessionModelSettingsV1; active?: SessionModelSettingsV1; activeAdditional?: SessionModelSettingsV1; expectedError?: RegExp; index?: number; malformed?: "missing-snapshot" }> = [
		{ name: "retained policy forbids its recorded model", retained: deniedSettings, expectedError: /outside its session model policy/u },
		{ name: "current primary policy forbids a retained model", retained: modelSettings, active: deniedSettings, expectedError: /outside its session model policy/u },
		{ name: "current additional policy forbids a retained model", retained: modelSettings, active: modelSettings, activeAdditional: deniedSettings, expectedError: /outside its session model policy/u },
		{ name: "marked retained snapshot is missing", malformed: "missing-snapshot", expectedError: /modelSettings is required when modelSettingsPresent is true/u },
		{ name: "retained policy version is unknown", retained: malformedSettings, expectedError: /only version 1 is supported/u },
		{ name: "retained child index is invalid", retained: modelSettings, index: 5, expectedError: /Index 5 is out of range/u },
		{ name: "matching retained and current primary/additional policies admit the revival", retained: modelSettings, active: modelSettings, activeAdditional: modelRestriction },
		{ name: "legacy policy-free retained run remains admissible" },
	];
	const failures: string[] = [];
	const observed: string[] = [];
	for (const operation of ["run", "all"] as const) {
		for (const scenario of scenarios) {
			const root = fs.mkdtempSync(path.join(process.env.PI_SUBAGENTS_TEMP_ROOT ?? os.tmpdir(), "model-settings-workflow-resume-admission-"));
			const runId = `workflow-resume-${randomUUID()}`;
			const asyncDir = path.join(DIRS.async, runId);
			const sessionFile = path.join(root, "retained-child.jsonl");
			const retainedBudget = createRunFanoutBudget(runId, 64);
			fs.mkdirSync(asyncDir, { recursive: true });
			fs.writeFileSync(sessionFile, "", "utf8");
			const retainedPolicyFields = scenario.malformed === "missing-snapshot"
				? { modelSettingsPresent: true }
				: retainedModelPolicyFields(scenario.retained);
			const retainedStatus = {
				runId, mode: "single", state: "complete", startedAt: Date.now(), endedAt: Date.now(), lastUpdate: Date.now(), cwd: root, sessionId: "session-123",
				steps: [{ agent: "fixture-worker", status: "complete", model: "openai-codex/worker", sessionFile }],
				...retainedPolicyFields,
			};
			fs.writeFileSync(path.join(asyncDir, "status.json"), JSON.stringify(retainedStatus), "utf8");
			writeFileCreatingDir(recoveryDescriptorPath(DIRS.async, runId), JSON.stringify({
				version: 1, runFanoutBudget: retainedBudget, sourceRunId: runId, sessionId: "session-123", agent: "fixture-worker", sessionFile, cwd: root,
				model: "openai-codex/worker", modelProvider: "openai-codex", ...retainedPolicyFields,
				systemPromptMode: "replace", inheritProjectContext: false, inheritGlobalContext: false, inheritSkills: false,
				outputMode: "inline", maxSubagentDepth: 2, share: false,
			}));
			const state = createChildSafeState();
			state.baseCwd = root;
			const executor = createSubagentExecutor({
				pi: { events: createEventBus(), getSessionName: () => "model-settings-workflow-resume-admission", sendMessage: () => {} } as never,
				state: state as never,
				config: { maxSubagentDepth: 2, control: {}, intercomBridge: {} } as never,
				asyncByDefault: true,
				tempArtifactsDir: root,
				getSubagentSessionRoot: () => root,
				expandTilde: (value) => value,
				discoverAgents: () => ({ agents: [makeAgent("fixture-worker", { model: "openai-codex/worker" })] }),
				...workflowModelPolicyDeps(scenario.active, scenario.activeAdditional),
			} as never);
			const fanoutDirectories = path.join(TEMP_ROOT_DIR, "run-fanout-budgets");
			const neighbor = createCleanupNeighbor(fanoutDirectories);
			let workflowBudgetDirectory: string | undefined;
			let spawnedRunId: string | undefined;
			try {
				const spawn = t.mock.method(childProcess, "spawn", () => { throw new Error("stop after retained resume reaches runner launch"); });
				syncBuiltinESMExports();
				const outputPath = path.join(root, "must-not-claim-output.md");
				const outputParams = scenario.expectedError ? `output: ${JSON.stringify(outputPath)}, worktree: true` : "output: false";
				const resumeParams = `resume: ${JSON.stringify(runId)}, task: "Continue", async: false, ${scenario.index === undefined ? "" : `index: ${scenario.index}, `}${outputParams}`;
				const resumeCall = operation === "run"
					? `return await runs.run("resume", { ${resumeParams} });`
					: `return await runs.all([{ key: "resume", ${resumeParams} }]);`;
				const result = await executor.executePublic(`model-settings-resume-admission-${operation}`, {
					workflowScript: resumeCall,
					async: false,
				}, new AbortController().signal, undefined, makeMinimalCtx(root) as never);
				const budget = result.details.runFanoutBudget;
				assert.ok(budget, `${operation} reports its actual workflow fanout snapshot`);
				workflowBudgetDirectory = budget.directory;
				const terminalRun = result.details.workflow?.trace.filter((entry) => entry.operation === "run" && entry.key === "resume").at(-1);
				const childSummary = result.details.workflowChildren?.children.find((child) => child.childId === "resume");
				const scenarioFailures: string[] = [];
				if (scenario.expectedError) {
					if (operation === "run" && result.isError !== true) scenarioFailures.push(`expected workflow rejection, got isError=${String(result.isError)}`);
					if (terminalRun?.state !== "failed" || !scenario.expectedError.test(terminalRun.error ?? "")) scenarioFailures.push(`missing failed child policy record: ${JSON.stringify(terminalRun)}`);
					if (childSummary?.state !== "failed") scenarioFailures.push(`child summary state was ${String(childSummary?.state)}, expected failed`);
					if (!scenario.expectedError.test(result.content[0]?.text ?? "")) scenarioFailures.push(`missing returned policy refusal: ${result.content[0]?.text ?? "(no text)"}`);
					if (terminalRun?.runId !== undefined) scenarioFailures.push(`failed pre-admission child had run id ${terminalRun.runId}`);
					if (budget.used !== 0) scenarioFailures.push(`fanout used ${budget.used}, expected 0`);
					if (spawn.mock.callCount() !== 0) scenarioFailures.push(`spawned ${spawn.mock.callCount()} runner(s), expected 0`);
					if (fs.existsSync(outputPath)) scenarioFailures.push("rejected revival created its requested output file");
				} else {
					if (budget.used !== 1) scenarioFailures.push(`fanout used ${budget.used}, expected 1`);
					if (spawn.mock.callCount() !== 1) scenarioFailures.push(`spawned ${spawn.mock.callCount()} runner(s), expected 1`);
					const startedId = result.content[0]?.text.match(/Failed to start async run '([^']+)'/u)?.[1];
					if (startedId) spawnedRunId = startedId;
				}
				if (scenarioFailures.length) failures.push(`${operation} / ${scenario.name}: ${scenarioFailures.join("; ")}`);
				else observed.push(`${operation} / ${scenario.name}: used=${budget.used}, spawn=${spawn.mock.callCount()}`);
			} finally {
				t.mock.restoreAll();
				syncBuiltinESMExports();
				const childAsyncDir = spawnedRunId ? path.join(DIRS.async, spawnedRunId) : undefined;
				const childRecovery = spawnedRunId ? readAsyncRecoveryDescriptor(DIRS.async, spawnedRunId) : undefined;
				cleanupOwnedResumeArtifacts(root, asyncDir, retainedBudget.directory, workflowBudgetDirectory, childAsyncDir,
					spawnedRunId ? getAsyncConfigPath(spawnedRunId) : undefined, childRecovery?.runFanoutBudget?.directory);
				assertAndRemoveCleanupNeighbor(neighbor);
			}
		}
	}
	console.log(`[retained-resume-admission] ${JSON.stringify(observed)}`);
	assert.deepEqual(failures, [], failures.join("\n"));
});

test("async workflow runs.run and runs.all reject forbidden retained resumes before admission claims", async () => {
	const deniedSettings: SessionModelSettingsV1 = {
		...modelSettings,
		roles: {},
		modelScope: { enforce: true, strict: true, allow: ["openai-codex/denied"], agents: { "fixture-worker": { enforce: true, strict: true, allow: ["openai-codex/denied"] } } },
	};
	const malformedSettings = { ...modelSettings, version: 2 } as unknown as SessionModelSettingsV1;
	const scenarios: Array<{ name: string; retained?: SessionModelSettingsV1; active?: SessionModelSettingsV1; activeAdditional?: SessionModelSettingsV1; expectedError: RegExp; index?: number; malformed?: "missing-snapshot" }> = [
		{ name: "retained policy", retained: deniedSettings, expectedError: /outside its session model policy/u },
		{ name: "current primary policy", retained: modelSettings, active: deniedSettings, expectedError: /outside its session model policy/u },
		{ name: "current additional policy", retained: modelSettings, active: modelSettings, activeAdditional: deniedSettings, expectedError: /outside its session model policy/u },
		{ name: "marked retained snapshot is missing", malformed: "missing-snapshot", expectedError: /modelSettings is required when modelSettingsPresent is true/u },
		{ name: "retained policy version is unknown", retained: malformedSettings, expectedError: /only version 1 is supported/u },
		{ name: "retained child index is invalid", retained: modelSettings, index: 5, expectedError: /Index 5 is out of range/u },
	];
	for (const operation of ["run", "all"] as const) {
		for (const scenario of scenarios) {
			const root = fs.mkdtempSync(path.join(process.env.PI_SUBAGENTS_TEMP_ROOT ?? os.tmpdir(), "model-settings-async-workflow-resume-admission-"));
			const runId = `async-workflow-resume-${randomUUID()}`;
			const asyncDir = path.join(DIRS.async, runId);
			const sessionFile = path.join(root, "retained-child.jsonl");
			const retainedBudget = createRunFanoutBudget(runId, 64);
			fs.mkdirSync(asyncDir, { recursive: true });
			fs.writeFileSync(sessionFile, "", "utf8");
			const retainedPolicyFields = scenario.malformed === "missing-snapshot"
				? { modelSettingsPresent: true }
				: retainedModelPolicyFields(scenario.retained);
			fs.writeFileSync(path.join(asyncDir, "status.json"), JSON.stringify({
				runId, mode: "single", state: "complete", startedAt: Date.now(), endedAt: Date.now(), lastUpdate: Date.now(), cwd: root, sessionId: "session-123",
				steps: [{ agent: "fixture-worker", status: "complete", model: "openai-codex/worker", sessionFile }],
				...retainedPolicyFields,
			}), "utf8");
			writeFileCreatingDir(recoveryDescriptorPath(DIRS.async, runId), JSON.stringify({
				version: 1, runFanoutBudget: retainedBudget, sourceRunId: runId, sessionId: "session-123", agent: "fixture-worker", sessionFile, cwd: root,
				model: "openai-codex/worker", modelProvider: "openai-codex", ...retainedPolicyFields,
				systemPromptMode: "replace", inheritProjectContext: false, inheritGlobalContext: false, inheritSkills: false,
				outputMode: "inline", maxSubagentDepth: 2, share: false,
			}));
			const state = createChildSafeState();
			state.baseCwd = root;
			const executor = createSubagentExecutor({
				pi: { events: createEventBus(), getSessionName: () => "model-settings-async-workflow-resume-admission", sendMessage: () => {} } as never,
				state: state as never,
				config: { maxSubagentDepth: 2, control: {}, intercomBridge: {} } as never,
				asyncByDefault: true,
				tempArtifactsDir: root,
				getSubagentSessionRoot: () => root,
				expandTilde: (value) => value,
				discoverAgents: () => ({ agents: [makeAgent("fixture-worker", { model: "openai-codex/worker" })] }),
				...workflowModelPolicyDeps(scenario.active, scenario.activeAdditional),
			} as never);
			let workflowDir: string | undefined;
			let workflowBudgetDirectory: string | undefined;
			const fanoutDirectories = path.join(TEMP_ROOT_DIR, "run-fanout-budgets");
			const neighbor = createCleanupNeighbor(fanoutDirectories);
			try {
				const outputPath = path.join(root, "must-not-claim-output.md");
				const resumeParams = `resume: ${JSON.stringify(runId)}, task: "Continue", async: false, ${scenario.index === undefined ? "" : `index: ${scenario.index}, `}output: ${JSON.stringify(outputPath)}, worktree: true`;
				const resumeCall = operation === "run"
					? `return await runs.run("resume", { ${resumeParams} });`
					: `return await runs.all([{ key: "resume", ${resumeParams} }]);`;
				const started = await executor.executePublic(`model-settings-async-workflow-resume-admission-${operation}`, {
					workflowScript: resumeCall,
					async: true,
				}, new AbortController().signal, undefined, makeMinimalCtx(root) as never);
				assert.equal(started.isError, undefined, started.content[0]?.text);
				workflowDir = started.details.asyncDir;
				assert.ok(workflowDir, `${operation}: async workflow exposes its live status directory`);
				const deadline = Date.now() + 10_000;
				let status = readStatus(workflowDir);
				while (status?.state === "running" && Date.now() < deadline) {
					await new Promise((resolve) => setTimeout(resolve, 10));
					status = readStatus(workflowDir);
				}
				assert.ok(status && status.state !== "running", `${operation}: async workflow reaches a terminal state`);
				const trace = status.workflow?.trace.filter((entry) => entry.operation === "run" && entry.key === "resume").at(-1);
				assert.equal(trace?.state, "failed", `${operation}: forbidden retained child is reported as failed`);
				assert.match(trace?.error ?? "", scenario.expectedError, `${operation}: child failure retains its validation refusal`);
				assert.equal(status.workflowChildren?.children.find((child) => child.childId === "resume")?.state, "failed");
				assert.equal(trace?.runId, undefined, `${operation}: pre-admission failure does not dispatch a child run`);
				assert.ok(status.steps?.every((step) => step.runId === undefined), `${operation}: no child runner is recorded`);
				assert.equal(fs.existsSync(outputPath), false, `${operation}: rejected revival leaves the requested child output untouched`);
				const workflowBudget = readRunFanoutBudgetDescriptor(workflowDir);
				assert.ok(workflowBudget, `${operation}: async workflow persists its actual fanout budget descriptor`);
				workflowBudgetDirectory = workflowBudget.directory;
				assert.equal(getRunFanoutBudgetSnapshot(workflowBudget).used, 0, `${operation}: policy rejection occurs before the fanout claim`);
			} finally {
				if (workflowDir) workflowBudgetDirectory ??= readRunFanoutBudgetDescriptor(workflowDir)?.directory;
				const workflowRunId = workflowDir ? path.basename(workflowDir) : undefined;
				cleanupOwnedResumeArtifacts(root, asyncDir, retainedBudget.directory, workflowBudgetDirectory, workflowDir,
					workflowRunId ? getAsyncConfigPath(workflowRunId) : undefined);
				assertAndRemoveCleanupNeighbor(neighbor);
			}
		}
	}
}, { timeout: 60_000 });

test("the public model-settings factory is optional and validates one immutable typed seed", () => {
	assert.ok(createSubagentExtension({ modelSettings }));
	assert.ok(createSubagentExtension());
	const accessor = Object.defineProperty({}, "modelSettings", { enumerable: true, get() { throw new Error("getter ran"); } });
	assert.throws(() => createSubagentExtension(accessor as never), /data property/u);
	assert.throws(() => createSubagentExtension(null as never), /plain object/u);
});

test("two factories normalize distinct role policies concurrently without shared session state", async () => {
	const otherSettings: SessionModelSettingsV1 = {
		...modelSettings,
		roles: { "fixture-worker": "openai-codex/reviewer" },
		modelScope: { ...modelSettings.modelScope, agents: { "fixture-worker": { enforce: true, strict: true, allow: ["openai-codex/reviewer"] } } },
	};
	const previousArgv = process.argv;
	process.argv = [process.execPath, "pi", "--subagents-model-settings", "--subagents-model-settings={invalid"];
	try {
		const [firstFactory, secondFactory, first, second] = await Promise.all([
			Promise.resolve(createSubagentExtension({ modelSettings })),
			Promise.resolve(createSubagentExtension({ modelSettings: otherSettings })),
			Promise.resolve(resolveSessionModelSettings({ getFlag: () => JSON.stringify(modelSettings) } as never, modelSettings)),
			Promise.resolve(resolveSessionModelSettings({ getFlag: () => JSON.stringify(otherSettings) } as never, otherSettings)),
		]);
		assert.notEqual(firstFactory, secondFactory);
		assert.equal(first?.roles["fixture-worker"], "openai-codex/worker");
		assert.equal(second?.roles["fixture-worker"], "openai-codex/reviewer");
	} finally {
		process.argv = previousArgv;
	}
});

test("the registered CLI flag is one string and ingress rejects duplicates, type errors, and conflicts", () => {
	let registration: { type: string; default?: unknown } | undefined;
	registerSessionModelSettingsFlag({ registerFlag(_name, options) { registration = options; } } as never);
	assert.equal(registration?.type, "string");
	assert.equal(registration?.default, undefined);
	const serialized = JSON.stringify(modelSettings);
	const value = resolveSessionModelSettings({ getFlag: () => serialized } as never, undefined, ["pi", `--subagents-model-settings=${serialized}`]);
	assert.equal(JSON.stringify(value), JSON.stringify(modelSettings));
	assert.equal(resolveSessionModelSettings({ getFlag: () => undefined } as never, modelSettings, ["pi", "--", "--subagents-model-settings", serialized])?.roles["fixture-worker"], "openai-codex/worker");
	assert.equal(resolveSessionModelSettings({ getFlag: () => undefined } as never, undefined, ["pi"]), undefined);
	assert.throws(() => resolveSessionModelSettings({ getFlag: () => serialized } as never, undefined, ["pi", "--subagents-model-settings", serialized, "--subagents-model-settings", serialized]), /only once/u);
	assert.throws(() => resolveSessionModelSettings({ getFlag: () => true } as never, undefined, ["pi"]), /requires one JSON string/u);
	assert.throws(() => resolveSessionModelSettings({ getFlag: () => "" } as never, undefined, ["pi"]), /Invalid session model settings/u);
	assert.throws(() => resolveSessionModelSettings({ getFlag: () => JSON.stringify({ ...modelSettings, defaultModel: "openrouter/old" }) } as never, modelSettings, ["pi"]), /disagree/u);
});

test("the public extension factory carries CLI policy through discovery into a foreground child", { timeout: 10_000 }, async (t) => {
	const previous = new Map(["PI_SUBAGENT_CHILD", "PI_CODING_AGENT_DIR", "HOME", "USERPROFILE"].map((name) => [name, process.env[name]]));
	const root = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), "session-model-settings-public-"));
	const cwd = path.join(root, "workspace");
	const agentDir = path.join(root, "agent");
	fs.mkdirSync(path.join(cwd), { recursive: true });
	fs.mkdirSync(path.join(agentDir, "agents"), { recursive: true });
	fs.writeFileSync(path.join(agentDir, "agents", "fixture-worker.md"), "---\nname: fixture-worker\ndescription: Offline worker\nmodel: openrouter/definition-old\nadvertise: true\n---\nWork offline.\n");
	const settingsPath = path.join(agentDir, "settings.json");
	const savedSettings = JSON.stringify({ subagents: { defaultProvider: "openrouter", defaultModel: "openrouter/saved-old", agentOverrides: { "fixture-worker": { model: "openrouter/override-old", tools: ["read"] } } } });
	fs.writeFileSync(settingsPath, savedSettings);
	for (const name of previous.keys()) delete process.env[name];
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.HOME = root;
	process.env.USERPROFILE = root;
	const handlers = new Map<string, Array<(...args: never[]) => unknown>>();
	const tools = new Map<string, { execute: (...args: never[]) => unknown }>();
	let registeredFlag: { name: string; options: { type: string } } | undefined;
	const events = { on: () => () => {}, emit() {} };
	const target = {
		events,
		registerFlag(name: string, options: { type: string }) { registeredFlag = { name, options }; },
		getFlag: () => JSON.stringify(modelSettings),
		registerTool(tool: { name: string; execute: (...args: never[]) => unknown }) { tools.set(tool.name, tool); },
		on(name: string, handler: (...args: never[]) => unknown) { const list = handlers.get(name) ?? []; list.push(handler); handlers.set(name, list); return () => {}; },
		getThinkingLevel: () => undefined,
		getSessionName: () => "model-settings-test",
		getAllTools: () => [...tools.values()],
		getActiveTools: () => [...tools.keys()],
	};
	const proxyFor = (host: typeof target) => new Proxy(host, { get(object, key) {
		switch (key) {
			case "events": return object.events;
			case "registerFlag": return object.registerFlag;
			case "getFlag": return object.getFlag;
			case "registerTool": return object.registerTool;
			case "on": return object.on;
			case "getThinkingLevel": return object.getThinkingLevel;
			case "getSessionName": return object.getSessionName;
			case "getAllTools": return object.getAllTools;
			case "getActiveTools": return object.getActiveTools;
		}
		if (String(key).startsWith("register")) return () => {};
		return () => {};
	} });
	const pi = proxyFor(target);
	let childLaunch: Parameters<ChildSessionFactory["create"]>[0] | undefined;
	let childLaunchCount = 0;
	let launchedModel = "worker";
	let listener: Parameters<ChildSession["subscribe"]>[0] | undefined;
	const messages: ChildSession["messages"][number][] = [];
	const child: ChildSession = {
		subscribe(handler) { listener = handler; return () => {}; },
		async prompt() {
			const message = { ...fauxAssistantMessage("done"), provider: "openai-codex", model: launchedModel };
			messages.push(message);
			listener?.({ type: "message_end", message });
			listener?.({ type: "agent_end", messages });
			listener?.({ type: "agent_settled" });
		},
		async steer() {}, async followUp() {}, async abort() {}, async dispose() {},
		messages, sessionId: "public-model-settings-session", get modelId() { return `openai-codex/${launchedModel}`; },
	};
	const factory: ChildSessionFactory = { async create(launch) { childLaunch = launch; childLaunchCount++; launchedModel = launch.model?.split("/").at(-1) ?? "worker"; return child; }, async dispose() {} };
	setChildSessionFactory(factory);
	const previousArgv = process.argv;
	process.argv = [process.execPath, "pi", "--subagents-model-settings", "--subagents-model-settings={malformed"];
	try {
		const { createSubagentExtension } = await import("../../src/api/model-settings.ts");
		const extension = createSubagentExtension({ modelSettings });
		await extension(pi as never);
		assert.equal(registeredFlag?.name, "subagents-model-settings");
		assert.equal(registeredFlag?.options.type, "string");
		const ctx = {
			cwd, hasUI: false, ui: {}, model: { provider: "openai-codex", id: "parent" }, isProjectTrusted: () => false,
			sessionManager: { getSessionId: () => "public-model-settings-session", getSessionFile: () => null, getBranch: () => [], getLeafId: () => null, buildSessionContext: () => ({ messages: [] }) },
			modelRegistry: { getAvailable: () => [{ provider: "openai-codex", id: "worker", contextWindow: 32_000 }, { provider: "openai-codex", id: "parent", contextWindow: 32_000 }] },
		};
		const start = handlers.get("session_start")?.at(-1);
		assert.ok(start);
		start?.({ reason: "startup" } as never, ctx as never);
		const beforeAgentStart = handlers.get("before_agent_start")?.[0];
		const event = { systemPromptOptions: { selectedTools: ["subagent"], sections: {} } };
		await beforeAgentStart?.(event as never, ctx as never);
		const tool = tools.get("subagent");
		assert.ok(tool);
		await tool!.execute("public-model-settings-call", { agent: "fixture-worker", task: "Use the selected policy", async: false }, new AbortController().signal, undefined, ctx as never);
		assert.equal(childLaunch?.model, "openai-codex/worker");
		assert.equal(JSON.stringify(childLaunch?.runtime.modelSettings), JSON.stringify(modelSettings));
		const firstHostPolicy = childLaunch?.runtime.modelSettings;
		const secondSettings: SessionModelSettingsV1 = {
			...modelSettings,
			roles: { "fixture-worker": "openai-codex/reviewer" },
			modelScope: { ...modelSettings.modelScope, agents: { "fixture-worker": { enforce: true, strict: true, allow: ["openai-codex/reviewer"] } } },
		};
		const secondHandlers = new Map<string, Array<(...args: never[]) => unknown>>();
		const secondTools = new Map<string, { execute: (...args: never[]) => unknown }>();
		const secondTarget = {
			...target,
			registerFlag() {},
			getFlag: () => JSON.stringify(secondSettings),
			registerTool(tool: { name: string; execute: (...args: never[]) => unknown }) { secondTools.set(tool.name, tool); },
			on(name: string, handler: (...args: never[]) => unknown) { const list = secondHandlers.get(name) ?? []; list.push(handler); secondHandlers.set(name, list); return () => {}; },
			getSessionName: () => "model-settings-second-host",
			getAllTools: () => [...secondTools.values()],
			getActiveTools: () => [...secondTools.keys()],
		};
		const secondPi = proxyFor(secondTarget);
		await createSubagentExtension({ modelSettings: secondSettings })(secondPi as never);
		const secondCtx = {
			...ctx,
			sessionManager: { ...ctx.sessionManager, getSessionId: () => "public-model-settings-session-two" },
			modelRegistry: { getAvailable: () => [{ provider: "openai-codex", id: "worker", contextWindow: 32_000 }, { provider: "openai-codex", id: "reviewer", contextWindow: 32_000 }, { provider: "openai-codex", id: "parent", contextWindow: 32_000 }] },
		};
		secondHandlers.get("session_start")?.at(-1)?.({ reason: "startup" } as never, secondCtx as never);
		await secondHandlers.get("before_agent_start")?.[0]?.(event as never, secondCtx as never);
		const secondTool = secondTools.get("subagent");
		assert.ok(secondTool);
		await secondTool!.execute("public-model-settings-second-call", { agent: "fixture-worker", task: "Use the second host policy", async: false }, new AbortController().signal, undefined, secondCtx as never);
		assert.equal(childLaunch?.model, "openai-codex/reviewer");
		assert.equal(JSON.stringify(childLaunch?.runtime.modelSettings), JSON.stringify(secondSettings));
		assert.equal(JSON.stringify(firstHostPolicy), JSON.stringify(modelSettings), "the first SDK factory retains its independent model snapshot");
		const callsBeforeAsync = childLaunchCount;
		t.mock.method(childProcess, "spawn", () => { throw new Error("stop after detached runner config is persisted"); });
		syncBuiltinESMExports();
		try {
			let asyncFailure = "";
			await assert.rejects(
				() => tool!.execute("public-model-settings-async", { agent: "fixture-worker", task: "Run under the captured session policy" }, new AbortController().signal, undefined, ctx as never),
				(error) => {
					asyncFailure = error instanceof Error ? error.message : String(error);
					return /Failed to start async run/u.test(asyncFailure);
				},
			);
			assert.equal(childLaunchCount, callsBeforeAsync, "a detached route does not create a foreground SDK session");
			const asyncId = asyncFailure.match(/Failed to start async run '([^']+)'/u)?.[1];
			assert.ok(asyncId, asyncFailure);
			const runnerConfig: unknown = JSON.parse(fs.readFileSync(getAsyncConfigPath(asyncId), "utf8"));
			validateSubagentRunConfig(runnerConfig);
			assert.equal(JSON.stringify(runnerConfig.inheritedChildRuntime?.modelSettings), JSON.stringify(modelSettings));
			const runnerLaunch = buildRunnerChildLaunch(runnerConfig.steps[0]!, {
				cwd: runnerConfig.cwd,
				id: runnerConfig.id,
				flatIndex: 0,
				inheritedChildRuntime: runnerConfig.inheritedChildRuntime,
			}, { sessionEnabled: false, watchdogStatus() {} });
			assert.equal(JSON.stringify(runnerLaunch.session.runtime.modelSettings), JSON.stringify(modelSettings), "the runner child constructor restores and forwards the persisted policy");
		} finally {
			t.mock.restoreAll();
			syncBuiltinESMExports();
		}
		const callsBeforeWorkflow = childLaunchCount;
		fs.writeFileSync(path.join(cwd, "fixture-workflow.js"), "return [];\n");
		const workflowResult = await tool!.execute("public-model-settings-workflow", { workflow: "./fixture-workflow.js", async: true }, new AbortController().signal, undefined, ctx as never);
		assert.equal(workflowResult.isError, undefined, workflowResult.content[0]?.text);
		assert.equal(childLaunchCount, callsBeforeWorkflow, "an empty workflow does not create a child");
		const workflowStatus = readStatus(path.join(DIRS.async, workflowResult.details?.asyncId as string));
		assert.equal(workflowStatus?.modelSettingsPresent, true);
		assert.equal(JSON.stringify(workflowStatus?.modelSettings), JSON.stringify(modelSettings), "the retained workflow lifecycle captures the public session policy");
		for (const [name, params] of [
			["resume", { action: "resume", id: "not-created", message: "continue" }],
			["steer", { action: "steer", runId: "not-created", message: "continue" }],
			["append", { action: "append-step", id: "not-created", step: { agent: "fixture-worker", task: "continue" } }],
		] as const) {
			let actionError = "";
			try {
				await tool!.execute(`public-model-settings-${name}`, params, new AbortController().signal, undefined, ctx as never);
			} catch (error) {
				actionError = error instanceof Error ? error.message : String(error);
			}
			assert.notEqual(actionError, "", `${name} follows its own retained-run lookup`);
			assert.doesNotMatch(actionError, /refused before admission/u, `${name} is not hidden behind the old policy route refusal`);
		}
		assert.equal(childLaunchCount, callsBeforeWorkflow);
		assert.equal(fs.readFileSync(settingsPath, "utf8"), savedSettings);
		const shutdown = handlers.get("session_shutdown")?.at(-1);
		await shutdown?.({ reason: "quit" } as never);
	} finally {
		setChildSessionFactory(undefined);
		for (const [name, value] of previous) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		fs.rmSync(root, { recursive: true, force: true });
		process.argv = previousArgv;
	}
});

test("runSync forwards its captured input through the production child-session launch", async () => {
	let childLaunch: Parameters<ChildSessionFactory["create"]>[0] | undefined;
	let listener: ((event: { type: string; message?: unknown }) => void) | undefined;
	const messages: unknown[] = [];
	const child: ChildSession = {
		subscribe(handler) { listener = handler; return () => {}; },
		async prompt() {
			const message = { ...fauxAssistantMessage("done"), provider: "openai-codex", model: "worker" };
			messages.push(message);
			listener?.({ type: "message_end", message });
			listener?.({ type: "agent_end", message });
			listener?.({ type: "agent_settled" });
		},
		async steer() {}, async followUp() {}, async abort() {}, async dispose() {},
		messages: messages as ChildSession["messages"], sessionId: "model-settings-run", modelId: "openai-codex/worker",
	};
	const factory: ChildSessionFactory = {
		async create(launch) { childLaunch = launch; return child; },
		async dispose() {},
	};
	const agent = {
		name: "fixture-worker", description: "fixture", systemPrompt: "", systemPromptMode: "replace" as const,
		inheritGlobalContext: false, inheritProjectContext: false, inheritSkills: false, model: "openai-codex/worker",
	};
	const childRuntime: ChildRuntimeConfig = { fanoutChild: false, depth: 1, waitTool: { enabled: false }, fast: false, modelSettings };
	await runSync(process.cwd(), [agent], agent.name, "offline fixture", {
		childSessionFactory: factory, childRuntime, runId: "model-settings-run",
	});
	assert.deepEqual(childLaunch?.runtime.modelSettings, modelSettings);
	assert.equal(childLaunch?.runtime.agent, "fixture-worker");
	const machine = { provider: "herdr" as const, id: "remote-fixture", target: "host", cwd: "/remote/workspace" };
	let placedLaunch: Parameters<ChildSessionFactory["create"]>[0] | undefined;
	let remoteCalls = 0;
	const placement = createPlacementAwareChildSessionFactory(factory, async () => { remoteCalls++; return child; });
	const recordingPlacement: ChildSessionFactory = {
		async create(launch) { placedLaunch = launch; return placement.create(launch); },
		async dispose() { await placement.dispose(); },
	};
	const placedResult = await runSync(process.cwd(), [agent], agent.name, "offline placed fixture", {
		childSessionFactory: recordingPlacement,
		childRuntime,
		machine,
		runId: "model-settings-placed-run",
	});
	assert.equal(placedLaunch?.machine?.id, machine.id);
	assert.deepEqual(placedLaunch?.runtime.modelSettings, modelSettings);
	assert.equal(remoteCalls, 0, "the runSync per-child placement route refuses before createRemote");
	assert.match(placedResult.error ?? "", /remote model enforcement is not available/u);
});

interface TestModelReference {
	provider: string;
	id: string;
}

interface TestSdkSession {
	agent: { streamFunction(model: TestModelReference, context: unknown, options?: unknown): unknown };
	model: TestModelReference;
}

test("the SDK child factory checks the restored model and every normal stream before dispatch", async () => {
	let dispatched: string[] = [];
	let disposedSessions = 0;
	let restoredModel: TestModelReference = { provider: "openai-codex", id: "worker" };
	let activeSession: TestSdkSession | undefined;
	const modelRuntime = { async refresh() {}, registerProvider() {}, registerNativeProvider() {} };
	class FakeLoader {
		loaded = false;
		async reload() {}
		getExtensions() { return { errors: [], extensions: [], runtime: { pendingProviderRegistrations: [], pendingNativeProviderRegistrations: [], pendingVirtualModelRegistrations: [] } }; }
	}
	const fakeSdk = {
		ModelRuntime: { create: async () => modelRuntime },
		SettingsManager: { create: () => ({ getTheme: () => ({}) }) },
		DefaultResourceLoader: FakeLoader,
		SessionManager: { inMemory: () => ({}) },
		initTheme() {},
		resolveCliModel: ({ cliModel }: { cliModel: string }) => {
			const [provider, id] = cliModel.split("/");
			return { model: { provider, id } };
		},
		async createAgentSession(_options: { model?: { provider: string; id: string } }) {
			const model = restoredModel;
			const session = {
				model,
				agent: { streamFunction(requestModel: { provider: string; id: string }) { dispatched.push(`${requestModel.provider}/${requestModel.id}`); return { kind: "stream" }; } },
				extensionRunner: { hasHandlers: () => false },
				async bindExtensions() {
				if (activeSession) activeSession.agent.streamFunction = (requestModel) => {
					dispatched.push(`${requestModel.provider}/${requestModel.id}`);
					return { kind: "replacement-stream" };
				};
			},
					dispose() { disposedSessions++; },
				subscribe() { return () => {}; },
				async prompt() {}, async steer() {}, async followUp() {}, async abort() {},
				messages: [], sessionFile: undefined, sessionId: "fake-session",
			};
			activeSession = session;
			return { session };
		},
	} as unknown as PiCodingAgentModule;
	const factory = createDefaultChildSessionFactory({ loadPiCodingAgent: async () => fakeSdk });
	const launch = {
		cwd: process.cwd(), storage: { kind: "memory" as const }, extensionPaths: [], ambientExtensions: false,
		hooks: [], noSkills: true, noContextFiles: true,
		runtime: { fanoutChild: false, depth: 1, waitTool: { enabled: false }, fast: false, agent: "unruled-child", modelSettings, additionalModelSettings: modelRestriction },
		model: "openai-codex/worker",
	};
	const child = await factory.create(launch);
	assert.ok(activeSession);
	activeSession!.agent.streamFunction({ provider: "openai-codex", id: "worker" }, {});
	assert.throws(() => activeSession!.agent.streamFunction({ provider: "openrouter", id: "available-saved-login" }, {}), /outside the configured subagent model scope/u);
	assert.throws(() => activeSession!.agent.streamFunction({ provider: "openai-codex", id: "outside-retained-restriction" }, {}), /outside the configured subagent model scope/u);
	assert.deepEqual(dispatched, ["openai-codex/worker"]);
	await child.dispose();
	assert.equal(disposedSessions, 1);

	restoredModel = { provider: "openrouter", id: "saved-session-model" };
	await assert.rejects(factory.create(launch), /outside the configured subagent model scope/u);
	assert.deepEqual(dispatched, ["openai-codex/worker"]);
	assert.equal(disposedSessions, 2);
});

/* oxlint-enable anti-slop/no-chained-type-assertions */
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */
/* oxlint-enable anti-slop/no-runtime-typeof */
/* oxlint-enable anti-slop/no-unknown-parameters */
/* oxlint-enable anti-slop/no-unknown-returns */
