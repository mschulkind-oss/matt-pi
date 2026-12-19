import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const fixture = fileURLToPath(new URL("./fixtures/activity-facts-staged-persistence.mjs", import.meta.url));

function run(mode) {
	const cwd = mkdtempSync(join(tmpdir(), `pi-activity-staged-${mode}-`));
	try {
		const result = spawnSync(process.execPath, [fixture, cwd, mode], {
			cwd: process.cwd(),
			timeout: 15000,
			encoding: "utf8",
			env: { PATH: process.env.PATH, PI_OFFLINE: "1", PI_TELEMETRY: "0" },
		});
		return { result, outcome: JSON.parse(result.stdout.trim().split("\n").at(-1)) };
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
}

it("settles retained facts only with the relevant canonical append and verified persistence", () => {
	const callthrough = run("callthrough");
	expect(callthrough.result.error).toBeUndefined();
	expect(callthrough.result.status, callthrough.result.stderr).toBe(0);
	expect(callthrough.outcome).toMatchObject({
		assistantPublished: true,
		factCount: 2,
		factKinds: ["origin", "binding"],
		associationProofs: ["pending", "pending"],
		relevantOrder: true,
		promptError: null,
		publicationState: { kind: "published", storage: "persisted" },
		stagedActivityPrefix: true,
		unrelatedActivityPrefix: false,
		standaloneActivityWrite: false,
		fileExists: true,
	});

	const ignored = run("ignored");
	expect(ignored.result.error).toBeUndefined();
	expect(ignored.result.status, ignored.result.stderr).toBe(0);
	expect(ignored.outcome).toMatchObject({
		assistantPublished: true,
		factKinds: ["origin", "binding"],
		associationProofs: ["pending", "pending"],
		relevantOrder: true,
		promptError: null,
		publicationState: { kind: "unavailable", reason: "unsupported" },
		stagedActivityPrefix: true,
		standaloneActivityWrite: false,
		fileExists: false,
	});

	const memory = run("memory");
	expect(memory.result.error).toBeUndefined();
	expect(memory.result.status, memory.result.stderr).toBe(0);
	expect(memory.outcome).toMatchObject({
		assistantPublished: true,
		factKinds: ["origin", "binding"],
		associationProofs: ["pending", "pending"],
		relevantOrder: true,
		promptError: null,
		publicationState: { kind: "published", storage: "explicit-memory" },
		fileExists: false,
	});

	const setup = run("setup-no-io");
	expect(setup.result.error).toBeUndefined();
	expect(setup.result.status, setup.result.stderr).toBe(0);
	expect(setup.outcome).toMatchObject({
		assistantPublished: false,
		factCount: 0,
		promptError: null,
		publicationState: null,
		fileExists: false,
	});

	const unrelated = run("unrelated");
	expect(unrelated.result.error).toBeUndefined();
	expect(unrelated.result.status, unrelated.result.stderr).toBe(0);
	expect(unrelated.outcome).toMatchObject({
		assistantPublished: true,
		factKinds: ["origin", "binding"],
		associationProofs: ["pending", "pending"],
		relevantOrder: true,
		promptError: null,
		publicationState: { kind: "published", storage: "persisted" },
		stagedActivityPrefix: true,
		unrelatedActivityPrefix: false,
		standaloneActivityWrite: false,
		fileExists: true,
	});

	for (const outcome of [callthrough.outcome, ignored.outcome, memory.outcome, unrelated.outcome]) {
		expect(outcome).toMatchObject({ mappingMatchesCanonical: true, sameInvocationAssociation: true });
	}

	const failed = run("throw-after-io");
	expect(failed.result.error).toBeUndefined();
	expect(failed.result.status, failed.result.stderr).toBe(0);
	expect(failed.outcome).toMatchObject({
		assistantPublished: false,
		factCount: 0,
		promptError: expect.stringContaining("unknown persistence outcome"),
		publicationState: { kind: "failed" },
		stagedActivityPrefix: true,
		standaloneActivityWrite: false,
		fileExists: true,
	});
});
