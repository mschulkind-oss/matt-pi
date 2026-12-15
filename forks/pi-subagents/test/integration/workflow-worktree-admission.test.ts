import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { createEventBus, makeAgent, makeMinimalCtx } from "../support/helpers.ts";
import { installAsyncExecutionHooks, available, createSubagentExecutor, mockPi, tempDir, createRepo, readAsyncPayload, ASYNC_DIR } from "../support/async-execution-fixture.ts";

function makeAdmissionExecutor(config: Record<string, unknown> = {}) {
	return createSubagentExecutor!({
		pi: { events: createEventBus(), getSessionName: () => undefined, sendMessage() {} },
		state: { baseCwd: tempDir, currentSessionId: null, asyncJobs: new Map(), foregroundControls: new Map(), lastForegroundControlId: null },
		config,
		asyncByDefault: false,
		tempArtifactsDir: tempDir,
		getSubagentSessionRoot: () => tempDir,
		expandTilde: (p: string) => p,
		discoverAgents: () => ({ agents: [makeAgent("worker"), makeAgent("reviewer")] }),
	});
}

function callCount(): number {
	return fs.readdirSync(mockPi.dir).filter((name) => name.startsWith("call-") && name.endsWith(".json")).length;
}

describe("public workflow worktree admission", { skip: !available }, () => {
	installAsyncExecutionHooks();
	it("rejects a direct async worktree launch in a non-repository cwd before returning a receipt", async () => {
		const asyncDirExistedBefore = fs.existsSync(ASYNC_DIR);
		const asyncEntriesBefore = new Set(asyncDirExistedBefore ? fs.readdirSync(ASYNC_DIR) : []);
		const executor = makeAdmissionExecutor();
		const result = await executor.executePublic("direct-admission-nonrepo", {
			agent: "worker", task: "Inspect", async: true, worktree: true, cwd: tempDir, output: false,
		}, new AbortController().signal, undefined, makeMinimalCtx(tempDir));

		assert.equal(result.isError, true);
		assert.match(result.content.map((item) => item.text).join("\n"), /worktree isolation requires a git repository/);
		assert.equal(result.details?.asyncId, undefined);
		assert.equal(callCount(), 0);
		assert.equal(fs.existsSync(ASYNC_DIR), asyncDirExistedBefore);
		assert.deepEqual(new Set(asyncDirExistedBefore ? fs.readdirSync(ASYNC_DIR) : []), asyncEntriesBefore);
	});
	for (const async of [false, true]) {
		for (const source of ["nonrepo"] as const) {
			it(`rejects a mixed ${source} group before child dispatch or budget claims (async=${async})`, async () => {
				const repo = createRepo("pi-admission-valid-");
				const invalid = tempDir;
				try {
					const executor = makeAdmissionExecutor({});
					const output = path.join(tempDir, "child-output.md");
					const script = `const results = await runs.all([${JSON.stringify(repo)}, ${JSON.stringify(invalid)}].map((cwd, i) => ({ key: 'child-' + i, agent: 'worker', task: 'Inspect', cwd, output: i === 0 ? ${JSON.stringify(output)} : false }))); if (results.some(r => !r.ok)) throw new Error(results.map(r => r.error).join('; ')); return results;`;
					const result = await executor.executePublic(`admission-${source}-${async}`, { workflowScript: script, async, isolation: "worktree", maxSubagentSpawnsPerRun: 2, output: false }, new AbortController().signal, undefined, makeMinimalCtx(tempDir));
					let budget: unknown;
					if (async) {
						assert.ok(result.details?.asyncId);
						const payload = await readAsyncPayload(result.details.asyncId);
						assert.equal(payload.success, false);
						assert.match(payload.error ?? "", /Worktree admission failed.*child-1/);
						const status = JSON.parse(fs.readFileSync(path.join(ASYNC_DIR, result.details.asyncId, "status.json"), "utf8"));
						budget = status.runFanoutBudget;
						assert.ok(status.steps.every((step: { runId?: string }) => !step.runId));
					} else {
						assert.equal(result.isError, true);
						assert.match(result.content.map((item) => item.text).join("\n"), /Worktree admission failed.*child-1/);
						budget = (result.details as { runFanoutBudget?: unknown }).runFanoutBudget;
					}
					assert.deepEqual(budget, { used: 0, limit: 2, remaining: 2 });
					assert.equal(callCount(), 0);
					assert.equal(fs.existsSync(output), false);
				} finally {
					fs.rmSync(repo, { recursive: true, force: true });
					if (invalid !== tempDir) fs.rmSync(invalid, { recursive: true, force: true });
				}
			});
		}
	}
	it("launches a valid isolated child and preserves explicit false on a non-repository sibling", async () => {
		const repo = createRepo("pi-admission-clean-");
		mockPi.onCall({ output: "Inspected" });
		mockPi.onCall({ output: "Shared cwd inspected" });
		try {
			const executor = makeAdmissionExecutor({ worktreeProvider: "native", worktree: true });
			const result = await executor.executePublic("admission-clean", {
				workflowScript: `const results = await runs.all([{ key: 'isolated', agent: 'worker', task: 'Inspect', cwd: ${JSON.stringify(repo)}, async: false }, { key: 'shared', agent: 'worker', task: 'Inspect shared', worktree: false, async: false }]); return results.map(r => r.ok);`,
				async: false, worktree: true, output: false,
			}, new AbortController().signal, undefined, makeMinimalCtx(tempDir));
			assert.notEqual(result.isError, true, JSON.stringify(result));
			assert.equal(callCount(), 2);
			assert.deepEqual((result.details as { workflow?: { value?: unknown } }).workflow?.value, [true, true]);
		} finally {
			fs.rmSync(repo, { recursive: true, force: true });
		}
	});
	it("launches an isolated child from a dirty main tree and reports the paths it did not inherit", async () => {
		const repo = createRepo("pi-admission-dirty-");
		mockPi.onCall({ output: "Inspected" });
		try {
			fs.writeFileSync(path.join(repo, "input.md"), "dirty main tree\n", "utf-8");
			const executor = makeAdmissionExecutor({ worktreeProvider: "native", worktree: true });
			const result = await executor.executePublic("admission-dirty", {
				agent: "worker", task: "Inspect the tree", async: false, worktree: true, cwd: repo, output: false,
			}, new AbortController().signal, undefined, makeMinimalCtx(tempDir));
			assert.notEqual(result.isError, true, JSON.stringify(result));
			assert.equal(callCount(), 1, "the child launched from a dirty main tree instead of being refused");
			// The child's brief names the main-tree paths it did NOT inherit.
			const callFile = fs.readdirSync(mockPi.dir).filter((name) => name.startsWith("call-") && name.endsWith(".json")).sort().at(-1)!;
			const payload = JSON.parse(fs.readFileSync(path.join(mockPi.dir, callFile), "utf-8")) as { args?: readonly string[] };
			assert.match((payload.args ?? []).join("\n"), /main tree had uncommitted changes in 1 path[\s\S]*NOT present in your worktree[\s\S]*input\.md/);
		} finally {
			fs.rmSync(repo, { recursive: true, force: true });
		}
	});
	it("defaults isolation for a writer agent only, never a read-only role", async () => {
		const repo = createRepo("pi-writer-default-");
		mockPi.onCall({ output: "Implemented" });
		mockPi.onCall({ output: "Reviewed" });
		try {
			const executor = makeAdmissionExecutor({ worktreeProvider: "native", worktreeWriters: true });
			const writer = await executor.executePublic("writer-default", {
				agent: "worker", task: "Implement", async: false, cwd: repo, output: false,
			}, new AbortController().signal, undefined, makeMinimalCtx(tempDir));
			assert.notEqual(writer.isError, true, JSON.stringify(writer));
			assert.ok(writer.details?.parallelHandoff, "a writer run gets a managed worktree without asking");
			const reader = await executor.executePublic("reader-default", {
				agent: "reviewer", task: "Review", async: false, cwd: repo, output: false,
			}, new AbortController().signal, undefined, makeMinimalCtx(tempDir));
			assert.notEqual(reader.isError, true, JSON.stringify(reader));
			assert.equal(reader.details?.parallelHandoff, undefined, "a read-only role is never isolated by the writer default");
		} finally {
			fs.rmSync(repo, { recursive: true, force: true });
		}
	});
	it("isolates a workflow writer child through the writer default, without an explicit flag", async () => {
		const repo = createRepo("pi-workflow-writer-default-");
		mockPi.onCall({ output: "Implemented" });
		try {
			fs.writeFileSync(path.join(repo, "uncommitted.md"), "dirty main tree\n", "utf-8");
			const executor = makeAdmissionExecutor({ worktreeProvider: "native", worktreeWriters: true });
			const result = await executor.executePublic("workflow-writer-default", {
				workflowScript: `const r = await runs.run('w', { agent: 'worker', task: 'Implement', cwd: ${JSON.stringify(repo)}, async: false }); return r.ok;`,
				async: false, output: false,
			}, new AbortController().signal, undefined, makeMinimalCtx(tempDir));
			assert.notEqual(result.isError, true, JSON.stringify(result));
			// The writer child was isolated: its brief names the main-tree paths it did NOT inherit.
			const callFile = fs.readdirSync(mockPi.dir).filter((name) => name.startsWith("call-") && name.endsWith(".json")).sort().at(-1)!;
			const payload = JSON.parse(fs.readFileSync(path.join(mockPi.dir, callFile), "utf-8")) as { args?: readonly string[] };
			assert.match((payload.args ?? []).join("\n"), /main tree had uncommitted changes in 1 path[\s\S]*NOT present in your worktree[\s\S]*uncommitted\.md/);
		} finally {
			fs.rmSync(repo, { recursive: true, force: true });
		}
	});
	it("leaves a workflow with only read-only children on the shared tree", async () => {
		const repo = createRepo("pi-workflow-reader-default-");
		mockPi.onCall({ output: "Reviewed" });
		try {
			fs.writeFileSync(path.join(repo, "uncommitted.md"), "dirty main tree\n", "utf-8");
			const executor = makeAdmissionExecutor({ worktreeProvider: "native", worktreeWriters: true });
			const result = await executor.executePublic("workflow-reader-default", {
				workflowScript: `const r = await runs.run('r', { agent: 'reviewer', task: 'Review', cwd: ${JSON.stringify(repo)}, async: false }); return r.ok;`,
				async: false, output: false,
			}, new AbortController().signal, undefined, makeMinimalCtx(tempDir));
			assert.notEqual(result.isError, true, JSON.stringify(result));
			// No worktree was forced: the read-only child ran on the shared tree, so its brief
			// carries no inherited-dirty note even though the main tree is dirty.
			const callFile = fs.readdirSync(mockPi.dir).filter((name) => name.startsWith("call-") && name.endsWith(".json")).sort().at(-1)!;
			const payload = JSON.parse(fs.readFileSync(path.join(mockPi.dir, callFile), "utf-8")) as { args?: readonly string[] };
			assert.doesNotMatch((payload.args ?? []).join("\n"), /NOT present in your worktree/);
		} finally {
			fs.rmSync(repo, { recursive: true, force: true });
		}
	});
	it("refuses a workflow writer child that asks for isolation outside a git repository, naming the remedy", async () => {
		const executor = makeAdmissionExecutor({ worktreeProvider: "native", worktreeWriters: true });
		const result = await executor.executePublic("workflow-writer-nonrepo", {
			workflowScript: `const r = await runs.run('w', { agent: 'worker', task: 'Implement', cwd: ${JSON.stringify(tempDir)}, worktree: true, async: false }); return r.ok;`,
			async: false, output: false,
		}, new AbortController().signal, undefined, makeMinimalCtx(tempDir));
		assert.equal(result.isError, true);
		const text = result.content.map((item) => item.text).join("\n");
		assert.match(text, /Worktree admission failed.*'w'/);
		assert.match(text, /worktree isolation requires a git repository/);
		assert.match(text, /Select a cwd inside a git repository/);
		assert.equal(callCount(), 0, "a refused group dispatches no children");
	});
});
