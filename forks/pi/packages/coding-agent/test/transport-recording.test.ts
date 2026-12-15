import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { resolvePerformanceDirectory } from "../src/core/transport-recording.ts";

it("keeps the default attempts under the agent-home work-control family", () => {
	expect(resolvePerformanceDirectory(undefined, {}, { agentDir: "/home", workspaceSlug: "ws" })).toBe(
		"/home/work-control/ws/transport-attempts",
	);
	expect(resolvePerformanceDirectory(undefined, {}, { agentDir: "/home" })).toBe(
		"/home/work-control/default/transport-attempts",
	);
	expect(resolvePerformanceDirectory(undefined, {}, { agentDir: "/home", workspaceSlug: "../evil" })).toBe(
		"/home/work-control/default/transport-attempts",
	);
	// Retention-managed scratch is never the default: files we keep live under the agent home.
	expect(resolvePerformanceDirectory(undefined, { YOLO_DURABLE_DIR: "/private" }, { agentDir: "/home" })).toBe(
		"/home/work-control/default/transport-attempts",
	);
});
it.each<{
	name: string;
	directory: string | null | undefined;
	env: Record<string, string | undefined>;
	expected: string | undefined;
}>([
	{
		name: "API null beats environment directory",
		directory: null,
		env: { PI_API_PERFORMANCE_DIR: "/env" },
		expected: undefined,
	},
	{
		name: "environment opt-out beats API directory",
		directory: "/api",
		env: { PI_API_PERFORMANCE: "0" },
		expected: undefined,
	},
	{
		name: "environment opt-out beats environment directory",
		directory: undefined,
		env: { PI_API_PERFORMANCE: "0", PI_API_PERFORMANCE_DIR: "/env" },
		expected: undefined,
	},
	{
		name: "environment directory beats API directory",
		directory: "/api",
		env: { PI_API_PERFORMANCE_DIR: "/env" },
		expected: "/env",
	},
	{
		name: "empty environment directory disables rather than falling back",
		directory: "/api",
		env: { PI_API_PERFORMANCE_DIR: "" },
		expected: undefined,
	},
	{
		name: "relative environment directory disables rather than falling back",
		directory: "/api",
		env: { PI_API_PERFORMANCE_DIR: "relative" },
		expected: undefined,
	},
	{ name: "API directory beats default", directory: "/api", env: {}, expected: "/api" },
	{ name: "empty API directory disables rather than falling back", directory: "", env: {}, expected: undefined },
	{
		name: "relative API directory disables rather than falling back",
		directory: "relative",
		env: {},
		expected: undefined,
	},
])("preserves recording selection: $name", ({ directory, env, expected }) => {
	expect(resolvePerformanceDirectory(directory, env, { agentDir: "/agent", workspaceSlug: "fixture" })).toBe(expected);
});
it("reports actual capable runtime health instead of environment proof", async () => {
	const runtime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsPath: null,
		refreshOnCreate: false,
		performanceDirectory: null,
	});
	expect(runtime.getTransportRecordingStatus()).toMatchObject({
		capabilityVersion: 1,
		enabled: false,
		observedHealth: null,
	});
	expect(runtime.configureTransportRecording({ directory: "/tmp/pi-fixture-unused" })).toMatchObject({
		enabled: true,
		observedHealth: { written: 0 },
	});
	expect(runtime.configureTransportRecording({ directory: null })).toMatchObject({
		enabled: false,
		observedHealth: null,
	});
});

it("activated capable runtime links final dispatch to fresh private actual attempt files", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-activation-"));
	const directory = join(root, "ledger");
	const runtime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsPath: null,
		refreshOnCreate: false,
		performanceDirectory: null,
	});
	try {
		const model = runtime.getModels("openrouter").find((model) => model.api === "openai-completions")!;
		expect(model).toBeDefined();
		runtime.configureTransportRecording({ directory });
		let invocation: string | undefined;
		runtime.getProducerObservationCapability().subscribe((event) => {
			invocation = event.sdkInvocationId;
		});
		const chunk = {
			id: "gen-fixture",
			object: "chat.completion.chunk",
			model: model.id,
			choices: [{ index: 0, delta: { content: "fixture" }, finish_reason: "stop" }],
		};
		const response = await runtime.completeSimple(
			model,
			{ messages: [{ role: "user", content: "fixture", timestamp: 0 }] },
			{
				apiKey: "fixture",
				performanceCorrelation: { logicalRequestId: "authoritative", sessionId: "owning", purpose: "assistant" },
				onPayload: (payload) => ({
					...(payload as object),
					reasoning: { effort: "high" },
					max_completion_tokens: 123,
				}),
				fetch: async () =>
					new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
						headers: { "content-type": "text/event-stream" },
					}),
			},
		);
		expect(response.responseId).toBe("gen-fixture");
		await runtime.flushPerformanceRecords();
		expect(runtime.getTransportRecordingStatus().observedHealth).toMatchObject({ written: 1, writeFailures: 0 });
		const files = readdirSync(directory);
		expect(files).toHaveLength(1);
		const record = JSON.parse(readFileSync(join(directory, files[0]), "utf8"));
		expect(record).toMatchObject({
			recordKind: "api_attempt",
			sdkInvocationId: invocation,
			logicalRequestId: "authoritative",
			responseHandle: "gen-fixture",
			attemptKind: "generation",
			effectiveSettings: { reasoningEffort: "high", outputLimitTokens: 123 },
		});
		expect(record.attemptId).not.toBe(invocation);
		if (process.platform !== "win32") {
			expect(statSync(directory).mode & 0o777).toBe(0o700);
			expect(statSync(join(directory, files[0])).mode & 0o777).toBe(0o600);
		}
	} finally {
		runtime.configureTransportRecording({ directory: null });
		rmSync(root, { recursive: true, force: true });
	}
});

