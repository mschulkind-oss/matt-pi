import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createAssistantMessageEventStream,
	createProvider,
	fauxAssistantMessage,
} from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import * as unbundled from "../dist/index.js";
import * as bundled from "../dist/bundle/index.js";

for (const [rootName, sdk] of [["unbundled root", unbundled], ["bundled root", bundled]]) {
	it(`${rootName} exposes public activity bindings after a successful root SDK response`, async () => {
		expect("streamSimpleWithObserver" in sdk).toBe(false);
		const cwd = await mkdtemp(join(tmpdir(), `pi-activity-public-dist-${rootName.replaceAll(" ", "-")}-`));
		const model = {
			id: `activity-${rootName.replaceAll(" ", "-")}`,
			name: "Offline activity test",
			provider: `activity-${rootName.replaceAll(" ", "-")}`,
			api: "openai-completions",
			baseUrl: "https://example.test",
			input: ["text"],
			reasoning: false,
			contextWindow: 10000,
			maxTokens: 512,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		};
		let streamCalls = 0;
		const streamSimple = () => {
			streamCalls++;
			const events = createAssistantMessageEventStream();
			queueMicrotask(() => events.push({
				type: "done",
				reason: "stop",
				message: {
					...fauxAssistantMessage("root fixture response"),
					api: model.api,
					provider: model.provider,
					model: model.id,
				},
			}));
			return events;
		};
		const runtime = await sdk.ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
		runtime.registerNativeProvider(createProvider({
			id: model.provider,
			models: [model],
			auth: { apiKey: { name: "offline", resolve: async () => ({ auth: { apiKey: "offline" } }) } },
			api: { stream: streamSimple, streamSimple },
		}));
		const manager = sdk.SessionManager.inMemory(cwd);
		const { session } = await sdk.createAgentSession({
			cwd,
			agentDir: join(cwd, "agent"),
			model,
			modelRuntime: runtime,
			sessionManager: manager,
			settingsManager: sdk.SettingsManager.inMemory({
				retry: { enabled: false, maxRetries: 0, baseDelayMs: 0 },
				compaction: { enabled: false },
				cacheWarming: "off",
			}),
			noTools: "all",
		});
		try {
			await session.prompt("offline root fixture");
			expect(streamCalls).toBe(1);
			const assistant = session.messages.filter((message) => message.role === "assistant").at(-1);
			expect(assistant?.stopReason).toBe("stop");
			expect(
				assistant?.content.some((part) => part.type === "text" && part.text.includes("root fixture response")),
			).toBe(true);
			const facts = sdk.getActivityFacts(session, 1);
			expect(facts?.capabilities).toMatchObject({
				nonModel: true,
				publicationBinding: true,
				essentialAttribution: false,
				originalScopeSettlement: false,
			});
			const records = facts?.readPage({}).records ?? [];
			expect(Object.keys(facts ?? {}).sort()).toEqual([
				"capabilities", "lookupContent", "onAggregate", "onInvocation", "onPublication", "readPage", "submit",
			]);
			const otherRoot = sdk === unbundled ? bundled : unbundled;
			expect(otherRoot.getActivityFacts(session, 1)).toBeUndefined();
			const forged = facts?.submit({ kind: "terminal-claim", invocation: { id: "00000000-0000-4000-8000-000000000001" }, content: null, elapsedMs: 0 });
			expect(Object.isFrozen(forged)).toBe(true);
			expect((await forged.whenSettled).kind).toBe("dropped");
			expect(records.some((record) => record.payload.kind === "binding")).toBe(true);
			expect(records.some((record) => record.payload.kind === "origin")).toBe(false);
			expect(
				manager.getEntries().some((entry) => entry.type === "custom" && entry.customType === "pi.activity-facts.v1"),
			).toBe(true);
		} finally {
			session.dispose();
			await rm(cwd, { recursive: true, force: true });
		}
	});
}
