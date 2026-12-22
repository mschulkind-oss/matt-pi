import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resolveExpectedWorktreeAgentCwd } from "../../src/runs/shared/worktree.ts";

function makeTempGitRepo(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-durable-wt-"));
	execFileSync("git", ["init", "-q"], { cwd: dir });
	return dir;
}

describe("matt-pi durable worktreeBaseDir under .yolo/durable (MATT-PI-13)", () => {
	it("allows worktreeBaseDir under <repo>/.yolo/durable while still rejecting ordinary in-repo paths", () => {
		const repo = makeTempGitRepo();
		try {
			const durableBase = path.join(repo, ".yolo", "durable", "worktrees", "pi-subagents");
			fs.mkdirSync(durableBase, { recursive: true });

			const expected = resolveExpectedWorktreeAgentCwd(repo, "run-1", 0, durableBase);
			assert.ok(
				expected.startsWith(fs.realpathSync(durableBase)),
				`expected worktree path inside ${durableBase}, got ${expected}`,
			);

			const unsafeBase = path.join(repo, "tmp-worktrees");
			fs.mkdirSync(unsafeBase, { recursive: true });
			assert.throws(
				() => resolveExpectedWorktreeAgentCwd(repo, "run-1", 0, unsafeBase),
				/worktree path would land inside the repository checkout/,
			);
		} finally {
			fs.rmSync(repo, { recursive: true, force: true });
		}
	});
});
