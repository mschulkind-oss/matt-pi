import { performance } from "node:perf_hooks";
import { isDeepStrictEqual } from "node:util";
import { afterEach, expect, test, vi } from "vitest";
import { SettingsManager } from "../src/core/settings-manager.ts";

vi.mock("node:util", async (original) => {
	const actual = await original<typeof import("node:util")>();
	return { ...actual, isDeepStrictEqual: vi.fn(actual.isDeepStrictEqual) };
});

afterEach(() => vi.restoreAllMocks());

test("long-history snapshot reads do no cloning or deep comparisons between real mutations", async () => {
	const settings = SettingsManager.inMemory({
		transcriptPresentation: {
			exceptions: Array.from({ length: 16 }, (_, index) => ({ kind: "tool", name: `synthetic-${index}` })),
		},
	});
	const snapshot = settings.getTranscriptPresentationSnapshot();
	const history = Array.from({ length: 8499 }, (_, index) => ({ record: index, exception: index % 16 }));
	const clone = vi.spyOn(globalThis, "structuredClone");
	const compare = vi.mocked(isDeepStrictEqual);
	compare.mockClear();
	const calls = history.length * 12;
	let checksum = 0;
	const start = performance.now();
	for (let frame = 0; frame < 12; frame++) {
		for (const item of history) {
			const current = settings.getTranscriptPresentationSnapshot();
			checksum += current.exceptions[item.exception].maxLines;
			if (current !== snapshot) throw new Error("Unchanged snapshot identity changed");
		}
	}
	const snapshotMs = performance.now() - start;
	expect(checksum).toBe(calls * 2);
	expect(clone).not.toHaveBeenCalled();
	expect(compare).not.toHaveBeenCalled();

	// Bounded equivalent of the old getter: one raw-input comparison and one defensive clone per item.
	const raw = settings.getSettings().transcriptPresentation;
	const savedRaw = structuredClone(raw);
	clone.mockClear();
	compare.mockClear();
	const baselineStart = performance.now();
	for (let frame = 0; frame < 12; frame++) {
		for (const item of history) {
			if (!isDeepStrictEqual(raw, savedRaw)) throw new Error("Synthetic baseline input changed");
			checksum += structuredClone(snapshot).exceptions[item.exception].maxLines;
		}
	}
	const baselineMs = performance.now() - baselineStart;
	expect(clone).toHaveBeenCalledTimes(calls);
	expect(compare).toHaveBeenCalledTimes(calls);
	expect(checksum).toBe(calls * 4);
	console.log(
		JSON.stringify({
			records: history.length,
			frames: 12,
			exceptions: 16,
			calls,
			snapshotMs,
			baselineMs,
			snapshotClones: 0,
			snapshotComparisons: 0,
			baselineClones: calls,
			baselineComparisons: calls,
		}),
	);

	settings.applyOverrides({ transcriptPresentation: { maxLines: 4 } });
	expect(settings.getTranscriptPresentationSnapshot()).not.toBe(snapshot);
	expect(settings.getTranscriptPresentationSnapshot().exceptions[0].maxLines).toBe(4);
	await settings.reload();
	expect(settings.getTranscriptPresentationSnapshot().maxLines).toBe(2);
});
