// Item time bound (pile item 8): every dispatched item carries a bound, the child is told
// it inside its task, and a writer is told the commit rule that turns an eviction into a
// restart. These tests pin the brief text and prove the bound reaches a real child through
// both dispatch paths — the async runner and the foreground executor — with the default and
// with a dispatch override.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { runSubagent, type SubagentRunConfig } from "../../src/runs/background/subagent-runner.ts";
import { runSync } from "../../src/runs/foreground/execution.ts";
import {
	DEFAULT_ITEM_TIME_BOUND_MS,
	formatItemTimeBoundBrief,
	formatItemTimeBoundLength,
	resolveItemTimeBound,
	resolveStepItemTimeBound,
} from "../../src/runs/shared/item-time-bound.ts";
import type { ChildSession, ChildSessionFactory } from "../../src/runs/shared/child-session.ts";
import { readStatus } from "../../src/shared/utils.ts";
import { createFakeChildSessions } from "../support/fake-child-session.ts";
import { makeAgentConfigs } from "../support/helpers.ts";

const MINUTE = 60_000;

describe("item time bound contract", () => {
	it("defaults to 45 minutes, as a budget rather than a stop", () => {
		assert.deepEqual(resolveItemTimeBound({}), { timeBoundMs: DEFAULT_ITEM_TIME_BOUND_MS, source: "default" });
		assert.equal(DEFAULT_ITEM_TIME_BOUND_MS, 45 * MINUTE);
	});
	it("takes a dispatch override ahead of the run deadline", () => {
		assert.deepEqual(resolveItemTimeBound({ timeBoundMs: 90 * MINUTE, timeoutMs: 10 * MINUTE }), { timeBoundMs: 90 * MINUTE, source: "dispatch" });
	});
	it("reads a configured run deadline as the same bound, enforced", () => {
		assert.deepEqual(resolveItemTimeBound({ timeoutMs: 10 * MINUTE }), { timeBoundMs: 10 * MINUTE, source: "deadline" });
	});
	it("ignores an invalid override rather than leaving the item unbriefed", () => {
		for (const value of [0, -1, 1.5, "soon", null]) {
			assert.deepEqual(resolveItemTimeBound({ timeBoundMs: value }), { timeBoundMs: DEFAULT_ITEM_TIME_BOUND_MS, source: "default" }, `timeBoundMs ${String(value)}`);
		}
	});
	it("tells a child the tighter deadline its own step actually enforces", () => {
		const runBound = resolveItemTimeBound({});
		assert.deepEqual(resolveStepItemTimeBound(runBound, 10 * MINUTE), { timeBoundMs: 10 * MINUTE, source: "deadline" });
		assert.deepEqual(resolveStepItemTimeBound(runBound, 60 * MINUTE), runBound, "a looser step deadline leaves the run's bound");
		assert.deepEqual(resolveStepItemTimeBound(runBound, undefined), runBound);
		assert.deepEqual(resolveStepItemTimeBound(undefined, 10 * MINUTE), { timeBoundMs: 10 * MINUTE, source: "deadline" });
		assert.deepEqual(resolveStepItemTimeBound(undefined, undefined), { timeBoundMs: DEFAULT_ITEM_TIME_BOUND_MS, source: "default" });
	});
	it("states the length in whole minutes, and seconds below a minute", () => {
		assert.equal(formatItemTimeBoundLength(45 * MINUTE), "45 minutes");
		assert.equal(formatItemTimeBoundLength(MINUTE), "1 minute");
		assert.equal(formatItemTimeBoundLength(30_000), "30 seconds");
	});
	it("tells a writer the bound, the commit rule, and the handoff's resume anchor", () => {
		const brief = formatItemTimeBoundBrief(resolveItemTimeBound({}), { writer: true });
		assert.match(brief, /Item time bound: 45 minutes/);
		assert.match(brief, /Commit at each coherent step rather than at the end/);
		assert.match(brief, /Name the last commit in your handoff, so a fresh agent resumes from it\./);
	});
	it("tells a read-only role the bound and where to stop, never a commit rule", () => {
		const brief = formatItemTimeBoundBrief(resolveItemTimeBound({}), { writer: false });
		assert.match(brief, /Item time bound: 45 minutes/);
		assert.match(brief, /stop at a coherent point/);
		assert.doesNotMatch(brief, /Commit at each coherent step/);
	});
	it("says when the bound stops the run, when a dispatch chose it, and when it is only the default", () => {
		assert.match(formatItemTimeBoundBrief(resolveItemTimeBound({ timeoutMs: 10 * MINUTE }), { writer: true }), /the run is stopped when the bound expires/);
		assert.match(formatItemTimeBoundBrief(resolveItemTimeBound({}), { writer: true }), /the default; a dispatch overrides it with timeBoundMs/);
		const dispatchBrief = formatItemTimeBoundBrief(resolveItemTimeBound({ timeBoundMs: 90 * MINUTE }), { writer: true });
		assert.match(dispatchBrief, /This item is budgeted 90 minutes\./);
		assert.doesNotMatch(dispatchBrief, /the default/, "a figure the dispatch chose is not called the default");
		assert.doesNotMatch(dispatchBrief, /stopped when the bound expires/, "a budget with no timer behind it is not called a stop");
	});
});

let previousAgentDir: string | undefined;
let agentDir: string;

beforeEach(() => {
	previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-item-bound-agent-"));
	fs.chmodSync(agentDir, 0o700);
	process.env.PI_CODING_AGENT_DIR = agentDir;
});

