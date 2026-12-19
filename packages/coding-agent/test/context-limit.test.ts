import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, getModel } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it } from "vitest";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { createHarness, type Harness } from "./suite/harness.ts";
import { userMsg } from "./utilities.ts";

function createUsageAssistant(harness: Harness, totalTokens: number): AssistantMessage {
	const model = harness.getModel();
	return {
		role: "assistant",
		content: [{ type: "text", text: "answer" }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: totalTokens,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function exceedsThreshold(harness: Harness): boolean {
	const internals = harness.session as unknown as {
		_exceedsCompactionThreshold: (
			model: NonNullable<Harness["session"]["model"]>,
			projection: ReturnType<Harness["sessionManager"]["buildSessionProjection"]>,
		) => boolean;
	};
	return internals._exceedsCompactionThreshold(
		harness.session.model!,
		harness.sessionManager.buildSessionProjection(),
	);
}

describe("per-session context ceiling", () => {
	const harnesses: Harness[] = [];
	const tempDirs: string[] = [];

	afterEach(() => {
		for (const harness of harnesses.splice(0)) harness.cleanup();
		for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	it("lets two concurrent sessions carry different ceilings while the model row stays unchanged", async () => {
		const models = [{ id: "faux-1", contextWindow: 128000, maxTokens: 4096 }];
		const first = await createHarness({ models });
		const second = await createHarness({ models });
		harnesses.push(first, second);

		expect(first.session.changeContextLimit(30000)).toBe(true);
		expect(second.session.changeContextLimit(100000)).toBe(true);

		// The ceiling is history policy in each session, never a model or settings mutation.
		expect(first.getModel().contextWindow).toBe(128000);
		expect(first.getModel().workingContextWindow).toBeUndefined();
		expect(second.getModel().contextWindow).toBe(128000);
		expect(first.settingsManager.getCompactionSettings(first.getModel()).targetTokens).toBe(0);

		expect(first.session.getContextUsage()?.contextWindow).toBe(30000);
		expect(second.session.getContextUsage()?.contextWindow).toBe(100000);

		// One same-sized context crosses the first ceiling's compaction threshold and not the second's.
		const tokens = 50000;
		first.sessionManager.appendMessage(userMsg("first"));
		first.sessionManager.appendMessage(createUsageAssistant(first, tokens));
		first.session.agent.state.messages = first.sessionManager.buildSessionContext().messages;
		second.sessionManager.appendMessage(userMsg("second"));
		second.sessionManager.appendMessage(createUsageAssistant(second, tokens));
		second.session.agent.state.messages = second.sessionManager.buildSessionContext().messages;

		expect(exceedsThreshold(first)).toBe(true);
		expect(exceedsThreshold(second)).toBe(false);
	});

	it("records the ceiling as session state and returns to the model window with null", async () => {
		const harness = await createHarness({ models: [{ id: "faux-1", contextWindow: 128000 }] });
		harnesses.push(harness);

		expect(harness.session.contextLimit).toBeNull();
		expect(harness.session.changeContextLimit(200000)).toBe(true);
		expect(harness.session.changeContextLimit(200000)).toBe(false);
		expect(harness.session.contextLimit).toBe(200000);
		expect(harness.session.getContextUsage()?.contextWindow).toBe(128000);

		const changes = () => harness.sessionManager.getBranch().filter((entry) => entry.type === "context_limit_change");
		expect(changes()).toHaveLength(1);
		expect(changes()[0]).toMatchObject({ type: "context_limit_change", context_limit: 200000 });
		expect(harness.sessionManager.buildSessionProjection().contextLimit).toBe(200000);

		expect(harness.session.changeContextLimit(null)).toBe(true);
		expect(harness.session.contextLimit).toBeNull();
		expect(harness.sessionManager.buildSessionProjection().contextLimit).toBeNull();
	});

	it("restores a session's recorded ceiling on resume, and records a launch-named one", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "pi-context-limit-"));
		tempDirs.push(tempDir);
		const cwd = join(tempDir, "project");
		const agentDir = join(tempDir, "agent");
		const sessionDir = join(tempDir, "sessions");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		const model = getModel("anthropic", "claude-sonnet-4-6");
		expect(model).toBeTruthy();

		const first = await createAgentSession({
			cwd,
			agentDir,
			model: model!,
			sessionManager: SessionManager.create(cwd, sessionDir),
		});
		expect(first.session.changeContextLimit(200000)).toBe(true);
		first.session.sessionManager.appendMessage(userMsg("hello"));
		const file = first.session.sessionManager.getSessionFile()!;
		first.session.dispose();

		const resumed = await createAgentSession({
			cwd,
			agentDir,
			model: model!,
			sessionManager: SessionManager.open(file),
		});
		expect(resumed.session.contextLimit).toBe(200000);
		resumed.session.dispose();

		const launched = await createAgentSession({
			cwd,
			agentDir,
			model: model!,
			contextLimit: 150000,
			sessionManager: SessionManager.create(cwd, sessionDir),
		});
		expect(launched.session.contextLimit).toBe(150000);
		expect(
			launched.session.sessionManager.getBranch().filter((entry) => entry.type === "context_limit_change"),
		).toHaveLength(1);
		launched.session.dispose();
	});
});
