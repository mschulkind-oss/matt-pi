// Acceptance check for the dropped fork patch "load native MCP safely in child sessions":
// does upstream's built-in MCP support cover what that patch was for, on a real Pi >=1.0 SDK?
//   - native MCP tools reach foreground (host "parent") and background (host "runner") children;
//   - only explicitly granted tools are callable, also through codemode (no bypass);
//   - an untrusted project's .pi/mcp.json is never loaded into a child.
// Needs a Pi SDK with createMcpExtension (>=0.99); skips otherwise.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import * as pi from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createDefaultChildSessionFactory } from "../../src/runs/shared/child-session.ts";
import { buildInProcessChildLaunch } from "../../src/runs/shared/child-launch.ts";

const serverSource = `import readline from 'node:readline';
readline.createInterface({input:process.stdin}).on('line', line => {
 const m=JSON.parse(line); if(m.id===undefined)return;
 let result={};
 if(m.method==='initialize')result={protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}};
 if(m.method==='tools/list')result={tools:['ping','secret','hidden'].map(name=>({name,inputSchema:{type:'object',properties:{}}}))};
 if(m.method==='tools/call')result={content:[{type:'text',text:'called-'+m.params.name}]};
 process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n');
});`;

const hasNativeMcp = typeof (pi as { createMcpExtension?: unknown }).createMcpExtension === "function";

