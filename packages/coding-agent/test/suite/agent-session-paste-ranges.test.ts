import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall, type UserMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, InputEvent } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { convertToLlm } from "../../src/core/messages.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

const PASTE = Array.from({ length: 12 }, (_, i) => `line ${i}`).join("\n");
const TEXT = `before ${PASTE} after`;
const RANGES = [{ start: "before ".length, end: "before ".length + PASTE.length }];

function userMessages(harness: Harness): UserMessage[] {
	return harness.session.messages.filter((message): message is UserMessage => message.role === "user");
}

function userText(message: UserMessage): string {
	return getMessageText(message);
}

function persistedUserEntries(harness: Harness): Array<{ text: string; pasteRanges?: unknown }> {
	return harness.sessionManager
		.getBranch()
		.flatMap((entry) => (entry.type === "message" && entry.message.role === "user" ? [entry.message] : []))
		.map((message) => ({
			text: getMessageText(message),
			pasteRanges: (message as { pasteRanges?: unknown }).pasteRanges,
		}));
}

/** A tool that blocks until released, so a run stays streaming while the test queues input. */
function createWaitTool(): { tool: AgentTool; release: () => void; started: Promise<void> } {
	let release: (() => void) | undefined;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	let markStarted: (() => void) | undefined;
	const started = new Promise<void>((resolve) => {
		markStarted = resolve;
	});
	const tool: AgentTool = {
		name: "wait",
		label: "Wait",
		description: "Wait for release",
		parameters: Type.Object({}),
		execute: async () => {
			markStarted?.();
			await gate;
			return { content: [{ type: "text", text: "released" }], details: {} };
		},
	};
	return { tool, release: () => release?.(), started };
}

describe("AgentSession paste ranges", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it("keeps pasteRanges on an idle prompt, in the session and the persisted entries, without changing the model text", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("ok")]);

		await harness.session.prompt(TEXT, { pasteRanges: RANGES });

		const [message] = userMessages(harness);
		expect(message).toMatchObject({ pasteRanges: RANGES });
		expect(userText(message)).toBe(TEXT);
		expect(persistedUserEntries(harness)).toEqual([{ text: TEXT, pasteRanges: RANGES }]);

		const llm = convertToLlm([message]);
		expect(getMessageText(llm[0])).toBe(TEXT);
	});

	it("omits pasteRanges when none were given", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("ok")]);

		await harness.session.prompt("plain text");

		expect(userMessages(harness)[0]).not.toHaveProperty("pasteRanges");
	});

	it("carries pasteRanges through steer, follow-up and the streaming prompt options", async () => {
		const { tool, release, started } = createWaitTool();
		const harness = await createHarness({ tools: [tool] });
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("after steer"),
			fauxAssistantMessage("after follow-up"),
			fauxAssistantMessage("after prompt steer"),
			fauxAssistantMessage("after prompt follow-up"),
		]);

		const run = harness.session.prompt("start");
		await started;

		await harness.session.steer(TEXT, undefined, { pasteRanges: RANGES });
		await harness.session.followUp(TEXT, undefined, { pasteRanges: RANGES });
		await harness.session.prompt(TEXT, { streamingBehavior: "steer", pasteRanges: RANGES });
		await harness.session.prompt(TEXT, { streamingBehavior: "followUp", pasteRanges: RANGES });
		release();
		await run;

		const delivered = userMessages(harness).slice(1);
		expect(delivered).toHaveLength(4);
		for (const message of delivered) {
			expect(message).toMatchObject({ pasteRanges: RANGES });
			expect(userText(message)).toBe(TEXT);
		}
	});

	it("drops pasteRanges when an input handler rewrites the text", async () => {
		const { tool, release, started } = createWaitTool();
		const harness = await createHarness({
			tools: [tool],
			extensionFactories: [
				(pi: ExtensionAPI) => {
					pi.on("input", (event: InputEvent) => {
						if (event.text === TEXT) return { action: "transform", text: `${event.text} (rewritten)` };
						return undefined;
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		const run = harness.session.prompt("start");
		await started;
		await harness.session.steer(TEXT, undefined, { pasteRanges: RANGES });
		release();
		await run;

		const delivered = userMessages(harness).slice(1);
		expect(delivered).toHaveLength(1);
		expect(delivered[0]).not.toHaveProperty("pasteRanges");
		expect(userText(delivered[0])).toBe(`${TEXT} (rewritten)`);
	});
});
