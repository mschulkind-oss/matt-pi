import { describe, expect, test } from "vitest";
import { InMemorySettingsStorage, SettingsManager } from "../src/core/settings-manager.ts";

function withGlobal(longInputFold: unknown): SettingsManager {
	const storage = new InMemorySettingsStorage();
	storage.withLock("global", () => JSON.stringify({ longInputFold }));
	return SettingsManager.fromStorage(storage);
}

describe("longInputFold setting", () => {
	test("defaults to enabled, 20 lines and 2000 code points", () => {
		expect(SettingsManager.inMemory().getLongInputFold()).toEqual({
			enabled: true,
			maxLines: 20,
			maxCodePoints: 2000,
		});
	});

	test("reads configured values", () => {
		expect(withGlobal({ enabled: false, maxLines: 5, maxCodePoints: 300 }).getLongInputFold()).toEqual({
			enabled: false,
			maxLines: 5,
			maxCodePoints: 300,
		});
	});

	test("invalid values fall back to their defaults", () => {
		expect(withGlobal({ enabled: "yes", maxLines: 0, maxCodePoints: 1.5 }).getLongInputFold()).toEqual({
			enabled: true,
			maxLines: 20,
			maxCodePoints: 2000,
		});
		expect(withGlobal({ maxLines: -3, maxCodePoints: "many" }).getLongInputFold()).toEqual({
			enabled: true,
			maxLines: 20,
			maxCodePoints: 2000,
		});
	});
});
