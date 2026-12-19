import { describe, expect, it } from "vitest";
import { InMemorySettingsStorage, SettingsManager } from "../src/core/settings-manager.ts";

const model = { provider: "provider", id: "family/model" };
const modelKey = "provider/family/model";
const defaults = { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000, targetTokens: 0 };

// Regression coverage for #8133.
describe("compaction model overrides", () => {
	it("resolves summary policy without changing the working-window settings", () => {
		const manager = SettingsManager.inMemory({
			compaction: {
				summaryMaxTokens: 24000,
				summaryThinkingLevel: "low",
				modelOverrides: { [modelKey]: { summaryThinkingLevel: "off" } },
			},
		});
		expect(manager.getCompactionSummarySettings(model)).toEqual({ maxTokens: 24000, thinkingLevel: "off" });
		expect(manager.getCompactionSummarySettings()).toEqual({ maxTokens: 24000, thinkingLevel: "low" });
		expect(manager.getCompactionSettings(model)).toEqual(defaults);
		expect(SettingsManager.inMemory().getCompactionSummarySettings()).toEqual({
			maxTokens: 32768,
			thinkingLevel: "off",
		});
	});
	it.each([0, -1, NaN, Infinity, 1.5, "24000"])("rejects invalid summary output allowance %s", (value) => {
		const manager = SettingsManager.inMemory({ compaction: { summaryMaxTokens: value as never } });
		expect(() => manager.getCompactionSummarySettings()).toThrow(/summaryMaxTokens/);
	});
	it("rejects unsupported summary reasoning rather than inheriting normal reasoning", () => {
		const manager = SettingsManager.inMemory({ compaction: { summaryThinkingLevel: "turbo" as never } });
		expect(() => manager.getCompactionSummarySettings()).toThrow(/summaryThinkingLevel/);
	});

	it("reads ordered per-model fallbacks and rejects malformed maps", () => {
		const manager = SettingsManager.inMemory({
			modelFallbacks: { [modelKey]: [" provider/family/first ", "provider/family/second"] },
		});
		expect(manager.getModelFallbacks(model)).toEqual(["provider/family/first", "provider/family/second"]);
		expect(manager.getModelFallbacks({ provider: "provider", id: "unmapped" })).toEqual([]);
		expect(SettingsManager.inMemory().getModelFallbacks(model)).toEqual([]);

		for (const bad of [null, [], "provider/model"] as never[]) {
			const invalid = SettingsManager.inMemory({ modelFallbacks: bad });
			expect(() => invalid.getModelFallbacks(model)).toThrow(/modelFallbacks/);
		}
		for (const bad of [null, "provider/model", [""], [1], []] as never[]) {
			const invalid = SettingsManager.inMemory({ modelFallbacks: { [modelKey]: bad } });
			expect(() => invalid.getModelFallbacks(model)).toThrow(/modelFallbacks/);
		}
	});

	it("uses defaults without compaction settings", () => {
		const manager = SettingsManager.inMemory();
		expect(manager.getCompactionSettings()).toEqual(defaults);
		expect(manager.getCompactionSettings(model)).toEqual(defaults);
	});

	it("resolves each field independently and keeps individual getters consistent", () => {
		const manager = SettingsManager.inMemory({
			compaction: {
				reserveTokens: 8192,
				keepRecentTokens: 10000,
				modelOverrides: { [modelKey]: { reserveTokens: 400000 } },
			},
		});
		expect(manager.getCompactionSettings(model)).toEqual({
			enabled: true,
			reserveTokens: 400000,
			keepRecentTokens: 10000,
			targetTokens: 0,
		});
		expect(manager.getCompactionReserveTokens(model)).toBe(400000);
		expect(manager.getCompactionKeepRecentTokens(model)).toBe(10000);
		expect(manager.getCompactionTargetTokens(model)).toBe(0);
		expect(manager.getCompactionSettings()).toEqual({
			enabled: true,
			reserveTokens: 8192,
			keepRecentTokens: 10000,
			targetTokens: 0,
		});

		manager.applyOverrides({ compaction: { modelOverrides: { [modelKey]: { keepRecentTokens: 30000 } } } });
		expect(manager.getCompactionKeepRecentTokens(model)).toBe(30000);
		expect(manager.getCompactionReserveTokens(model)).toBe(400000);
	});

	it("falls back to built-in defaults for missing fields", () => {
		const manager = SettingsManager.inMemory({
			compaction: { modelOverrides: { [modelKey]: { keepRecentTokens: 1024 } } },
		});
		expect(manager.getCompactionSettings(model)).toEqual({ ...defaults, keepRecentTokens: 1024 });
	});

	it("resolves the portable targetTokens threshold with overrides", () => {
		const manager = SettingsManager.inMemory({
			compaction: {
				targetTokens: 120000,
				modelOverrides: { [modelKey]: { targetTokens: 60000 } },
			},
		});
		expect(manager.getCompactionSettings(model)).toEqual({
			enabled: true,
			reserveTokens: 16384,
			keepRecentTokens: 20000,
			targetTokens: 60000,
		});
		expect(manager.getCompactionSettings()).toEqual({
			enabled: true,
			reserveTokens: 16384,
			keepRecentTokens: 20000,
			targetTokens: 120000,
		});
		expect(manager.getCompactionTargetTokens(model)).toBe(60000);
		expect(manager.getCompactionTargetTokens()).toBe(120000);
		expect(SettingsManager.inMemory().getCompactionTargetTokens()).toBe(0);
	});

	it("matches exact provider/model IDs, including IDs containing slashes", () => {
		const manager = SettingsManager.inMemory({
			compaction: {
				modelOverrides: {
					[modelKey]: { reserveTokens: 400000 },
					"provider/*": { reserveTokens: 1 },
					"family/model": { reserveTokens: 2 },
				},
			},
		});
		expect(manager.getCompactionReserveTokens(model)).toBe(400000);
		for (const other of [
			{ provider: "other", id: model.id },
			{ provider: model.provider, id: "other" },
			{ provider: model.provider, id: "family/Model" },
		]) {
			expect(manager.getCompactionSettings(other)).toEqual(defaults);
		}
	});

	it("merges project model overrides per field before resolving fallbacks", async () => {
		const storage = new InMemorySettingsStorage();
		storage.withLock("global", () =>
			JSON.stringify({
				compaction: {
					reserveTokens: 8192,
					modelOverrides: {
						[modelKey]: { reserveTokens: 400000, keepRecentTokens: 30000 },
						"provider/other": { keepRecentTokens: 4096 },
					},
				},
			}),
		);
		storage.withLock("project", () =>
			JSON.stringify({
				compaction: { reserveTokens: 1024, modelOverrides: { [modelKey]: { keepRecentTokens: 2000 } } },
			}),
		);
		const manager = SettingsManager.fromStorage(storage);
		expect(manager.getCompactionSettings(model)).toEqual({
			enabled: true,
			reserveTokens: 400000,
			keepRecentTokens: 2000,
			targetTokens: 0,
		});
		expect(manager.getCompactionSettings({ provider: "provider", id: "other" })).toEqual({
			enabled: true,
			reserveTokens: 1024,
			keepRecentTokens: 4096,
			targetTokens: 0,
		});
		await manager.reload();
		expect(manager.getCompactionKeepRecentTokens(model)).toBe(2000);
		manager.setProjectTrusted(false);
		expect(manager.getCompactionKeepRecentTokens(model)).toBe(30000);
	});

	it("keeps enabled global and preserves overrides when saving the toggle", async () => {
		const storage = new InMemorySettingsStorage();
		storage.withLock("global", () =>
			JSON.stringify({
				compaction: { modelOverrides: { [modelKey]: { enabled: false, reserveTokens: 400000 } } },
			}),
		);
		const manager = SettingsManager.fromStorage(storage);
		expect(manager.getCompactionSettings(model).enabled).toBe(true);
		manager.setCompactionEnabled(false);
		await manager.flush();
		await manager.reload();
		expect(manager.getCompactionSettings(model)).toEqual({ ...defaults, enabled: false, reserveTokens: 400000 });
	});

	describe.each(["reserveTokens", "keepRecentTokens", "targetTokens"] as const)("model override %s", (field) => {
		it.each([null, -1, 1.5, "400000", true, {}, [], Number.MAX_SAFE_INTEGER + 1])(
			"reports invalid token values: %j",
			(value) => {
				const storage = new InMemorySettingsStorage();
				storage.withLock("global", () =>
					JSON.stringify({
						compaction: { modelOverrides: { [modelKey]: { [field]: value } } },
					}),
				);
				const manager = SettingsManager.fromStorage(storage);
				expect(() => manager.getCompactionSettings(model)).toThrow(
					`Invalid compaction.modelOverrides["${modelKey}"].${field} setting: ${String(value)}. Expected a non-negative safe integer.`,
				);
				expect(manager.getCompactionSettings()).toEqual(defaults);
				expect(manager.getCompactionSettings({ provider: "other", id: model.id })).toEqual(defaults);
			},
		);

		it.each([Number.NaN, Infinity, -Infinity])("reports non-finite runtime values: %s", (value) => {
			const manager = SettingsManager.inMemory();
			manager.applyOverrides({ compaction: { modelOverrides: { [modelKey]: { [field]: value } } } });
			expect(() => manager.getCompactionSettings(model)).toThrow(
				`Invalid compaction.modelOverrides["${modelKey}"].${field} setting: ${String(value)}`,
			);
		});
	});

	describe.each(["reserveTokens", "keepRecentTokens", "targetTokens"] as const)("ordinary compaction.%s", (field) => {
		it.each([null, -1, 1.5, "400000", true, {}, [], Number.MAX_SAFE_INTEGER + 1])(
			"reports invalid values even when a valid model override exists: %j",
			(value) => {
				const storage = new InMemorySettingsStorage();
				storage.withLock("global", () =>
					JSON.stringify({
						compaction: {
							[field]: value,
							modelOverrides: { [modelKey]: { [field]: 4096 } },
						},
					}),
				);
				const manager = SettingsManager.fromStorage(storage);
				const error = `Invalid compaction.${field} setting: ${String(value)}. Expected a non-negative safe integer.`;
				expect(() => manager.getCompactionSettings()).toThrow(error);
				expect(() => manager.getCompactionSettings(model)).toThrow(error);
			},
		);

		it.each([Number.NaN, Infinity, -Infinity])("reports non-finite runtime values: %s", (value) => {
			const manager = SettingsManager.inMemory();
			manager.applyOverrides({ compaction: { [field]: value } });
			expect(() => manager.getCompactionSettings()).toThrow(`Invalid compaction.${field} setting: ${String(value)}`);
		});
	});

	it.each([null, false, 42, "invalid", []])("reports malformed model entries: %j", (entry) => {
		const storage = new InMemorySettingsStorage();
		storage.withLock("global", () => JSON.stringify({ compaction: { modelOverrides: { [modelKey]: entry } } }));
		expect(() => SettingsManager.fromStorage(storage).getCompactionSettings(model)).toThrow(
			`Invalid compaction.modelOverrides["${modelKey}"] setting: ${String(entry)}. Expected an object.`,
		);
	});

	it("accepts zero in ordinary settings and model overrides", () => {
		const manager = SettingsManager.inMemory({
			compaction: { reserveTokens: 0, keepRecentTokens: 0, targetTokens: 0 },
		});
		expect(manager.getCompactionSettings(model)).toEqual({
			enabled: true,
			reserveTokens: 0,
			keepRecentTokens: 0,
			targetTokens: 0,
		});
		manager.applyOverrides({
			compaction: {
				reserveTokens: 1000,
				keepRecentTokens: 1000,
				targetTokens: 1000,
				modelOverrides: { [modelKey]: { reserveTokens: 0, keepRecentTokens: 0, targetTokens: 0 } },
			},
		});
		expect(manager.getCompactionSettings(model)).toEqual({
			enabled: true,
			reserveTokens: 0,
			keepRecentTokens: 0,
			targetTokens: 0,
		});
	});
});
