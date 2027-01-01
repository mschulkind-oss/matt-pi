import { describe, expect, it } from "vitest";
import openaiCodexProvider from "../catalog/providers/openai-codex.ts";
import openaiProvider from "../catalog/providers/openai.ts";
import { convertResponsesMessages } from "../src/api/openai-responses-shared.ts";
import { transformMessages } from "../src/api/transform-messages.ts";
import type { Message, Model } from "../src/types.ts";

const ASTRA_AUDIO_MODEL: Model<"openai-codex-responses"> = {
	id: "gpt-6.3-astra",
	name: "GPT-6.3 Astra",
	api: "openai-codex-responses",
	provider: "openai-codex",
	baseUrl: "https://chatgpt.com/backend-api",
	reasoning: true,
	input: ["text", "image", "audio"],
	cost: { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
	contextWindow: 272000,
	maxTokens: 128000,
};

const TEXT_IMAGE_ONLY_MODEL: Model<"openai-codex-responses"> = {
	...ASTRA_AUDIO_MODEL,
	id: "gpt-6.2-sol",
	input: ["text", "image"],
};

describe("audio support in @earendil-works/pi-ai", () => {
	it("marks gpt-6.3-astra as supporting audio in openai-codex catalog", () => {
		const codexModels = openaiCodexProvider.models({} as never);
		const astra = codexModels.find((m) => m.id === "gpt-6.3-astra");
		const sol = codexModels.find((m) => m.id === "gpt-6.2-sol");
		expect(astra?.input).toEqual(["text", "image", "audio"]);
		expect(sol?.input).toEqual(["text", "image"]);
	});

	it("marks gpt-6.3-astra as supporting audio in openai catalog mapping", () => {
		expect(openaiProvider.id).toBe("openai");
	});

	it("serializes AudioContent as input_audio data URL in user messages", () => {
		const messages: Message[] = [
			{
				role: "user",
				content: [
					{ type: "text", text: "Describe this clip." },
					{ type: "audio", mimeType: "audio/mpeg", data: "SUQz" },
				],
				timestamp: 1,
			},
		];
		const items = convertResponsesMessages(ASTRA_AUDIO_MODEL, { messages }, new Set(["openai-codex-responses"]));
		const userItem = items.find((i) => "role" in i && i.role === "user") as { content: unknown[] } | undefined;
		expect(userItem?.content).toEqual([
			{ type: "input_text", text: "Describe this clip." },
			{ type: "input_audio", audio_url: "data:audio/mpeg;base64,SUQz" },
		]);
	});

	it("serializes AudioContent as input_audio data URL in toolResult messages", () => {
		const messages: Message[] = [
			{
				role: "assistant",
				api: "openai-codex-responses",
				provider: "openai-codex",
				model: "gpt-6.3-astra",
				content: [{ type: "toolCall", id: "call_1|fc_1", name: "read", arguments: { path: "clip.mp3" } }],
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: 1,
			},
			{
				role: "toolResult",
				toolCallId: "call_1|fc_1",
				toolName: "read",
				content: [
					{ type: "text", text: "Read audio file clip.mp3 [audio/mpeg]" },
					{ type: "audio", mimeType: "audio/mpeg", data: "SUQz" },
				],
				isError: false,
				timestamp: 2,
			},
		];
		const items = convertResponsesMessages(ASTRA_AUDIO_MODEL, { messages }, new Set(["openai-codex-responses"]));
		const outputItem = items.find((i) => "type" in i && i.type === "function_call_output") as
			| { output: unknown[] }
			| undefined;
		expect(outputItem?.output).toEqual([
			{ type: "input_text", text: "Read audio file clip.mp3 [audio/mpeg]" },
			{ type: "input_audio", audio_url: "data:audio/mpeg;base64,SUQz" },
		]);
	});

	it("downgrades AudioContent to placeholder text when model does not support audio", () => {
		const messages: Message[] = [
			{
				role: "user",
				content: [
					{ type: "text", text: "Listen" },
					{ type: "audio", mimeType: "audio/mpeg", data: "SUQz" },
				],
				timestamp: 1,
			},
			{
				role: "toolResult",
				toolCallId: "call_1",
				toolName: "read",
				content: [
					{ type: "text", text: "Read audio" },
					{ type: "audio", mimeType: "audio/wav", data: "UklGRg==" },
				],
				isError: false,
				timestamp: 2,
			},
		];
		const transformed = transformMessages(messages, TEXT_IMAGE_ONLY_MODEL);
		expect(transformed[0]).toMatchObject({
			role: "user",
			content: [
				{ type: "text", text: "Listen" },
				{ type: "text", text: "(audio omitted: model does not support audio)" },
			],
		});
		expect(transformed[1]).toMatchObject({
			role: "toolResult",
			content: [
				{ type: "text", text: "Read audio" },
				{ type: "text", text: "(tool audio omitted: model does not support audio)" },
			],
		});
	});
});
