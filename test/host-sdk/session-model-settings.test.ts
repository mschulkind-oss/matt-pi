import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { createAssistantMessageEventStream, fauxAssistantMessage, type Api, type Model } from "@earendil-works/pi-ai";
import { createDefaultChildSessionFactory, loadHostPiCodingAgent, type ChildSessionLaunch, type PiCodingAgentModule } from "../../src/runs/shared/child-session.ts";
import { PI_CODING_AGENT_PACKAGE_ROOT_ENV } from "../../src/shared/utils.ts";
import type { SessionModelSettingsV1 } from "../../src/shared/session-model-settings.ts";

type VirtualRoutingRuntime = {
	registerVirtualModel?: (definition: {
		provider: string; id: string; name: string; contextWindow: number; maxTokens: number;
		route: () => { model: Model<Api>; thinkingLevel: "off" };
	}) => void;
};

const policy: SessionModelSettingsV1 = {
	version: 1,
	defaultProvider: "policy-fixture",
	defaultModel: "policy-fixture/allowed",
	roles: { worker: "policy-fixture/allowed" },
	modelScope: {
		enforce: true, strict: true, allow: ["policy-fixture/*"],
		agents: { worker: { enforce: true, strict: true, allow: ["policy-fixture/allowed", "policy-fixture/route"] } },
	},
};

