import type { Model } from "@earendil-works/pi-ai";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { formatModelInfo, getModelInfo } from "../src/core/model-info.ts";
import { BUILTIN_SLASH_COMMANDS } from "../src/core/slash-commands.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

/** A catalog row shaped like a reduced-window twin: its own id over another model's wire id. */
function buildModel(overrides: Partial<Model<"anthropic-messages">> = {}): Model<"anthropic-messages"> {
	return {
		id: "claude-sonnet-4-5@200k",
		name: "Claude Sonnet 4.5 (200k)",
		wireId: "claude-sonnet-4-5-20250929",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		input: ["text", "image"],
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		reasoning: true,
		thinkingLevelMap: { minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null },
		contextWindow: 200_000,
		workingContextWindow: 160_000,
		maxTokens: 64_000,
		...overrides,
	};
}

/** The value text of one formatted field, independent of the label column width. */
function fieldValue(text: string, label: string): string | undefined {
	const line = text.split("\n").find((candidate) => candidate.trimStart().startsWith(`${label}:`));
	return line
		?.trimStart()
		.slice(label.length + 1)
		.trim();
}

type ModelInfoCommandContext = {
	session: { model: Model<"anthropic-messages"> | undefined };
	chatContainer: { addChild: (child: { render(width: number): string[] }) => void };
	showError: (message: string) => void;
	ui: { requestRender: () => void };
};

type InteractiveModePrototype = {
	handleModelInfoCommand(this: ModelInfoCommandContext): void;
};

const interactiveModePrototype = InteractiveMode.prototype as unknown as InteractiveModePrototype;

function runModelInfoCommand(model: Model<"anthropic-messages"> | undefined): {
	rendered: string;
	showError: ReturnType<typeof vi.fn>;
	requestRender: ReturnType<typeof vi.fn>;
} {
	const added: { render(width: number): string[] }[] = [];
	const showError = vi.fn();
	const requestRender = vi.fn();
	const context: ModelInfoCommandContext = {
		session: { model },
		chatContainer: { addChild: (child) => added.push(child) },
		showError,
		ui: { requestRender },
	};

	interactiveModePrototype.handleModelInfoCommand.call(context);

	return {
		rendered: added.map((child) => stripAnsi(child.render(200).join("\n"))).join("\n"),
		showError,
		requestRender,
	};
}

describe("model info", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	it("reports the registry facts behind the selected model", () => {
		const info = getModelInfo(buildModel());

		expect(info).toMatchObject({
			id: "claude-sonnet-4-5@200k",
			name: "Claude Sonnet 4.5 (200k)",
			wireId: "claude-sonnet-4-5-20250929",
			provider: "anthropic",
			api: "anthropic-messages",
			contextWindow: 200_000,
			workingContextWindow: 160_000,
			maxTokens: 64_000,
			reasoning: true,
			thinkingLevels: ["off", "low", "medium", "high"],
			input: ["text", "image"],
		});
		expect(info.cost).toEqual({ input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 });
	});

	it("formats the raw id beside the alias and names the wire model", () => {
		const text = formatModelInfo(getModelInfo(buildModel()));

		expect(fieldValue(text, "Alias")).toBe("Claude Sonnet 4.5 (200k)");
		expect(fieldValue(text, "Model id")).toBe("claude-sonnet-4-5@200k");
		expect(fieldValue(text, "Wire id")).toBe("claude-sonnet-4-5-20250929");
		expect(fieldValue(text, "Provider")).toBe("anthropic");
		expect(fieldValue(text, "API")).toBe("anthropic-messages");
		expect(fieldValue(text, "Context window")).toBe("200,000 tokens");
		expect(fieldValue(text, "Working window")).toBe("160,000 tokens");
		expect(fieldValue(text, "Max output")).toBe("64,000 tokens");
		expect(fieldValue(text, "Reasoning")).toBe("yes");
		expect(fieldValue(text, "Thinking levels")).toBe("off, low, medium, high");
		expect(fieldValue(text, "Input")).toBe("text, image");
		expect(fieldValue(text, "Cost (USD/1M tok)")).toBe("input 3 · output 15 · cache read 0.3 · cache write 3.75");
		expect(fieldValue(text, "Base URL")).toBe("https://api.anthropic.com");
	});

	it("omits the wire id and working window a model does not carry", () => {
		const text = formatModelInfo(
			getModelInfo(buildModel({ wireId: undefined, workingContextWindow: undefined, reasoning: false })),
		);

		expect(text).not.toContain("Wire id:");
		expect(text).not.toContain("Working window:");
		expect(fieldValue(text, "Reasoning")).toBe("no");
		expect(fieldValue(text, "Thinking levels")).toBe("off");
	});

	it("is registered as a built-in slash command", () => {
		expect(BUILTIN_SLASH_COMMANDS.some((command) => command.name === "model-info")).toBe(true);
	});

	it("prints the current model's metadata into the transcript", () => {
		const { rendered, showError, requestRender } = runModelInfoCommand(buildModel());

		expect(showError).not.toHaveBeenCalled();
		expect(fieldValue(rendered, "Model id")).toBe("claude-sonnet-4-5@200k");
		expect(fieldValue(rendered, "Provider")).toBe("anthropic");
		expect(fieldValue(rendered, "Context window")).toBe("200,000 tokens");
		expect(requestRender).toHaveBeenCalled();
	});

	it("reports when no model is selected", () => {
		const { rendered, showError } = runModelInfoCommand(undefined);

		expect(rendered).toBe("");
		expect(showError).toHaveBeenCalledWith("No model is selected");
	});
});
