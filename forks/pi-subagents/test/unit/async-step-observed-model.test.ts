import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { runSubagent, type SubagentRunConfig } from "../../src/runs/background/subagent-runner.ts";
import type { AsyncStatus } from "../../src/shared/types.ts";
import { readStatus } from "../../src/shared/utils.ts";
import { createFakeChildSessions } from "../support/fake-child-session.ts";

let previousAgentDir: string | undefined;
let agentDir: string;

beforeEach(() => {
	previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-observed-model-agent-"));
	fs.chmodSync(agentDir, 0o700);
	process.env.PI_CODING_AGENT_DIR = agentDir;
});

afterEach(() => {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
});

function baseConfig(root: string, id: string, steps: SubagentRunConfig["steps"]): SubagentRunConfig {
	const asyncDir = path.join(root, `${id}-async`);
	fs.mkdirSync(asyncDir, { recursive: true });
	return {
		id,
		steps,
		resultPath: path.join(root, `${id}-result.json`),
		cwd: root,
		asyncDir,
		sessionId: `session-${id}`,
		artifactConfig: { enabled: false },
		share: false,
		placeholder: "{previous}",
	};
}

type StepModels = { model?: string; launchModel?: string; resolvedModel?: { provider: string; model: string } };

function stepModels(config: SubagentRunConfig): StepModels[] {
	const status = JSON.parse(fs.readFileSync(path.join(config.asyncDir!, "status.json"), "utf-8")) as { steps: StepModels[] };
	return status.steps.map(({ model, launchModel, resolvedModel }) => ({ model, launchModel, resolvedModel }));
}

function assistantReply(provider: string, model: string, thinkingLevel?: string): unknown {
	return { type: "message_end", message: { role: "assistant", thinkingLevel, content: [{ type: "text", text: "done" }], provider, model, stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } } } };
}

