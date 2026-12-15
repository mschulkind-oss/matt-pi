import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fsDefault from "node:fs";
import * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";
import { createSubagentExecutor } from "../../src/runs/foreground/subagent-executor.ts";
import { readAsyncRecoveryDescriptor, resolveAsyncResumeTarget } from "../../src/runs/background/async-resume.ts";
import { parallelHandoffPath } from "../../src/runs/shared/parallel-handoff.ts";
import { createRunFanoutBudget } from "../../src/runs/shared/run-fanout-budget.ts";
import { recoveryDescriptorPath } from "../../src/runs/shared/run-launch-folder.ts";
import { DIRS, getAsyncConfigPath, type AsyncStatus, type SubagentState } from "../../src/shared/types.ts";
import { buildWorkflowReceipt, writeWorkflowReceipt } from "../../src/workflows/workflow-receipt.ts";
import { writeFileCreatingDir } from "../support/helpers.ts";

const cleanupRoots: string[] = [];

function createState(sessionId: string | null): SubagentState {
	return {
		baseCwd: "",
		currentSessionId: sessionId,
		asyncJobs: new Map(),
		foregroundRuns: new Map(),
		foregroundControls: new Map(),
		lastForegroundControlId: null,
		pendingForegroundControlNotices: new Map(),
		cleanupTimers: new Map(),
		lastUiContext: null,
		poller: null,
		completionSeen: new Map(),
		watcher: null,
		watcherRestartTimer: null,
		resultFileCoalescer: { schedule: () => false, clear: () => {} },
	};
}

function createExecutor(state: SubagentState, cwd: string) {
	return createSubagentExecutor({
		pi: { events: { emit() {}, on() { return () => {}; } }, getSessionName() { return "parent"; } } as never,
		state,
		config: { maxSubagentDepth: 2, control: {}, intercomBridge: {} } as never,
		asyncByDefault: false,
		tempArtifactsDir: cwd,
		getSubagentSessionRoot: () => path.join(cwd, "sessions"),
		expandTilde: (value) => value,
		discoverAgents: () => ({ agents: [{ name: "worker" }] as never }),
	});
}

function createContext(cwd: string) {
	return {
		cwd,
		hasUI: false,
		ui: {},
		sessionManager: {
			getSessionId() { return "session-1644"; },
			getSessionFile() { return null; },
		},
		modelRegistry: { getAvailable() { return []; } },
	} as never;
}