test("real host SDK child prompts enforce global and role policy across settings reload", { timeout: 20_000 }, async (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "policy-host-sdk-"));
	const agentDir = path.join(root, "agent");
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	fs.mkdirSync(agentDir, { recursive: true });
	const settingsPath = path.join(agentDir, "settings.json");
	const settingsBytes = JSON.stringify({ defaultProvider: "other-fixture", defaultModel: "blocked", enableInstallTelemetry: false, compaction: { enabled: false }, retry: { enabled: false } });
	fs.writeFileSync(settingsPath, settingsBytes);
	const authPath = path.join(agentDir, "auth.json");
	const authBytes = JSON.stringify({ "other-fixture": { type: "api_key", key: "offline-saved-key" } });
	fs.writeFileSync(authPath, authBytes);
	const dispatched: string[] = [];
	const errors: string[] = [];
	let actualSession: Awaited<ReturnType<PiCodingAgentModule["createAgentSession"]>>["session"] | undefined;
	const sdk = await loadHostPiCodingAgent();
	const selectedRoot = process.env[PI_CODING_AGENT_PACKAGE_ROOT_ENV];
	if (selectedRoot) {
		const manifest = JSON.parse(fs.readFileSync(path.join(selectedRoot, "package.json"), "utf8"));
		t.diagnostic(`Host SDK ${manifest.name}@${manifest.version}`);
	}
	const factory = createDefaultChildSessionFactory({ loadPiCodingAgent: async () => ({
		...sdk,
		async createAgentSession(options) {
			const result = await sdk.createAgentSession(options);
			actualSession = result.session;
			// Replace only the provider transport; session construction, extension binding,
			// model selection, prompt processing and reload use the actual host SDK.
			result.session.agent.streamFunction = (model) => {
				dispatched.push(`${model.provider}/${model.id}`);
				const stream = createAssistantMessageEventStream();
				// `fauxAssistantMessage` takes the message's CONTENT, not a message: a message-shaped
				// object becomes `content: [message]`, which the host SDK cannot token-estimate on the
				// next request, so the second prompt fails before it dispatches.
				const message = { ...fauxAssistantMessage("offline response", { stopReason: "stop" }), api: model.api, provider: model.provider, model: model.id };
				stream.push({ type: "done", reason: "stop", message });
				stream.end(message);
				return stream;
			};
			return result;
		},
	}) });
	const launch: ChildSessionLaunch = {
		cwd: root, storage: { kind: "memory" }, model: "policy-fixture/allowed", tools: [],
		extensionPaths: [], ambientExtensions: false, noSkills: true, noContextFiles: true,
		runtime: { fanoutChild: false, depth: 1, waitTool: { enabled: false }, fast: false, agent: "worker", modelSettings: policy },
		hooks: [{ name: "policy-fixture", factory(pi) {
			for (const provider of ["policy-fixture", "other-fixture"]) {
				pi.registerProvider(provider, {
					baseUrl: "http://127.0.0.1:1", apiKey: "offline-fixture-key", api: "openai-completions",
					models: ["allowed", "not-role", "blocked"].map((id) => ({ id, name: id, reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32_000, maxTokens: 1024 })),
				});
			}
		} }],
		onExtensionError: ({ error }) => errors.push(String(error)),
	};
	try {
		const child = await factory.create(launch);
		assert.ok(actualSession instanceof sdk.AgentSession, "session construction uses the actual SDK class");
		await child.prompt("Respond offline.");
		assert.deepEqual(dispatched, ["policy-fixture/allowed"]);
		await actualSession!.reload();
		await child.prompt("Respond offline after reload.");
		assert.deepEqual(dispatched, ["policy-fixture/allowed", "policy-fixture/allowed"]);

		for (const [provider, id] of [["policy-fixture", "not-role"], ["other-fixture", "blocked"]]) {
			const model = actualSession!.modelRuntime.getModel(provider!, id!);
			assert.ok(model);
			await actualSession!.setModel(model!);
			await child.prompt("This model must not dispatch.");
			assert.deepEqual(dispatched, ["policy-fixture/allowed", "policy-fixture/allowed"]);
			assert.match(String(actualSession!.messages.at(-1)?.errorMessage), /outside the configured subagent model scope/);
		}
		// SAFETY: The session is an actual SDK AgentSession. Its patched ModelRuntime adds this method;
		// the older development SDK omits it. The fixture uses the documented VirtualModelDefinition fields.
		const virtualRuntime = actualSession!.modelRuntime as VirtualRoutingRuntime;
		if (selectedRoot) assert.ok(virtualRuntime.registerVirtualModel, "the selected patched SDK must exercise virtual routing");
		await t.test("allowed virtual selections cannot route around global or role restrictions", {
			skip: !virtualRuntime.registerVirtualModel ? "the development SDK predates virtual routing; run against the patched host SDK" : false,
		}, async () => {
			assert.ok(virtualRuntime.registerVirtualModel);
			let routedProvider = "other-fixture";
			let routedId = "blocked";
			virtualRuntime.registerVirtualModel({
				provider: "policy-fixture", id: "route", name: "Offline virtual route", contextWindow: 32_000, maxTokens: 1024,
				route: () => {
					const model = actualSession!.modelRuntime.getModel(routedProvider, routedId);
					assert.ok(model, "fixture route has a registered physical model");
					return { model, thinkingLevel: "off" };
				},
			});
			const selection = actualSession!.modelRuntime.getModel("policy-fixture", "route");
			assert.ok(selection);
			assert.equal(selection.api, "pi-virtual");
			await actualSession!.setModel(selection);
			for (const [provider, id] of [["other-fixture", "blocked"], ["policy-fixture", "not-role"]]) {
				routedProvider = provider!;
				routedId = id!;
				await child.prompt("This physical route must not dispatch.");
				assert.deepEqual(dispatched, ["policy-fixture/allowed", "policy-fixture/allowed"]);
				assert.match(String(actualSession!.messages.at(-1)?.errorMessage), /outside the configured subagent model scope/);
			}
			routedProvider = "policy-fixture";
			routedId = "allowed";
			await child.prompt("The permitted physical route should respond offline.");
			assert.deepEqual(dispatched, ["policy-fixture/allowed", "policy-fixture/allowed", "policy-fixture/allowed"]);
		});
		assert.equal(fs.readFileSync(settingsPath, "utf8"), settingsBytes);
		assert.equal(fs.readFileSync(authPath, "utf8"), authBytes, "saved fixture credentials stay unchanged");
		assert.deepEqual(errors, []);
		await child.dispose();
	} finally {
		await factory.dispose();
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		fs.rmSync(root, { recursive: true, force: true });
	}
});
