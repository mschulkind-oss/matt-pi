import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { captureStagedIndexBaseline } from "../../src/runs/shared/acceptance.ts";
import { gitReadEnv } from "../../src/shared/git-read-env.ts";

/** A `git` on PATH that records the GIT_OPTIONAL_LOCKS each child was given, then delegates. */
function recordingGit() {
	const bin = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-git-env-"));
	const log = path.join(bin, "locks.log");
	const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
	fs.writeFileSync(path.join(bin, "git"), [
		"#!/bin/sh",
		`printf '%s\\n' "\${GIT_OPTIONAL_LOCKS-<unset>}" >> ${JSON.stringify(log)}`,
		`exec ${JSON.stringify(real)} "$@"`,
		"",
	].join("\n"), { mode: 0o755 });
	const saved = process.env.PATH;
	return {
		install: () => { process.env.PATH = `${bin}:${saved}`; },
		restore: () => { process.env.PATH = saved; fs.rmSync(bin, { recursive: true, force: true }); },
		locks: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter((line) => line.length > 0) : []),
	};
}

describe("git reads take no optional lock", () => {
	it("carries GIT_OPTIONAL_LOCKS=0 and keeps the rest of the environment", () => {
		process.env.PI_SUBAGENTS_TEST_MARKER = "kept";
		try {
			const env = gitReadEnv();
			assert.equal(env.GIT_OPTIONAL_LOCKS, "0");
			assert.equal(env.PI_SUBAGENTS_TEST_MARKER, "kept", "the parent environment is preserved, not replaced");
		} finally {
			delete process.env.PI_SUBAGENTS_TEST_MARKER;
		}
	});

	// `git write-tree` updates the index's cache-tree, which is an optional write: without the
	// promise it takes `.git/index.lock` in a checkout that is only being measured.
	it("a staged-index baseline reads the index without asking git to write it back", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-index-"));
		const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
		const shim = recordingGit();
		try {
			git("init", "-q", "-b", "main");
			fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
			git("add", "a.txt");
			shim.install();
			const oid = captureStagedIndexBaseline(dir);
			assert.match(oid, /^[0-9a-f]{40,64}$/, "the baseline still answers");
			const locks = shim.locks();
			assert.ok(locks.length >= 1, "the baseline really spawned git");
			assert.deepEqual(locks.filter((value) => value !== "0"), [],
				`every git child in the read ran without an optional lock: ${locks.join(", ")}`);
		} finally {
			shim.restore();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
