/**
 * The test preload owns the temp root. A suite started inside a jail inherits
 * YOLO_DURABLE_DIR and points PI_SUBAGENTS_TEMP_ROOT inside it, and an earlier version honored
 * that value: tests wrote fixture results and run directories into the durable
 * async-subagent-results/ and async-subagent-runs/ trees. An explicit root outside the durable
 * directory stays honored, because a caller may point the suite at its own scratch (temp-paths).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const helper = fileURLToPath(new URL("../support/isolated-temp-root.mjs", import.meta.url));
const typesSource = fileURLToPath(new URL("../../src/shared/types.ts", import.meta.url));

function scratchRoot(prefix: string): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function loadTempRoot(input: { ambient: string; durable?: string; loader?: string }): { tempRoot: string; envRoot: string | undefined } {
	const childEnv: NodeJS.ProcessEnv = { ...process.env, PI_SUBAGENTS_TEMP_ROOT: input.ambient };
	if (input.durable === undefined) delete childEnv.YOLO_DURABLE_DIR;
	else childEnv.YOLO_DURABLE_DIR = input.durable;
	if (input.loader === undefined) delete childEnv.PI_SUBAGENTS_TEST_LOADER;
	else childEnv.PI_SUBAGENTS_TEST_LOADER = input.loader;
	const script = `import { TEMP_ROOT_DIR } from ${JSON.stringify(pathToFileURL(typesSource).href)};\nprocess.stdout.write(JSON.stringify({ tempRoot: TEMP_ROOT_DIR, envRoot: process.env.PI_SUBAGENTS_TEMP_ROOT }));`;
	const output = execFileSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "--import", helper, "-e", script], { encoding: "utf-8", env: childEnv });
	return JSON.parse(output) as { tempRoot: string; envRoot: string | undefined };
}

test("an outermost test process refuses a temp root inside the jail's durable directory", () => {
	const durable = scratchRoot("pi-subagents-durable-");
	const ambient = path.join(durable, "pi-subagents", "jail", "uid-0");
	try {
		fs.mkdirSync(ambient, { recursive: true });
		const loaded = loadTempRoot({ ambient, durable });
		assert.notEqual(loaded.tempRoot, ambient);
		assert.equal(path.dirname(loaded.tempRoot), path.resolve(os.tmpdir()), "the preload picks a fresh root under the system temp dir");
		assert.match(path.basename(loaded.tempRoot), /^pst-/);
		assert.equal(loaded.envRoot, loaded.tempRoot, "nested processes are pointed at the root the preload chose");
	} finally {
		fs.rmSync(durable, { recursive: true, force: true });
	}
});

test("an outermost test process honors an explicit root outside the durable directory", () => {
	const durable = scratchRoot("pi-subagents-durable-");
	const ambient = scratchRoot("pi-subagents-explicit-root-");
	try {
		assert.deepEqual(loadTempRoot({ ambient, durable }), { tempRoot: ambient, envRoot: ambient });
	} finally {
		fs.rmSync(durable, { recursive: true, force: true });
		fs.rmSync(ambient, { recursive: true, force: true });
	}
});

test("a nested test process reuses the root its parent chose", () => {
	const durable = scratchRoot("pi-subagents-durable-");
	const ambient = path.join(durable, "pi-subagents", "jail", "uid-0");
	try {
		fs.mkdirSync(ambient, { recursive: true });
		assert.deepEqual(loadTempRoot({ ambient, durable, loader: "test-file" }), { tempRoot: ambient, envRoot: ambient });
	} finally {
		fs.rmSync(durable, { recursive: true, force: true });
	}
});
