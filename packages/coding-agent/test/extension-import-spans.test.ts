import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { loadExtensions } from "../src/core/extensions/loader.ts";
import { perfInit, perfResetForTests } from "../src/core/startup-perf.ts";

afterEach(() => {
	perfResetForTests();
	vi.unstubAllEnvs();
});

function lines(dir: string): Array<Record<string, unknown>> {
	const names = readdirSync(dir).filter((name) => name.startsWith("perf-") && name.endsWith(".jsonl"));
	expect(names.length).toBe(1);
	return readFileSync(join(dir, names[0]), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

// Loading the real loader transforms its module graph; budget for shared-CPU contention.
it("times extension import and factory spans with durMs", { timeout: 120_000 }, async () => {
	const dir = mkdtempSync(join(tmpdir(), "import-spans-"));
	try {
		vi.stubEnv("PI_PERF_LOG_DIR", dir);
		perfInit({ version: "test" });
		const extensionPath = join(dir, "timed-extension.mjs");
		writeFileSync(
			extensionPath,
			"const start = Date.now(); while (Date.now() - start < 20) {}\n" +
				"export default function (pi) { const begin = Date.now(); while (Date.now() - begin < 10) {} pi.registerTool({ name: 'timed', description: 'timed', parameters: { type: 'object', properties: {} }, async execute() { return 'ok'; } }); }\n",
		);
		const result = await loadExtensions([extensionPath], dir);
		expect(result.errors).toEqual([]);
		const rows = lines(dir);
		const importRow = rows.find((row) => row.event === "extension_import");
		const factoryRow = rows.find((row) => row.event === "extension_factory");
		expect(importRow?.extension).toBe(extensionPath);
		expect(typeof importRow?.durMs).toBe("number");
		expect(factoryRow?.extension).toBe(extensionPath);
		expect(typeof factoryRow?.durMs).toBe("number");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
