import { describe, expect, it, vi } from "vitest";
import type { ExtensionUIContext } from "../src/core/extensions/types.ts";
import { handleMcpFormElicitation } from "../src/extensions/mcp/elicitation.ts";

function makeUi(overrides: Partial<ExtensionUIContext> = {}): ExtensionUIContext {
	return {
		confirm: vi.fn(async () => true),
		select: vi.fn(async () => undefined),
		input: vi.fn(async () => undefined),
		...overrides,
	} as unknown as ExtensionUIContext;
}

describe("handleMcpFormElicitation", () => {
	it("declines cleanly when no UI is available (headless mode)", async () => {
		const res = await handleMcpFormElicitation(
			"google-docs",
			{ message: "Allow creating document?" },
			undefined,
			new AbortController().signal,
		);
		expect(res).toEqual({ action: "decline" });
	});

	it("handles zero-field confirmation via ui.confirm", async () => {
		const confirm = vi.fn(async () => true);
		const ui = makeUi({ confirm });
		const accepted = await handleMcpFormElicitation(
			"google-drive",
			{ message: "Allow copy_file on Spec.docx?", requestedSchema: { type: "object", properties: {} } },
			ui,
			new AbortController().signal,
		);
		expect(accepted).toEqual({ action: "accept", content: {} });
		expect(confirm).toHaveBeenCalledWith(
			"MCP (google-drive)",
			"Allow copy_file on Spec.docx?",
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);

		const declined = await handleMcpFormElicitation(
			"google-drive",
			{ message: "Allow copy_file?" },
			makeUi({ confirm: vi.fn(async () => false) }),
			new AbortController().signal,
		);
		expect(declined).toEqual({ action: "decline" });
	});

	it("collects boolean, enum, string, and integer form fields", async () => {
		const confirm = vi
			.fn()
			.mockResolvedValueOnce(true) // overall proceed
			.mockResolvedValueOnce(false); // notify field
		const select = vi.fn(async () => "Reader (reader)");
		const input = vi.fn().mockResolvedValueOnce("Q4 Spec").mockResolvedValueOnce("3");
		const ui = makeUi({ confirm, select, input });

		const res = await handleMcpFormElicitation(
			"google-docs",
			{
				message: "Create new document?",
				requestedSchema: {
					type: "object",
					properties: {
						notify: { type: "boolean", title: "Notify team" },
						role: {
							type: "string",
							title: "Role",
							oneOf: [
								{ const: "reader", title: "Reader" },
								{ const: "writer", title: "Writer" },
							],
						},
						title: { type: "string", title: "Document title" },
						copies: { type: "integer", title: "Copies", default: 1 },
					},
					required: ["title"],
				},
			},
			ui,
			new AbortController().signal,
		);

		expect(res).toEqual({
			action: "accept",
			content: {
				notify: false,
				role: "reader",
				title: "Q4 Spec",
				copies: 3,
			},
		});
	});

	it("cancels cleanly when the user escapes out of an input field", async () => {
		const ui = makeUi({
			confirm: vi.fn(async () => true),
			input: vi.fn(async () => undefined),
		});
		const res = await handleMcpFormElicitation(
			"google-docs",
			{
				message: "Enter title",
				requestedSchema: {
					type: "object",
					properties: { title: { type: "string" } },
					required: ["title"],
				},
			},
			ui,
			new AbortController().signal,
		);
		expect(res).toEqual({ action: "cancel" });
	});
});
