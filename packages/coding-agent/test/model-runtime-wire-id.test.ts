import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { createModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";

const SYNTHETIC = "muse-wonder-full-1.0-contributor[200k]";
const REAL = "muse-wonder-full-1.0-contributor";

let tempDir: string | undefined;
afterEach(() => {
	if (tempDir) rmSync(tempDir, { recursive: true, force: true });
	tempDir = undefined;
});

function completionsChunk() {
	return {
		id: "chatcmpl-test",
		object: "chat.completion.chunk",
		created: 0,
		model: "test",
		choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
		usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
	};
}

describe("ModelRuntime wire ids", () => {
	it("sends the row's wire id while the session keeps the selection id", async () => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-wire-id-"));
		const modelsPath = join(tempDir, "models.json");
		writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					testwire: {
						baseUrl: "https://example.test/v1",
						api: "openai-completions",
						models: [
							{
								id: SYNTHETIC,
								wireId: REAL,
								name: "Muse Wonder Full 1.0 Contributor [200k]",
								contextWindow: 200000,
							},
						],
					},
				},
			}),
		);
		const authStorage = AuthStorage.inMemory();
		await authStorage.modify("testwire", async () => ({ type: "api_key", key: "test-key" }));
		const registry = await createModelRegistry(authStorage, modelsPath);
		const runtime = getModelRuntime(registry);

		const model = runtime.getModel("testwire", SYNTHETIC);
		expect(model?.id).toBe(SYNTHETIC);
		expect(model?.wireId).toBe(REAL);

		const bodies: unknown[] = [];
		const fetch: typeof globalThis.fetch = async (input, init) => {
			const request = new Request(input, init);
			bodies.push(await request.json());
			const chunk = completionsChunk();
			return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			});
		};
		const result = await runtime.completeSimple(model!, { messages: [] }, { fetch });
		expect(result.stopReason).toBe("stop");
		expect(bodies).toHaveLength(1);
		expect(bodies[0]).toMatchObject({ model: REAL });
	});
});
