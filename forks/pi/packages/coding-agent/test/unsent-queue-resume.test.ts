import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Agent } from "@earendil-works/pi-agent-core";
import { getModel } from "@earendil-works/pi-ai/compat";
import { AgentSession } from "../src/core/agent-session.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import { SessionManager } from "../src/core/session-manager.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { createInMemoryModelRegistry, getModelRuntime } from "./model-runtime-test-utils.js";
import { createTestResourceLoader } from "./utilities.js";

describe("Unsent queued steering/follow-up persistence across exit & resume", () => {
	const tempDirs: string[] = [];

	function makeTempDir(): string {
		const dir = mkdtempSync(join(tmpdir(), "pi-unsent-queue-"));
		tempDirs.push(dir);
		return dir;
	}

	async function createSession(sessionManager: SessionManager, cwd: string): Promise<AgentSession> {
		const model = getModel("anthropic", "claude-sonnet-4-5")!;
		const agent = new Agent({
			initialState: {
				model,
				systemPrompt: "Test",
				tools: [],
				messages: [],
			},
		});
		const authStorage = AuthStorage.inMemory();
		const modelRegistry = await createInMemoryModelRegistry(authStorage);
		const settingsManager = SettingsManager.inMemory();
		return new AgentSession({
			agent,
			sessionManager,
			settingsManager,
			cwd,
			modelRegistry,
			modelRuntime: getModelRuntime(modelRegistry),
			resourceLoader: createTestResourceLoader(),
		});
	}

	afterEach(() => {
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("persists queued steering and follow-up messages on dispose() and restores them once on resume without altering the leaf", async () => {
		const dir = makeTempDir();
		const sm1 = SessionManager.create(dir, dir);
		// Persist an initial user message so the JSONL session file exists on disk.
		const leafId = sm1.appendMessage({
			role: "user",
			content: [{ type: "text", text: "first turn" }],
			timestamp: Date.now(),
		});
		const sessionFile = sm1.getSessionFile();
		expect(sessionFile).toBeTruthy();

		const session1 = await createSession(sm1, dir);
		await session1.steer("please also check edge case B");
		await session1.followUp("and run the full suite");
		expect(session1.getSteeringMessages()).toEqual(["please also check edge case B"]);
		expect(session1.getFollowUpMessages()).toEqual(["and run the full suite"]);

		// Simulate Ctrl+C / shutdown exit.
		session1.dispose();

		// Leaf must remain unchanged so conversation tree is never polluted.
		expect(sm1.getLeafId()).toBe(leafId);

		// Resume the persisted session from disk: conversation messages must be untouched (nothing auto-sent).
		const sm2 = SessionManager.open(sessionFile!, dir);
		expect(sm2.buildSessionContext().messages).toHaveLength(1);
		const session2 = await createSession(sm2, dir);

		const restored = session2.consumeRestoredUnsentQueue();
		expect(restored).toEqual({
			steering: ["please also check edge case B"],
			followUp: ["and run the full suite"],
		});

		// Must be at-most-once: consuming again in the same session or a later resume yields undefined.
		expect(session2.consumeRestoredUnsentQueue()).toBeUndefined();
		session2.dispose();

		const sm3 = SessionManager.open(sessionFile!, dir);
		const session3 = await createSession(sm3, dir);
		expect(session3.consumeRestoredUnsentQueue()).toBeUndefined();
		session3.dispose();
	});

	it("does not persist anything if the queue was already cleared before exit", async () => {
		const dir = makeTempDir();
		const sm1 = SessionManager.create(dir, dir);
		sm1.appendMessage({
			role: "user",
			content: [{ type: "text", text: "first turn" }],
			timestamp: Date.now(),
		});
		const sessionFile = sm1.getSessionFile()!;

		const session1 = await createSession(sm1, dir);
		await session1.steer("will be cleared");
		session1.clearQueue();
		session1.dispose();

		const sm2 = SessionManager.open(sessionFile, dir);
		const session2 = await createSession(sm2, dir);
		expect(session2.consumeRestoredUnsentQueue()).toBeUndefined();
		session2.dispose();
	});

	it("ignores a stale saved unsent queue if newer messages were appended afterward", async () => {
		const dir = makeTempDir();
		const sm1 = SessionManager.create(dir, dir);
		sm1.appendMessage({
			role: "user",
			content: [{ type: "text", text: "first turn" }],
			timestamp: Date.now(),
		});
		const sessionFile = sm1.getSessionFile()!;

		const session1 = await createSession(sm1, dir);
		await session1.steer("stale steer");
		session1.dispose();

		// Another turn was appended to the session afterward without consuming the saved queue.
		const sm2 = SessionManager.open(sessionFile, dir);
		sm2.appendMessage({
			role: "user",
			content: [{ type: "text", text: "newer turn" }],
			timestamp: Date.now(),
		});
		const session2 = await createSession(sm2, dir);
		expect(session2.consumeRestoredUnsentQueue()).toBeUndefined();
		session2.dispose();
	});
});
