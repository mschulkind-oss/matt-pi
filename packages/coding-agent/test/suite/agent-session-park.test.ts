import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { expect, it } from "vitest";
import { createHarness } from "./harness.ts";

it("does not retain a parked outcome in a later run of the same session", async () => {
	let answered = false;
	const harness = await createHarness({
		tools: [
			{
				name: "park",
				label: "Park",
				description: "Park",
				parameters: Type.Object({}),
				execute: async () =>
					answered
						? { content: [{ type: "text", text: "answer" }], details: {} }
						: { content: [], details: {}, park: true },
			},
		],
	});
	try {
		harness.setResponses([fauxAssistantMessage([fauxToolCall("park", {})], { stopReason: "toolUse" })]);
		await harness.session.prompt("start");
		expect(harness.session.parked).toBe(true);
		answered = true;
		harness.setResponses([fauxAssistantMessage("continued")]);
		await harness.session.prompt("continue");
		expect(harness.session.parked).toBe(false);
		expect(harness.session.getLastAssistantText()).toBe("continued");
		expect(harness.eventsOfType("agent_settled")).toHaveLength(2);
	} finally {
		harness.cleanup();
	}
});
