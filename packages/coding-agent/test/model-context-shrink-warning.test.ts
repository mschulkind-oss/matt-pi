import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxProvider, InMemoryModelsStore } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import type { AgentSessionEvent } from "../src/core/agent-session.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createTestResourceLoader } from "./utilities.ts";

async function createRuntime() {
	const runtime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsStore: new InMemoryModelsStore(),
		modelsPath: null,
		allowModelNetwork: false,
	});
	const faux = fauxProvider({
		models: [
			{ id: "small", contextWindow: 1000, maxTokens: 100, input: ["text"] },
			{ id: "large", contextWindow: 50_000, maxTokens: 5000, input: ["text", "image"], reasoning: true },
		],
	});
	runtime.registerNativeProvider(faux.provider);
	await runtime.refresh({ allowNetwork: false });
	return { runtime, small: runtime.getModel("faux", "small")!, large: runtime.getModel("faux", "large")! };
}

describe("model context shrink warning", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-shrink-warning-"));
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	/** `compaction: false` is the session that cannot compact, the only one the warning is for. */
	async function openSession({ compaction = false }: { compaction?: boolean } = {}) {
		const { runtime, small, large } = await createRuntime();
		const sessionManager = SessionManager.inMemory(tempDir);
		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			modelRuntime: runtime,
			sessionManager,
			settingsManager: SettingsManager.inMemory({ compaction: { enabled: compaction } }),
			resourceLoader: createTestResourceLoader(),
			model: large,
		});
		onTestFinished(() => session.dispose());
		return { session, sessionManager, small, large };
	}

	function appendLongMessage(sessionManager: SessionManager): void {
		sessionManager.appendMessage({
			role: "user",
			content: `long message ${"x".repeat(5000)}`,
			timestamp: Date.now(),
		});
	}

	it("warns when switching to a model whose window is smaller than the estimated context", async () => {
		const { session, sessionManager, small } = await openSession();
		appendLongMessage(sessionManager);

		const events: AgentSessionEvent[] = [];
		session.subscribe((event) => {
			events.push(event);
		});

		await session.setModel(small);

		const warnings = events.filter((event) => event.type === "model_context_shrink_warning");
		expect(warnings).toHaveLength(1);
		const warning = warnings[0];
		expect(warning).toMatchObject({ windowTokens: 1000 });
		if (warning.type !== "model_context_shrink_warning") throw new Error("unreachable");
		expect(warning.estimatedTokens).toBeGreaterThanOrEqual(1000);
		expect(warning.warning).toContain("1,000");
		expect(warning.warning).toContain(warning.estimatedTokens.toLocaleString("en-US"));
		// The switch itself still completes: the warning is non-blocking.
		expect(session.model).toMatchObject({ provider: "faux", id: "small" });
	});

	it("stays silent when auto-compaction is enabled to handle the smaller window", async () => {
		const { session, sessionManager, small } = await openSession({ compaction: true });
		appendLongMessage(sessionManager);

		const events: AgentSessionEvent[] = [];
		session.subscribe((event) => {
			events.push(event);
		});

		await session.setModel(small);
		expect(events.some((event) => event.type === "model_context_shrink_warning")).toBe(false);
		expect(session.model).toMatchObject({ provider: "faux", id: "small" });
	});

	it("stays silent when the target window fits the estimated context", async () => {
		const { session, sessionManager, small, large } = await openSession();
		appendLongMessage(sessionManager);

		const events: AgentSessionEvent[] = [];
		session.subscribe((event) => {
			events.push(event);
		});

		await session.setModel(small);
		expect(events.some((event) => event.type === "model_context_shrink_warning")).toBe(true);

		events.length = 0;
		await session.setModel(large);
		expect(events.some((event) => event.type === "model_context_shrink_warning")).toBe(false);
	});

	it("stays silent when the estimated context fits the smaller window", async () => {
		const { session, small } = await openSession();
		const events: AgentSessionEvent[] = [];
		session.subscribe((event) => {
			events.push(event);
		});

		await session.setModel(small);
		expect(events.some((event) => event.type === "model_context_shrink_warning")).toBe(false);
	});
});