function makeIds(label: string): { parentRunId: string; childRunId: string } {
	const suffix = `${label}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
	return { parentRunId: `workflow-parent-${suffix}`, childRunId: `workflow-child-${suffix}` };
}

function writeRetainedChild(input: {
	root: string;
	childRunId: string;
	sessionId: string;
	state?: AsyncStatus["state"];
	stepStatus?: NonNullable<AsyncStatus["steps"]>[number]["status"];
	mode?: "single" | "workflow";
	writeSession?: boolean;
}): void {
	const childDir = path.join(DIRS.async, input.childRunId);
	fs.mkdirSync(childDir, { recursive: true });
	const sessionFile = path.join(input.root, `${input.childRunId}.jsonl`);
	if (input.writeSession !== false) fs.writeFileSync(sessionFile, "{}\n", "utf-8");
	const state = input.state ?? "complete";
	const stepStatus = input.stepStatus ?? "complete";
	fs.writeFileSync(path.join(childDir, "status.json"), JSON.stringify({
		runId: input.childRunId,
		sessionId: input.sessionId,
		mode: input.mode ?? "single",
		state,
		startedAt: 100,
		endedAt: state === "complete" ? 200 : undefined,
		cwd: input.root,
		sessionFile,
		steps: [{ agent: "worker", status: stepStatus, sessionFile }],
	}), "utf-8");
}

function writeManagedWorktreeHandoff(root: string, childRunId: string): void {
	const childDir = path.join(DIRS.async, childRunId);
	const worktreePath = path.join(root, `${childRunId}-worktree`);
	fs.mkdirSync(worktreePath, { recursive: true });
	fs.writeFileSync(parallelHandoffPath(childDir), JSON.stringify({
		version: 1,
		runId: childRunId,
		mode: "single",
		source: "async",
		cwd: root,
		createdAt: 100,
		updatedAt: 200,
		groups: [{
			stepIndex: 0,
			baseCommit: "a".repeat(40),
			repoRoot: root,
			children: [{
				index: 0,
				taskIndex: 0,
				agent: "worker",
				status: "completed",
				summary: "done",
				patch: { path: path.join(root, "patch.diff"), branch: "work", changed: false, diffStat: "", filesChanged: 0, insertions: 0, deletions: 0 },
			}],
			cleanup: { state: "partial", pruned: false, tasks: [{ index: 0, path: worktreePath, branch: "work", worktreeRemoved: false, branchRemoved: false }] },
		}],
	}), "utf-8");
}

function writeWorkflowStatus(input: {
	parentRunId: string;
	childRunId: string;
	key?: string;
	sessionId?: string;
	parentState?: AsyncStatus["state"];
	steps?: Array<Record<string, unknown>>;
	workflowChildren?: unknown;
	malformed?: boolean;
}): string {
	const asyncDir = path.join(DIRS.async, input.parentRunId);
	fs.mkdirSync(asyncDir, { recursive: true });
	const statusPath = path.join(asyncDir, "status.json");
	if (input.malformed) {
		fs.writeFileSync(statusPath, "{not-json", "utf-8");
	} else {
		fs.writeFileSync(statusPath, JSON.stringify({
			runId: input.parentRunId,
			sessionId: input.sessionId ?? "session-1644",
			mode: "workflow",
			state: input.parentState ?? "complete",
			startedAt: 100,
			endedAt: 200,
			steps: input.steps ?? [{ agent: "worker", workflowKey: input.key ?? "advisor", runId: input.childRunId, status: "complete" }],
			...(input.workflowChildren === undefined ? {} : { workflowChildren: input.workflowChildren }),
		}), "utf-8");
	}
	fs.writeFileSync(path.join(asyncDir, "events.jsonl"), `${JSON.stringify({ type: "subagent.workflow.child.completed", runId: input.parentRunId, childRunId: input.childRunId })}\n`, "utf-8");
	return asyncDir;
}

async function runMissingReceiptResume(input: {
	root: string;
	parentRunId: string;
	key?: string;
	state?: SubagentState;
}): Promise<string> {
	const state = input.state ?? createState("session-1644");
	const executor = createExecutor(state, input.root);
	const key = input.key ?? "advisor";
	const result = await executor.execute(
		`resume-hint-request-${Date.now()}-${Math.random().toString(16).slice(2)}`,
		{
			async: false,
			mission: false,
			workflowScript: `return runs.run("follow-up", { resume: { workflowRunId: ${JSON.stringify(input.parentRunId)}, key: ${JSON.stringify(key)}, latest: true }, task: "Continue" });`,
		},
		new AbortController().signal,
		undefined,
		createContext(input.root),
	);
	return result.content.map((part) => part.text ?? "").join("\n");
}

function cleanupRun(runId: string): void {
	fs.rmSync(path.join(DIRS.async, runId), { recursive: true, force: true });
}

afterEach(() => {
	for (const root of cleanupRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("workflow keyed resume recovery hint", () => {
	it("names a directly resumable child when the parent receipt is missing", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-workflow-resume-hint-"));
		cleanupRoots.push(root);
		const { parentRunId, childRunId } = makeIds("positive");
		writeRetainedChild({ root, childRunId, sessionId: "session-1644" });
		const workflowChildren = {
			version: 1,
			parentToolCallId: "tool-call",
			workflowRunId: parentRunId,
			inventoryComplete: true,
			workflowState: "completed",
			children: [{ childId: "advisor", runId: childRunId, state: "completed" }],
		};
		writeWorkflowStatus({ parentRunId, childRunId, workflowChildren });

		const text = await runMissingReceiptResume({ root, parentRunId });

		assert.match(text, new RegExp(`Direct resumable child for workflow key 'advisor': subagent\\(\\{ action: "resume", id: ${JSON.stringify(childRunId)}, message: "\\.\\.\\." \\}\\)`));
		assert.match(text, /terminal receipt writing failed/);
		assert.match(text, /Run fan-out: 0\/64 used, 64 remaining/, "keyed resume normalization and hint recovery happen before fanout admission");
		const target = resolveAsyncResumeTarget({ id: childRunId }, {}, { requireSessionFile: true, sessionId: "session-1644" });
		assert.equal(target.kind, "revive");
		assert.equal(target.runId, childRunId);
		cleanupRun(parentRunId);
		cleanupRun(childRunId);
	});

	it("resolves a valid keyed receipt selector to its retained run before foreground admission", async (t) => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-workflow-receipt-resume-launch-"));
		cleanupRoots.push(root);
		const { parentRunId, childRunId } = makeIds("receipt-launch");
		writeRetainedChild({ root, childRunId, sessionId: "session-1644" });
		const retainedBudget = createRunFanoutBudget(childRunId, 64);
		writeFileCreatingDir(recoveryDescriptorPath(DIRS.async, childRunId), JSON.stringify({
			version: 1,
			runFanoutBudget: retainedBudget,
			sourceRunId: childRunId,
			sessionId: "session-1644",
			agent: "worker",
			sessionFile: path.join(root, `${childRunId}.jsonl`),
			cwd: root,
			systemPromptMode: "replace",
			inheritProjectContext: false,
			inheritGlobalContext: false,
			inheritSkills: false,
			outputMode: "inline",
			maxSubagentDepth: 2,
			share: false,
		}));
		const parentDir = writeWorkflowStatus({ parentRunId, childRunId });
		writeWorkflowReceipt(parentDir, buildWorkflowReceipt({
			workflowRunId: parentRunId,
			state: "complete",
			children: [{ key: "advisor", runId: childRunId, ok: true, output: "done", artifactPaths: [], resumability: { state: "resumable" } }],
		}));
		const executor = createExecutor(createState("session-1644"), root);
		let spawnedRunId: string | undefined;
		let spawnedBudgetDirectory: string | undefined;
		const spawn = t.mock.method(childProcess, "spawn", () => { throw new Error("stop after keyed target reaches runner launch"); });
		syncBuiltinESMExports();
		try {
			const result = await executor.execute(
				`receipt-resume-launch-${Date.now()}-${Math.random().toString(16).slice(2)}`,
				{
					async: false,
					mission: false,
					workflowScript: `return await runs.run("follow-up", { resume: { workflowRunId: ${JSON.stringify(parentRunId)}, key: "advisor", latest: true }, task: "Continue", async: true });`,
				},
				new AbortController().signal,
				undefined,
				createContext(root),
			);
			const text = result.content.map((part) => part.text ?? "").join("\n");
			assert.equal(result.isError, true);
			spawnedRunId = text.match(/Failed to start async run '([^']+)'/u)?.[1];
			assert.ok(spawnedRunId, text);
			assert.match(text, /stop after keyed target reaches runner launch/u);
			assert.equal(spawn.mock.callCount(), 1, "valid receipt resolution reaches the child runner boundary once");
			assert.equal(result.details.runFanoutBudget.used, 1, "valid keyed target remains an admissible legacy resume without model policy");
		} finally {
			t.mock.restoreAll();
			syncBuiltinESMExports();
			if (spawnedRunId) {
				const childDir = path.join(DIRS.async, spawnedRunId);
				spawnedBudgetDirectory = readAsyncRecoveryDescriptor(DIRS.async, spawnedRunId)?.runFanoutBudget?.directory;
				cleanupRun(spawnedRunId);
				fs.rmSync(getAsyncConfigPath(spawnedRunId), { force: true });
			}
			if (spawnedBudgetDirectory) fs.rmSync(spawnedBudgetDirectory, { recursive: true, force: true });
			fs.rmSync(retainedBudget.directory, { recursive: true, force: true });
			cleanupRun(parentRunId);
			cleanupRun(childRunId);
		}
	});

	it("binds one admitted latest target to its delivery, then refreshes the next public request", async (t) => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-workflow-latest-resume-"));
		cleanupRoots.push(root);
		const { parentRunId, childRunId: firstChildRunId } = makeIds("latest-request");
		const nextChildRunId = `${firstChildRunId}-next`;
		const retainedBudgetDirectories = new Set<string>();
		for (const childRunId of [firstChildRunId, nextChildRunId]) {
			writeRetainedChild({ root, childRunId, sessionId: "session-1644" });
			const runFanoutBudget = createRunFanoutBudget(childRunId, 64);
			retainedBudgetDirectories.add(runFanoutBudget.directory);
			writeFileCreatingDir(recoveryDescriptorPath(DIRS.async, childRunId), JSON.stringify({
				version: 1,
				runFanoutBudget,
				sourceRunId: childRunId,
				sessionId: "session-1644",
				agent: "worker",
				sessionFile: path.join(root, `${childRunId}.jsonl`),
				cwd: root,
				systemPromptMode: "replace",
				inheritProjectContext: false,
				inheritGlobalContext: false,
				inheritSkills: false,
				outputMode: "inline",
				maxSubagentDepth: 2,
				share: false,
			}));
		}
		const parentDir = writeWorkflowStatus({ parentRunId, childRunId: firstChildRunId });
		const writeReceipt = (latestRunId: string): void => {
			writeWorkflowReceipt(parentDir, buildWorkflowReceipt({
				workflowRunId: parentRunId,
				state: "complete",
				children: [{ key: "advisor", runId: latestRunId, ok: true, output: "done", artifactPaths: [], resumability: { state: "resumable" }, continuation: { runIds: latestRunId === firstChildRunId ? [firstChildRunId] : [firstChildRunId, nextChildRunId] } }],
			}));
		};
		writeReceipt(firstChildRunId);
		const receiptPath = path.join(parentDir, "workflow-receipt.json");
		let receiptUpdatedBetweenAdmissionAndDelivery = false;
		const originalOpenSync = fsDefault.openSync.bind(fsDefault);
		t.mock.method(fsDefault, "openSync", (...args) => {
			const descriptor = originalOpenSync(...args);
			if (!receiptUpdatedBetweenAdmissionAndDelivery && args[0] === receiptPath) {
				receiptUpdatedBetweenAdmissionAndDelivery = true;
				writeReceipt(nextChildRunId);
			}
			return descriptor;
		});
		const sessionFiles: string[] = [];
		const generatedBudgetDirectories = new Set<string>();
		const spawn = t.mock.method(childProcess, "spawn", (_command, args) => {
			const configPath = args.find((argument) => argument.endsWith(".json"));
			assert.ok(configPath, "async launch supplies its serialized runner config");
			// SAFETY: This config was serialized by the executor under test; the session-file assertion below validates the runner-step contract.
			const config = JSON.parse(fs.readFileSync(configPath, "utf8")) as { steps: Array<{ sessionFile: string }>; runFanoutBudget?: { directory?: string } };
			assert.ok(config.steps[0]?.sessionFile);
			sessionFiles.push(config.steps[0].sessionFile);
			if (config.runFanoutBudget?.directory) generatedBudgetDirectories.add(config.runFanoutBudget.directory);
			if (sessionFiles.length === 1) writeReceipt(nextChildRunId);
			throw new Error("stop after public latest-resume runner config capture");
		});
		syncBuiltinESMExports();
		let launchedRunIds = new Set<string>();
		try {
			const reference = JSON.stringify({ workflowRunId: parentRunId, key: "advisor", latest: true });
			const result = await createExecutor(createState("session-1644"), root).executePublic(
				"public-latest-resume-sequence",
				{
					async: false,
					mission: false,
					workflowScript: `try { await runs.run("first", { resume: ${reference}, task: "Continue", async: true }); } catch {} return await runs.run("second", { resume: ${reference}, task: "Continue", async: true });`,
				},
				new AbortController().signal,
				undefined,
				createContext(root),
			);
			const text = result.content.map((part) => part.text ?? "").join("\n");
			for (const match of text.matchAll(/Failed to start async run '([^']+)'/gu)) launchedRunIds.add(match[1]!);
			assert.equal(launchedRunIds.size, 2, "both fake child run descriptors are owned by this fixture");
			assert.equal(result.isError, true);
			assert.equal(receiptUpdatedBetweenAdmissionAndDelivery, true, "the fixture advances latest after admission resolved the receipt bytes");
			assert.deepEqual({
				sessionFiles: sessionFiles.slice(0, 2),
				fanout: result.details.runFanoutBudget.used,
				spawns: spawn.mock.callCount(),
			}, {
				sessionFiles: [path.join(root, `${firstChildRunId}.jsonl`), path.join(root, `${nextChildRunId}.jsonl`)],
				fanout: 2,
				spawns: 2,
			}, "a separate latest selector request must use its newly resolved target");
			writeReceipt(firstChildRunId);
			receiptUpdatedBetweenAdmissionAndDelivery = false;
			const siblings = await createExecutor(createState("session-1644"), root).executePublic(
				"public-latest-resume-siblings",
				{
					async: false,
					mission: false,
					workflowScript: `return await runs.all([{ key: "first-sibling", resume: ${reference}, task: "Continue", async: true }, { key: "second-sibling", resume: ${reference}, task: "Continue", async: true }]);`,
				},
				new AbortController().signal,
				undefined,
				createContext(root),
			);
			const siblingsText = siblings.content.map((part) => part.text ?? "").join("\n");
			for (const match of siblingsText.matchAll(/Failed to start async run '([^']+)'/gu)) launchedRunIds.add(match[1]!);
			assert.equal(receiptUpdatedBetweenAdmissionAndDelivery, true, "the first sibling advances the receipt before the second sibling resolves it");
			assert.deepEqual({
				sessionFiles: sessionFiles.slice(2),
				fanout: siblings.details.runFanoutBudget.used,
				spawns: spawn.mock.callCount() - 2,
			}, {
				sessionFiles: [path.join(root, `${firstChildRunId}.jsonl`), path.join(root, `${nextChildRunId}.jsonl`)],
				fanout: 2,
				spawns: 2,
			}, "sibling request keys bind their independently validated targets");
			assert.equal(launchedRunIds.size, 4, "both workflows own two fake child run descriptors");
		} finally {
			t.mock.restoreAll();
			syncBuiltinESMExports();
			for (const runId of launchedRunIds) {
				cleanupRun(runId);
				fs.rmSync(getAsyncConfigPath(runId), { force: true });
			}
			for (const budgetDirectory of generatedBudgetDirectories) fs.rmSync(budgetDirectory, { recursive: true, force: true });
			for (const budgetDirectory of retainedBudgetDirectories) fs.rmSync(budgetDirectory, { recursive: true, force: true });
			cleanupRun(parentRunId);
			cleanupRun(firstChildRunId);
			cleanupRun(nextChildRunId);
		}
	});

	it("rejects explicit baseRef when resuming a retained managed-worktree child", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-managed-worktree-resume-base-ref-"));
		cleanupRoots.push(root);
		const { childRunId } = makeIds("managed-base-ref");
		writeRetainedChild({ root, childRunId, sessionId: "session-1644", mode: "workflow" });
		writeManagedWorktreeHandoff(root, childRunId);

		const result = await createExecutor(createState("session-1644"), root).execute(
			`managed-worktree-resume-${Date.now()}-${Math.random().toString(16).slice(2)}`,
			{ action: "resume", id: childRunId, message: "Continue", baseRef: "refs/heads/release", worktree: true },
			new AbortController().signal,
			undefined,
			createContext(root),
		);

		assert.equal(result.isError, true);
		assert.match(result.content.map((part) => part.text ?? "").join("\n"), /retained managed-worktree children continue in their existing worktree/);
		cleanupRun(childRunId);
	});

	it("does not hint when status proof or direct resumability is not safe", async () => {
		const cases: Array<{
			name: string;
			configure: (root: string, parentRunId: string, childRunId: string) => SubagentState | undefined;
		}> = [
			{
				name: "running parent",
				configure(root, parentRunId, childRunId) {
					writeRetainedChild({ root, childRunId, sessionId: "session-1644" });
					writeWorkflowStatus({ parentRunId, childRunId, parentState: "running" });
					return undefined;
				},
			},
			{
				name: "queued parent",
				configure(root, parentRunId, childRunId) {
					writeRetainedChild({ root, childRunId, sessionId: "session-1644" });
					writeWorkflowStatus({ parentRunId, childRunId, parentState: "queued" });
					return undefined;
				},
			},
			{
				name: "paused parent",
				configure(root, parentRunId, childRunId) {
					writeRetainedChild({ root, childRunId, sessionId: "session-1644" });
					writeWorkflowStatus({ parentRunId, childRunId, parentState: "paused" });
					return undefined;
				},
			},
			{
				name: "stopped parent",
				configure(root, parentRunId, childRunId) {
					writeRetainedChild({ root, childRunId, sessionId: "session-1644" });
					writeWorkflowStatus({ parentRunId, childRunId, parentState: "stopped" });
					return undefined;
				},
			},
			{
				name: "rejected parent",
				configure(root, parentRunId, childRunId) {
					writeRetainedChild({ root, childRunId, sessionId: "session-1644" });
					writeWorkflowStatus({ parentRunId, childRunId, parentState: "rejected" });
					return undefined;
				},
			},
			{
				name: "live child",
				configure(root, parentRunId, childRunId) {
					writeRetainedChild({ root, childRunId, sessionId: "session-1644", state: "running", stepStatus: "running" });
					writeWorkflowStatus({ parentRunId, childRunId });
					return undefined;
				},
			},
			{
				name: "pending child",
				configure(root, parentRunId, childRunId) {
					writeRetainedChild({ root, childRunId, sessionId: "session-1644", state: "running", stepStatus: "pending" });
					writeWorkflowStatus({ parentRunId, childRunId });
					return undefined;
				},
			},
			{
				name: "stopped child",
				configure(root, parentRunId, childRunId) {
					writeRetainedChild({ root, childRunId, sessionId: "session-1644", state: "stopped", stepStatus: "stopped" });
					writeWorkflowStatus({ parentRunId, childRunId });
					return undefined;
				},
			},
			{
				name: "missing session",
				configure(root, parentRunId, childRunId) {
					writeRetainedChild({ root, childRunId, sessionId: "session-1644", writeSession: false });
					writeWorkflowStatus({ parentRunId, childRunId });
					return undefined;
				},
			},
			{
				name: "foreign parent",
				configure(root, parentRunId, childRunId) {
					writeRetainedChild({ root, childRunId, sessionId: "session-1644" });
					writeWorkflowStatus({ parentRunId, childRunId, sessionId: "other-session" });
					return undefined;
				},
			},
			{
				name: "duplicate status key",
				configure(root, parentRunId, childRunId) {
					writeRetainedChild({ root, childRunId, sessionId: "session-1644" });
					writeWorkflowStatus({ parentRunId, childRunId, steps: [
						{ agent: "worker", workflowKey: "advisor", runId: childRunId, status: "complete" },
						{ agent: "worker", workflowKey: "advisor", runId: childRunId, status: "complete" },
					] });
					return undefined;
				},
			},
			{
				name: "workflow child mismatch",
				configure(root, parentRunId, childRunId) {
					writeRetainedChild({ root, childRunId, sessionId: "session-1644" });
					writeWorkflowStatus({
						parentRunId,
						childRunId,
						workflowChildren: {
							version: 1,
							parentToolCallId: "tool-call",
							workflowRunId: parentRunId,
							inventoryComplete: true,
							workflowState: "completed",
							children: [{ childId: "advisor", runId: "other-child", state: "completed" }],
						},
					});
					return undefined;
				},
			},
			{
				name: "complete summary missing key",
				configure(root, parentRunId, childRunId) {
					writeRetainedChild({ root, childRunId, sessionId: "session-1644" });
					writeWorkflowStatus({
						parentRunId,
						childRunId,
						workflowChildren: {
							version: 1,
							parentToolCallId: "tool-call",
							workflowRunId: parentRunId,
							inventoryComplete: true,
							workflowState: "completed",
							children: [],
						},
					});
					return undefined;
				},
			},
			{
				name: "unsafe child id",
				configure(root, parentRunId, childRunId) {
					writeWorkflowStatus({
						parentRunId,
						childRunId,
						steps: [{ agent: "worker", workflowKey: "advisor", runId: "../outside", status: "complete" }],
					});
					return undefined;
				},
			},
			{
				name: "whitespace child id",
				configure(root, parentRunId, childRunId) {
					writeRetainedChild({ root, childRunId, sessionId: "session-1644" });
					writeWorkflowStatus({
						parentRunId,
						childRunId,
						steps: [{ agent: "worker", workflowKey: "advisor", runId: `${childRunId} `, status: "complete" }],
					});
					return undefined;
				},
			},
			{
				name: "malformed receipt",
				configure(root, parentRunId, childRunId) {
					writeRetainedChild({ root, childRunId, sessionId: "session-1644" });
					const asyncDir = writeWorkflowStatus({ parentRunId, childRunId });
					fs.writeFileSync(path.join(asyncDir, "workflow-receipt.json"), "{not-json", "utf-8");
					return undefined;
				},
			},
			{
				name: "malformed parent status",
				configure(root, parentRunId, childRunId) {
					writeRetainedChild({ root, childRunId, sessionId: "session-1644" });
					writeWorkflowStatus({ parentRunId, childRunId, malformed: true });
					return undefined;
				},
			},
		];

		for (const testCase of cases) {
			const root = fs.mkdtempSync(path.join(os.tmpdir(), `pi-workflow-resume-hint-${testCase.name.replaceAll(" ", "-")}-`));
			cleanupRoots.push(root);
			const { parentRunId, childRunId } = makeIds(testCase.name.replaceAll(" ", "-"));
			const state = testCase.configure(root, parentRunId, childRunId);
			const text = await runMissingReceiptResume({ root, parentRunId, state });
			assert.doesNotMatch(text, /Direct resumable child for workflow key/);
			cleanupRun(parentRunId);
			cleanupRun(childRunId);
		}
	});
});
