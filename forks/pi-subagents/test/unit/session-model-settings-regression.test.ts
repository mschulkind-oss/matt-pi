import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { discoverAgents } from "../../src/agents/agents.ts";

test("an explicit launch policy replaces saved child model choices without writing settings", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "launch-policy-regression-"));
	const agentDir = path.join(root, "agent");
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	try {
		fs.mkdirSync(path.join(agentDir, "agents"), { recursive: true });
		fs.writeFileSync(path.join(agentDir, "agents", "profile-worker.md"), "---\nname: profile-worker\ndescription: Offline profile fixture\n---\nReturn evidence.\n");
		const settingsPath = path.join(agentDir, "settings.json");
		const saved = JSON.stringify({ subagents: {
			defaultModel: "openrouter/old",
			agentOverrides: { "profile-worker": { model: "openrouter/old-role", tools: ["read"] } },
			modelScope: { enforce: true, strict: true, allow: ["openrouter/*"] },
		} });
		fs.writeFileSync(settingsPath, saved);
		const modelSettings = {
			version: 1 as const,
			defaultProvider: "openai-codex",
			defaultModel: "openai-codex/new",
			roles: { "profile-worker": "openai-codex/worker" },
			modelScope: { enforce: true as const, strict: true as const, allow: ["openai-codex/*"], agents: {
				"profile-worker": { enforce: true as const, strict: true as const, allow: ["openai-codex/worker"] },
			} },
		};
		const discovered = discoverAgents(root, "user", "openai-codex", { globalNpmRoot: null, modelSettings });
		const worker = discovered.agents.find((agent) => agent.name === "profile-worker");
		assert.equal(worker?.model, "openai-codex/worker");
		assert.deepEqual(worker?.tools, ["read"]);
		assert.deepEqual(JSON.parse(JSON.stringify(discovered.modelScope)), modelSettings.modelScope);
		assert.equal(fs.readFileSync(settingsPath, "utf8"), saved);
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		fs.rmSync(root, { recursive: true, force: true });
	}
});