it("re-resolves the kept default when the workspace becomes known, preserving explicit directories", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-workspace-"));
	const agentDir = join(root, "agent");
	const explicit = join(root, "explicit");
	try {
		const runtime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory(),
			modelsPath: null,
			refreshOnCreate: false,
			performanceDirectory: undefined,
			performanceAgentDir: agentDir,
			performanceWorkspace: "first",
		});
		try {
			expect(runtime.getPerformanceDirectoryForTests()).toBe(
				join(agentDir, "work-control", "first", "transport-attempts"),
			);
			// A late-known workspace (e.g. an opened session dir) moves the default.
			runtime.setPerformanceWorkspace("second");
			expect(runtime.getPerformanceDirectoryForTests()).toBe(
				join(agentDir, "work-control", "second", "transport-attempts"),
			);
		} finally {
			runtime.configureTransportRecording({ directory: null });
		}
		const explicitRuntime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory(),
			modelsPath: null,
			refreshOnCreate: false,
			performanceDirectory: explicit,
		});
		try {
			// An explicit directory wins over any later workspace stamping.
			explicitRuntime.setPerformanceWorkspace("second");
			expect(explicitRuntime.getPerformanceDirectoryForTests()).toBe(explicit);
		} finally {
			explicitRuntime.configureTransportRecording({ directory: null });
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("stamps an unstated dispatch purpose as greppable 'unspecified' with the owning session", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-dispatch-"));
	const runtime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsPath: null,
		refreshOnCreate: false,
		performanceDirectory: join(dir, "ledger"),
	});
	const { createAssistantMessageEventStream, createProvider, fauxAssistantMessage } = await import(
		"@earendil-works/pi-ai"
	);
	const model = {
		id: "local",
		name: "Local",
		provider: "dispatch-local",
		api: "openai-completions",
		baseUrl: "https://example.test",
		input: ["text"],
		reasoning: false,
		contextWindow: 100000,
		maxTokens: 4096,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	} as const;
	const captured: { purpose?: string; sessionId?: string | null }[] = [];
	const stream = (_model: unknown, _context: unknown, options: { performance?: { purpose?: string } }) => {
		if (options?.performance) captured.push(options.performance as { purpose?: string });
		const events = createAssistantMessageEventStream();
		const response = { ...fauxAssistantMessage("response"), stopReason: "stop" as const };
		queueMicrotask(() => events.push({ type: "done", reason: "stop" as const, message: response }));
		return events;
	};
	runtime.registerNativeProvider(
		createProvider({
			id: model.provider,
			models: [model as never],
			auth: { apiKey: { name: "Local", resolve: async () => ({ auth: { apiKey: "test" } }) } },
			api: { stream: stream as never, streamSimple: stream as never },
		}),
	);
	try {
		// No correlation supplied at all: the future-ambient-caller default.
		await runtime.completeSimple(model as never, { messages: [] } as never, { apiKey: "test" });
		expect(captured).toHaveLength(1);
		expect(captured[0].purpose).toBe("unspecified");
		// An ambient caller that states its purpose keeps it, with its owning session.
		await runtime.completeSimple(model as never, { messages: [] } as never, {
			apiKey: "test",
			performanceCorrelation: { purpose: "item_judge", sessionId: "owning-session" },
		});
		expect(captured).toHaveLength(2);
		expect(captured[1]).toMatchObject({ purpose: "item_judge", sessionId: "owning-session" });
	} finally {
		runtime.configureTransportRecording({ directory: null });
		rmSync(dir, { recursive: true, force: true });
	}
});