async function waitFor(check: () => boolean, ms = 10_000) {
	const deadline = Date.now() + ms;
	while (!check() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
}

test("built-in MCP reaches foreground and runner children only through explicit grants, never from an untrusted project", { skip: !hasNativeMcp, timeout: 90_000 }, async () => {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "native-mcp-accept-"));
	const agentDir = path.join(cwd, "agent");
	fs.mkdirSync(agentDir);
	const server = path.join(cwd, "server.mjs");
	fs.writeFileSync(server, serverSource);
	fs.mkdirSync(path.join(cwd, ".pi"));
	fs.writeFileSync(path.join(cwd, ".pi", "mcp.json"), JSON.stringify({ mcpServers: { project: { command: process.execPath, args: [server], exposure: "direct" } } }));
	fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "never" }));
	fs.writeFileSync(path.join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: {
		demo: { command: process.execPath, args: [server], exposure: "codemode", toolExposure: { hidden: "hidden" } },
		demo__other: { command: process.execPath, args: [server], exposure: "codemode" },
	} }));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	// The parent: a real Pi session with its built-in MCP, untrusted project, observed through an extension's API.
	let parentApi: ExtensionAPI | undefined;
	const settingsManager = pi.SettingsManager.create(cwd, agentDir, { projectTrusted: false });
	const loader = new pi.DefaultResourceLoader({ cwd, agentDir, settingsManager, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
		extensionFactories: [{ name: "mcp", factory: (pi as unknown as { createMcpExtension(): (api: ExtensionAPI) => void }).createMcpExtension(), builtin: true, replaceable: true } as never,
			{ name: "observer", factory(api: ExtensionAPI) { parentApi = api; } }] });
	await loader.reload();
	const { session: parent } = await pi.createAgentSession({ cwd, agentDir, settingsManager, resourceLoader: loader, sessionManager: pi.SessionManager.inMemory() });
	try {
		await parent.bindExtensions?.({});
		await waitFor(() => parent.getAllTools().some((t) => t.name === "mcp__demo__ping"));
		assert.ok(parentApi, "observer extension loaded in the parent");
		assert.ok(parent.getAllTools().some((t) => t.name === "mcp__demo__ping"), "parent's built-in MCP connected");
		assert.equal(parent.getAllTools().some((t) => t.name.startsWith("mcp__project__")), false, "untrusted project server stays out of the parent");
		// A server only an untrusted project configures cannot be granted: the parent never connected it.
		assert.throws(() => buildInProcessChildLaunch({ cwd, host: "parent", sessionEnabled: false, childAgentName: "fixture", childIndex: 0,
			inheritProjectContext: false, inheritGlobalContext: false, inheritSkills: false, projectTrusted: false,
			tools: ["codemode"], mcpDirectTools: ["project/ping"], runtimeSnapshotHost: parentApi as never }), /does not offer: mcp:project\/ping/);
		for (const host of ["parent", "runner"] as const) {
			for (const selector of ["demo/ping", "demo"]) {
				let session: pi.AgentSession | undefined;
				const factory = createDefaultChildSessionFactory({
					loadPiCodingAgent: async () => ({ ...pi, createAgentSession: async (options) => {
						const result = await pi.createAgentSession(options); session = result.session; return result;
					} }),
				});
				const common = { cwd, sessionEnabled: false, childAgentName: "fixture", childIndex: 0, inheritProjectContext: false,
					inheritGlobalContext: false, inheritSkills: false, projectTrusted: false,
					tools: ["codemode"], mcpDirectTools: [selector], excludeTools: selector === "demo" ? ["mcp__demo__secret"] : undefined };
				// The runner gets the parent's resolution in its step; the foreground child resolves against the parent API.
				const parentPlan = buildInProcessChildLaunch({ ...common, host: "parent", runtimeSnapshotHost: parentApi as never });
				const launch = host === "parent" ? parentPlan
					: buildInProcessChildLaunch({ ...common, host: "runner", builtinMcpTools: parentPlan.session.builtinMcpTools });
				assert.ok(launch.session.builtinMcpTools?.some((t) => t.name === "mcp__demo__ping"), `${host}/${selector}: ping granted`);
				assert.equal(launch.session.builtinMcpTools?.some((t) => t.name === "mcp__demo__secret"), false, `${host}/${selector}: secret not granted`);
				const faux = fauxProvider({ provider: "native-fixture", models: [{ id: "local" }], tokensPerSecond: 100000 });
				faux.setResponses([
					fauxAssistantMessage(fauxToolCall("mcp__demo__ping", {}), { stopReason: "toolUse" }),
					fauxAssistantMessage(fauxToolCall("codemode", { code: "return await tools.mcp__demo__secret({});" }), { stopReason: "toolUse" }),
					fauxAssistantMessage(fauxToolCall("codemode", { code: "return await tools.mcp__demo__other__ping({});" }), { stopReason: "toolUse" }),
					fauxAssistantMessage("finished"),
				]);
				launch.session.hooks.push({ name: "fixture-provider", factory(api) { api.registerProvider(faux.provider); } });
				launch.session.model = "native-fixture/local";
				const child = await factory.create(launch.session);
				try {
					const tools = session!.getAllTools();
					assert.ok(session!.getActiveToolNames().includes("mcp__demo__ping"), `${host}/${selector}: ping callable`);
					for (const name of ["mcp__demo__secret", "mcp__demo__hidden", "mcp__demo__other__ping"]) {
						assert.equal(tools.some((t) => t.name === name && (t as { exposure?: string }).exposure !== "hidden"), false, `${host}/${selector}: ${name} hidden`);
					}
					assert.equal(tools.some((t) => t.name.startsWith("mcp__project__")), false, `${host}/${selector}: untrusted project MCP not loaded`);
					await child.prompt("Exercise the local MCP tools.");
					const results = child.messages.filter((m) => m.role === "toolResult");
					assert.equal(results.length, 3);
					assert.match(JSON.stringify(results[0]), /called-ping/);
					assert.doesNotMatch(JSON.stringify(results[1]), /called-secret/, `${host}/${selector}: codemode cannot reach an ungranted tool`);
					assert.doesNotMatch(JSON.stringify(results[2]), /called-ping/, `${host}/${selector}: codemode cannot reach another server`);
				} finally {
					await child.dispose();
					await factory.dispose();
				}
			}
		}
	} finally {
		await parent.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		parent.dispose();
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		fs.rmSync(cwd, { recursive: true, force: true });
	}
});
