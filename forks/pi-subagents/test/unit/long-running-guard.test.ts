/**
 * Guard heuristics the runner and foreground paths share. The current path comes from the
 * command text, and a redirected descriptor (`2>&1`) is not one.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveCurrentPath } from "../../src/runs/shared/long-running-guard.ts";

test("resolveCurrentPath names a redirect target, not descriptor-duplication syntax", () => {
	assert.equal(resolveCurrentPath("bash", { command: "eslint . 2>&1; echo done" }), undefined, "2>&1 is not a path");
	assert.equal(resolveCurrentPath("bash", { command: "npm test 2>&1" }), undefined, "a duplicated descriptor is not a path");
	assert.equal(resolveCurrentPath("bash", { command: "cat logs > /tmp/out.txt 2>&1" }), "/tmp/out.txt");
	assert.equal(resolveCurrentPath("bash", { command: "npm test 2>&1 | tee /tmp/run.log" }), "/tmp/run.log");
	assert.equal(resolveCurrentPath("bash", { command: "generate >> report.json" }), "report.json");
	assert.equal(resolveCurrentPath("bash", { command: "echo hi" }), undefined);
	assert.equal(resolveCurrentPath("edit", { path: "src/runner.ts" }), "src/runner.ts");
});