afterEach(() => {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	fs.rmSync(agentDir, { recursive: true, force: true });
});

function baseConfig(root: string, id: string, steps: SubagentRunConfig["steps"]): SubagentRunConfig {
	const asyncDir = path.join(root, `${id}-async`);
	fs.mkdirSync(asyncDir, { recursive: true });
	return {
		id,
		steps,
		resultPath: path.join(root, `${id}-result.json`),
		cwd: root,
		asyncDir,
		sessionId: `session-${id}`,
		artifactConfig: { enabled: false },
		share: false,
		placeholder: "{previous}",
	};
}

/** Run one async step through the real runner and return the child's task text and status. */
async function dispatchAsync(id: string, step: { agent: string; task: string; timeoutMs?: number }, extra: Partial<SubagentRunConfig> = {}) {
	const root = fs.mkdtempSync(path.join(process.env.PI_SUBAGENTS_TEMP_ROOT ?? os.tmpdir(), "pi-item-bound-run-"));
	const queue = path.join(root, "queue");
	fs.mkdirSync(queue, { recursive: true });
	fs.writeFileSync(path.join(queue, "default-response.json"), JSON.stringify({ output: "done" }));
	const fake = createFakeChildSessions(() => queue);
	const config = { ...baseConfig(root, id, [step]), ...extra };
	try {
		await runSubagent(config, fake.factory);
		assert.equal(fake.sessions.length, 1, "the dispatched child must launch");
		return { task: fake.sessions[0]!.task ?? "", status: readStatus(config.asyncDir) };
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
}

describe("the bound reaches a dispatched async child", () => {
	it("carries the default bound and the commit rule into a writer's task, and onto the status", async () => {
		const { task, status } = await dispatchAsync("bound-default", { agent: "worker", task: "Do the item's work." });
		assert.match(task, /Do the item's work\./);
		assert.match(task, /Item time bound: 45 minutes/);
		assert.match(task, /Commit at each coherent step rather than at the end/);
		assert.equal(status?.timeBoundMs, DEFAULT_ITEM_TIME_BOUND_MS, "the dispatch entry names the bound the child was told");
	});
	it("carries a dispatch override instead of the default", async () => {
		const { task, status } = await dispatchAsync("bound-override", { agent: "worker", task: "Do the item's work." }, { timeBoundMs: 90 * MINUTE });
		assert.match(task, /Item time bound: 90 minutes/);
		assert.doesNotMatch(task, /45 minutes/);
		assert.equal(status?.timeBoundMs, 90 * MINUTE);
	});
	it("reads a run deadline as the enforced bound", async () => {
		const { task, status } = await dispatchAsync("bound-deadline", { agent: "worker", task: "Do the item's work." }, { timeoutMs: 10 * MINUTE });
		assert.match(task, /Item time bound: 10 minutes/);
		assert.match(task, /the run is stopped when the bound expires/);
		assert.equal(status?.timeBoundMs, 10 * MINUTE);
	});
	it("gives a read-only role the bound without the commit rule", async () => {
		const { task } = await dispatchAsync("bound-readonly", { agent: "scout", task: "Find the seam." });
		assert.match(task, /Item time bound: 45 minutes/);
		assert.doesNotMatch(task, /Commit at each coherent step/);
	});
	it("tells the child the step deadline that will stop it, not the looser run budget", async () => {
		const { task } = await dispatchAsync("bound-step", { agent: "worker", task: "Do the item's work.", timeoutMs: 10 * MINUTE });
		assert.match(task, /Item time bound: 10 minutes/);
		assert.match(task, /the run is stopped when the bound expires/);
		assert.doesNotMatch(task, /45 minutes/);
	});
});

describe("the bound reaches a foreground child", () => {
	async function dispatchForeground(agent: string, options: Parameters<typeof runSync>[4] = {}) {
		let prompted = "";
		let listener: Parameters<ChildSession["subscribe"]>[0] = () => {};
		const messages: Message[] = [];
		const session: ChildSession = {
			subscribe(handler) { listener = handler; return () => {}; },
			async prompt(text) {
				prompted = text;
				const message = fauxAssistantMessage("Done");
				messages.push(message);
				listener({ type: "message_end", message });
				listener({ type: "agent_end", messages });
				listener({ type: "agent_settled" });
			},
			async steer() {}, async followUp() {}, async abort() {}, async dispose() {},
			messages, sessionId: "item-bound-session", modelId: "mock/model",
		};
		const factory: ChildSessionFactory = { create: async () => session, async dispose() {} };
		const result = await runSync(process.cwd(), makeAgentConfigs([agent]), agent, "Do the item's work.", { childSessionFactory: factory, ...options });
		assert.equal(result.exitCode, 0, result.error);
		return prompted;
	}

	it("carries the default bound and the commit rule into the task it prompts with", async () => {
		const prompt = await dispatchForeground("worker");
		assert.match(prompt, /^Task: Do the item's work\./);
		assert.match(prompt, /Item time bound: 45 minutes/);
		assert.match(prompt, /Name the last commit in your handoff, so a fresh agent resumes from it\./);
	});
	it("carries a dispatch override", async () => {
		const prompt = await dispatchForeground("worker", { timeBoundMs: 20 * MINUTE });
		assert.match(prompt, /Item time bound: 20 minutes/);
		assert.doesNotMatch(prompt, /45 minutes/);
	});
});
