import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "./harness.ts";

describe("ctx.getRuntimeProvenance()", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length) harnesses.pop()?.cleanup();
	});

	it("returns a read-only snapshot with empty extensions under no-extensions", async () => {
		const harness = await createHarness({ tools: [] });
		harnesses.push(harness);
		const ctx = harness.session.extensionRunner.createContext();
		const provenance = ctx.getRuntimeProvenance();
		expect(Object.isFrozen(provenance)).toBe(true);
		expect(Object.isFrozen(provenance.build)).toBe(true);
		expect(Object.isFrozen(provenance.extensions)).toBe(true);
		expect(provenance.schemaVersion).toBe(1);
		expect(provenance.build).toMatchObject({
			schemaVersion: 1,
			origin: "source_unstamped",
		});
		expect(provenance.extensions).toEqual([]);
	});

	it("includes loaded extension identities with required metadata fields", async () => {
		const harness = await createHarness({
			tools: [],
			extensionFactories: [() => {}],
		});
		harnesses.push(harness);
		const ctx = harness.session.extensionRunner.createContext();
		const provenance = ctx.getRuntimeProvenance();
		expect(provenance.extensions).toHaveLength(1);
		const ext = provenance.extensions[0]!;
		expect(Object.isFrozen(ext)).toBe(true);
		expect(ext).toMatchObject({
			name: expect.any(String),
			path: expect.any(String),
			version: null,
			commit: null,
			dirty: null,
			origin: expect.any(String),
			entryDigest: null,
			uncertainty: expect.any(String),
		});
	});
});
