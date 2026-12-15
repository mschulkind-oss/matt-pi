import { Text } from "@earendil-works/pi-tui";
import { expect, test } from "vitest";
import { createEventBus } from "../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/loader.ts";
import { ExtensionRunner } from "../src/core/extensions/runner.ts";
import type { ModelRegistry } from "../src/core/model-registry.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { CustomEntryComponent } from "../src/modes/interactive/components/custom-entry.ts";
import { RoutineToolTranscriptContainer } from "../src/modes/interactive/components/routine-tool-transcript.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

initTheme("dark");
test("typed entry activity folds with activity while full inspection preserves original entry", () => {
	const entry = {
		type: "custom" as const,
		id: "reply",
		parentId: null,
		timestamp: "2026-10-09",
		customType: "reply",
		data: { message: "COMPLETE INTERNAL ANSWER" },
	};
	const before = JSON.stringify(entry);
	const component = new CustomEntryComponent(
		entry,
		(value) => new Text(String((value.data as { message: string }).message), 0, 0),
		{},
		undefined,
		() => ({
			disposition: "activity",
			origin: "supervisor",
			reason: "receipt",
			label: "internal reply",
			status: "info",
		}),
	);
	const group = new RoutineToolTranscriptContainer();
	group.addChild(component);
	expect(group.render(120).join("\n")).not.toContain("COMPLETE INTERNAL ANSWER");
	expect(group.render(120).join("\n")).toContain("receipt");
	group.setActivityPresentation("full");
	expect(group.render(120).join("\n")).toContain("COMPLETE INTERNAL ANSWER");
	expect(JSON.stringify(entry)).toBe(before);
});

test("entry activity registration preserves unique ownership and held callback lifetime", async () => {
	const bus = createEventBus();
	const runtime = createExtensionRuntime();
	let unregister = () => {};
	const original = await loadExtensionFromFactory(
		(pi) => {
			unregister = pi.registerEntryActivity("reply", () => ({
				disposition: "activity",
				origin: "supervisor",
				reason: "receipt",
				label: "ORIGINAL",
			}));
		},
		process.cwd(),
		bus,
		runtime,
		"original",
	);
	const second = await loadExtensionFromFactory(
		(pi) => {
			pi.events.on("collide", () =>
				pi.registerEntryActivity("reply", () => ({
					disposition: "activity",
					origin: "supervisor",
					reason: "receipt",
					label: "REPLACEMENT",
				})),
			);
		},
		process.cwd(),
		bus,
		runtime,
		"second",
	);
	const runner = new ExtensionRunner(
		[original, second],
		runtime,
		process.cwd(),
		SessionManager.inMemory(),
		{} as ModelRegistry,
	);
	const entry = {
		type: "custom" as const,
		id: "reply",
		parentId: null,
		timestamp: "2026-10-09",
		customType: "reply",
		data: {},
	};
	const held = runner.getEntryActivity("reply")!;
	expect(held(entry)?.disposition).toBe("activity");
	bus.emit("collide", undefined);
	expect(held(entry)).toBeUndefined();
	expect(runner.getEntryActivity("reply")!(entry)).toBeUndefined();
	unregister();
	expect(held(entry)).toBeUndefined();
	expect(runner.getEntryActivity("reply")!(entry)?.disposition).toBe("activity");
	runtime.invalidate();
	expect(() => runner.getEntryActivity("reply")!(entry)).toThrow(/stale/);
});
