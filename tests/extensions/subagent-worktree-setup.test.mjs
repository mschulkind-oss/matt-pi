import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const hookPath = new URL("../../extensions/subagent-worktree-setup.mjs", import.meta.url).pathname;
const scratchBase = process.env.YOLO_DURABLE_DIR || tmpdir();
const root = mkdtempSync(join(scratchBase, "subagent-wt-setup-"));

after(() => {
	rmSync(root, { recursive: true, force: true });
});

function runHook(input) {
	return execFileSync(process.execPath, [hookPath], {
		input: JSON.stringify(input),
		encoding: "utf8",
		stdio: ["pipe", "pipe", "pipe"],
	});
}

test("copies .env* and normalized workspaceManifests without touching existing files", () => {
	const repoRoot = join(root, "repo-ok");
	const worktreePath = join(root, "wt-ok");
	mkdirSync(join(repoRoot, ".pi"), { recursive: true });
	mkdirSync(join(repoRoot, "apps", "web"), { recursive: true });
	mkdirSync(worktreePath, { recursive: true });

	writeFileSync(join(repoRoot, ".env.local"), "SECRET=1\n", "utf8");
	writeFileSync(join(repoRoot, "apps", "web", "pnpm-workspace.yaml"), "packages:\n  - .\n", "utf8");
	writeFileSync(
		join(repoRoot, ".pi", "worktree-setup.json"),
		JSON.stringify({ workspaceManifests: ["./apps/web/pnpm-workspace.yaml"] }),
		"utf8",
	);

	const out = JSON.parse(runHook({ repoRoot, worktreePath }));
	assert.deepEqual(out.syntheticPaths, [".env.local", "apps/web/pnpm-workspace.yaml"]);
	assert.equal(readFileSync(join(worktreePath, "apps", "web", "pnpm-workspace.yaml"), "utf8"), "packages:\n  - .\n");
});

test("rejects workspaceManifests entries that escape repoRoot or are absolute", () => {
	const repoRoot = join(root, "repo-escape");
	const worktreePath = join(root, "wt-escape");
	mkdirSync(join(repoRoot, ".pi"), { recursive: true });
	mkdirSync(worktreePath, { recursive: true });

	for (const bad of ["../outside.yaml", "sub/../../outside.yaml", "/etc/passwd", "."]) {
		writeFileSync(
			join(repoRoot, ".pi", "worktree-setup.json"),
			JSON.stringify({ workspaceManifests: [bad] }),
			"utf8",
		);
		assert.throws(() => runHook({ repoRoot, worktreePath }), /escapes repoRoot|must be relative/);
	}
	assert.equal(existsSync(join(worktreePath, "outside.yaml")), false);
});

test("rejects invalid or empty hook input", () => {
	for (const bad of [null, [], { repoRoot: "", worktreePath: "/tmp/a" }, { repoRoot: "/tmp/a" }]) {
		assert.throws(() => runHook(bad));
	}
});
