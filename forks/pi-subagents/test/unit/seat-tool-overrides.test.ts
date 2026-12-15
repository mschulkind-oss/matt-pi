import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { discoverAgentsAll } from "../../src/agents/agents.ts";

// The house seat tool lists live in `subagents.agentOverrides` (the pack's
// settings), not in edited builtin agent files. These tests pin both halves:
// the builtin files keep upstream's lists, and the overrides yield the trims.

const agentsDir = path.resolve(import.meta.dirname, "../../agents");
const seatTools = {
	oracle: ["read", "grep", "find", "ls"],
	scout: ["read", "grep", "find", "ls", "write", "contact_supervisor"],
	reviewer: ["read", "grep", "find", "ls", "bash", "watchdog_diff", "contact_supervisor"],
} as const;

let tempHome = "";
let tempProject = "";
const originalHome = process.env.HOME;
const originalUserProfile = process.env.USERPROFILE;
const originalPiCodingAgentDir = process.env.PI_CODING_AGENT_DIR;
const originalExtraAgentDirs = process.env.PI_SUBAGENT_EXTRA_AGENT_DIRS;

function restore(name: string, value: string | undefined): void {
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}

describe("seat tool trims through agentOverrides", () => {
	beforeEach(() => {
		tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-seat-home-"));
		tempProject = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-seat-project-"));
		process.env.HOME = tempHome;
		process.env.USERPROFILE = tempHome;
		delete process.env.PI_CODING_AGENT_DIR;
		delete process.env.PI_SUBAGENT_EXTRA_AGENT_DIRS;
	});

	afterEach(() => {
		restore("HOME", originalHome);
		restore("USERPROFILE", originalUserProfile);
		restore("PI_CODING_AGENT_DIR", originalPiCodingAgentDir);
		restore("PI_SUBAGENT_EXTRA_AGENT_DIRS", originalExtraAgentDirs);
		fs.rmSync(tempHome, { recursive: true, force: true });
		fs.rmSync(tempProject, { recursive: true, force: true });
	});

	it("ships no approver builtin", () => {
		assert.equal(fs.existsSync(path.join(agentsDir, "approver.md")), false);
		const builtins = discoverAgentsAll(tempProject).builtin;
		assert.equal(builtins.some((agent) => agent.name === "approver"), false);
	});

	it("keeps upstream tool lists in the builtin files", () => {
		const builtins = discoverAgentsAll(tempProject).builtin;
		assert.deepEqual(builtins.find((agent) => agent.name === "oracle")?.tools, ["read", "grep", "find", "ls", "bash"]);
		assert.deepEqual(builtins.find((agent) => agent.name === "scout")?.tools, ["read", "grep", "find", "ls", "bash", "write", "contact_supervisor"]);
		assert.deepEqual(builtins.find((agent) => agent.name === "reviewer")?.tools, ["read", "grep", "find", "ls", "watchdog_diff", "contact_supervisor"]);
	});

	it("produces the house seat tool lists from user-scope agentOverrides", () => {
		const settingsPath = path.join(tempHome, ".pi", "agent", "settings.json");
		fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
		fs.writeFileSync(settingsPath, JSON.stringify({ subagents: { agentOverrides: Object.fromEntries(Object.entries(seatTools).map(([name, tools]) => [name, { tools: [...tools] }])) } }));
		const builtins = discoverAgentsAll(tempProject).builtin;
		for (const [name, tools] of Object.entries(seatTools)) {
			assert.deepEqual(builtins.find((agent) => agent.name === name)?.tools, tools, name);
		}
	});
});
