import { Text } from "@earendil-works/pi-tui";
import { afterEach, expect, test, vi } from "vitest";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { CustomEntryComponent } from "../src/modes/interactive/components/custom-entry.ts";
import { CustomMessageComponent } from "../src/modes/interactive/components/custom-message.ts";
import { RoutineToolTranscriptContainer } from "../src/modes/interactive/components/routine-tool-transcript.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

initTheme("dark");
afterEach(() => vi.restoreAllMocks());
const timestamp = Date.UTC(2026, 9, 13, 10, 20);
const result = { output: "SHELL DETAIL", exitCode: 0, cancelled: false, truncated: false };
const activity = () => ({
	disposition: "activity",
	origin: "extension",
	reason: "receipt",
	label: "Recorded",
	status: "info",
});
const hints = () => ({ label: "COMPACT", summary: "SECOND" });

function fixture(intercept = false) {
	const settingsManager = SettingsManager.inMemory({ transcriptPresentation: { maxLines: 2 } });
	const chat = new RoutineToolTranscriptContainer();
	const mode = Object.assign(
		{},
		{
			settingsManager,
			chatContainer: chat,
			pendingMessagesContainer: new RoutineToolTranscriptContainer(),
			pendingBashComponents: [],
			pendingTools: new Map(),
			toolOutputExpanded: false,
			outputPad: 1,
			ui: { requestRender: vi.fn() },
			sessionManager: { getCwd: () => "/tmp" },
			session: {
				isStreaming: false,
				extensionRunner: {
					getEntryRenderer: () => () => new Text("ENTRY DETAIL", 0, 0),
					getEntryHints: () => hints,
					getEntryActivity: () => activity,
					getMessageRenderer: () => () => new Text("MESSAGE DETAIL", 0, 0),
					getMessageHints: () => hints,
					getMessageActivity: () => activity,
					emitUserBash: async () => (intercept ? { result } : undefined),
				},
				executeBash: async (_command: string, onOutput: (chunk: string) => void) => {
					onOutput(result.output);
					return result;
				},
				recordBashResult: vi.fn(),
			},
			getMarkdownThemeWithSettings: () => ({}),
			getMarkdownTransformers: () => [],
			showWarning: vi.fn(),
			showError: vi.fn(),
		},
	);
	for (const name of ["renderSessionItems", "addCustomEntryToChat", "addMessageToChat"]) {
		Reflect.set(mode, name, Reflect.get(InteractiveMode.prototype, name));
	}
	// Invoke the real wiring without starting a terminal, provider, or filesystem session.
	const invoke = (name: string, ...args: unknown[]) =>
		(Reflect.get(InteractiveMode.prototype, name) as (...args: unknown[]) => unknown).apply(mode, args);
	return { mode, invoke, settings: settingsManager, chat };
}

function entry(index: number) {
	return {
		type: "custom",
		id: `entry-${index}`,
		parentId: null,
		timestamp: new Date(timestamp).toISOString(),
		customType: "fixture",
		data: {},
	};
}
function message() {
	return { role: "custom", customType: "fixture", content: "MESSAGE DETAIL", display: true, timestamp };
}
function shell() {
	return { role: "bashExecution", command: "echo fixture", ...result, timestamp };
}
function plain(component: { render(width: number): readonly string[] }) {
	return component.render(100).map(stripAnsi).join("\n");
}
function classify(chat: RoutineToolTranscriptContainer) {
	return chat.children.map((child) =>
		child instanceof CustomEntryComponent || child instanceof CustomMessageComponent
			? child.routineActivity()
			: undefined,
	);
}

