import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createAssistantMessageEventStream, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { createDefaultChildSessionFactory, loadHostPiCodingAgent, type ChildSessionLaunch } from "../../src/runs/shared/child-session.ts";
import { PI_CODING_AGENT_PACKAGE, resolveHostPiPackageRoot } from "../../src/runs/shared/pi-spawn.ts";

// Run directly with an isolated environment when selecting a patched SDK:
// isolated-temp-root.mjs strips PI_SUBAGENTS_PI_CODING_AGENT_PACKAGE_ROOT.
test("real host SDK persists child launch facts in all file-backed sessions", { timeout: 20_000 }, async (t) => {
	const hostRoot = resolveHostPiPackageRoot();
	const sessionManager = hostRoot
		? path.join(hostRoot, "dist/core/session-manager.js")
		: path.join(path.dirname(fileURLToPath(import.meta.resolve(PI_CODING_AGENT_PACKAGE))), "core/session-manager.js");
	if (!fs.readFileSync(sessionManager, "utf8").includes("requestedEffort")) {
		t.skip(`Pi at ${sessionManager} predates the launch session option`);
		return;
	}

	const root = fs.mkdtempSync(path.join(os.tmpdir(), "launch-facts-"));
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
	t.after(() => {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		fs.rmSync(root, { recursive: true, force: true });
	});
	const sdk = await loadHostPiCodingAgent();
	let prompts = 0;
	const factory = createDefaultChildSessionFactory({ loadPiCodingAgent: async () => ({
		...sdk,
		async createAgentSession(options) {
			const result = await sdk.createAgentSession(options);
			result.session.agent.streamFunction = (model) => {
				prompts++;
				const stream = createAssistantMessageEventStream();
				const message = { ...fauxAssistantMessage("Fixture response", { stopReason: "stop" }), api: model.api, provider: model.provider, model: model.id };
				stream.push({ type: "done", reason: "stop", message });
				stream.end(message);
				return stream;
			};
			return result;
		},
	}) });
	const parentSessionFile = path.join(root, "parent.jsonl");
	const launchFacts = Object.freeze({
		parentSessionId: "fixture-parent", parentRunId: "fixture-run", agentType: "worker", depth: 2,
		requestedModel: "fixture-alias", requestedEffort: "high", launchedAt: "2026-11-18T00:00:00.000Z",
	});
	const namedFile = path.join(root, "named.jsonl");
	assert.ok(!fs.existsSync(namedFile));
	const storageKinds: ChildSessionLaunch["storage"][] = [
		{ kind: "dir", sessionDir: path.join(root, "sessions") },
		{ kind: "default" },
		{ kind: "file", sessionFile: namedFile },
	];
	try {
		for (const storage of storageKinds) {
			await t.test(storage.kind, async () => {
				const child = await factory.create({
					cwd: root, storage, parentSessionFile, launchFacts, tools: [], model: "launch-fixture/offline",
					extensionPaths: [], ambientExtensions: false, noSkills: true, noContextFiles: true,
					runtime: { fanoutChild: false, depth: 2, waitTool: { enabled: false }, fast: false, agent: "worker" },
					hooks: [{ name: "launch-fixture", factory(pi) {
						pi.registerProvider("launch-fixture", {
							baseUrl: "http://127.0.0.1:1", apiKey: "offline-fixture-key", api: "openai-completions",
							models: [{ id: "offline", name: "Offline fixture", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32_000, maxTokens: 1024 }],
						});
					} }],
				});
				try {
					const before = prompts;
					await child.prompt("Fixture prompt");
					assert.equal(prompts, before + 1);
					assert.ok(child.sessionFile);
					if (storage.kind === "file") assert.equal(child.sessionFile, storage.sessionFile);
					if (storage.kind === "dir") assert.equal(path.dirname(child.sessionFile), storage.sessionDir);
					const line = fs.readFileSync(child.sessionFile, "utf8").split("\n", 1)[0]!;
					const header = JSON.parse(line);
					assert.equal(header.type, "session", line);
					assert.equal(header.parentSession, parentSessionFile, line);
					for (const [key, value] of Object.entries(launchFacts)) assert.equal(header[key], value, line);
				} finally {
					await child.dispose();
				}
			});
		}
	} finally {
		await factory.dispose();
	}
});
