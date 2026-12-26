import { describe, expect, it } from "vitest";
import { serializeConversation } from "../src/core/compaction/utils.ts";

describe("compaction source observation coverage", () => {
	it("makes unrepresented image content explicit rather than silently omitting the observation", () => {
		const serialized = serializeConversation([
			{ role: "user", content: [{ type: "image", mimeType: "image/png", data: "BASE64" }], timestamp: 0 },
		]);
		expect(serialized).toContain("user image observation");
		expect(serialized).toContain("visual content is not serialized");
		expect(serialized).not.toContain("BASE64");
	});
	it("preserves the tail of a large tool observation rather than silently previewing it", () => {
		const text = `BEGIN ${"x".repeat(10000)} TAIL observation needed for recovery`;
		const serialized = serializeConversation([
			{
				role: "toolResult",
				toolCallId: "read-1",
				toolName: "read",
				isError: false,
				content: [{ type: "text", text }],
				timestamp: 0,
			},
		]);
		expect(serialized).toContain(text);
		expect(serialized).not.toContain("characters truncated");
	});
});
