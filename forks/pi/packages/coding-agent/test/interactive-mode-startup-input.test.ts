import { describe, expect, it, vi } from "vitest";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";

type SubmitContext = {
	defaultEditor: { onSubmit?: (text: string, meta?: { pasteRanges?: Array<{ start: number; end: number }> }) => void };
	editor: {
		addToHistory?: (text: string) => void;
		setText: (text: string) => void;
	};
	session: {
		isCompacting: boolean;
		isStreaming: boolean;
		isBashRunning: boolean;
		prompt: (text: string, options?: unknown) => Promise<void>;
	};
	flushPendingBashComponents: () => void;
	onInputCallback?: (text: string) => void;
	pendingUserInputs: string[];
};

type InputContext = {
	onInputCallback?: (text: string) => void;
	pendingUserInputs: string[];
};

type StartupSubmitContext = {
	editor: { setText: (text: string) => void };
	showStatus: (message: string) => void;
};

type InteractiveModePrivate = {
	handleStartupSubmit(this: StartupSubmitContext, text: string): void;
	setupEditorSubmitHandler(this: SubmitContext): void;
	getUserInput(this: InputContext): Promise<string>;
	takeSubmittedPasteRanges(
		this: { submittedPasteRanges: Map<string, unknown[]> },
		text: string,
	): unknown[] | undefined;
};

const interactiveModePrototype = InteractiveMode.prototype as unknown as InteractiveModePrivate;

function createSubmitContext(): SubmitContext {
	return {
		defaultEditor: {},
		editor: {
			addToHistory: vi.fn(),
			setText: vi.fn(),
		},
		session: {
			isCompacting: false,
			isStreaming: false,
			isBashRunning: false,
			prompt: vi.fn(async () => {}),
		},
		flushPendingBashComponents: vi.fn(),
		pendingUserInputs: [],
	};
}

describe("InteractiveMode startup input", () => {
	it("restores a prompt submitted while managed-tool setup is running", () => {
		const context: StartupSubmitContext = {
			editor: { setText: vi.fn() },
			showStatus: vi.fn(),
		};

		interactiveModePrototype.handleStartupSubmit.call(context, "early prompt");

		expect(context.editor.setText).toHaveBeenCalledWith("early prompt");
		expect(context.showStatus).toHaveBeenCalledWith("Startup is still in progress");
	});

	it("queues a normal prompt submitted before the input callback is installed", async () => {
		const context = createSubmitContext();
		interactiveModePrototype.setupEditorSubmitHandler.call(context);

		await context.defaultEditor.onSubmit?.(" early prompt ");

		expect(context.pendingUserInputs).toEqual(["early prompt"]);
		expect(context.flushPendingBashComponents).toHaveBeenCalledTimes(1);
		expect(context.editor.addToHistory).toHaveBeenCalledWith("early prompt");
	});

	it("returns queued startup input before installing a new input callback", async () => {
		const context: InputContext = {
			pendingUserInputs: ["queued prompt"],
		};

		await expect(interactiveModePrototype.getUserInput.call(context)).resolves.toBe("queued prompt");
		expect(context.onInputCallback).toBeUndefined();
		expect(context.pendingUserInputs).toEqual([]);
	});

	it("streams a submitted paste with its paste ranges shifted past the trimmed whitespace", async () => {
		const context = createSubmitContext();
		context.session.isStreaming = true;
		Object.assign(context, { updatePendingMessagesDisplay: vi.fn(), ui: { requestRender: vi.fn() } });
		interactiveModePrototype.setupEditorSubmitHandler.call(context);

		await context.defaultEditor.onSubmit?.("  text  ", { pasteRanges: [{ start: 2, end: 6 }] });

		expect(context.session.prompt).toHaveBeenCalledWith("text", {
			streamingBehavior: "steer",
			pasteRanges: [{ start: 0, end: 4 }],
		});
	});

	it("keeps paste ranges for an idle submit until the main loop takes them by text", async () => {
		const context = createSubmitContext();
		interactiveModePrototype.setupEditorSubmitHandler.call(context);
		const submitted = context as unknown as SubmitContext & { submittedPasteRanges: Map<string, unknown[]> };
		submitted.submittedPasteRanges = new Map();

		await context.defaultEditor.onSubmit?.("ab", { pasteRanges: [{ start: 0, end: 2 }] });

		expect(context.pendingUserInputs).toEqual(["ab"]);
		expect(interactiveModePrototype.takeSubmittedPasteRanges.call(submitted, "ab")).toEqual([{ start: 0, end: 2 }]);
		expect(interactiveModePrototype.takeSubmittedPasteRanges.call(submitted, "ab")).toBeUndefined();
	});
});
