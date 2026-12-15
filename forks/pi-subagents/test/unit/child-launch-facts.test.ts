import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { buildInProcessChildLaunch, type BuildInProcessChildLaunchInput } from "../../src/runs/shared/child-launch.ts";
import { buildRunnerChildLaunch } from "../../src/runs/background/runner-child-launch.ts";
import type { RunnerSubagentStep } from "../../src/runs/shared/parallel-utils.ts";
import {
	createDefaultChildSessionFactory,
	type ChildLaunchFacts,
	type ChildSessionLaunch,
	type ChildSessionStorage,
	type PiCodingAgentModule,
} from "../../src/runs/shared/child-session.ts";

const RFC3339_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const base: BuildInProcessChildLaunchInput = {
	host: "parent", cwd: process.cwd(), childAgentName: "worker", childIndex: 0, sessionEnabled: false,
	inheritProjectContext: false, inheritGlobalContext: false, inheritSkills: false,
};

function withoutTime(facts: ChildLaunchFacts | undefined): ChildLaunchFacts {
	assert.ok(facts, "the launch carries launchFacts");
	assert.match(facts.launchedAt ?? "", RFC3339_UTC);
	const { launchedAt: _launchedAt, ...rest } = facts;
	return rest;
}

describe("launch facts on the child launch", () => {
	it("a foreground launch carries the seven facts", () => {
		const launch = buildInProcessChildLaunch({ ...base, runId: "run-1", parentSessionId: "parent-A", requestedModel: "sonnet", requestedEffort: "high", model: "anthropic/claude-sonnet:high" });
		assert.deepEqual(withoutTime(launch.session.launchFacts), { parentSessionId: "parent-A", parentRunId: "run-1", agentType: "worker", depth: 1, requestedModel: "sonnet", requestedEffort: "high" });
	});

	it("leaves out what the launcher does not know", () => {
		// A model inherited from the parent has no requestedModel, and an effort of false is not an effort.
		const launch = buildInProcessChildLaunch({ ...base, model: "anthropic/claude-sonnet", requestedEffort: false });
		const facts = withoutTime(launch.session.launchFacts);
		assert.deepEqual(facts, { agentType: "worker", depth: 1 });
		assert.equal("requestedModel" in facts, false);
		assert.equal(Object.values(facts).includes(""), false);
	});

	it("an async runner launch of a nested child carries the inherited depth", () => {
		const step = {
			agent: "scout", task: "t", inheritProjectContext: false, inheritGlobalContext: false, inheritSkills: false,
			parentSessionId: "parent-B", requestedModel: "haiku", requestedThinking: "low", thinking: "medium",
		} as unknown as RunnerSubagentStep;
		const launch = buildRunnerChildLaunch(step, { cwd: process.cwd(), id: "run-2", flatIndex: 0, inheritedChildRuntime: { depth: 1, maxDepth: 3 } }, { sessionEnabled: false, watchdogStatus: () => {} });
		assert.deepEqual(withoutTime(launch.session.launchFacts), { parentSessionId: "parent-B", parentRunId: "run-2", agentType: "scout", depth: 2, requestedModel: "haiku", requestedEffort: "low" });
	});
});

interface Recorded {
	create: unknown[][];
	inMemory: unknown[][];
	open: unknown[][];
	header: Record<string, unknown>;
}

function recordingPi(recorded: Recorded): PiCodingAgentModule {
	const manager = { getHeader: () => recorded.header };
	return {
		ModelRuntime: { create: async () => ({ refresh: async () => {} }) },
		SettingsManager: { create: () => ({}) },
		DefaultResourceLoader: class { async reload() {} getExtensions() { return { extensions: [], errors: [], runtime: { pendingProviderRegistrations: [], pendingNativeProviderRegistrations: [] } }; } },
		SessionManager: {
			create: (...args: unknown[]) => { recorded.create.push(args); return manager; },
			inMemory: (...args: unknown[]) => { recorded.inMemory.push(args); return manager; },
			open: (...args: unknown[]) => { recorded.open.push(args); return manager; },
		},
		resolveCliModel: () => ({}),
		createAgentSession: async () => ({
			session: {
				bindExtensions: async () => {}, dispose() {}, extensionRunner: { hasHandlers: () => false },
				subscribe: () => () => {}, prompt: async () => {}, abort: async () => {}, steer: async () => {}, followUp: async () => {},
				messages: [], sessionId: "recorded-child",
			},
		}),
	} as unknown as PiCodingAgentModule;
}

const FACTS: ChildLaunchFacts = { parentSessionId: "parent-A", parentRunId: "run-1", agentType: "worker", depth: 2, requestedModel: "sonnet", requestedEffort: "high", launchedAt: "2026-11-18T00:00:00.000Z" };

async function launchWith(storage: ChildSessionStorage, header: Record<string, unknown> = {}): Promise<Recorded> {
	const recorded: Recorded = { create: [], inMemory: [], open: [], header };
	const factory = createDefaultChildSessionFactory({ loadPiCodingAgent: async () => recordingPi(recorded) });
	const child = await factory.create({
		cwd: process.cwd(), storage, parentSessionFile: "/sessions/parent.jsonl", launchFacts: FACTS,
		extensionPaths: [], requiredExtensions: [], ambientExtensions: false, hooks: [], noSkills: true, noContextFiles: true,
		runtime: { fanoutChild: false, depth: 2, waitTool: { enabled: false }, fast: false } as ChildSessionLaunch["runtime"],
	});
	await child.dispose?.();
	return recorded;
}

describe("launch facts handed to Pi", () => {
	it("passes the facts as the launch option for directory, default and in-memory sessions", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "launch-facts-dir-"));
		try {
			const options = { parentSession: "/sessions/parent.jsonl", launch: FACTS };
			assert.deepEqual((await launchWith({ kind: "dir", sessionDir: dir })).create, [[process.cwd(), dir, options]]);
			assert.deepEqual((await launchWith({ kind: "default" })).create, [[process.cwd(), undefined, options]]);
			assert.deepEqual((await launchWith({ kind: "memory" })).inMemory, [[process.cwd(), options]]);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("sets the seven fields and parentSession on the header of a new named file", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "launch-facts-file-"));
		try {
			const sessionFile = path.join(dir, "session.jsonl");
			const recorded = await launchWith({ kind: "file", sessionFile }, { type: "session", id: "kept" });
			assert.deepEqual(recorded.open, [[sessionFile, undefined, process.cwd()]]);
			assert.deepEqual(recorded.header, { type: "session", id: "kept", parentSession: "/sessions/parent.jsonl", ...FACTS });
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("leaves the header of an existing named file alone", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "launch-facts-existing-"));
		try {
			const sessionFile = path.join(dir, "session.jsonl");
			fs.writeFileSync(sessionFile, "");
			const recorded = await launchWith({ kind: "file", sessionFile }, { type: "session", id: "kept" });
			assert.deepEqual(recorded.header, { type: "session", id: "kept" });
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
