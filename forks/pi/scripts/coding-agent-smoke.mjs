import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const codingAgentName = "@earendil-works/pi-coding-agent";

export function smokeTestCodingAgent(directory, runtime = process.execPath) {
	const packageDir = join(directory, "node_modules", codingAgentName);
	const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
	const home = mkdtempSync(join(tmpdir(), "pi-coding-agent-smoke-home-"));
	const entry = join(directory, "coding-agent-smoke.mjs");
	const env = {
		PATH: process.env.PATH,
		HOME: home,
		USERPROFILE: home,
		APPDATA: home,
		LOCALAPPDATA: home,
		XDG_CONFIG_HOME: home,
		XDG_CACHE_HOME: home,
		PI_CODING_AGENT_DIR: join(home, ".pi", "agent"),
		PI_OFFLINE: "1",
	};
	for (const name of ["SystemRoot", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT"]) {
		if (process.env[name]) env[name] = process.env[name];
	}
	try {
		writeFileSync(entry, `import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createAgentSession, SessionManager, ModelRuntime, SettingsManager } from "${codingAgentName}";
assert.equal(typeof createAgentSession, "function");
assert.equal(typeof SessionManager.inMemory, "function");
assert.equal(typeof ModelRuntime.create, "function");
const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
assert.ok(runtime.getModels("openai").some((model) => model.api === "openai-responses"), "OpenAI provider catalog resolves from installed SDK");
assert.ok(runtime.getModels("amazon-bedrock").some((model) => model.api === "bedrock-converse-stream"), "Bedrock provider catalog resolves from installed SDK");
const agentDir = process.env.PI_CODING_AGENT_DIR;
const extensionsDir = join(agentDir, "extensions");
mkdirSync(extensionsDir, { recursive: true });
writeFileSync(join(extensionsDir, "consumer-resolution-smoke.ts"), \`import { Type } from "typebox";
export default (pi) => pi.registerTool({
  name: "consumer_resolution_smoke",
  label: "Consumer resolution smoke",
  description: "Verifies the installed extension runtime without making a request",
  parameters: Type.Object({}),
  execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
});\`);
const model = runtime.getModels("openai").find((candidate) => candidate.api === "openai-responses");
assert.ok(model, "OpenAI Responses model is available");
const { session } = await createAgentSession({
  cwd: agentDir,
  agentDir,
  model,
  modelRuntime: runtime,
  sessionManager: SessionManager.inMemory(agentDir),
  settingsManager: SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } }),
});
try {
  assert.ok(session.getAllTools().some((tool) => tool.name === "consumer_resolution_smoke"), "installed SDK loads user extensions");
} finally {
  session.dispose();
}
`);
		execFileSync(runtime, [entry], { cwd: directory, env, stdio: ["inherit", "pipe", "pipe"], timeout: 30_000 });
		for (const cli of new Set([manifest.bin.pi, "dist/cli.js"])) {
			const output = execFileSync(runtime, [join(packageDir, cli), "--version"], {
				cwd: directory,
				encoding: "utf8",
				env,
				stdio: ["inherit", "pipe", "pipe"],
				timeout: 30_000,
			});
			if (output.trim() !== manifest.version) throw new Error(`Unexpected version from ${cli}: ${output}`);
		}
	} finally {
		rmSync(entry, { force: true });
		rmSync(home, { recursive: true, force: true });
	}
	console.log(`Coding-agent policy smoke tests passed (${runtime}).`);
}
