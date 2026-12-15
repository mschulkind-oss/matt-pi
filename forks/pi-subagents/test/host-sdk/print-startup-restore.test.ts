import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";

// Use a built Pi CLI with startup-work-aware print resume. The published SDK
// used by unit tests predates it.
// PI_SUBAGENTS_NATIVE_PI_CLI_SMOKE=/path/to/dist/cli.js npm run test:host-sdk:startup-restore

function checkPrintResume(phase: "resume" | "empty"): string {
	const cli = process.env.PI_SUBAGENTS_NATIVE_PI_CLI_SMOKE;
	assert.ok(cli, "Set PI_SUBAGENTS_NATIVE_PI_CLI_SMOKE to a hold-capable Pi CLI entry point");
	const fixture = fileURLToPath(new URL("../fixtures/print-startup-restore-provider.ts", import.meta.url));
	const root = mkdtempSync(path.join(tmpdir(), "print-startup-"));
	const session = path.join(root, "session.jsonl");
	const requests = path.join(root, "model-input.jsonl");
	const print = (phase: string, ...prompts: string[]) => spawnSync(process.execPath, [
		path.resolve(cli), "--no-extensions", "--no-skills", "--no-themes", "--no-context-files",
		"--print", "--session", session, "-e", fixture,
		"--provider", "startup-restore", "--model", "local", ...prompts,
	], {
		cwd: root, encoding: "utf8", timeout: 20_000,
		env: {
			...process.env, PI_OFFLINE: "1", PI_CODING_AGENT_DIR: path.join(root, "agent"),
			PI_SUBAGENTS_TEMP_ROOT: root, STARTUP_RESTORE_TEST_PHASE: phase,
		},
	});
	try {
		const seed = print("seed", "Wait for the child.");
		assert.equal(seed.status, 0, seed.error?.message ?? (seed.stderr + seed.stdout));
		const lastMessage = readFileSync(session, "utf8").trimEnd().split("\n").filter((line) => JSON.parse(line).type === "message").at(-1);
		assert.match(lastMessage ?? "", /"role":"assistant".*Waiting for the child\./);
		const resume = print(phase);
		const diagnostics = [resume.error?.message, resume.stderr, resume.stdout].filter(Boolean).join("\n");
		if (phase === "empty") {
			assert.equal(resume.status, 1, diagnostics);
			assert.match(resume.stderr, /No unanswered tool call or trailing tool result to continue/);
			assert.equal(readFileSync(requests, "utf8").trimEnd().split("\n").length, 1);
			return "";
		}
		assert.equal(resume.status, 0, diagnostics);
		const modelInputs = readFileSync(requests, "utf8").trimEnd().split("\n");
		assert.equal(modelInputs.length, 2, "model requests include the seed and resumed turns");
		assert.match(resume.stdout, /I received the child report\./);
		return modelInputs.slice(1).join("\n");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

it("exits zero after a real promptless print resume takes the delayed report to the model", () => {
	assert.match(checkPrintResume("resume"), /The delayed print child found forty-two\./);
});

it("exits with the normal promptless refusal when startup owes nothing", () => {
	checkPrintResume("empty");
});