for (const scenario of ["memory", "named", "named fallback"] as const) {
	it(`records the completed async child's session file: ${scenario}`, async () => {
		const named = scenario !== "memory";
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-async-session-status-"));
		const sessionFile = path.join(root, "child.jsonl");
		const queue = path.join(root, "queue");
		fs.mkdirSync(queue);
		fs.writeFileSync(path.join(queue, "default-response.json"), JSON.stringify({ output: "done" }));
		const fake = createFakeChildSessions(() => queue);
		const config = baseConfig(root, "session-status", [
			{ agent: "worker", task: "do the work", ...(named ? { sessionFile } : {}) },
		]);
		const factory = scenario === "named fallback" ? {
			...fake.factory,
			async create(...args: Parameters<typeof fake.factory.create>) {
				const child = await fake.factory.create(...args);
				return Object.defineProperty(child, "sessionFile", { get: () => undefined });
			},
		} : fake.factory;
		try {
			await runSubagent(config, factory);
			assert.equal(fake.sessions.length, 1);
			assert.equal(fake.sessions[0]?.launch.storage.kind, named ? "file" : "memory");
			assert.equal(fs.existsSync(sessionFile), named);
			assert.equal(readStatus(config.asyncDir)?.steps?.[0]?.sessionFile, named ? sessionFile : null);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
}

describe("async step reports the observed child model", () => {
	it("publishes the model the assistant actually ran on, not the launch model", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-observed-model-switch-"));
		const queue = path.join(root, "queue");
		fs.mkdirSync(queue, { recursive: true });
		fs.writeFileSync(path.join(queue, "default-response.json"), JSON.stringify({
			output: "done on the rerouted model",
			reportedModel: "openai-codex/gpt-6-sol",
		}));
		const fake = createFakeChildSessions(() => queue);
		const config = baseConfig(root, "observed-switch", [
			{ agent: "qwen_worker", task: "do the work", model: "llama-swap/qwen3.5:9b" },
		]);
		try {
			await runSubagent(config, fake.factory);
			assert.equal(fake.sessions.length, 1, "the child session must launch");
			const models = stepModels(config);
			assert.deepEqual(
				models,
				[{ model: "openai-codex/gpt-6-sol", launchModel: "llama-swap/qwen3.5:9b", resolvedModel: undefined }],
				"the step must report the observed model and keep the launch model for revival",
			);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("reports the latest reply's thinking without pinning an automatic level for revival", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-observed-thinking-"));
		try {
			fs.writeFileSync(path.join(root, "default-response.json"), JSON.stringify({ jsonl: [
				assistantReply("provider", "physical", "low"),
				assistantReply("provider", "physical", "xhigh"),
			] }));
			const config = baseConfig(root, "observed-thinking", [
				{ agent: "worker", task: "route", model: "router/auto", inheritProjectContext: false, inheritGlobalContext: false, inheritSkills: false },
			]);
			await runSubagent(config, createFakeChildSessions(() => root).factory);
			const [step] = JSON.parse(fs.readFileSync(path.join(config.asyncDir!, "status.json"), "utf-8")).steps;
			assert.equal(step.model, "provider/physical");
			assert.equal(step.thinking, "xhigh");
			assert.equal(step.launchThinking, null);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("retains validated policy provenance through SDK creation and terminal status writes", async () => {
		const root = fs.mkdtempSync(path.join(process.env.PI_SUBAGENTS_TEMP_ROOT ?? os.tmpdir(), "pi-runner-policy-status-"));
		const queue = path.join(root, "queue");
		fs.mkdirSync(queue, { recursive: true });
		fs.writeFileSync(path.join(queue, "default-response.json"), JSON.stringify({ output: "done", reportedModel: "openai-codex/worker" }));
		const fake = createFakeChildSessions(() => queue);
		const primary = {
			version: 1 as const, defaultProvider: "openai-codex", defaultModel: null, roles: {},
			modelScope: { enforce: true as const, strict: true as const, allow: ["openai-codex/*"], agents: {} },
		};
		const additional = {
			version: 1 as const, defaultProvider: "openai-codex", defaultModel: null, roles: {},
			modelScope: { enforce: true as const, strict: true as const, allow: ["openai-codex/worker"], agents: {} },
		};
		const config = baseConfig(root, "runner-policy-status", [
			{ agent: "qwen_worker", task: "do the work", model: "openai-codex/worker" },
		]);
		config.inheritedChildRuntime = { depth: 1, modelSettingsPresent: true, modelSettings: primary, additionalModelSettings: additional };
		const asyncDir = config.asyncDir;
		const observedStatuses: AsyncStatus[] = [];
		const factory = {
			...fake.factory,
			async create(...args: Parameters<typeof fake.factory.create>) {
				const child = await fake.factory.create(...args);
				const status = readStatus(asyncDir);
				assert.ok(status, "status is written before child SDK creation");
				observedStatuses.push(status);
				return child;
			},
		};
		try {
			await runSubagent(config, factory);
			const status = readStatus(asyncDir);
			assert.ok(status, "terminal status is available");
			for (const [phase, snapshot] of [["SDK creation", observedStatuses[0]], ["terminal status", status]] as const) {
				assert.equal(snapshot?.modelSettingsPresent, true, `${phase} retains explicit input presence`);
				assert.deepEqual(snapshot?.modelSettings, primary, `${phase} retains the primary policy`);
				assert.deepEqual(snapshot?.additionalModelSettings, additional, `${phase} retains the additional restriction`);
			}
			assert.equal(fake.sessions.length, 1, "the probe exercised the real runner child-session consumer");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("consumes internal appended-step policy in the real runner before opening the appended child SDK", async () => {
		const root = fs.mkdtempSync(path.join(process.env.PI_SUBAGENTS_TEMP_ROOT ?? os.tmpdir(), "pi-runner-policy-append-consumer-"));
		const queue = path.join(root, "queue");
		fs.mkdirSync(queue, { recursive: true });
		fs.writeFileSync(path.join(queue, "default-response.json"), JSON.stringify({ output: "done", reportedModel: "openai-codex/worker" }));
		const primary = {
			version: 1 as const, defaultProvider: "openai-codex", defaultModel: null, roles: {},
			modelScope: { enforce: true as const, strict: true as const, allow: ["openai-codex/*"], agents: {} },
		};
		const additional = {
			version: 1 as const, defaultProvider: "openai-codex", defaultModel: null, roles: {},
			modelScope: { enforce: true as const, strict: true as const, allow: ["openai-codex/worker"], agents: {} },
		};
		for (const scenario of ["compatible", "conflicting", "missing-primary"] as const) {
			const fake = createFakeChildSessions(() => queue);
			const config = baseConfig(root, `runner-policy-append-${scenario}`, [
				{ agent: "qwen_worker", task: "first", model: "openai-codex/worker" },
				{ agent: "qwen_worker", task: "second", model: "openai-codex/worker" },
			]);
			if (scenario !== "missing-primary") config.inheritedChildRuntime = { depth: 1, modelSettingsPresent: true, modelSettings: primary, additionalModelSettings: additional };
			const appendedPolicy = scenario === "conflicting" ? {
				...additional,
				modelScope: { ...additional.modelScope, allow: ["openai-codex/other"] },
			} : additional;
			const observedAdditionalPolicies: unknown[] = [];
			let queued = false;
			const factory = {
				...fake.factory,
				async create(launch: Parameters<typeof fake.factory.create>[0]) {
					observedAdditionalPolicies.push(launch.runtime.additionalModelSettings);
					if (!queued) {
						queued = true;
						const appendDir = path.join(config.asyncDir!, "append-requests");
						fs.mkdirSync(appendDir, { recursive: true });
						fs.writeFileSync(path.join(appendDir, "100-internal-append.json"), JSON.stringify({
							id: "internal-append", createdAt: 100, steps: [{ agent: "qwen_worker", task: "appended", model: "openai-codex/worker", additionalModelSettings: appendedPolicy }],
						}), "utf8");
					}
					return fake.factory.create(launch);
				},
			};
			try {
				await runSubagent(config, factory);
				const status = readStatus(config.asyncDir!);
				assert.ok(status, "the real runner writes terminal status after consuming the internal request");
				if (scenario === "compatible") {
					assert.equal(status.state, "complete");
					assert.equal(fake.sessions.length, 3, "the accepted internal append reaches the production runner consumer");
					assert.deepEqual(observedAdditionalPolicies[2], additional, "the compatible retained restriction reaches the appended child SDK");
				} else {
					assert.equal(status.state, "failed", "an unsafe internal append settles the chain as failed");
					assert.match(status.error ?? "", scenario === "conflicting"
						? /conflicts with the chain's retained additional model restriction/u
						: /without the chain's validated primary session model policy/u);
					assert.equal(fake.sessions.length, 1, "an invalid internal append is refused before opening the next SDK session");
					assert.equal(observedAdditionalPolicies.length, 1, "the rejected appended child never reaches SDK creation");
					assert.equal(status.steps?.length, 2, "the rejected request is not added to retained child status");
					assert.equal(status.pendingAppends, 0, "the consumed unsafe request is not left marked pending");
				}
				if (scenario !== "missing-primary") {
					assert.equal(status.modelSettingsPresent, true);
					assert.deepEqual(status.modelSettings, primary);
					assert.deepEqual(status.additionalModelSettings, additional, "failure preserves the runner's original enforced policy snapshot");
				} else {
					assert.equal(status.modelSettingsPresent, undefined, "legacy absence remains absent rather than being fabricated");
				}
			} finally {
				await fake.factory.dispose();
				fs.rmSync(config.asyncDir!, { recursive: true, force: true });
			}
		}
		fs.rmSync(root, { recursive: true, force: true });
	});
	it("keeps the launch model when the child reports the same model", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-observed-model-same-"));
		const queue = path.join(root, "queue");
		fs.mkdirSync(queue, { recursive: true });
		fs.writeFileSync(path.join(queue, "default-response.json"), JSON.stringify({
			output: "done on the launch model",
			reportedModel: "llama-swap/qwen3.5:9b",
		}));
		const fake = createFakeChildSessions(() => queue);
		const config = baseConfig(root, "observed-same", [
			{ agent: "qwen_worker", task: "do the work", model: "llama-swap/qwen3.5:9b" },
		]);
		try {
			await runSubagent(config, fake.factory);
			const models = stepModels(config);
			assert.deepEqual(models, [{ model: "llama-swap/qwen3.5:9b", launchModel: undefined, resolvedModel: undefined }], "a stable model must be reported unchanged; a reply without a provider records no resolved model");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("records the provider and model of the child's own reply, not the requested model or a forked parent's records", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-observed-model-resolved-"));
		const queue = path.join(root, "queue");
		fs.mkdirSync(queue, { recursive: true });
		fs.writeFileSync(path.join(queue, "default-response.json"), JSON.stringify({ jsonl: [assistantReply("openai-codex", "gpt-6-sol")] }));
		const sessionFile = path.join(root, "fork.jsonl");
		fs.writeFileSync(sessionFile, [
			{ type: "session", id: "parent", cwd: root, timestamp: new Date(0).toISOString() },
			{ type: "message", id: "m1", message: { role: "assistant", content: [{ type: "text", text: "parent" }], provider: "anthropic", model: "claude-parent" } },
		].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
		const fake = createFakeChildSessions(() => queue);
		const config = baseConfig(root, "observed-resolved", [
			{ agent: "worker", task: "do the work", model: "llama-swap/qwen3.5:9b", context: "fork", sessionFile },
		]);
		try {
			await runSubagent(config, fake.factory);
			assert.deepEqual(stepModels(config)[0]?.resolvedModel, { provider: "openai-codex", model: "gpt-6-sol" });
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
