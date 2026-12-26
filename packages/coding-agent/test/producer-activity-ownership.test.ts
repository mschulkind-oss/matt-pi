import { Text, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { beforeAll, expect, test, vi } from "vitest";
import { createEventBus } from "../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/loader.ts";
import { ExtensionRunner } from "../src/core/extensions/runner.ts";
import type { CustomMessage } from "../src/core/messages.ts";
import type { ModelRegistry } from "../src/core/model-registry.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import type { TranscriptActivity } from "../src/index.ts";
import { CustomMessageComponent } from "../src/modes/interactive/components/custom-message.ts";
import { RoutineToolTranscriptContainer } from "../src/modes/interactive/components/routine-tool-transcript.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

beforeAll(() => initTheme("dark"));
const kinds = ["message", "tool"] as const;
const ui = { requestRender() {} } as unknown as TUI;
const observation: TranscriptActivity = {
	disposition: "activity",
	origin: "extension",
	reason: "observation",
	label: "ORIGINAL OWNER",
};
const receipt: TranscriptActivity = { ...observation, reason: "receipt", status: "error" };
const other: TranscriptActivity = { ...observation, origin: "workflow", reason: "event", label: "OTHER OWNER" };
const replacement: TranscriptActivity = { ...other, label: "REPLACEMENT OWNER" };

async function ownershipFixture() {
	const bus = createEventBus(),
		runtime = createExtensionRuntime();
	const message = {
		role: "custom" as const,
		customType: "ownership-message",
		content: [
			{ type: "text" as const, text: "ORIGINAL MESSAGE", textSignature: "OPAQUE MESSAGE" },
			{ type: "image" as const, data: "IMAGE", mimeType: "image/png" },
		],
		details: { value: 1 },
		display: true,
		timestamp: 1,
	};
	const args = { action: "reply" };
	const result = {
		content: [
			{ type: "text", text: "ORIGINAL RESULT", textSignature: "OPAQUE RESULT" },
			{ type: "image", data: "IMAGE", mimeType: "image/png" },
		],
		details: { value: 1 },
		isError: true,
	};
	const manager = SessionManager.inMemory();
	manager.appendCustomMessageEntry(message.customType, message.content, true, message.details);
	const messageProvider = vi.fn((_input: CustomMessage<{ value: number }>) => observation);
	const toolProvider = vi.fn(() => receipt);
	const otherMessageProvider = vi.fn(() => other),
		otherToolProvider = vi.fn(() => other);
	const replacementMessageProvider = vi.fn(() => replacement),
		replacementToolProvider = vi.fn(() => replacement);
	const first = await loadExtensionFromFactory(
		(pi) => {
			const unregisterMessage = pi.registerMessageActivity("ownership-message", messageProvider);
			const unregisterTool = pi.registerToolActivity("ownership-tool", toolProvider);
			pi.events.on("remove-original", () => {
				unregisterMessage();
				unregisterTool();
			});
			pi.events.on("replace-original", () => {
				unregisterMessage();
				unregisterTool();
				pi.registerMessageActivity("ownership-message", replacementMessageProvider);
				pi.registerToolActivity("ownership-tool", replacementToolProvider);
			});
		},
		process.cwd(),
		bus,
		runtime,
		"<original-owner>",
	);
	const second = await loadExtensionFromFactory(
		(pi) => {
			// Same actual late public event path as the independent compiled collision fixture.
			pi.events.on("late-owner", () => {
				const unregisterMessage = pi.registerMessageActivity("ownership-message", otherMessageProvider);
				const unregisterTool = pi.registerToolActivity("ownership-tool", otherToolProvider);
				pi.events.on("remove-other", () => {
					unregisterMessage();
					unregisterTool();
				});
			});
		},
		process.cwd(),
		bus,
		runtime,
		"<late-owner>",
	);
	const runner = new ExtensionRunner([first, second], runtime, process.cwd(), manager, {} as ModelRegistry);
	const createMessage = () =>
		new CustomMessageComponent(
			message,
			() => new Text("ORIGINAL MESSAGE", 0, 0),
			undefined,
			0,
			{},
			undefined,
			[],
			undefined,
			undefined,
			runner.getMessageActivity(message.customType),
		);
	const createTool = () =>
		new ToolExecutionComponent(
			"ownership-tool",
			"original-call",
			args,
			{ activityProvider: runner.getToolActivity("ownership-tool"), showImages: false },
			{ renderCall: () => new Text("ORIGINAL CALL", 0, 0), renderResult: () => new Text("ORIGINAL RESULT", 0, 0) },
			ui,
			process.cwd(),
		);
	const messageRow = createMessage(),
		toolRow = createTool();
	toolRow.updateResult(result);
	const container = new RoutineToolTranscriptContainer();
	container.addChild(messageRow);
	container.addChild(toolRow);
	const update = () => {
		messageRow.updateMessage({ ...message, details: { value: 2 } });
		toolRow.updateResult(result);
	};
	const counts = () => [
		messageProvider.mock.calls.length,
		toolProvider.mock.calls.length,
		otherMessageProvider.mock.calls.length,
		otherToolProvider.mock.calls.length,
		replacementMessageProvider.mock.calls.length,
		replacementToolProvider.mock.calls.length,
	];
	const render = () => stripAnsi(container.render(200).join("\n"));
	return {
		bus,
		runtime,
		runner,
		message,
		args,
		result,
		manager,
		messageRow,
		toolRow,
		container,
		update,
		counts,
		render,
		createMessage,
		createTool,
	};
}

const expectNoOwnedActivity = (row: CustomMessageComponent | ToolExecutionComponent) => {
	// Default tool activity survives unavailable producer ownership, without adopting its label.
	expect(row.routineActivity(true)?.kind).toBe(row instanceof ToolExecutionComponent ? "tool" : undefined);
};

// Separate cases ensure BOTH failures are observable at the unchanged 7d2d139d baseline.
test.each(kinds)(
	"late public registration collision disables an existing %s consumer on accepted updates",
	async (kind) => {
		const f = await ownershipFixture();
		expect(f.render()).toMatch(/1 observation/);
		expect(f.render()).toMatch(/1 receipt/);
		f.bus.emit("late-owner", undefined);
		const fresh = kind === "message" ? f.createMessage() : f.createTool();
		expectNoOwnedActivity(fresh);
		const before = f.counts();
		f.update();
		const row = kind === "message" ? f.messageRow : f.toolRow;
		expectNoOwnedActivity(row);
		expect(f.counts()).toEqual(before);
		expect(f.render()).not.toMatch(/observation|receipt|OTHER OWNER/);
		row.setExpanded(true);
		expect(f.render()).toContain(kind === "message" ? "ORIGINAL MESSAGE" : "ORIGINAL RESULT");
	},
);

test.each(kinds)(
	"held %s callback recovers only when its original registration is unique and active again",
	async (kind) => {
		const f = await ownershipFixture();
		f.bus.emit("late-owner", undefined);
		f.update();
		const row = kind === "message" ? f.messageRow : f.toolRow;
		expectNoOwnedActivity(row);
		f.bus.emit("remove-other", undefined);
		// Registration changes alone do not execute providers or replace cached input projections.
		expectNoOwnedActivity(row);
		const before = f.counts();
		f.update();
		expect(row.routineActivity(true)?.kind).toBe(kind === "message" ? "observation" : "receipt");
		expect(row.activityRowData().description).toBe("ORIGINAL OWNER");
		expect(f.counts()).toEqual([before[0] + 1, before[1] + 1, 0, 0, 0, 0]);
		expect(f.render()).toMatch(/1 observation/);
		expect(f.render()).toMatch(/1 receipt/);
	},
);

test.each(kinds)("removing the original %s owner never adopts the remaining competing registration", async (kind) => {
	const f = await ownershipFixture();
	f.bus.emit("late-owner", undefined);
	f.bus.emit("remove-original", undefined);
	f.update();
	const row = kind === "message" ? f.messageRow : f.toolRow;
	expectNoOwnedActivity(row);
	const fresh = kind === "message" ? f.createMessage() : f.createTool();
	expect(fresh.activityRowData().description).toBe("OTHER OWNER");
	f.update();
	expectNoOwnedActivity(row);
	expect(f.render()).not.toMatch(/observation|receipt|OTHER OWNER/);
});

test.each(kinds)(
	"original unregister plus same-extension replacement cannot revive a held %s callback",
	async (kind) => {
		const f = await ownershipFixture();
		f.bus.emit("late-owner", undefined);
		f.update();
		f.bus.emit("remove-other", undefined);
		f.bus.emit("replace-original", undefined);
		f.update();
		const row = kind === "message" ? f.messageRow : f.toolRow;
		expectNoOwnedActivity(row);
		const fresh = kind === "message" ? f.createMessage() : f.createTool();
		expect(fresh.activityRowData().description).toBe("REPLACEMENT OWNER");
		f.update();
		expectNoOwnedActivity(row);
	},
);

test.each(kinds)(
	"a %s consumer created while ambiguous cannot select an arbitrary owner after a collision clears",
	async (kind) => {
		const f = await ownershipFixture();
		f.bus.emit("late-owner", undefined);
		const row = kind === "message" ? f.createMessage() : f.createTool();
		f.container.addChild(row);
		expectNoOwnedActivity(row);
		f.bus.emit("remove-other", undefined);
		if (row instanceof CustomMessageComponent) row.updateMessage(f.message);
		else row.updateResult(f.result);
		expectNoOwnedActivity(row);
		const fresh = kind === "message" ? f.createMessage() : f.createTool();
		expect(fresh.routineActivity(true)?.kind).toBe(kind === "message" ? "observation" : "receipt");
	},
);

test.each(kinds)(
	"invalidated runtime prevents %s collision recovery even when the original map remains unique",
	async (kind) => {
		const f = await ownershipFixture();
		f.bus.emit("late-owner", undefined);
		f.bus.emit("remove-other", undefined);
		f.runtime.invalidate();
		const before = f.counts();
		f.update();
		const row = kind === "message" ? f.messageRow : f.toolRow;
		expectNoOwnedActivity(row);
		expect(f.counts()).toEqual(before);
		row.setExpanded(true);
		expect(f.render()).toContain(kind === "message" ? "ORIGINAL MESSAGE" : "ORIGINAL RESULT");
	},
);

test("ownership checks are input-driven: frames/resize/hover reuse cached data and canonical signatures/images/history stay unchanged", async () => {
	const f = await ownershipFixture();
	const before = JSON.stringify({ message: f.message, args: f.args, result: f.result, branch: f.manager.getBranch() });
	f.bus.emit("late-owner", undefined);
	const counts = f.counts();
	for (const width of [1, 23, 40, 80, 120]) {
		f.container.render(width);
		f.messageRow.invalidate();
		f.toolRow.invalidate();
		f.container.handleMouse({
			type: "move",
			button: "none",
			x: 0,
			y: 0,
			screenX: 0,
			screenY: 0,
			width,
			height: 1,
		} as TuiMouseEvent);
	}
	expect(f.counts()).toEqual(counts);
	// Cached classification changes only after actual accepted input updates.
	expect(f.messageRow.routineActivity(true)?.kind).toBe("observation");
	expect(f.toolRow.routineActivity(true)?.kind).toBe("receipt");
	f.update();
	expect.soft(f.messageRow.routineActivity(true)).toBeUndefined();
	expect.soft(f.toolRow.routineActivity(true)?.kind).toBe("tool");
	expect(f.counts()).toEqual(counts);
	expect(JSON.stringify({ message: f.message, args: f.args, result: f.result, branch: f.manager.getBranch() })).toBe(
		before,
	);
});
