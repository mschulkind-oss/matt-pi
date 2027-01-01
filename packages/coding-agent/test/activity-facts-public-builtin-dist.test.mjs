import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import * as unbundled from "../dist/index.js";
import * as bundled from "../dist/bundle/index.js";

const completedResponse = [
	{
		type: "response.output_item.added",
		item: { type: "message", id: "msg_public", role: "assistant", status: "in_progress", content: [] },
	},
	{ type: "response.content_part.added", part: { type: "output_text", text: "" } },
	{ type: "response.output_text.delta", delta: "built-in response" },
	{
		type: "response.output_item.done",
		item: {
			type: "message",
			id: "msg_public",
			role: "assistant",
			status: "completed",
			content: [{ type: "output_text", text: "built-in response" }],
		},
	},
	{
		type: "response.completed",
		response: {
			id: "resp_public",
			status: "completed",
			output: [],
			usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
		},
	},
]
	.map((event) => `data: ${JSON.stringify(event)}\n\n`)
	.join("");

for (const [rootName, sdk] of [["unbundled root", unbundled], ["bundled root", bundled]]) {
	it(`${rootName} retains supported built-in invocation and publication facts`, async () => {
		const dir = await mkdtemp(join(tmpdir(), `pi-activity-${rootName.replaceAll(" ", "-")}-`));
		const credentials = new InMemoryCredentialStore();
		await credentials.modify("openai", async () => ({ type: "api_key", key: "offline-only" }));
		const runtime = await sdk.ModelRuntime.create({ credentials, modelsPath: null, refreshOnCreate: false });
		const model = runtime.getModels("openai").find(
			(candidate) => candidate.id === "gpt-4o" && candidate.api === "openai-responses",
		);
		expect(model).toBeDefined();
		if (!model) return;
		expect(model.contextWindow).toBeGreaterThanOrEqual(32_768);
		const fetchMock = vi.fn(async () => new Response(completedResponse, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		}));
		vi.stubGlobal("fetch", fetchMock);
		const manager = sdk.SessionManager.create(dir, join(dir, "sessions"));
		const { session } = await sdk.createAgentSession({
			cwd: dir,
			agentDir: join(dir, "agent"),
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
			await session.prompt("offline built-in fixture");
			expect(fetchMock).toHaveBeenCalledTimes(1);
			const assistant = session.messages.filter((message) => message.role === "assistant").at(-1);
			expect(assistant?.stopReason).toBe("stop");
			expect(
				assistant?.content.some(
					(part) => part.type === "text" && part.text.includes("built-in response"),
				),
			).toBe(true);
			const facts = sdk.getActivityFacts(session, 1);
			expect(facts?.capabilities).toMatchObject({
				nonModel: true,
				publicationBinding: true,
				essentialAttribution: false,
				originalScopeSettlement: false,
			});
			const records = facts?.readPage({}).records ?? [];
			expect(records.some((record) => record.payload.kind === "origin")).toBe(true);
			expect(records.some((record) => record.payload.kind === "binding")).toBe(true);
		} finally {
			session.dispose();
			vi.unstubAllGlobals();
			await rm(dir, { recursive: true, force: true });
		}
	});
}
