import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { cleanupWorktrees, createWorktrees } from "../../src/runs/shared/worktree.ts";

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf-8" }).trim();
}

test("warm worktree pool recycles worktrees on cleanup and reuses them on next allocation", async () => {
	const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wt-pool-"));
	const repo = path.join(sandbox, "repo");
	const baseDir = path.join(sandbox, "wt-base");
	fs.mkdirSync(repo, { recursive: true });
	const prevPoolSize = process.env.PI_SUBAGENTS_WORKTREE_POOL_SIZE;
	process.env.PI_SUBAGENTS_WORKTREE_POOL_SIZE = "2";
	try {
		git(repo, ["init", "-b", "main"]);
		git(repo, ["config", "user.name", "Test"]);
		git(repo, ["config", "user.email", "test@example.com"]);
		fs.writeFileSync(path.join(repo, "hello.txt"), "v1\n");
		git(repo, ["add", "hello.txt"]);
		git(repo, ["commit", "-m", "init"]);

		// 1. First allocation creates a worktree, writes a dirty file, and cleans up into the pool.
		const setup1 = await createWorktrees(repo, "run-1", 1, {
			provider: "native",
			baseDir,
			agents: ["worker"],
		});
		const wt1 = setup1.worktrees[0];
		fs.writeFileSync(path.join(wt1.path, "untracked.tmp"), "dirty");
		fs.writeFileSync(path.join(wt1.path, "hello.txt"), "modified\n");

		const report1 = cleanupWorktrees(setup1, {
			kind: "discard",
			authorization: { kind: "confirmed" },
		});
		assert.equal(report1.state, "complete");
		assert.equal(fs.existsSync(wt1.path), false);

		const poolSlot0 = path.join(baseDir, "repo", ".pool", "slot-0");
		assert.equal(fs.existsSync(poolSlot0), true, "expected cleaned worktree to be parked in .pool/slot-0");
		assert.equal(fs.existsSync(path.join(poolSlot0, "untracked.tmp")), false, "pooled slot must be git-cleaned");
		assert.equal(fs.readFileSync(path.join(poolSlot0, "hello.txt"), "utf-8"), "v1\n");

		// 2. Second allocation reuses .pool/slot-0 via git worktree move (slot-0 becomes empty while active).
		const setup2 = await createWorktrees(repo, "run-2", 1, {
			provider: "native",
			baseDir,
			agents: ["worker"],
		});
		const wt2 = setup2.worktrees[0];
		assert.equal(fs.existsSync(poolSlot0), false, "expected .pool/slot-0 to be moved to active run-2 worktree");
		assert.equal(fs.existsSync(wt2.path), true);
		assert.equal(fs.readFileSync(path.join(wt2.path, "hello.txt"), "utf-8"), "v1\n");
		assert.equal(git(wt2.path, ["rev-parse", "--abbrev-ref", "HEAD"]), wt2.branch);

		const report2 = cleanupWorktrees(setup2, {
			kind: "discard",
			authorization: { kind: "confirmed" },
		});
		assert.equal(report2.state, "complete");
		assert.equal(fs.existsSync(poolSlot0), true, "expected run-2 worktree to return to .pool/slot-0");
	} finally {
		if (prevPoolSize === undefined) delete process.env.PI_SUBAGENTS_WORKTREE_POOL_SIZE;
		else process.env.PI_SUBAGENTS_WORKTREE_POOL_SIZE = prevPoolSize;
		fs.rmSync(sandbox, { recursive: true, force: true });
	}
});
