import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ParallelHandoffManifest } from "../../src/shared/types.ts";
import { countPendingPreservedWorktrees, noPreservedWorktreesText } from "../../src/runs/shared/parallel-handoff.ts";
import { isYoloSession, resolveDiscardDecision } from "../../src/runs/shared/worktree-discard-gate.ts";

function manifestWith(tasks: ParallelHandoffManifest["groups"][number]["cleanup"]["tasks"][]): ParallelHandoffManifest {
	return {
		version: 1,
		runId: "gate-run",
		mode: "parallel",
		source: "foreground",
		cwd: "/repo",
		createdAt: 1,
		updatedAt: 1,
		groups: tasks.map((group, index) => ({
			stepIndex: index,
			baseCommit: "deadbeef",
			repoRoot: "/repo",
			children: [],
			cleanup: { state: "partial", pruned: false, tasks: group },
		})),
	} as unknown as ParallelHandoffManifest;
}

describe("pending preserved worktree count", () => {
	it("counts zero when no task is preserved", () => {
		const manifest = manifestWith([[{ index: 0, path: "/w/0", branch: "b0", worktreeRemoved: true, branchRemoved: true, preserved: false }]]);
		assert.equal(countPendingPreservedWorktrees(manifest), 0);
	});

	it("counts zero when every preserved task is already removed", () => {
		const manifest = manifestWith([[{ index: 0, path: "/w/0", branch: "b0", worktreeRemoved: true, branchRemoved: true, preserved: true }]]);
		assert.equal(countPendingPreservedWorktrees(manifest), 0);
	});

	it("counts a kept-branch task as done", () => {
		const manifest = manifestWith([[{ index: 0, path: "/w/0", branch: "b0", worktreeRemoved: true, branchRemoved: false, keptBranchTip: "abc", preserved: true }]]);
		assert.equal(countPendingPreservedWorktrees(manifest), 0);
	});

	it("counts pending preserved tasks across groups", () => {
		const manifest = manifestWith([
			[{ index: 0, path: "/w/0", branch: "b0", worktreeRemoved: false, branchRemoved: false, preserved: true }],
			[
				{ index: 1, path: "/w/1", branch: "b1", worktreeRemoved: false, branchRemoved: false, preserved: true },
				{ index: 2, path: "/w/2", branch: "b2", worktreeRemoved: true, branchRemoved: true, preserved: true },
			],
		]);
		assert.equal(countPendingPreservedWorktrees(manifest), 2);
	});

	it("uses the same wording for the nothing-to-discard reply", () => {
		assert.equal(noPreservedWorktreesText("/runs/handoff.json"), "No preserved worktrees remain in /runs/handoff.json.");
	});
});

describe("YOLO session detection", () => {
	for (const name of ["YOLO_JAIL", "YOLO_SESSION", "YOLO_DURABLE_DIR"]) {
		it(`treats a non-empty ${name} as a YOLO session`, () => {
			assert.equal(isYoloSession({ [name]: "1" }), true);
		});
	}

	it("is not a YOLO session without those variables", () => {
		assert.equal(isYoloSession({ PATH: "/bin" }), false);
	});

	it("ignores blank YOLO variables", () => {
		assert.equal(isYoloSession({ YOLO_JAIL: "   ", YOLO_SESSION: "" }), false);
	});
});

describe("discard decision under YOLO", () => {
	const yolo = { YOLO_SESSION: "s1" };

	it("keeps confirmation outside YOLO by default", () => {
		assert.equal(resolveDiscardDecision({ env: {} }).decision, "confirm");
	});

	it("skips confirmation under YOLO when discardWorktree is not set", () => {
		const resolved = resolveDiscardDecision({ env: yolo });
		assert.equal(resolved.decision, "auto");
		assert.equal(resolved.policy?.discardWorktree, "auto");
	});

	it("keeps an explicit confirm under YOLO", () => {
		assert.equal(resolveDiscardDecision({ env: yolo, policy: { discardWorktree: "confirm" } }).decision, "confirm");
	});

	it("keeps an explicit auto under YOLO", () => {
		assert.equal(resolveDiscardDecision({ env: {}, policy: { discardWorktree: "auto" } }).decision, "auto");
	});

	it("keeps forbid under YOLO", () => {
		assert.equal(resolveDiscardDecision({ env: yolo, policy: { discardWorktree: "forbid" } }).decision, "forbid");
	});

	it("leaves other authority actions untouched under YOLO", () => {
		const resolved = resolveDiscardDecision({ env: yolo, policy: { destructiveCleanup: "forbid" } });
		assert.equal(resolved.policy?.destructiveCleanup, "forbid");
		assert.equal(resolved.policy?.discardWorktree, "auto");
	});
});
