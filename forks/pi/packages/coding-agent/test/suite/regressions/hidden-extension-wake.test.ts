import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { expect, test, vi } from "vitest";
import { AgentSession } from "../../../src/core/agent-session.ts";
import { InteractiveMode } from "../../../src/modes/interactive/interactive-mode.ts";
import { createHarness, getUserTexts } from "../harness.ts";

test("hidden extension wake runs prompt hooks and persists model-facing text with display metadata", async () => {
	const prompts: string[] = [];
	const harness = await createHarness({
		extensionFactories: [
			(pi) => {
				pi.on("before_agent_start", (event) => {
					if (event.messageType === "user") prompts.push(event.prompt);
				});
			},
		],
	});
	try {
		harness.setResponses([fauxAssistantMessage("awake")]);
		const options = { deliverAs: "steer" as const, display: false };
		await harness.session.sendUserMessage("Subagent updates above.", options);
		expect(prompts).toEqual(["Subagent updates above."]);
		expect(getUserTexts(harness)).toContain("Subagent updates above.");
		const messages = harness.sessionManager.buildSessionContext().messages;
		expect(messages.find((m) => m.role === "user")).toMatchObject({ display: false });
		expect(harness.faux.state.callCount).toBe(1);
	} finally {
		harness.cleanup();
	}
});

test.each(["_queueSteer", "_queueFollowUp"])("%s retains hidden-wake display metadata", async (method) => {
	const steer = vi.fn();
	const followUp = vi.fn();
	const session = { _steeringMessages: [], _followUpMessages: [], _emitQueueUpdate() {}, agent: { steer, followUp } };
	await (AgentSession.prototype as any)[method].call(session, "Subagent updates above.", undefined, false);
	expect((method === "_queueSteer" ? steer : followUp).mock.calls[0][0]).toMatchObject({
		role: "user",
		display: false,
	});
});

test("live and replayed hidden wake text makes no user card; identical human text is not hidden", () => {
	const getUserMessageText = vi.fn(() => "");
	const mode = { getUserMessageText, chatContainer: { children: [] } };
	const render = (InteractiveMode.prototype as any).addMessageToChat;
	render.call(mode, { role: "user", content: "Subagent updates above.", timestamp: 1, display: false });
	expect(getUserMessageText).not.toHaveBeenCalled();
	render.call(mode, { role: "user", content: "Subagent updates above.", timestamp: 1 });
	expect(getUserMessageText).toHaveBeenCalledTimes(1);
});
