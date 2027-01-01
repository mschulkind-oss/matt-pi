import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "@earendil-works/pi-agent-core";
import { getModel, streamSimple } from "@earendil-works/pi-ai/compat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentSession, type AgentSessionEvent } from "../src/core/agent-session.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";
import { createTestResourceLoader } from "./utilities.ts";

describe("AgentSession auto-compaction failure reason", () => {
	let session: AgentSession;
	let sessionManager: SessionManager;
	let tempDir: string;

	beforeEach(async () => {
		tempDir = join(tmpdir(), `pi-compaction-failure-${Date.now()}`);
		mkdirSync(tempDir, { recursive: true });

		const model = getModel("anthropic", "claude-sonnet-4-6")!;
		const agent = new Agent({
			streamFn: streamSimple,
			initialState: {
				model,
				systemPrompt: "Test",
				tools: [],
			},
		});

		sessionManager = SessionManager.inMemory();
		const settingsManager = SettingsManager.create(tempDir, tempDir);
		settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
		const authStorage = AuthStorage.create(join(tempDir, "auth.json"));
		await authStorage.modify("anthropic", async () => ({ type: "api_key", key: "test-key" }));
		const modelRegistry = await createModelRegistry(authStorage, tempDir);

		session = new AgentSession({
			agent,
			sessionManager,
			settingsManager,
			cwd: tempDir,
			modelRuntime: getModelRuntime(modelRegistry),
			resourceLoader: createTestResourceLoader(),
		});

		const now = Date.now();
		sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "message to compact" }],
			timestamp: now - 1000,
		});
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "assistant response to compact" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 100,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 100,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: now - 500,
		});
	});

	afterEach(() => {
		session.dispose();
		vi.restoreAllMocks();
		if (tempDir && existsSync(tempDir)) {
			rmSync(tempDir, { recursive: true });
		}
	});

	it("includes the underlying compaction failure in the checkpoint error", async () => {
		const model = session.model!;
		const underlying =
			"Compaction checkpoint does not fit the selected working window for test-model; original session records and projection are unchanged.";
		vi.spyOn(
			session as unknown as { _runDefaultCompaction: () => Promise<never> },
			"_runDefaultCompaction",
		).mockRejectedValue(new Error(underlying));

		const events: AgentSessionEvent[] = [];
		session.subscribe((event) => {
			events.push(event);
		});

		const compactForNextRequest = (
			session as unknown as { _compactForNextRequest: (model: typeof session.model) => Promise<void> }
		)._compactForNextRequest.bind(session);

		await expect(compactForNextRequest(model)).rejects.toThrow(
			`Automatic compaction did not produce a complete checkpoint for ${model.name}`,
		);
		await expect(compactForNextRequest(model)).rejects.toThrow(underlying);

		const endEvents = events.filter((event) => event.type === "compaction_end");
		expect(endEvents.length).toBeGreaterThan(0);
		expect(endEvents[0]).toMatchObject({
			reason: "threshold",
			result: undefined,
			aborted: false,
			errorMessage: `Auto-compaction failed: ${underlying}`,
		});
	});
});
