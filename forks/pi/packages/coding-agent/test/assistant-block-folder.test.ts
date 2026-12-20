import assert from "node:assert/strict";
import test from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { TUI, TuiMouseEvent } from "@earendil-works/pi-tui";
import { createEventBus } from "../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/loader.ts";
import { ExtensionRunner } from "../src/core/extensions/runner.ts";
import type { ModelRegistry } from "../src/core/model-registry.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { createAllToolRenderers } from "../src/core/tools/renderers/index.ts";
import { applyAssistantBlockFolders } from "../src/modes/interactive/components/assistant-block-folders.ts";
import {
	AssistantMessageComponent,
	FoldedAssistantBlockActivityItem,
} from "../src/modes/interactive/components/assistant-message.ts";
import { RoutineToolTranscriptContainer } from "../src/modes/interactive/components/routine-tool-transcript.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

function assistantMessage(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-responses",
		provider: "openai",
		model: "fixture",
		stopReason: "stop",
		timestamp: 1,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	} as AssistantMessage;
}

test("H1 applies matchers in order without re-splitting folded blocks and isolates throwing matchers", () => {
	const warnings: unknown[][] = [];
	const origWarn = console.warn;
	console.warn = (...args: unknown[]) => {
		warnings.push(args);
	};
	try {
		const folders = [
			{
				id: "bad",
				split: () => {
					throw new Error("boom");
				},
			},
			{
				id: "wf",
				split: (text: string) =>
					text.includes("```wf")
						? [{ kind: "folded" as const, label: "Workflow", body: "x", lineCount: 1, closed: false }]
						: [{ kind: "markdown" as const, text }],
			},
			{
				id: "second",
				split: () => [
					{ kind: "folded" as const, label: "ShouldNotOverride", body: "", lineCount: 0, closed: true },
				],
			},
		];
		const segments = applyAssistantBlockFolders("```wf\nx", folders);
		assert.equal(segments.length, 1);
		assert.equal(segments[0]!.kind, "folded");
		if (segments[0]!.kind === "folded") {
			assert.equal(segments[0]!.label, "Workflow");
			assert.equal(segments[0]!.closed, false);
		}
		assert.equal(warnings.length, 1);
	} finally {
		console.warn = origWarn;
	}
});

test("H1 enforces first-owner-wins on duplicate id and supports idempotent unregister", async () => {
	const bus = createEventBus();
	const runtime = createExtensionRuntime();
	let unregisterFirst: (() => void) | undefined;
	let unregisterDuplicateSameExt: (() => void) | undefined;

	const first = await loadExtensionFromFactory(
		(pi) => {
			unregisterFirst = pi.registerAssistantBlockFolder("shared-id", (text) =>
				text.includes("FOLD_ME")
					? [{ kind: "folded", label: "First", body: "body", lineCount: 1, closed: true }]
					: [{ kind: "markdown", text }],
			);
			unregisterDuplicateSameExt = pi.registerAssistantBlockFolder("shared-id", () => [
				{ kind: "folded", label: "DuplicateSameExt", body: "dup", lineCount: 1, closed: true },
			]);
		},
		process.cwd(),
		bus,
		runtime,
		"<first>",
	);
	const second = await loadExtensionFromFactory(
		(pi) => {
			pi.registerAssistantBlockFolder("shared-id", () => [
				{ kind: "folded", label: "SecondExt", body: "sec", lineCount: 1, closed: true },
			]);
			pi.registerAssistantBlockFolder("other-id", (text) => [{ kind: "markdown", text }]);
		},
		process.cwd(),
		bus,
		runtime,
		"<second>",
	);

	const runner = new ExtensionRunner(
		[first, second],
		runtime,
		process.cwd(),
		SessionManager.inMemory(),
		{} as ModelRegistry,
	);

	const initial = runner.getAssistantBlockFolders();
	assert.deepEqual(
		initial.map((f) => f.id),
		["shared-id", "other-id"],
	);
	const firstSegs = applyAssistantBlockFolders("FOLD_ME", initial);
	assert.equal(firstSegs[0]!.kind, "folded");
	if (firstSegs[0]!.kind === "folded") {
		assert.equal(firstSegs[0]!.label, "First");
	}

	// Unregistering duplicate same-ext registration is a no-op and does not drop the first owner.
	unregisterDuplicateSameExt?.();
	unregisterDuplicateSameExt?.();
	assert.equal(runner.getAssistantBlockFolders()[0]!.id, "shared-id");
	const afterDupUnregister = applyAssistantBlockFolders("FOLD_ME", runner.getAssistantBlockFolders());
	if (afterDupUnregister[0]!.kind === "folded") {
		assert.equal(afterDupUnregister[0]!.label, "First");
	}

	// Unregistering the first owner is idempotent; second owner is now exposed (or if none, plain markdown).
	unregisterFirst?.();
	unregisterFirst?.();
	const afterOwnerUnregister = runner.getAssistantBlockFolders();
	assert.deepEqual(
		afterOwnerUnregister.map((f) => f.id),
		["shared-id", "other-id"],
	);
	const secondSegs = applyAssistantBlockFolders("FOLD_ME", afterOwnerUnregister);
	if (secondSegs[0]!.kind === "folded") {
		assert.equal(secondSegs[0]!.label, "SecondExt");
	}
});

