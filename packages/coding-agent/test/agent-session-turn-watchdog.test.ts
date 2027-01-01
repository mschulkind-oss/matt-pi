import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, type AgentMessage } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { AgentSession, type AgentSessionEvent } from "../src/core/agent-session.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";
import { createTestResourceLoader } from "./utilities.ts";

function bounded<T>(promise: Promise<T>, timeoutMs = 2_000, what = "operation"): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	return Promise.race([
		promise,
		new Promise<T>((_resolve, reject) => {
			timer = setTimeout(() => reject(new Error(`${what} did not settle within ${timeoutMs}ms`)), timeoutMs);
		}),
	]).finally(() => {
		if (timer) clearTimeout(timer);
	});
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error("condition was not met in time");
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

function usersOf(messages: readonly AgentMessage[]): string[] {
	return messages
		.filter((message) => message.role === "user")
		.map((message) =>
			typeof message.content === "string"
				? message.content
				: message.content
						.filter((part) => part.type === "text")
						.map((part) => part.text)
						.join(""),
		);
}

type Request = { users: string[] };

type Fixture = {
	session: AgentSession;
	requests: Request[];
	events: AgentSessionEvent[];
};

describe("AgentSession turn watchdog", () => {
	let session: AgentSession | undefined;
	let tempDir: string | undefined;

	afterEach(() => {
		session?.dispose();
		session = undefined;
		if (tempDir) rmSync(tempDir, { recursive: true, force: true });
		tempDir = undefined;
	});

	/**
	 * The first request either never answers (a stream that ignores its abort signal) or answers
	 * after `holdMs`. Later requests answer immediately, so a released queue is observable.
	 */
	async function createSession(options: { boundMs: number; holdMs?: number }): Promise<Fixture> {
		tempDir = mkdtempSync(join(tmpdir(), "pi-turn-watchdog-"));
		const requests: Request[] = [];
		const events: AgentSessionEvent[] = [];
		const model = {
			id: "test-model",
			name: "Test model",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://example.invalid",
			reasoning: false,
			input: ["text"] as "text"[],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 100_000,
			maxTokens: 1024,
		};
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: "Test", tools: [] },
			streamFn: (_model, context) => {
				const index = requests.length;
				requests.push({ users: usersOf(context.messages) });
				const stream = createAssistantMessageEventStream();
				if (index === 0) {
					// Never push and never end: the provider stream ignores the run's abort signal.
					if (options.holdMs !== undefined) {
						setTimeout(() => {
							stream.push({ type: "done", reason: "stop", message: fauxAssistantMessage("done") });
						}, options.holdMs);
					}
					return stream;
				}
				queueMicrotask(() => {
					stream.push({ type: "done", reason: "stop", message: fauxAssistantMessage("done") });
				});
				return stream;
			},
		});

		const authStorage = AuthStorage.create(join(tempDir, "auth.json"));
		await authStorage.modify("anthropic", async () => ({ type: "api_key", key: "test-key" }));
		const modelRegistry = await createModelRegistry(authStorage, tempDir);
		const settingsManager = SettingsManager.create(tempDir, tempDir);
		settingsManager.applyOverrides({ retry: { maxAgentDelayMs: options.boundMs } });
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(tempDir),
			settingsManager,
			cwd: tempDir,
			modelRuntime: getModelRuntime(modelRegistry),
			resourceLoader: createTestResourceLoader(),
		});
		session.subscribe((event) => events.push(event));
		return { session, requests, events };
	}

	function watchdogLine(events: readonly AgentSessionEvent[]): string | undefined {
		for (const event of events) {
			if (event.type !== "message_end" || event.message.role !== "assistant") continue;
			if (event.message.stopReason === "error" && /did not settle/.test(event.message.errorMessage ?? "")) {
				return event.message.errorMessage;
			}
		}
		return undefined;
	}

	it("bounds a cancelled turn that never settles and delivers the queued message", async () => {
		const fixture = await createSession({ boundMs: 60 });
		const first = fixture.session.prompt("first turn");
		await waitFor(() => fixture.requests.length === 1);
		await fixture.session.prompt("queued message", { streamingBehavior: "steer" });
		expect(fixture.session.agent.hasQueuedUserMessage()).toBe(true);

		// The send interrupts the hung turn. Without the watchdog this never returns.
		await bounded(fixture.session.sendAllQueuedNow(), 2_000, "sendAllQueuedNow");

		// The queued message reached the model instead of being held behind the hung turn.
		await waitFor(() => fixture.requests.some((request) => request.users.includes("queued message")));
		expect(fixture.session.isIdle).toBe(true);

		// The transcript and the UI carry the reason, and it is in the agent's own context.
		const reason = watchdogLine(fixture.events);
		expect(reason, "no line named why the queue was released").toBeDefined();
		expect(
			fixture.session.agent.state.messages.some(
				(message) =>
					message.role === "assistant" &&
					message.stopReason === "error" &&
					/did not settle/.test(message.errorMessage ?? ""),
			),
		).toBe(true);

		// The abandoned turn never settles, so its promise stays pending; nothing else is owed.
		void first.catch(() => {});
	});

	it("names why it stopped waiting when a plain abort cannot settle", async () => {
		const fixture = await createSession({ boundMs: 50 });
		void fixture.session.prompt("hung turn").catch(() => {});
		await waitFor(() => fixture.requests.length === 1);

		await bounded(fixture.session.abort(), 2_000, "abort");
		expect(fixture.session.isIdle).toBe(true);
		expect(watchdogLine(fixture.events), "the abort released the turn without naming why").toBeDefined();
	});

	it("does not trip on a healthy turn that outlasts the bound", async () => {
		const boundMs = 40;
		const fixture = await createSession({ boundMs, holdMs: boundMs * 3 });
		const first = fixture.session.prompt("slow turn");
		await waitFor(() => fixture.requests.length === 1);
		await fixture.session.prompt("queued message", { streamingBehavior: "steer" });

		await bounded(first, 2_000, "slow turn");
		await waitFor(() => fixture.requests.some((request) => request.users.includes("queued message")));
		expect(watchdogLine(fixture.events)).toBeUndefined();
		expect(fixture.session.isIdle).toBe(true);
	});
});