test.each(["restored", "new"] as const)(
	"%s custom messages, entries, notices and shell redraw without defensive clones",
	(source) => {
		const { invoke, settings, chat } = fixture();
		if (source === "restored") {
			invoke("renderSessionEntries", [
				entry(0),
				{
					type: "message",
					id: "m",
					parentId: null,
					timestamp: new Date(timestamp).toISOString(),
					message: message(),
				},
				{ type: "message", id: "b", parentId: "m", timestamp: new Date(timestamp).toISOString(), message: shell() },
			]);
		} else {
			invoke("addCustomEntryToChat", entry(0));
			invoke("addMessageToChat", message());
			invoke("addMessageToChat", shell());
		}
		invoke("showExtensionNotify", "NOTICE DETAIL", "warning", hints());
		const clone = vi.spyOn(globalThis, "structuredClone");
		const defensive = vi.spyOn(settings, "getTranscriptPresentation");
		const compact = chat.children.map(plain);
		for (let frame = 0; frame < 4; frame++) {
			expect(chat.children.map(plain)).toEqual(compact);
			expect(classify(chat).filter(Boolean)).toHaveLength(2);
			plain(chat);
		}
		expect(defensive).not.toHaveBeenCalled();
		expect(clone).not.toHaveBeenCalled();
		const snapshot = settings.getTranscriptPresentationSnapshot();
		settings.applyOverrides({ transcriptPresentation: { mode: "legacy" } });
		expect(settings.getTranscriptPresentationSnapshot()).not.toBe(snapshot);
		expect(classify(chat).filter(Boolean)).toHaveLength(0);
		const legacy = chat.children.map(plain);
		expect(legacy).not.toEqual(compact);
		for (const [index, detail] of ["ENTRY DETAIL", "MESSAGE DETAIL", "SHELL DETAIL", "NOTICE DETAIL"].entries()) {
			expect(legacy[index]).toContain(detail);
		}
		defensive.mockClear();
		clone.mockClear();
		for (let frame = 0; frame < 4; frame++) expect(chat.children.map(plain)).toEqual(legacy);
		expect(defensive).not.toHaveBeenCalled();
		expect(clone).not.toHaveBeenCalled();
	},
);

test.each([false, true])("live shell wiring uses snapshots (extension intercepted: %s)", async (intercept) => {
	const { invoke, settings, chat } = fixture(intercept);
	await invoke("handleBashCommand", "echo fixture");
	const clone = vi.spyOn(globalThis, "structuredClone");
	const defensive = vi.spyOn(settings, "getTranscriptPresentation");
	for (let frame = 0; frame < 8; frame++) plain(chat);
	expect(defensive).not.toHaveBeenCalled();
	expect(clone).not.toHaveBeenCalled();
	settings.applyOverrides({ transcriptPresentation: { mode: "legacy" } });
	expect(plain(chat)).toContain("SHELL DETAIL");
});

test("large mixed history performs zero defensive settings reads across render and classification passes", () => {
	const { invoke, settings, chat } = fixture();
	for (let index = 0; index < 200; index++) {
		invoke("addCustomEntryToChat", entry(index));
		invoke("addMessageToChat", message());
		invoke("addMessageToChat", shell());
		invoke("showExtensionNotify", "NOTICE DETAIL", "warning", hints());
	}
	const clone = vi.spyOn(globalThis, "structuredClone");
	const defensive = vi.spyOn(settings, "getTranscriptPresentation");
	for (let frame = 0; frame < 4; frame++) {
		chat.children.forEach(plain);
		classify(chat);
		plain(chat);
	}
	console.log(
		JSON.stringify({
			records: chat.children.length,
			frames: 4,
			defensiveReads: defensive.mock.calls.length,
			clones: clone.mock.calls.length,
		}),
	);
	expect(chat.children).toHaveLength(800);
	expect(defensive).not.toHaveBeenCalled();
	expect(clone).not.toHaveBeenCalled();
});

test("public presentation getter still returns a detached mutable copy", () => {
	const settings = SettingsManager.inMemory();
	const snapshot = settings.getTranscriptPresentationSnapshot();
	const copy = settings.getTranscriptPresentation();
	copy.maxLines = 99;
	expect(settings.getTranscriptPresentation().maxLines).toBe(snapshot.maxLines);
	expect(Object.isFrozen(snapshot)).toBe(true);
});