test("H1 unregister restores plain Markdown in AssistantMessageComponent", () => {
	initTheme("dark");
	let active = true;
	const folders = () =>
		active
			? [
					{
						id: "demo",
						split: (text: string) =>
							text.includes("```demo")
								? [{ kind: "folded" as const, label: "demo block", body: "hello", lineCount: 1, closed: true }]
								: [{ kind: "markdown" as const, text }],
					},
				]
			: [];

	const component = new AssistantMessageComponent(
		undefined,
		false,
		undefined,
		undefined,
		1,
		[],
		undefined,
		undefined,
		undefined,
		folders,
	);
	const msg = assistantMessage("```demo\nhello\n```");
	component.updateContent(msg, false);
	const foldedText = stripAnsi(component.render(80).join("\n"));
	assert.ok(foldedText.includes("demo block · 1 line"), `expected folded label, got:\n${foldedText}`);

	active = false;
	component.updateContent(msg, false);
	const plainText = stripAnsi(component.render(80).join("\n"));
	assert.ok(!plainText.includes("demo block · 1 line"), `expected plain markdown, got:\n${plainText}`);
	assert.ok(plainText.includes("hello"), `expected body text, got:\n${plainText}`);
});

test("H1 FoldedAssistantBlockActivityItem integrates with RoutineToolTranscriptContainer for streaming and click expand", () => {
	initTheme("dark");
	const renderers = createAllToolRenderers();
	const ui = { requestRender() {} } as unknown as TUI;
	const folders = [
		{
			id: "demo",
			split: (text: string) => {
				if (!text.includes("```demo")) return [{ kind: "markdown" as const, text }];
				const closed = text.endsWith("```");
				const body = text.replace(/^```demo\n/, "").replace(/\n```$/, "");
				return [
					{
						kind: "folded" as const,
						label: "demo code",
						body,
						lineCount: body.split("\n").length,
						closed,
						language: "js",
					},
				];
			},
		},
	];

	const assistant = new AssistantMessageComponent(
		undefined,
		false,
		undefined,
		undefined,
		1,
		[],
		undefined,
		undefined,
		undefined,
		folders,
	);
	assistant.updateContent(assistantMessage("```demo\nconst a = 1;\nconst b = 2;"), true);

	const group = new RoutineToolTranscriptContainer();
	const tool = new ToolExecutionComponent(
		"read",
		"read",
		{ path: "/workspace/file.ts" },
		{},
		renderers.read,
		ui,
		"/workspace",
	);
	tool.setArgsComplete();
	tool.markExecutionStarted();
	tool.updateResult({ content: [{ type: "text", text: "ok" }], isError: false });
	group.addChild(tool);
	group.addChild(assistant);

	group.setActivityPresentation("list");
	const draftText = stripAnsi(group.render(100).join("\n"));
	assert.ok(draftText.includes("demo code · draft · 2 lines"), `expected draft label, got:\n${draftText}`);
	assert.ok(!draftText.includes("const a = 1;"));

	assistant.updateContent(assistantMessage("```demo\nconst a = 1;\nconst b = 2;\n```"), false);
	const closedLines = group.render(100);
	const closedText = stripAnsi(closedLines.join("\n"));
	assert.ok(closedText.includes("demo code · 2 lines"), `expected closed label, got:\n${closedText}`);
	assert.ok(
		assistant.getTranscriptParts().some((p) => p instanceof FoldedAssistantBlockActivityItem),
		"expected FoldedAssistantBlockActivityItem in transcript parts",
	);

	const y = closedLines.findIndex((line) => stripAnsi(line).includes("demo code"));
	assert.ok(y >= 0);
	const clickRes = group.handleMouse({
		type: "click",
		button: "left",
		x: 1,
		y,
		screenX: 1,
		screenY: y,
		width: 100,
		height: closedLines.length,
	} as TuiMouseEvent);
	assert.equal(clickRes?.handled, true);
	const expandedText = stripAnsi(group.render(100).join("\n"));
	assert.ok(expandedText.includes("const a = 1;"));
});

test("H1 stale unregister handle does not remove a subsequent re-registration with the same matcher", async () => {
	const runtime = createExtensionRuntime();
	const matcher = (text: string) => [{ kind: "markdown" as const, text }];
	let u1: (() => void) | undefined;
	let u2: (() => void) | undefined;
	const ext = await loadExtensionFromFactory(
		(pi) => {
			u1 = pi.registerAssistantBlockFolder("dup-same-matcher", matcher);
			u1();
			u2 = pi.registerAssistantBlockFolder("dup-same-matcher", matcher);
			// Calling the stale first handle again must NOT unregister u2.
			u1();
		},
		process.cwd(),
		createEventBus(),
		runtime,
		"<stale-handle-test>",
	);
	const runner = new ExtensionRunner(
		[ext],
		runtime,
		process.cwd(),
		SessionManager.inMemory(),
		{} as unknown as ModelRegistry,
	);
	assert.deepEqual(
		runner.getAssistantBlockFolders().map((f) => f.id),
		["dup-same-matcher"],
	);
	u2?.();
	assert.deepEqual(runner.getAssistantBlockFolders(), []);
});
